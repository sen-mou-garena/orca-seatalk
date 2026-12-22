import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/** The connector runs as a per-user launchd agent: started at login, restarted if it exits. */

const BASE_LABEL = "dev.orca-seatalk";
const DEFAULT_HOME = path.join(os.homedir(), ".orca-seatalk");

/** `bin/orca-seatalk` next to this code: one level up from src/ (dev) or dist/ (bundle). The
 *  launcher passes its own path, which wins. */
export function launcherPath(platform: NodeJS.Platform = process.platform): string {
  const fromEnv = process.env.ORCA_SEATALK_LAUNCHER;
  if (fromEnv) return fromEnv;
  const name = platform === "win32" ? "orca-seatalk.cmd" : "orca-seatalk";
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", name);
}

/** One label per data dir, so several connectors (one per SeaTalk app) can each have a service. */
export function serviceLabel(home: string): string {
  if (path.resolve(home) === DEFAULT_HOME) return BASE_LABEL;
  return `${BASE_LABEL}.${crypto.createHash("sha1").update(path.resolve(home)).digest("hex").slice(0, 8)}`;
}

export function plistPath(label: string): string {
  return path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`);
}

export function logPath(home: string): string {
  return path.join(home, "logs", "connector.log");
}

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function renderPlist(opts: { label: string; launcher: string; home: string }): string {
  const env: Record<string, string> = { PATH: "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" };
  if (path.resolve(opts.home) !== DEFAULT_HOME) env.ORCA_SEATALK_HOME = opts.home;
  const envXml = Object.entries(env)
    .map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`)
    .join("\n");
  const log = xml(logPath(opts.home));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(opts.label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(opts.launcher)}</string>
    <string>start</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
</dict>
</plist>
`;
}

function domain(): string {
  return `gui/${process.getuid?.() ?? 501}`;
}

export type ServiceStatus = { installed: boolean; loaded: boolean; running: boolean; pid?: number; lastExit?: string };

export function serviceStatus(label: string): ServiceStatus {
  const installed = fs.existsSync(plistPath(label));
  let out: string;
  try {
    out = execFileSync("launchctl", ["print", `${domain()}/${label}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return { installed, loaded: false, running: false };
  }
  const pid = /^\s*pid = (\d+)/m.exec(out)?.[1];
  const state = /^\s*state = (\S+)/m.exec(out)?.[1];
  const lastExit = /^\s*last exit code = (.+)$/m.exec(out)?.[1]?.trim();
  return { installed, loaded: true, running: state === "running", pid: pid ? Number(pid) : undefined, lastExit };
}

/** Writes the plist and (re)loads it, which starts the connector. */
export async function installService(opts: { home: string; launcher: string }): Promise<{ label: string; plist: string; log: string }> {
  const label = serviceLabel(opts.home);
  const plist = plistPath(label);
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  fs.mkdirSync(path.dirname(logPath(opts.home)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(plist, renderPlist({ label, launcher: opts.launcher, home: opts.home }), { mode: 0o644 });
  // bootout returns before launchd has let go of the job; bootstrapping too soon fails with
  // "Input/output error", so wait for it to unload and retry.
  bootout(label);
  for (let i = 0; i < 40 && serviceStatus(label).loaded; i++) await sleep(250);
  let lastError = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      execFileSync("launchctl", ["bootstrap", domain(), plist], { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] });
      return { label, plist, log: logPath(opts.home) };
    } catch (err) {
      lastError = String((err as { stderr?: string }).stderr ?? err).trim();
      if (serviceStatus(label).loaded) return { label, plist, log: logPath(opts.home) };
      await sleep(1000);
    }
  }
  throw new Error(`launchctl bootstrap ${label} failed: ${lastError}`);
}

export function uninstallService(home: string): boolean {
  const label = serviceLabel(home);
  const plist = plistPath(label);
  const was = fs.existsSync(plist);
  bootout(label);
  fs.rmSync(plist, { force: true });
  return was;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function bootout(label: string): void {
  try {
    execFileSync("launchctl", ["bootout", `${domain()}/${label}`], { stdio: "ignore" });
  } catch {
    // not loaded
  }
}

/** Connector processes (`… start`) other than `except`, such as one started by hand in a terminal. */
export function otherConnectors(except: readonly number[]): Array<{ pid: number; command: string }> {
  let out: string;
  try {
    out = execFileSync("ps", ["-Ao", "pid=,command="], { encoding: "utf8" });
  } catch {
    return [];
  }
  const found: Array<{ pid: number; command: string }> = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const command = m[2]!;
    if (pid === process.pid || except.includes(pid)) continue;
    if (/(orca-seatalk(\.mjs)?|dist\/cli\.js|src\/cli\.ts) start\b/.test(command) && !/\bgrep\b/.test(command)) {
      found.push({ pid, command });
    }
  }
  return found;
}

/** Written by a running connector that re-reads sessions.json on SIGHUP. Older connectors have no
 *  SIGHUP handler (the signal would kill them), so they are never signalled. */
export function connectorMarkerPath(dataDir: string): string {
  return path.join(dataDir, "connector.json");
}

export function writeConnectorMarker(dataDir: string): () => void {
  const file = connectorMarkerPath(dataDir);
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, sighup: ["reload-sessions"] }) + "\n", { mode: 0o600 });
  } catch {}
  return () => {
    try {
      const m = JSON.parse(fs.readFileSync(file, "utf8")) as { pid?: number };
      if (m.pid === process.pid) fs.rmSync(file, { force: true });
    } catch {}
  };
}

function markedPid(dataDir: string): number | null {
  try {
    const m = JSON.parse(fs.readFileSync(connectorMarkerPath(dataDir), "utf8")) as { pid?: unknown; sighup?: unknown };
    return typeof m.pid === "number" && Array.isArray(m.sighup) && m.sighup.includes("reload-sessions") ? m.pid : null;
  } catch {
    return null;
  }
}

/** Tells a running connector to re-read sessions.json: the launchd service, or one started by hand.
 *  Only a connector that wrote the marker (and so handles SIGHUP) is signalled. Returns how it went. */
export function signalSessionsReload(home: string, dataDir: string): string {
  const pid = markedPid(dataDir);
  if (pid === null) return "no running connector that reloads on SIGHUP";
  // Windows has no SIGHUP; the connector notices the changed file before its next message anyway.
  if (process.platform === "win32") return `connector pid ${pid} re-reads sessions.json before its next message`;
  if (process.platform === "darwin") {
    const label = serviceLabel(home);
    const st = serviceStatus(label);
    if (st.running && st.pid === pid) {
      try {
        execFileSync("launchctl", ["kill", "SIGHUP", `${domain()}/${label}`], { stdio: "ignore" });
        return `signalled launchd ${label} (pid ${pid}) to reload`;
      } catch {
        // fall through to a direct signal
      }
    }
  }
  if (!otherConnectors([process.pid]).some((c) => c.pid === pid)) return "no running connector that reloads on SIGHUP";
  try {
    process.kill(pid, "SIGHUP");
    return `signalled connector pid ${pid} to reload`;
  } catch (err) {
    return `could not signal connector pid ${pid}: ${String(err)}`;
  }
}
