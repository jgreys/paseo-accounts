import type { PluginHookContext, PluginLifecycleEvents, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { z } from "zod";
import { run } from "./process";
import { interruptedAgent } from "./quota-resume";

type Paseo = PluginHookContext["paseo"];
type End = PluginLifecycleEvents["agent.turn_ended"];
const usage = z.object({
  status: z.literal("SUCCESS"),
  command: z.object({
    name: z.literal("usage"),
    data: z.object({
      groups: z.array(z.object({
        buckets: z.array(z.object({
          id: z.string().min(1),
          remaining_fraction: z.number().min(0).max(1).nullish(),
          reset_time: z.string().nullish(),
          disabled: z.boolean().optional(),
        })).nonempty(),
      })).nonempty(),
    }),
  }),
});

// Only the built-in, unmodified launch can be compared with the daemon's own agy.
async function login(paseo: Paseo) {
  const { config } = await paseo.config.get();
  const profile = config.providers?.["antigravity"];
  if (profile && Object.keys(profile).length) return null;
  const result = await run("agy", ["login", "--status"], { timeoutMs: 5000 });
  if (result.code === 1 && !result.timedOut) return null; // agy login --status reports signed out.
  if (result.timedOut || result.code !== 0) throw new Error("Login check unavailable");
  return /^Signed in as (\S+@\S+) \(Google OAuth\)\.$/.exec((result.stdout + result.stderr).trim())?.[1] ?? null;
}

async function buckets() {
  const result = await run("agy", ["usage", "--json"], { timeoutMs: 18_000 });
  if (result.code !== 0 || result.timedOut) return null;
  return parseBuckets(result.stdout);
}

export function parseBuckets(stdout: string) {
  const parsed = usage.safeParse(JSON.parse(stdout));
  if (!parsed.success) return null;
  const active = parsed.data.command.data.groups.flatMap(group => group.buckets).filter(bucket => !bucket.disabled);
  if (!active.length || active.some(bucket => bucket.remaining_fraction == null) ||
      new Set(active.map(bucket => bucket.id)).size !== active.length) return null;
  return active;
}

interface Job {
  turnId: string;
  provider: string;
  interruptedAt: number;
  message: string;
  session?: string;
  due?: number;
  backoff?: number;
  full?: string[];
}
interface Launch {
  identity: Promise<string | null>;
  job?: Job;
  lastTurn?: string;
  attempted?: boolean;
}

async function session(paseo: Paseo, id: string, job: Job) {
  const agent = await interruptedAgent(paseo, id, job, item => {
    if (item.type === "error" || (item.type === "notification" && item.level === "error")) return item.message === job.message;
    if (item.type !== "assistant_message") return false;
    const tail = item.text.trim().split("\n").at(-1)?.replace(/^(?:\[System Error\]|⚠️?)\s*/, "");
    return tail === job.message;
  });
  const handle = agent?.persistence;
  if (!agent || !handle?.sessionId || handle.provider !== job.provider) return null;
  return JSON.stringify([handle.sessionId, handle.nativeHandle, agent.runtimeInfo?.sessionId, agent.model]);
}

// No account registration or routing. A close, reopen or daemon restart loses the launch proof.
export class AntigravityResumes {
  private readonly launches = new Map<string, Launch>();

  open(request: PluginSessionOpenRequest, paseo: Paseo) {
    this.close(request.agentId);
    if (request.provider !== "antigravity") return;
    for (const key of ["HOME", "PATH", "ANTIGRAVITY_HOME", "XDG_CONFIG_HOME", "GEMINI_API_KEY", "GOOGLE_API_KEY"]) {
      if (request.env[key] !== undefined && request.env[key] !== process.env[key]) return;
    }
    if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) return;
    this.launches.set(request.agentId, { identity: login(paseo).catch(() => null) });
  }

  close(id: string) { this.launches.delete(id); }
  clear() { this.launches.clear(); }
  cancel(id: string) {
    const launch = this.launches.get(id);
    if (launch) delete launch.job;
  }

  async ended(event: End, paseo: Paseo) {
    const { id, provider } = event.agent;
    const launch = this.launches.get(id);
    if (!launch || launch.lastTurn === event.turnId) return;
    delete launch.job;
    if (!event.turnId || event.outcome.kind !== "failed") {
      if (event.outcome.kind !== "failed") launch.attempted = false;
      return;
    }
    launch.lastTurn = event.turnId;
    const message = event.outcome.error.message;
    if (launch.attempted || !/^(?:agent executor error|failed to construct executor): /i.test(message) ||
        !/\b(?:quota[_ ]exceeded|quota (?:has been |is )?(?:exhausted|exceeded)|(?:exceeded|exhausted) (?:your |the )?(?:model |usage |current )?quota|model quota limit reached)\b/i.test(message)) return;
    const job: Job = { turnId: event.turnId, provider, message, interruptedAt: Date.now() };
    launch.job = job;
    const identity = await launch.identity;
    if (!identity || identity !== await login(paseo) || launch.job !== job) return;
    const key = await session(paseo, id, job);
    if (!key) return;
    const full = (await buckets())?.filter(bucket => bucket.remaining_fraction === 0);
    if (!full?.length || launch.job !== job || identity !== await login(paseo)) return;
    const times = full.map(bucket => {
      const value = bucket.reset_time;
      return value && /^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
    });
    if (!times.every(time => time > Date.now())) return;
    job.session = key;
    job.full = full.map(bucket => bucket.id);
    job.due = Math.max(...times) + 60_000;
  }

  async check(paseo: Paseo, prompt: string) {
    for (const [id, launch] of this.launches) {
      const job = launch.job;
      if (!job?.due || Date.now() < job.due) continue;
      delete job.due; // Reserve this check across overlapping upkeep ticks.
      const current = () => this.launches.get(id) === launch && launch.job === job;
      try {
        const identity = await login(paseo);
        if (!identity || identity !== await launch.identity || await session(paseo, id, job) !== job.session) {
          if (current()) delete launch.job;
          continue;
        }
        if (!current()) continue;
        const live = await buckets();
        if (!live || live.some(bucket => !bucket.remaining_fraction) ||
            !job.full?.every(key => live.some(bucket => bucket.id === key))) continue;
        const verified = await login(paseo);
        if (verified !== identity || await session(paseo, id, job) !== job.session) {
          if (current()) delete launch.job;
          continue;
        }
        if (!current()) continue;
        launch.attempted = true;
        delete launch.job;
        await paseo.agents.ref(id).send(prompt, { activeTurnBehavior: "steer" });
      } catch {
        // Never log CLI output or replay a send whose acknowledgement was lost.
      } finally {
        if (current()) {
          job.backoff = Math.min((job.backoff ?? 60_000) * 2, 30 * 60_000);
          job.due = Date.now() + job.backoff;
        }
      }
    }
  }
}
