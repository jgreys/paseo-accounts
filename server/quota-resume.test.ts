import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginLifecycleEvents } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { preferences } from "../shared/preferences";
import type { UsageRead } from "./adapter";
import { detectClaudeLimit, detectCodexLimit } from "./limits";
import { Service } from "./service";
import { StateStore, StoredAccountSchema } from "./state";

const message = "You’ve hit your usage limit.";
const provider = "codex";
const id = "agent";
const accountId = "codex-main";
const turnId = "original";
const failure = {
  agent: { id, provider }, turnId, timeline: [{ type: "error", message }],
  outcome: { kind: "failed", error: { message } },
};
const enabled = preferences.schema.parse({
  autoSwitch: false, autoContinue: false, autoResumeOnQuotaReset: true, continuePrompt: "继续",
});
let root: string;
let previous: string | undefined;
let services: Service[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "quota-resume-"));
  previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = root;
  services = [];
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(async () => {
  for (const service of services) await service.stop();
  vi.useRealTimers();
  if (previous === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previous;
  await rm(root, { recursive: true, force: true });
});

async function setup(event: unknown = failure, prefs = enabled, provider: "codex" | "claude" = "codex", item = { type: "error", message } as Record<string, string>) {
  const accountId = provider + "-main";
  const path = join(root, "state.json");
  const store = new StateStore(path);
  const now = new Date().toISOString();
  await store.update(state => {
    state.accounts.push(StoredAccountSchema.parse({
      id: accountId, label: provider, kind: "main", home: null, family: provider, createdAt: now, identity: "original",
    }));
    state.sessions[id] = { family: provider, accountId, openedAt: now };
  });
  const agent = { id, provider, status: "error", pendingPermissions: [], lastUserMessageAt: now };
  const entries = [{ turnId, item }];
  const send = vi.fn(async () => {});
  const ref = vi.fn(() => ({ send, refresh: async () => ({ agent }), timeline: { refetch: async () => ({ entries }) } }));
  const paseo = { agents: { ref }, config: { get: async () => ({ config: {} }) } };
  const context = { paseo } as never;
  const identity = { signedIn: true, identity: "original" };
  function reading(usedPercent: number): UsageRead {
    return { windows: [{ id: "primary", label: "5h", usedPercent, resetsAt: null }],
      fetchedAt: new Date().toISOString(), error: null, cached: false, resets: null };
  }
  let usage = reading(100);
  const adapter = { identity: async () => identity, usageSpacingMs: 0, usage: async () => usage,
    portable: false, detectLimit: provider === "claude" ? detectClaudeLimit : detectCodexLimit, detectSignOut: () => null };
  function open(storage: StateStore) {
    const service = new Service({ [provider]: adapter } as never, storage);
    services.push(service);
    service.setPreferences(prefs);
    service.attach(paseo as never);
    return service;
  }
  const service = open(store);
  await service.onTurnEnded(event as never, context);
  vi.setSystemTime(Date.now() + 60_000);
  async function refresh(overrides: Partial<UsageRead> = {}, target = service, targetId = accountId) {
    usage = { ...reading(20), ...overrides };
    await target.refreshUsage(targetId, true);
  }
  return { service, store, agent, entries, send, ref, identity, context, refresh, restart: () => open(new StateStore(path)) };
}

describe("Codex quota resume", () => {
  it("defaults off and never queues old interruptions when enabled later", async () => {
    const prefs = preferences.schema.parse({ autoSwitch: false });
    expect(prefs.autoResumeOnQuotaReset).toBe(false);
    const { service, store } = await setup(failure, prefs);
    service.setPreferences(enabled);
    expect((await store.read()).quotaResumes).toEqual({});
  });

  it("persists the original turn and sends once after restart with both switch settings off", async () => {
    const { service, store, restart, refresh, send, ref, context } = await setup();
    expect((await store.read()).quotaResumes[id]).toMatchObject({ accountId, turnId, pending: true, fullWindows: ["primary"] });
    await service.stop();
    const next = restart();
    await refresh({ cached: true }, next);
    await refresh({ error: "offline" }, next);
    await refresh({ windows: [] }, next);
    await refresh({ fetchedAt: new Date(0).toISOString() }, next);
    await refresh({ windows: [{ id: "secondary", label: "week", usedPercent: 1, resetsAt: null }] }, next);
    expect(send).not.toHaveBeenCalled();
    await Promise.all([refresh({}, next), refresh({}, next)]);
    await next.onTurnEnded(failure as never, context);
    await refresh({}, next);
    expect(ref).toHaveBeenCalledWith(id);
    expect(send).toHaveBeenCalledExactlyOnceWith("继续", { activeTurnBehavior: "steer" });
  });

  it("never retries an ambiguous send failure", async () => {
    const { send, refresh, restart } = await setup();
    send.mockRejectedValueOnce(new Error("lost acknowledgement"));
    await refresh();
    await refresh({}, restart());
    expect(send).toHaveBeenCalledTimes(1);
  });

  const laterItems = [
    { type: "user_message", text: "stopped" },
    { type: "assistant_message", text: "stopped" },
    { type: "notification", level: "info", message: "stopped" },
  ] as const satisfies PluginLifecycleEvents["agent.turn_ended"]["timeline"];
  it.each(laterItems)("rejects a later $type even on the same turn", async item => {
    const { entries, refresh, send, store } = await setup();
    entries.push({ turnId, item });
    await refresh();
    expect(send).not.toHaveBeenCalled();
    expect((await store.read()).quotaResumes[id]).toMatchObject({ pending: false, attempted: false });
  });

  it("ignores a completed turn quoting an earlier limit", async () => {
    const { store } = await setup({ ...failure, outcome: { kind: "completed" } });
    expect((await store.read()).quotaResumes).toEqual({});
  });

  it.each(["HTTP 429", "Your workspace is out of credits.", "stream disconnected"])("rejects %s", async error => {
    const { store } = await setup({ ...failure, timeline: [], outcome: { kind: "failed", error: { message: error } } });
    expect((await store.read()).quotaResumes).toEqual({});
  });

  it.each(["new message", "different turn", "completed", "canceled", "permission", "running", "archive", "account", "login", "off", "start"])(
    "cancels on %s", async reason => {
      const { service, store, entries, agent, identity, refresh, context, send } = await setup();
      switch (reason) {
        case "new message": agent.lastUserMessageAt = new Date().toISOString(); break;
        case "different turn": entries[0]!.turnId = "other"; break;
        case "completed":
        case "canceled": await service.onTurnEnded({ ...failure, outcome: { kind: reason } } as never, context); break;
        case "permission": Object.assign(agent, { pendingPermissions: [{}] }); break;
        case "running": agent.status = "running"; break;
        case "archive": await service.onAgentArchived(id); break;
        case "account":
          await store.update(state => { state.sessions[id]!.accountId = "other"; });
          await store.update(state => { state.sessions[id]!.accountId = accountId; });
          break;
        case "login": identity.identity = "other"; break;
        case "off": service.setPreferences({ ...enabled, autoResumeOnQuotaReset: false }); service.setPreferences(enabled); break;
        case "start": await service.onTurnStarted(agent, context); break;
      }
      await refresh();
      expect(send).not.toHaveBeenCalled();
      expect((await store.read()).quotaResumes[id]?.pending).toBeFalsy();
    },
  );
});

describe("Claude quota resume", () => {
  const item = { type: "assistant_message", text: "You've hit your session limit · resets 3pm (UTC)" };
  const event = { agent: { id, provider: "claude" }, turnId, timeline: [item], outcome: { kind: "completed" } };

  it("resumes synthetic limit replies only on fresh recovery, then blocks a second limit turn", async () => {
    const { service, store, send, refresh, agent, context } = await setup(event, enabled, "claude", item);
    Object.assign(agent, { attentionReason: "finished", status: "idle" });
    expect((await store.read()).quotaResumes[id]).toMatchObject({ family: "claude", fullWindows: ["primary"] });
    await refresh({ cached: true });
    await refresh({ retryAt: Date.now() });
    expect(send).not.toHaveBeenCalled();
    await refresh();
    expect(send).toHaveBeenCalledTimes(1);
    await service.onTurnStarted(agent, context);
    await service.onTurnEnded({ ...event, turnId: "retry" } as never, context);
    expect((await store.read()).quotaResumes[id]?.pending).toBe(false);
  });

  it("rejects a changed login for failed turns", async () => {
    const message = "You've hit your weekly limit.";
    const error = { type: "error", message };
    const { identity, refresh, send, store } = await setup({
      ...event, timeline: [error], outcome: { kind: "failed", error },
    }, enabled, "claude", error);
    expect((await store.read()).quotaResumes[id]?.pending).toBe(true);
    identity.identity = "different";
    await refresh();
    expect(send).not.toHaveBeenCalled();
  });
});

it("isolates usage by account even within Claude", async () => {
  const item = { type: "assistant_message", text: "You've hit your weekly limit." };
  const event = { ...failure, agent: { id, provider: "claude" }, timeline: [item], outcome: { kind: "completed" } };
  const { service, store, refresh, send } = await setup(event, enabled, "claude", item);
  await store.update(state => {
    state.accounts.push({ ...state.accounts[0]!, id: "other", identity: "other" });
  });
  await refresh({}, service, "other");
  expect(send).not.toHaveBeenCalled();
  expect((await store.read()).quotaResumes[id]?.pending).toBe(true);
  await refresh();
  expect(send).toHaveBeenCalledTimes(1);
});

it("does not resume when a different quota notice replaces the original", async () => {
  const { entries, send, refresh } = await setup();
  entries[0]!.item.message = message + " Try again at 3:45 PM.";
  await refresh();
  expect(send).not.toHaveBeenCalled();
});
