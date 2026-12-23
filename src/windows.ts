import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { connectorMarkerPath } from "./service.ts";

/** Windows has no launchd: the connector starts at sign-in from a per-user Run entry (no
 *  administrator rights; listed in Settings > Apps > Startup, where the user can turn it off), and
 *  setup stops and starts it by the pid in the marker the running connector writes. */

export const RUN_KEY = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

/** A PowerShell single-quoted string literal. */
export function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** Runs a PowerShell script passed as -EncodedCommand (base64 UTF-16LE), so no quoting of paths or
 *  values can go wrong, and reads its output as UTF-8 (user names may be non-ASCII). */
function powershell(script: string): string {
  const full = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n$ErrorActionPreference = 'Stop'\n${script}`;
  return execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(full, "utf16le").toString("base64")],
    { encoding: "utf8", windowsHide: true, timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

/** The Run entry's command: conhost --headless starts the launcher without showing a console
 *  window at every sign-in. */
export function autostartCommand(launcher: string, systemRoot = process.env.SystemRoot ?? "C:\\Windows"): string {
  return `"${path.win32.join(systemRoot, "System32", "conhost.exe")}" --headless "${path.win32.join(systemRoot, "System32", "cmd.exe")}" /d /s /c ""${launcher}" start --login"`;
}

export function optOutPath(home: string): string {
  return path.join(home, "windows-autostart.disabled");
}

export function startupChoice(explicit: boolean | undefined, current: string | null, declined: boolean): boolean | undefined {
  return explicit ?? (current !== null ? true : declined ? false : undefined);
}

export function parseStartupAnswer(answer: string): boolean | undefined {
  const value = answer.trim().toLowerCase();
  if (["", "y", "yes", "是"].includes(value)) return true;
  if (["n", "no", "否"].includes(value)) return false;
  return undefined;
}

export function removeAutostart(name: string): void {
  powershell(`Remove-ItemProperty -Path ${psQuote(RUN_KEY)} -Name ${psQuote(name)}`);
}

export function readAutostart(name: string): string | null {
  const out = powershell(
    `$p = Get-ItemProperty -Path ${psQuote(RUN_KEY)} -ErrorAction SilentlyContinue\n` +
      `if ($p -and $p.PSObject.Properties[${psQuote(name)}]) { $p.PSObject.Properties[${psQuote(name)}].Value }`,
  );
  return out || null;
}

export function writeAutostart(name: string, command: string): void {
  powershell(
    `New-ItemProperty -Path ${psQuote(RUN_KEY)} -Name ${psQuote(name)} -Value ${psQuote(command)} -PropertyType String -Force | Out-Null`,
  );
}

/** True for the command line of a connector: `<Orca.exe|node> <…>orca-seatalk.mjs start`, or a dev
 *  run of src/cli.ts. */
export function isConnectorCommandLine(commandLine: string): boolean {
  return /(orca-seatalk\.mjs|[\\/]src[\\/]cli\.ts)"?\s+start(\s|$)/i.test(commandLine);
}

function commandLineOf(pid: number): string | null {
  try {
    return powershell(`$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"\nif ($p) { $p.CommandLine }`) || null;
  } catch {
    return null;
  }
}

/** The pid of the running connector, from its marker, once its command line confirms the pid was
 *  not reused by another process (Orca's own window is also Orca.exe). */
export function runningConnector(dataDir: string): number | null {
  let pid: unknown;
  try {
    pid = (JSON.parse(fs.readFileSync(connectorMarkerPath(dataDir), "utf8")) as { pid?: unknown }).pid;
  } catch {
    return null;
  }
  if (typeof pid !== "number" || !isAlive(pid)) return null;
  const commandLine = commandLineOf(pid);
  return commandLine && isConnectorCommandLine(commandLine) ? pid : null;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Ends the connector at once (Windows has no graceful signal for a windowless process): a turn in
 *  progress is not answered, and SeaTalk ends its open stream by itself. */
export async function stopConnector(pid: number, dataDir: string): Promise<boolean> {
  try {
    execFileSync("taskkill", ["/PID", String(pid), "/F"], { windowsHide: true, stdio: "ignore" });
  } catch {}
  for (let i = 0; i < 40 && isAlive(pid); i++) await sleep(250);
  if (isAlive(pid)) return false;
  try {
    const m = JSON.parse(fs.readFileSync(connectorMarkerPath(dataDir), "utf8")) as { pid?: number };
    if (m.pid === pid) fs.rmSync(connectorMarkerPath(dataDir), { force: true });
  } catch {}
  return true;
}

/** Starts `start` in the background with this process's runtime (Orca.exe run as Node), detached
 *  and windowless, the same way the Run entry does at sign-in. Returns its pid. */
export function startConnector(launcher: string): number {
  const child = spawn(process.execPath, [process.argv[1]!, "start"], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ORCA_SEATALK_LAUNCHER: launcher },
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  if (child.pid === undefined) throw new Error("the connector process did not start");
  return child.pid;
}
