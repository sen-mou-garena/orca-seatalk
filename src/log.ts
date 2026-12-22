import * as fs from "node:fs";
import * as path from "node:path";

// Logs go to stderr: in `mcp` mode stdout carries the MCP protocol. On Windows, where no service
// manager captures stderr, `start` also appends them to a file (see logToFile).
type Level = "debug" | "info" | "warn" | "error";

const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function threshold(): number {
  const env = (process.env.ORCA_SEATALK_LOG_LEVEL ?? "info").toLowerCase() as Level;
  return ORDER[env] ?? ORDER.info;
}

function write(level: Level, scope: string, msg: string, fields?: Record<string, unknown>): void {
  if (ORDER[level] < threshold()) return;
  const line = {
    t: new Date().toISOString(),
    level,
    scope,
    msg,
    ...fields,
  };
  const text = `${JSON.stringify(line)}\n`;
  process.stderr.write(text);
  if (sink) {
    try {
      if (sink.size > sink.maxBytes) rotate(sink);
      sink.size += fs.writeSync(sink.fd, text);
    } catch {}
  }
}

let sink: { file: string; fd: number; size: number; maxBytes: number } | null = null;

function rotate(s: { file: string; fd: number; size: number }): void {
  fs.closeSync(s.fd);
  fs.renameSync(s.file, `${s.file}.1`);
  s.fd = fs.openSync(s.file, "a", 0o600);
  s.size = 0;
}

/** Also appends every log line to `file`. Once the file passes `maxBytes` it is moved to `<file>.1`
 *  (replacing the previous one), so the logs stay under about twice that size. */
export function logToFile(file: string, maxBytes = 10 * 1024 * 1024): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(file, "a", 0o600);
  sink = { file, fd, size: fs.fstatSync(fd).size, maxBytes };
}

/** Logs a crash (an uncaught exception or rejection) before exiting, for when nothing else
 *  records the process's stderr. */
export function logCrashes(): void {
  const crash = (kind: string) => (err: unknown) => {
    write("error", "main", `crashed: ${kind}`, { err: err instanceof Error ? (err.stack ?? err.message) : String(err) });
    process.exit(1);
  };
  process.on("uncaughtException", crash("uncaught exception"));
  process.on("unhandledRejection", crash("unhandled rejection"));
}

export type Logger = {
  debug: (msg: string, fields?: Record<string, unknown>) => void;
  info: (msg: string, fields?: Record<string, unknown>) => void;
  warn: (msg: string, fields?: Record<string, unknown>) => void;
  error: (msg: string, fields?: Record<string, unknown>) => void;
};

export function logger(scope: string): Logger {
  return {
    debug: (msg, fields) => write("debug", scope, msg, fields),
    info: (msg, fields) => write("info", scope, msg, fields),
    warn: (msg, fields) => write("warn", scope, msg, fields),
    error: (msg, fields) => write("error", scope, msg, fields),
  };
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
