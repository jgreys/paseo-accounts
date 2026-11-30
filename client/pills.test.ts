import { describe, expect, it, vi } from "vitest";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { StateView } from "../shared/model";
import type { AccountsStore } from "./store";
vi.mock("./fork-confirm", () => ({ forkPopover: vi.fn() }));
vi.mock("./reset-confirm", () => ({ resetPopover: vi.fn() }));
import { buttonFor } from "./pills";

function setup(status = "error", pendingAccountId: string | null = "primary") {
  const rpc = vi.fn().mockResolvedValue({ reopened: ["agent"], deferred: [], failed: [], continuedIn: null });
  const state = {
    showComposerPill: true, providers: { claude: "claude" },
    accounts: [
      { id: "primary", family: "claude", label: "primary", status: "limited", usage: null },
      { id: "secondary", family: "claude", label: "secondary", status: "ready", usage: null },
    ],
    agents: [{ agentId: "agent", accountId: "secondary", pendingAccountId, movable: true, status }],
  } as unknown as StateView;
  const button = buttonFor({} as PluginClientContext, { rpc } as unknown as AccountsStore, state, { id: "agent", workspaceId: "workspace", provider: "claude" });
  if (!button || button.behavior.kind !== "menu") throw new Error("missing menu");
  const destination = button.behavior.items.find((item) => item.id === "account-1");
  if (!destination || destination.kind !== "item" || destination.behavior.kind !== "action") throw new Error("missing action");
  return { button, destination, action: destination.behavior.onPress, rpc };
}

describe("account pill", () => {
  it.each(["error", "idle"])("shows the actual %s session and enables retrying the destination", (status) => {
    const { button, destination } = setup(status);
    expect(button.label).toBe("primary → secondary (switch pending)");
    expect(destination.disabled).toBe(false);
    expect(destination.icon).toBe("Circle");
  });
  it.each(["running", "initializing"])("describes a deferred switch while %s", (status) => {
    expect(setup(status).button.label).toBe("primary → secondary (after this turn)");
  });
  it("checks and disables the destination only after the session has switched", () => {
    const { button, destination } = setup("idle", null);
    expect(button.label).toBe("secondary");
    expect(destination.disabled).toBe(true);
    expect(destination.icon).toBe("CircleCheck");
  });
  it("reports reload failure through the action and allows a retry", async () => {
    const { action, rpc } = setup();
    rpc.mockResolvedValueOnce({ reopened: [], deferred: [], failed: [{ agentId: "agent", error: "Reload failed" }], continuedIn: null });
    await expect(action()).rejects.toThrow("The switch could not be confirmed");
    await expect(action()).resolves.toBeUndefined();
    expect(rpc).toHaveBeenLastCalledWith(expect.anything(), { agentId: "agent", accountId: "secondary" });
  });
});
