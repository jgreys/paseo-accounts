import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AntigravityResumes } from "./antigravity-resume";
import { run } from "./process";

vi.mock("./process", () => ({ run: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("GOOGLE_API_KEY", undefined);
  vi.stubEnv("GEMINI_API_KEY", undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

async function setup(message = "agent executor error: model quota exhausted", reset?: string) {
  const id = "agent";
  const provider = "antigravity";
  const turnId = "turn";
  const agent = { id, provider, pendingPermissions: [], status: "error", persistence: { provider, sessionId: "s" } };
  const send = vi.fn(async () => {});
  const entries = [{ turnId, item: { type: "assistant_message", text: "⚠ " + message } }];
  const paseo = {
    config: { get: async () => ({ config: {} }) },
    agents: { ref: () => ({ refresh: async () => ({ agent }), send, timeline: { refetch: async () => ({ entries }) } }) },
  } as never;
  const event = { agent, turnId, outcome: { kind: "failed", error: { message } } };
  const cli = { identity: "first", fraction: 0, offline: false, reads: 0, key: "5h" };
  const reset_time = reset ?? new Date(Date.now() + 60_000).toISOString();
  vi.mocked(run).mockImplementation(async (_, args) => {
    const reading = args[0] === "usage";
    if (reading) cli.reads++;
    const buckets = [{ id: cli.key, remaining_fraction: cli.fraction, reset_time }, { id: "unused", disabled: true }];
    const stdout = reading ? JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [{ buckets }] } } })
      : "Signed in as " + cli.identity + "@example.invalid (Google OAuth).";
    return { stdout, stderr: "", timedOut: false, code: reading && cli.offline ? 1 : 0 };
  });
  const resumes = new AntigravityResumes();
  resumes.open({ agentId: id, provider, env: {} } as never, paseo);
  const end = (turnId: string) => resumes.ended({ ...event, turnId } as never, paseo);
  await end(turnId);
  const check = async (ms = 0) => {
    vi.advanceTimersByTime(ms);
    await resumes.check(paseo, "continue");
  };
  return { cli, send, resumes, id, agent, entries, check, end };
}

it("waits through buffer, transient failure, stale quota and missing window, then sends once", async () => {
  const { cli, send, check, end } = await setup();
  await end("turn");
  await check(119999);
  expect(cli.reads).toBe(1);
  cli.offline = true;
  await check(1);
  cli.offline = false;
  await check(119999);
  expect(cli.reads).toBe(2);
  await check(1);
  cli.fraction = 0.5;
  cli.key = "other";
  await check(240000);
  expect(send).not.toHaveBeenCalled();
  cli.key = "5h";
  await Promise.all([check(480000), check()]);
  await end("retry");
  await check(3600000);
  expect(cli.reads).toBe(5);
  expect(send).toHaveBeenCalledExactlyOnceWith("continue", { activeTurnBehavior: "steer" });
});

it.each(["login", "session", "message", "close", "cancel", "disable", "busy"])("rejects %s", async reason => {
  const { cli, send, resumes, id, agent, entries, check } = await setup();
  cli.fraction = 1;
  if (reason === "login") cli.identity = "other";
  if (reason === "session") agent.persistence.sessionId = "other";
  if (reason === "message") entries[0]!.item.type = "user_message";
  if (reason === "close") resumes.close(id);
  if (reason === "cancel") resumes.cancel(id);
  if (reason === "disable") resumes.clear();
  if (reason === "busy") agent.status = "running";
  await check(120000);
  cli.identity = "first";
  await check(3600000);
  expect(send).not.toHaveBeenCalled();
});

it("never replays an ambiguous send", async () => {
  const { cli, send, check } = await setup();
  cli.fraction = 1;
  send.mockRejectedValueOnce(new Error("unknown"));
  await check(120000);
  await check(3600000);
  expect(send).toHaveBeenCalledTimes(1);
});

it("ignores an ordinary 429", async () => {
  const { cli } = await setup("agent executor error: HTTP 429");
  expect(cli.reads).toBe(0);
});

it.each(["", "invalid", "2099-01-01T10:00:00", "1970-01-01T00:00:00Z"])("requires a trusted future reset (%s)", async reset => {
  const { cli, check, send } = await setup(undefined, reset);
  cli.fraction = 1;
  await check(3600000);
  expect(cli.reads).toBe(1);
  expect(send).not.toHaveBeenCalled();
});
