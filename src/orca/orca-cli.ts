import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "../log.ts";

export class OrcaCliError extends Error {
  readonly code: string | undefined;
  constructor(message: string, code?: string) {
    super(message);
    this.name = "OrcaCliError";
    this.code = code;
  }
}

/** Where Orca keeps its `orca` CLI inside the app: the macOS bundle, or on Windows
 *  `<install dir>\resources\bin\orca.exe` for a per-user or a per-machine install. */
export function bundledOrcaBins(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform === "win32") {
    const w = path.win32;
    return [env.LOCALAPPDATA && w.join(env.LOCALAPPDATA, "Programs", "Orca"), env.ProgramFiles && w.join(env.ProgramFiles, "Orca")]
      .filter((d): d is string => Boolean(d))
      .map((d) => w.join(d, "resources", "bin", "orca.exe"));
  }
  return [
    "/Applications/Orca.app/Contents/Resources/bin/orca",
    path.join(os.homedir(), "Applications/Orca.app/Contents/Resources/bin/orca"),
  ];
}

/** Finds the `orca` CLI: explicit path, then PATH, then inside the Orca app. */
export function findOrcaBin(
  explicit?: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = fs.existsSync,
): string {
  if (explicit) return explicit;
  const p = platform === "win32" ? path.win32 : path.posix;
  const exe = platform === "win32" ? "orca.exe" : "orca";
  for (const dir of (env.PATH ?? env.Path ?? "").split(p.delimiter)) {
    if (!dir) continue;
    const candidate = p.join(dir, exe);
    if (exists(candidate)) return candidate;
  }
  for (const candidate of bundledOrcaBins(platform, env)) {
    if (exists(candidate)) return candidate;
  }
  throw new OrcaCliError(
    "Cannot find the `orca` CLI. Install Orca (https://orca.dev), or set orca.bin / ORCA_BIN.",
  );
}

type Envelope<T> = { ok: true; result: T } | { ok: false; error?: { code?: string; message?: string } };

export type AgentReadEntry =
  | { kind: "message"; role: string; text: string; shortened?: true }
  | { kind: "tool"; name: string; state?: string; shortened?: true }
  | { kind: "approval" | "question"; text: string; pending: boolean; shortened?: true }
  | { kind: "error"; text: string; shortened?: true };

export type AgentWaitResult =
  | { status: "done"; turn: "own" | "shared"; outcome: "success" | "failure" | "cancellation" }
  | { status: "timed_out"; stage: string; blockedOn?: "question" | "permission" }
  | { status: "unproven" | "fenced"; reason: string }
  | { status: "refused"; reason: string; message?: string };

export type OrcaBot = { id: string; name: string; agent: string; paused: boolean };
export type OrcaBotChat = { id: string; title: string; home: boolean; closed: boolean };

/** A thin wrapper over the `orca` CLI's `--json` commands. Every call is one short-lived process,
 *  so the connector never depends on Orca's internal RPC wire. */
export class OrcaCli {
  readonly bin: string;
  private readonly log = logger("orca");

  constructor(bin: string) {
    this.bin = bin;
  }

  run<T>(args: string[], opts: { timeoutMs?: number } = {}): Promise<T> {
    const argv = [...args, "--json"];
    this.log.debug("exec", { args: argv.filter((a) => a.length < 200) });
    return new Promise((resolve, reject) => {
      execFile(
        this.bin,
        argv,
        {
          timeout: opts.timeoutMs ?? 60_000,
          maxBuffer: 64 * 1024 * 1024,
        },
        (err, stdout, stderr) => {
          // `agent wait` exits 2 on a timeout and 1 on other verdicts but still prints JSON.
          const parsed = parseEnvelope<T>(stdout);
          if (parsed?.ok) {
            resolve(parsed.result);
            return;
          }
          if (parsed && !parsed.ok) {
            reject(new OrcaCliError(parsed.error?.message ?? `orca ${args.join(" ")} failed`, parsed.error?.code));
            return;
          }
          const detail = (stderr || stdout || (err ? err.message : "")).trim().slice(0, 2000);
          reject(new OrcaCliError(`orca ${args.slice(0, 2).join(" ")} failed: ${detail || "no output"}`));
        },
      );
    });
  }

  status() {
    return this.run<{ runtime?: { state?: string; reachable?: boolean; appVersion?: string } }>(["status"]);
  }

  async listBots(): Promise<OrcaBot[]> {
    const r = await this.run<{ bots: OrcaBot[] }>(["bot", "list"]);
    return r.bots ?? [];
  }

  async botChats(bot: string): Promise<OrcaBotChat[]> {
    const r = await this.run<{ chats: OrcaBotChat[] }>(["bot", "chats", "--bot", bot]);
    return r.chats ?? [];
  }

  /** Starts a chat in a workspace and returns its Orca session id. A chat started in a bot's home
   *  folder is one of that bot's chats. */
  async launchChat(opts: { agent: string; worktree: string }): Promise<string> {
    const r = await this.run<{ outcome: { kind: string; sessionId?: string; handle?: string }; receipt?: { detail?: string } }>(
      ["agent", "launch", "--agent", opts.agent, "--worktree", opts.worktree, "--surface", "chat"],
      { timeoutMs: 180_000 },
    );
    if (r.outcome?.kind !== "structured" || !r.outcome.sessionId) {
      throw new OrcaCliError(
        `Orca started a ${r.outcome?.kind ?? "unknown"} session instead of a chat (${r.receipt?.detail ?? "no detail"}). ` +
          `The bot's agent must support Orca chats.`,
      );
    }
    return r.outcome.sessionId;
  }

  /** Hands the chat a message. A busy chat queues it behind the running turn; `now` steers the
   *  running turn instead (on an idle chat it starts a turn either way). */
  async send(sessionId: string, text: string, opts: { now?: boolean } = {}): Promise<string> {
    const r = await this.run<{ status: string; receipt?: { requestId: string }; code?: string; message?: string }>(
      ["agent", "send", `orca_session_id:${sessionId}`, text, ...(opts.now ? ["--now"] : [])],
      { timeoutMs: 120_000 },
    );
    if (r.status !== "accepted" || !r.receipt?.requestId) {
      throw new OrcaCliError(r.message ?? `agent send was ${r.status}`, r.code);
    }
    return r.receipt.requestId;
  }

  wait(requestId: string, timeoutSec: number): Promise<AgentWaitResult> {
    const secs = Math.max(1, Math.min(600, Math.floor(timeoutSec)));
    return this.run<AgentWaitResult>(["agent", "wait", requestId, "--timeout", String(secs)], {
      timeoutMs: (secs + 60) * 1000,
    });
  }

  async read(sessionId: string, limit = 100): Promise<{ entries: AgentReadEntry[]; state?: string }> {
    return this.run(["agent", "read", `orca_session_id:${sessionId}`, "--limit", String(limit)]);
  }
}

function parseEnvelope<T>(stdout: string): Envelope<T> | null {
  const text = stdout.trim();
  if (!text) return null;
  try {
    return JSON.parse(text) as Envelope<T>;
  } catch {
    // Some builds print a notice before the JSON document.
    const start = text.indexOf("\n{");
    if (start >= 0) {
      try {
        return JSON.parse(text.slice(start + 1)) as Envelope<T>;
      } catch {}
    }
    return null;
  }
}
