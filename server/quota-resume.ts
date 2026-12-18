import { createHash } from "node:crypto";
import type { PluginHookContext, PluginLifecycleEvents } from "@getpaseo/plugin/server";
import type { Family, Usage } from "../shared/model";
import { SWITCH_ROW_KIND, SwitchRowSchema } from "../shared/timeline";
import type { FamilyAdapter } from "./adapter";
import { detectClaudeLimit, detectCodexLimit } from "./limits";
import { findAccount, type QuotaResume, type StateStore, type StoredState } from "./state";

type Paseo = PluginHookContext["paseo"];
type End = PluginLifecycleEvents["agent.turn_ended"];

type Managed = QuotaResume["family"];

function fingerprint(message: string) {
  return createHash("sha256").update(message).digest("hex");
}

function windowFailure(event: End, family: Managed) {
  if (!event.turnId || event.outcome.kind === "canceled") return null;
  const last = event.timeline.at(-1);
  if (event.outcome.kind === "completed") {
    if (family !== "claude" || last?.type !== "assistant_message") return null;
    const text = last.text.trim();
    if (/\n/.test(text) || !/(?:limit\.?|limit · resets [^\n]+|usage limit reached\|\d+)$/i.test(text)) return null;
  }
  const detect = family === "claude" ? detectClaudeLimit : detectCodexLimit;
  const hit = detect({ outcome: event.outcome, timeline: event.timeline.slice(-1) });
  return hit?.kind === "window" ? hit : null;
}

export async function interruptedAgent(paseo: Paseo, id: string, job: Pick<QuotaResume, "turnId" | "provider" | "interruptedAt">,
  matches: (item: End["timeline"][number]) => boolean, synthetic = false) {
  const ref = paseo.agents.ref(id);
  const { entries } = await ref.timeline.refetch({ direction: "tail", limit: 8 });
  // Automatic switching may have added a notice that all accounts were exhausted.
  const last = entries.findLast(({ item }) => {
    if (item.type !== "plugin" || item.kind !== SWITCH_ROW_KIND) return true;
    const row = SwitchRowSchema.safeParse(item.data);
    return !row.success || row.data.outcome !== "stayed" || row.data.continued;
  });
  if (!last || last.turnId !== job.turnId) return null;
  const item = last.item;
  if (!matches(item)) return null;
  const agent = (await ref.refresh())?.agent;
  return agent?.id === id && agent.provider === job.provider && !agent.archivedAt && !agent.providerUnavailable &&
    (agent.status === "idle" || agent.status === "error") && !agent.activeTurn && agent.pendingPermissions?.length === 0 &&
    agent.attentionReason !== "permission" && (agent.attentionReason !== "finished" || (synthetic && item.type === "assistant_message")) &&
    (!agent.lastUserMessageAt || Date.parse(agent.lastUserMessageAt) <= job.interruptedAt) ? agent : null;
}

export class QuotaResumes {
  private generation = 0;
  private enabled = false;
  private readonly recording = new Map<string, symbol>();
  private readonly checking = new Map<string, symbol>();

  constructor(
    private readonly store: StateStore,
    private readonly adapters: Record<Managed, FamilyAdapter>,
    private readonly target: (state: StoredState, id: string, family: Managed) => string | undefined,
  ) {}

  async configure(enabled: boolean) {
    this.enabled = enabled;
    if (enabled) return;
    this.generation++;
    const writing = this.recording.size > 0;
    this.recording.clear();
    if (writing || Object.values((await this.store.read()).quotaResumes).some(job => job.pending)) {
      await this.store.update(state => {
        for (const job of Object.values(state.quotaResumes)) job.pending = false;
      });
    }
  }

  async cancel(id: string) {
    this.checking.delete(id);
    const writing = this.recording.delete(id);
    if (!this.enabled || (!writing && !(await this.store.read()).quotaResumes[id]?.pending)) return;
    await this.store.update(state => {
      const job = state.quotaResumes[id];
      if (job) job.pending = false;
    });
  }

  async ended(event: End, resolved: Promise<Family | undefined>) {
    if (!this.enabled) return;
    const id = event.agent.id;
    this.checking.delete(id);
    const token = Symbol();
    this.recording.set(id, token);
    const interruptedAt = Date.now();
    try {
      const family = await resolved;
      if (this.recording.get(id) !== token) return;
      if (family !== "codex" && family !== "claude") {
        this.recording.delete(id);
        return this.cancel(id);
      }
      const hit = windowFailure(event, family);
      if (!hit) {
        const previous = (await this.store.read()).quotaResumes[id];
        if (!previous?.pending && !previous?.attempted) return;
        await this.store.update(state => {
          const job = state.quotaResumes[id];
          if (job && this.recording.get(id) === token) {
            job.pending = false;
            job.attempted = false;
          }
        });
        return;
      }
      await this.store.update(state => {
        if (this.recording.get(id) !== token || state.quotaResumes[id]?.turnId === event.turnId) return;
        const account = findAccount(state, state.sessions[id]?.accountId);
        if (!account?.identity || account.family !== family || !event.turnId || state.quotaResumes[id]?.attempted) return;
        state.quotaResumes[id] = {
          notice: fingerprint(hit.message), synthetic: event.outcome.kind === "completed",
          family, turnId: event.turnId, provider: event.agent.provider, accountId: account.id, identity: account.identity,
          interruptedAt, resetAt: hit.resetsAt ? Date.parse(hit.resetsAt) : null, fullWindows: [], pending: true,
        };
      });
    } finally {
      if (this.recording.get(id) === token) this.recording.delete(id);
    }
  }

  // Only called with successful, uncached provider responses. Never use the displayed (merged) reading.
  async observe(accountId: string, usage: Usage, paseo: Paseo | null, busy: Set<string>, prompt: string) {
    if (!this.enabled) return;
    const generation = this.generation;
    const fetched = Date.parse(usage.fetchedAt);
    const full = usage.windows.filter(w => w.usedPercent >= 100);
    const snapshot = await this.store.read();
    const account = findAccount(snapshot, accountId);
    if (!account?.signedIn || account.disabled) return;
    const errors: unknown[] = [];
    for (const [id, job] of Object.entries(snapshot.quotaResumes)) {
      if (!job.pending || job.accountId !== accountId || !(fetched >= job.interruptedAt)) continue;
      if (full.length) {
        const keys = full.map(w => w.id);
        if (keys.some(key => !job.fullWindows.includes(key))) {
          await this.store.update(state => {
            const current = state.quotaResumes[id];
            if (current?.turnId === job.turnId) current.fullWindows = [...new Set([...current.fullWindows, ...keys])];
          });
        }
        continue;
      }
      if (!paseo || busy.has(id) || fetched <= job.interruptedAt || usage.windows.some(w => !(w.usedPercent >= 0 && w.usedPercent < 100))) continue;
      // Require a measured full -> available transition or the provider's stated reset plus live room.
      if (job.fullWindows.length ? !job.fullWindows.every(key => usage.windows.some(w => w.id === key))
          : !job.resetAt || fetched < job.resetAt) continue;
      const token = Symbol();
      this.checking.set(id, token);
      try {
        const identity = await this.adapters[job.family].identity(account.home);
        const valid = job.identity && identity?.signedIn && identity.identity === job.identity &&
          await interruptedAgent(paseo, id, job, item => {
            const claude = job.family === "claude";
            if (item.type !== "error" && !(item.type === "notification" && item.level === "error") &&
                !(item.type === "assistant_message" && (claude || item.text.startsWith("[System Error]")))) return false;
            const detect = claude ? detectClaudeLimit : detectCodexLimit;
            const hit = detect({ outcome: { kind: "completed" }, timeline: [item] });
            return hit?.kind === "window" && (!job.notice || fingerprint(hit.message) === job.notice);
          }, job.synthetic);
        let claimed = false;
        // Persist consumption before sending. A crash or ambiguous send error must never replay it.
        await this.store.update(state => {
          const current = state.quotaResumes[id];
          if (!current?.pending || current.turnId !== job.turnId || generation !== this.generation) return;
          current.pending = false;
          claimed = !!valid && state.sessions[id]?.accountId === accountId &&
            findAccount(state, accountId)?.identity === job.identity && this.target(state, id, job.family) === accountId;
          current.attempted = claimed;
        });
        if (claimed && this.enabled && generation === this.generation && this.checking.get(id) === token && !busy.has(id)) {
          await paseo.agents.ref(id).send(prompt, { activeTurnBehavior: "steer" });
        }
      } catch (error) {
        errors.push(error);
      } finally {
        if (this.checking.get(id) === token) this.checking.delete(id);
      }
    }
    if (errors.length) throw errors[0];
  }

  stop() {
    this.enabled = false;
    this.generation++;
  }
}
