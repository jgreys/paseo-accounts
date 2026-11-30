import type {
  PluginButton,
  PluginButtonMenuEntry,
  PluginButtonRegistration,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import { formatPercent, peakUsage, shortLabel } from "../shared/format";
import { FAMILY_LABEL, fallbackFamilies, familyLabel, type AccountView, type Family, type StateView } from "../shared/model";
import { setAgentAccount } from "../shared/rpc";
import { forkPopover } from "./fork-confirm";
import { resetPopover } from "./reset-confirm";
import type { AccountsStore } from "./store";

/** The most agents Paseo returns per page. */
const PAGE_SIZE = 200;
const MAX_PAGES = 10;

interface TrackedAgent {
  id: string;
  workspaceId: string;
  provider: string;
}

/**
 * One composer pill per Claude/Codex agent showing the account it runs on. Tapping it opens a menu
 * of that provider's accounts. Pills only appear once a provider has more than one account, so a
 * single-account setup looks exactly like stock Paseo.
 */
export function contributePills(client: PluginClientContext, store: AccountsStore): () => void {
  const agents = new Map<string, TrackedAgent>();
  const pills = new Map<string, { registration: PluginButtonRegistration; key: string }>();
  const lifetime = new AbortController();
  let stopped = false;

  function sync(): void {
    if (stopped) return;
    const state = store.current.state;
    for (const [agentId, pill] of pills) {
      if (!agents.has(agentId)) {
        pill.registration.remove();
        pills.delete(agentId);
      }
    }
    for (const agent of agents.values()) {
      const button = state ? buttonFor(client, store, state, agent) : null;
      const existing = pills.get(agent.id);
      if (!button) {
        existing?.registration.remove();
        pills.delete(agent.id);
        continue;
      }
      const key = JSON.stringify([button.label, button.title, button.icon, menuKey(button)]);
      if (existing) {
        if (existing.key !== key) {
          existing.registration.update(button);
          existing.key = key;
        }
        continue;
      }
      try {
        const registration = client.addComposerPill({
          id: "account",
          workspaceId: agent.workspaceId,
          agentId: agent.id,
          button,
        });
        pills.set(agent.id, { registration, key });
      } catch (error) {
        console.warn("[paseo-accounts] could not add account pill", error);
      }
    }
  }

  const unsubscribeStore = store.subscribe(sync);

  const track = (agent: { id: string; workspaceId?: string | null; provider: string }) => {
    if (!agent.workspaceId) return;
    agents.set(agent.id, { id: agent.id, workspaceId: agent.workspaceId, provider: agent.provider });
  };

  // The subscription covers the newest page and every later change. Older agents come from the
  // remaining pages, so an agent that has been idle for a while still gets its pill.
  const newestFirst = () => [{ key: "updated_at" as const, direction: "desc" as const }];
  let snapshots = 0;
  async function loadOlder(cursor: string | null, generation: number): Promise<void> {
    for (let page = 1; cursor && page < MAX_PAGES; page += 1) {
      const result = await client.paseo.agents.list({
        signal: lifetime.signal,
        sort: newestFirst(),
        page: { limit: PAGE_SIZE, cursor },
      });
      if (stopped || generation !== snapshots) return;
      for (const { agent } of result.entries) track(agent);
      sync();
      cursor = result.pageInfo.hasMore ? (result.pageInfo.nextCursor ?? null) : null;
    }
  }

  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal, sort: newestFirst(), page: { limit: PAGE_SIZE } })
    .then(({ subscription }) => {
      subscription.subscribe({
        snapshot: ({ entries, pageInfo }) => {
          const generation = ++snapshots;
          agents.clear();
          for (const { agent } of entries) track(agent);
          sync();
          const next = pageInfo.hasMore ? (pageInfo.nextCursor ?? null) : null;
          void loadOlder(next, generation).catch((error: unknown) => {
            if (!stopped) console.warn("[paseo-accounts] could not list older agents", error);
          });
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "remove") agents.delete(update.agentId);
          else {
            const known = agents.has(update.agent.id);
            track(update.agent);
            // A new agent may have been routed by the daemon a moment ago; fetch its account.
            if (!known) void store.refresh();
          }
          sync();
        },
      });
      return undefined;
    })
    .catch((error: unknown) => {
      if (!stopped) console.error("[paseo-accounts] agent observation failed", error);
    });

  return () => {
    stopped = true;
    lifetime.abort();
    unsubscribeStore();
    for (const pill of pills.values()) pill.registration.remove();
    pills.clear();
  };
}

export function buttonFor(
  client: PluginClientContext,
  store: AccountsStore,
  state: StateView,
  agent: TrackedAgent,
): PluginButton | null {
  if (!state.showComposerPill) return null;
  const family = state.providers[agent.provider];
  if (!family) return null;
  const accounts = state.accounts.filter((account) => account.family === family);
  const route = state.agents.find((entry) => entry.agentId === agent.id);
  const target =
    accounts.find((account) => account.id === route?.accountId) ??
    accounts.find((account) => account.isDefault) ??
    accounts[0];
  if (!target) return null;
  const current = accounts.find((account) => account.id === route?.pendingAccountId) ?? target;
  // A banked reset is worth offering right where the agent stopped, even with a single account.
  const resets = current.usage?.resets ?? null;
  const offerReset = resets !== null && (current.status === "limited" || resets.usableNow);
  // With every account of this provider out, the work can carry on with another provider: the
  // plugin's families with a ready account, then any other provider Paseo has available.
  const forkTargets: Array<{ id: string; label: string }> =
    current.status === "limited" &&
    accounts.every((account) => account.status === "limited" || account.status === "signed_out" || account.status === "disabled")
      ? [
          ...fallbackFamilies(family)
            .filter((candidate) => state.accounts.some((account) => account.family === candidate && account.status === "ready"))
            .map((candidate) => ({ id: candidate as string, label: FAMILY_LABEL[candidate] })),
          ...(state.fallbacks ?? []),
        ]
      : [];
  const offerFork = forkTargets.length > 0;
  if (accounts.length < 2 && !(current.status === "limited" && (offerReset || offerFork))) return null;

  const choose = (accountId: string | null) => async () => {
    const result = await store.rpc(setAgentAccount, { agentId: agent.id, accountId });
    if (result.failed.length > 0) {
      throw new Error(`Account switch failed: ${result.failed.map((failure) => failure.error).join("; ")}. The switch could not be confirmed. Check the account status and retry.`);
    }
  };

  // Codex threads can't change ChatGPT accounts in place; picking one continues in a new agent.
  const movable = route?.movable ?? true;
  const items: PluginButtonMenuEntry[] = accounts.map((account, index) => ({
    kind: "item",
    id: `account-${index}`,
    title: account.id === current.id || movable ? menuTitle(account) : `Continue on ${account.label} (new agent)`,
    icon: account.id === current.id ? "CircleCheck" : movable ? "Circle" : "CopyPlus",
    disabled: account.status === "signed_out" || account.status === "disabled" || account.id === current.id,
    behavior: { kind: "action", onPress: choose(account.id) },
  }));
  // When the agent is stuck on a limit, a way out is the most useful thing in the menu.
  const wayOut: PluginButtonMenuEntry[] = [];
  if (offerReset && resets) {
    const entry: PluginButtonMenuEntry = {
      kind: "item",
      id: "use-reset",
      title: `Use a banked reset on ${current.label} (${resets.available} left)…`,
      icon: "TimerReset",
      behavior: { kind: "popover", Content: resetPopover(store, current, agent.id) },
    };
    if (current.status === "limited") wayOut.push(entry);
    else items.push(entry);
  }
  for (const target of forkTargets) {
    wayOut.push({
      kind: "item",
      id: `fork-${target.id}`,
      title: `Continue on ${target.label} (new agent)…`,
      icon: "GitFork",
      behavior: { kind: "popover", Content: forkPopover(store, agent.id, family, target.id, target.label) },
    });
  }
  if (wayOut.length > 0) items.unshift(...wayOut, { kind: "separator", id: "way-out-divider" });
  items.push({ kind: "separator", id: "manage-divider" });
  if (route?.pinned && movable) {
    const fallback = accounts.find((account) => account.isDefault);
    items.push({
      kind: "item",
      id: "follow-default",
      title: fallback ? `Follow default (${fallback.label})` : "Follow default",
      icon: "Undo2",
      behavior: { kind: "action", onPress: choose(null) },
    });
  }
  items.push({
    kind: "item",
    id: "manage",
    title: "Manage accounts…",
    icon: "Users",
    behavior: {
      kind: "action",
      onPress() {
        client.openSurface("accounts");
      },
    },
  });

  const pending = route?.pendingAccountId
    ? ` → ${shortLabel(target)} (${route.status === "running" || route.status === "initializing" ? "after this turn" : "switch pending"})`
    : "";
  return {
    title: `Account: ${current.label}${current.email && current.email !== current.label ? ` (${current.email})` : ""}${pending}`,
    icon: current.status === "limited" ? "CircleAlert" : "CircleUserRound",
    label: `${shortLabel(current)}${pending}`,
    behavior: { kind: "menu", items },
  };
}

function menuTitle(account: AccountView): string {
  if (account.status === "signed_out") return `${account.label} — signed out`;
  if (account.status === "disabled") return `${account.label} — disabled`;
  if (account.status === "limited") return `${account.label} — limit reached`;
  const peak = account.usage ? peakUsage(account.usage.windows) : null;
  return peak ? `${account.label} — ${formatPercent(peak.usedPercent)} used` : account.label;
}

function menuKey(button: PluginButton): string {
  return button.behavior.kind === "menu"
    ? button.behavior.items
        .map((item) => (item.kind === "item" ? `${item.id}:${item.title}:${String(item.icon)}:${item.disabled}` : item.id))
        .join("|")
    : "";
}
