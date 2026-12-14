import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** Sent after a switch or a reset, so it must read right for both. */
export const DEFAULT_CONTINUE_PROMPT =
  "You were interrupted by a usage limit; that has been sorted out. Continue exactly where you left off.";

export const preferences = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: z.object({
    /** Move an agent to another account of the same provider when its account hits a usage limit. */
    autoSwitch: z.boolean().default(true),
    /** After an automatic switch, send a follow-up so the interrupted turn keeps going. */
    autoContinue: z.boolean().default(true),
    continuePrompt: z.string().trim().min(1).max(500).default(DEFAULT_CONTINUE_PROMPT),
    /**
     * When the default account changes, open agents that follow it move to the new one. Off, each
     * stays pinned to the account it runs on (so it stays there when it next opens too), unless that
     * account can't be used right now, and the new default is for new agents and ones that aren't
     * open at the time. Codex threads never move either way.
     */
    moveAgentsOnDefaultChange: z.boolean().default(true),
    /** New agents start on the account with the most headroom instead of the default. */
    balanceNewAgents: z.boolean().default(false),
    /** When every account of a provider is at its limit, spend a banked reset instead of stopping. */
    autoRedeem: z.boolean().default(false),
    /**
     * When every account of a provider is at its limit, carry the chat on in a new agent on the
     * other provider (Claude ↔ ChatGPT), in a mode no more permissive than the original's.
     */
    forkOtherProvider: z.boolean().default(false),
    /**
     * A Claude account with paid extra usage keeps answering past its plan's limits. Off, it counts as
     * full like any other; on, it stays usable after the other accounts, until its budget runs out.
     */
    spendExtraUsage: z.boolean().default(false),
    /**
     * Added Claude accounts share the CLI login's conversation history. Off, each account keeps its
     * own, and a Claude conversation stays on the account it started on, like a ChatGPT one.
     */
    shareClaudeHistory: z.boolean().default(true),
    /** Show the account pill in the composer of Claude and Codex agents. */
    showComposerPill: z.boolean().default(true),
    /**
     * Move an agent off its account once that account is this full (percent used), at the end of a
     * turn, before it hits the limit mid-task. 100 turns early switching off.
     */
    switchAt: z.number().int().min(50).max(100).default(92),
    /** Prefer accounts whose weekly (or monthly) allowance resets soonest, so none of it goes unused. */
    pacing: z.boolean().default(true),
    /** Where alerts go: an ntfy topic URL or any webhook that takes a POSTed text body. Empty: no alerts. */
    alertUrl: z.string().trim().max(500).default(""),
  }),
});

export type Preferences = z.output<typeof preferences.schema>;
