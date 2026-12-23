import { createInterface } from "node:readline/promises";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { configFile, defaultDataDir, loadConfig } from "./config.ts";
import { deleteLegacySecret, readLegacySecret } from "./keychain.ts";
import { errorText } from "./log.ts";
import { resolveBot } from "./orca/bot-sessions.ts";
import { findOrcaBin, OrcaCli } from "./orca/orca-cli.ts";
import { SeaTalkClient } from "./seatalk/client.ts";
import {
  installService,
  launcherPath,
  logPath,
  otherConnectors,
  serviceLabel,
  serviceStatus,
  uninstallService,
} from "./service.ts";
import { optOutPath, parseStartupAnswer, removeAutostart, startupChoice, autostartCommand, isAlive, readAutostart, runningConnector, startConnector, stopConnector, writeAutostart } from "./windows.ts";

/** What a SeaTalk bot app needs before the connector can use it. */
export const SEATALK_APP_STEPS = [
  "Create (or open) a bot app on the SeaTalk Open Platform, https://open.seatalk.io:",
  "1. Basic Info & Credentials: note the App ID. The App Secret goes in later through `orca-seatalk secret set`, never in chat.",
  "2. Enable the Bot capability and set its status to Online.",
  "3. Event Callback: set the delivery method to WebSocket. (The portal's Re-verify passes once the connector is running.)",
  "4. Permissions: Send Message to Bot User; Set Typing Status in Private Chat and in Group Chat; Get Chat History; Get Group Info; " +
    "Get Joined Group Chat List; Get Thread by Thread ID (private chat and groups); Get Employee Code with Email.",
].join("\n");

export type SetupEvent =
  | { event: "step"; step: string; status: "done" | "skipped"; detail: string }
  | { event: "warn"; step: string; detail: string; fix?: string }
  | { event: "wait"; step: string; who: "human" | "input"; say: string; then: string }
  | { event: "error"; step: string; code: string; reason: string; agent_fix?: string }
  | { event: "result"; ok: boolean; waiting?: string[]; detail: string };

/** Prints one JSON event per line (`--json`, for agents) or a readable line (people). */
export class Reporter {
  private readonly json: boolean;
  readonly waiting: string[] = [];
  constructor(json: boolean) {
    this.json = json;
  }
  emit(e: SetupEvent): void {
    if (e.event === "wait") this.waiting.push(e.step);
    if (this.json) {
      process.stdout.write(`${JSON.stringify(e)}\n`);
      return;
    }
    switch (e.event) {
      case "step":
        console.log(`${e.status === "done" ? "✓" : "–"} ${e.step}: ${e.detail}`);
        break;
      case "warn":
        console.log(`! ${e.step}: ${e.detail}${e.fix ? `\n    fix: ${e.fix}` : ""}`);
        break;
      case "wait":
        console.log(`⏸ ${e.step} needs ${e.who === "human" ? "you" : "an answer"}:\n${indent(e.say)}\n    then: ${e.then}`);
        break;
      case "error":
        console.log(`✗ ${e.step}: ${e.reason}${e.agent_fix ? `\n    fix: ${e.agent_fix}` : ""}`);
        break;
      case "result":
        console.log(`${e.ok ? "✓ done" : e.waiting?.length ? "⏸ waiting" : "✗ failed"}: ${e.detail}`);
        break;
    }
  }
  step(step: string, detail: string): void {
    this.emit({ event: "step", step, status: "done", detail });
  }
  skip(step: string, detail: string): void {
    this.emit({ event: "step", step, status: "skipped", detail });
  }
  warn(step: string, detail: string, fix?: string): void {
    this.emit({ event: "warn", step, detail, fix });
  }
  wait(step: string, who: "human" | "input", say: string, then: string): void {
    this.emit({ event: "wait", step, who, say, then });
  }
  /** Ends the run on an error: exit code 1. */
  fail(step: string, code: string, reason: string, agentFix?: string): number {
    this.emit({ event: "error", step, code, reason, agent_fix: agentFix });
    this.emit({ event: "result", ok: false, detail: `${step} failed` });
    return 1;
  }
}

function indent(s: string): string {
  return s
    .split("\n")
    .map((l) => `    ${l}`)
    .join("\n");
}

type Raw = Record<string, unknown>;

export function readRawConfig(file: string): Raw {
  if (!fs.existsSync(file)) return {};
  return JSON.parse(fs.readFileSync(file, "utf8")) as Raw;
}

export function writeRawConfig(file: string, raw: Raw): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

export function section(raw: Raw, key: string): Raw {
  const v = raw[key];
  const obj = v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : {};
  raw[key] = obj;
  return obj;
}

/** A value from the config template (`YOUR_…`) counts as unset. */
export function real(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() && !v.startsWith("YOUR_") ? v.trim() : undefined;
}

export function runtimeName(): string {
  const orca = process.execPath.includes(".app/Contents/MacOS/") || /[\\/]Orca\.exe$/i.test(process.execPath);
  return orca ? "Orca's built-in runtime" : `node at ${process.execPath}`;
}

/** How setup asks for the App Secret: a dialog on macOS; elsewhere the user types it into a hidden
 *  prompt in their own terminal, since an agent must not handle it. */
function secretRequest(launcher: string, file: string): string {
  const how =
    process.platform === "darwin"
      ? `Run \`${launcher} secret set\`: a macOS dialog asks the user to paste it`
      : `Ask the user to run \`${launcher} secret set\` in their own terminal (in Claude Code: \`! ${launcher} secret set\`), which asks for it in a hidden prompt`;
  const where = process.platform === "win32" ? `saved in ${file}` : `saved in ${file} (mode 600)`;
  return `${how}, and it is ${where}. Never ask for the secret in chat or read it yourself.`;
}

export type SetupOptions = {
  bot?: string;
  appId?: string;
  allow: string[];
  service: boolean;
  replaceRunning: boolean;
  /** Windows: the user agreed to a sign-in startup entry. */
  allowAutostart?: boolean;
  json: boolean;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Installs and configures the connector. Safe to run again at any point: finished steps are kept,
 *  missing ones are done, and what only a person can do is reported as a `wait`. Exit code 0 when
 *  done, 3 when waiting on someone, 1 on an error. */
export async function runSetup(o: SetupOptions): Promise<number> {
  const r = new Reporter(o.json);
  const home = defaultDataDir();
  const file = configFile();
  const launcher = launcherPath();

  // Runtime
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 18)) {
    return r.fail("runtime", "runtime_too_old", `Node ${process.versions.node} is older than 22.18`, "Update Orca (bin/orca-seatalk runs on its built-in runtime), then run setup again.");
  }
  r.step("runtime", `orca-seatalk with Node ${process.versions.node} (${runtimeName()})`);
  if (!fs.existsSync(launcher)) r.warn("runtime", `launcher not found at ${launcher}`, "Run setup through bin/orca-seatalk in the orca-seatalk checkout.");

  // Config so far
  let raw: Raw;
  try {
    raw = readRawConfig(file);
  } catch (err) {
    return r.fail("config", "config_unreadable", `${file}: ${errorText(err)}`, "Fix or move the file, then run setup again.");
  }
  const seatalk = section(raw, "seatalk");
  const orcaCfg = section(raw, "orca");
  const access = section(raw, "access");
  for (const key of ["appId", "appSecret"]) {
    if (seatalk[key] !== undefined && !real(seatalk[key])) delete seatalk[key];
  }
  // Left from older versions, which also had a webhook mode.
  for (const key of ["mode", "webhook", "signingSecret"]) delete seatalk[key];
  delete orcaCfg.turnTimeoutSec; // the connector now waits as long as the turn runs

  // Orca
  let orca: OrcaCli;
  try {
    orca = new OrcaCli(findOrcaBin(real(orcaCfg.bin)));
    const s = await orca.status();
    if (s.runtime && s.runtime.reachable === false) throw new Error("Orca's runtime is not reachable");
    r.step("orca", `${orca.bin} (Orca ${s.runtime?.appVersion ?? "?"})`);
  } catch (err) {
    return r.fail("orca", "orca_unavailable", errorText(err), "Install Orca (https://orca.dev) and start it, or run `orca open`; then run setup again.");
  }

  // Bot
  let botName: string | undefined;
  const bots = await orca.listBots();
  const wanted = o.bot ?? real(orcaCfg.bot) ?? (bots.length === 1 ? bots[0]!.name : undefined);
  const names = bots.map((b) => `"${b.name}"`).join(", ");
  if (wanted) {
    try {
      const bot = await resolveBot(orca, wanted);
      botName = bot.name;
      orcaCfg.bot = bot.id; // the id survives renaming the bot
      r.step("bot", `"${bot.name}" (${bot.agent}${bot.paused ? ", paused" : ""})`);
    } catch (err) {
      r.wait("bot", "input", `${errorText(err)}. Which Orca bot should answer on SeaTalk?`, `Run setup again with --bot "<name>" (one of ${names || "none"}).`);
    }
  } else if (bots.length === 0) {
    r.wait("bot", "human", "There is no Orca bot on this computer yet. Create one in Orca's Bots view.", "Run setup again.");
  } else {
    r.wait("bot", "input", `Which Orca bot should answer on SeaTalk? This computer has ${names}.`, `Run setup again with --bot "<name>".`);
  }

  // SeaTalk app
  const appId = o.appId ?? real(seatalk.appId);
  if (appId) {
    seatalk.appId = appId;
    r.step("seatalk-app", `App ID ${appId}`);
  } else {
    r.wait("seatalk-app", "human", SEATALK_APP_STEPS, "Ask for the App ID only (not the secret), then run setup again with --app-id <id>.");
  }

  // Who may reach the bot
  access.dmPolicy ??= "allowlist";
  access.groupPolicy ??= "disabled";
  const allowFrom = Array.isArray(access.allowFrom) ? (access.allowFrom as string[]) : [];
  for (const a of o.allow) if (!allowFrom.some((x) => x.toLowerCase() === a.toLowerCase())) allowFrom.push(a);
  access.allowFrom = allowFrom;
  if (access.dmPolicy !== "open" && allowFrom.length === 0 && access.groupPolicy === "disabled") {
    r.wait("access", "input", "Who may message the bot on SeaTalk? Usually only the user: ask for their company email.", "Run setup again with --allow <email> (repeat --allow for more people).");
  } else {
    const groups = Array.isArray(access.groupAllowFrom) ? (access.groupAllowFrom as string[]) : [];
    r.step(
      "access",
      `DMs ${access.dmPolicy}${access.dmPolicy === "allowlist" ? ` [${allowFrom.join(", ")}]` : ""}; ` +
        `groups ${access.groupPolicy}${access.groupPolicy === "allowlist" ? ` [${groups.join(", ")}]` : ""}`,
    );
  }

  // Secret, kept in the config file. 0.2.0 kept it in the login keychain: move it over.
  if (appId && !real(seatalk.appSecret)) {
    const legacy = readLegacySecret(appId);
    if (legacy) {
      seatalk.appSecret = legacy;
      writeRawConfig(file, raw);
      deleteLegacySecret(appId);
      r.step("secret", "moved the App Secret from the keychain into the config file");
    }
  }

  writeRawConfig(file, raw);
  r.step("config", file);

  if (appId) {
    if (real(seatalk.appSecret)) {
      r.step("secret", "in the config file");
    } else {
      r.wait(
        "secret",
        "human",
        `The App Secret of SeaTalk app ${appId} is needed (open.seatalk.io > Basic Info & Credentials). ${secretRequest(launcher, file)}`,
        "Run setup again once it is saved.",
      );
    }
  }

  if (r.waiting.length > 0) {
    r.emit({ event: "result", ok: false, waiting: [...r.waiting], detail: `waiting on: ${r.waiting.join(", ")}` });
    return 3;
  }

  // Credentials
  let cfg;
  try {
    cfg = loadConfig();
    await new SeaTalkClient(cfg.seatalk.appId, cfg.seatalk.appSecret).getAccessToken();
    r.step("seatalk-credentials", "token issued");
  } catch (err) {
    return r.fail("seatalk-credentials", "invalid_credentials", errorText(err), `Check the App ID, run \`${launcher} secret set\` again with the App Secret, and make sure the app is Online; then run setup again.`);
  }

  // Service
  if (!o.service) {
    r.skip("service", "--no-service: start it with `orca-seatalk start`");
  } else if (process.platform === "win32") {
    const code = await windowsService(r, { home, dataDir: cfg.dataDir, launcher, allowAutostart: o.allowAutostart, json: o.json });
    if (code !== null) return code;
  } else if (process.platform !== "darwin") {
    r.skip("service", "launchd is macOS only: run `orca-seatalk start` under your own supervisor");
  } else {
    const label = serviceLabel(home);
    const current = serviceStatus(label);
    const others = otherConnectors(current.pid ? [current.pid] : []);
    if (others.length > 0) {
      if (!o.replaceRunning) {
        r.wait(
          "service",
          "input",
          `A connector is already running outside the service (pid ${others.map((p) => p.pid).join(", ")}: ${others[0]!.command}). ` +
            "Two connectors on one SeaTalk app take turns receiving messages. Ask the user whether to stop it.",
          "With their yes, run setup again with --replace-running.",
        );
        r.emit({ event: "result", ok: false, waiting: ["service"], detail: "waiting on: service" });
        return 3;
      }
      for (const p of others) {
        try {
          process.kill(p.pid, "SIGINT");
        } catch {}
      }
      for (let i = 0; i < 20 && otherConnectors(current.pid ? [current.pid] : []).length > 0; i++) await sleep(250);
      r.step("service", `stopped ${others.length} connector(s) running outside the service`);
    }
    try {
      const installed = await installService({ home, launcher });
      let st = serviceStatus(label);
      for (let i = 0; i < 40 && !st.running; i++) {
        await sleep(250);
        st = serviceStatus(label);
      }
      const registered = await waitForLog(installed.log, /"msg":"registered"/, 20_000);
      if (!st.running) {
        return r.fail("service", "service_not_running", `launchd did not keep ${label} running (last exit ${st.lastExit ?? "?"})`, `Read ${installed.log}, fix what it reports, then run setup again.`);
      }
      r.step("service", `launchd ${label} running (pid ${st.pid}), log ${installed.log}`);
      if (!registered) r.warn("service", "the connector has not reported a SeaTalk connection yet", `Watch ${installed.log}; the SeaTalk portal's Re-verify needs it connected.`);
    } catch (err) {
      return r.fail("service", "service_failed", errorText(err), `Check ~/Library/LaunchAgents and ${logPath(home)}.`);
    }
  }

  // The bot's SeaTalk tools
  try {
    r.step("tools", await ensureBotTool(orca, botName ?? cfg.orca.bot, launcher));
    if (/\s/.test(launcher)) r.warn("tools", "the checkout path contains spaces, which the tool command may not survive", "Move the checkout to a path without spaces (for example ~/.orca-seatalk/app) and run setup again.");
  } catch (err) {
    return r.fail("tools", "tools_failed", errorText(err), `Add it by hand: orca bot tools add "${launcher} mcp" --name seatalk --bot "${cfg.orca.bot}"`);
  }

  r.emit({ event: "result", ok: true, detail: `connected to bot "${botName}"; message the SeaTalk bot from an allowed account to try it` });
  return 0;
}

/** Windows: a sign-in Run entry (added once the user agrees) keeps the connector starting with
 *  their session; setup restarts the running connector so it reads the new config. Returns an exit
 *  code to end setup with, or null to go on. */
async function windowsService(
  r: Reporter,
  o: { home: string; dataDir: string; launcher: string; allowAutostart?: boolean; json: boolean },
): Promise<number | null> {
  const label = serviceLabel(o.home);
  const log = logPath(o.home);
  const isDefaultHome = path.resolve(o.home) === path.join(os.homedir(), ".orca-seatalk");
  let note = "";
  if (!isDefaultHome) {
    note = "no startup entry for a non-default data dir; ";
  } else {
    let current: string | null;
    try {
      current = readAutostart(label);
    } catch (err) {
      return r.fail("service", "autostart_failed", `could not read the startup entries: ${errorText(err)}`, "Check that PowerShell runs, then run setup again.");
    }
    const desired = autostartCommand(o.launcher);
    const disabled = optOutPath(o.home);
    let choice = startupChoice(o.allowAutostart, current, fs.existsSync(disabled));
    const question = "Start Orca SeaTalk automatically when you sign in to Windows? [Y/n]";
    if (choice === undefined && !o.json && process.stdin.isTTY) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        while (choice === undefined) choice = parseStartupAnswer(await rl.question(question + " "));
      } finally {
        rl.close();
      }
    }
    if (choice === undefined) {
      r.wait("autostart", "input", question + " Yes is the default. Either choice starts the connector now.",
        "Ask the user, then rerun setup with --allow-autostart for yes or --no-autostart for no.");
      r.emit({ event: "result", ok: false, waiting: ["autostart"], detail: "waiting on: autostart" });
      return 3;
    }
    try {
      if (choice) {
        if (current !== desired) writeAutostart(label, desired);
        fs.rmSync(disabled, { force: true });
        note = `startup entry ${label}; `;
      } else {
        if (current !== null) removeAutostart(label);
        fs.writeFileSync(disabled, "disabled\n");
        note = "sign-in startup disabled; ";
      }
    } catch (err) {
      return r.fail("service", "autostart_failed", errorText(err), "Check PowerShell and data directory permissions, then rerun setup.");
    }
  }
  const running = runningConnector(o.dataDir);
  if (running !== null && !(await stopConnector(running, o.dataDir))) {
    return r.fail("service", "stop_failed", `could not stop the running connector (pid ${running})`, `End it in Task Manager (an Orca process running orca-seatalk), then run setup again.`);
  }
  let pid: number;
  try {
    pid = startConnector(o.launcher);
  } catch (err) {
    return r.fail("service", "service_failed", errorText(err), `Start it by hand with \`${o.launcher} start\` to see why.`);
  }
  const registered = await waitForLog(log, /"msg":"registered"/, 20_000);
  if (!isAlive(pid)) {
    return r.fail("service", "service_not_running", "the connector exited right after starting", `Read ${log}, fix what it reports, then run setup again.`);
  }
  r.step("service", `${note}${running !== null ? "restarted" : "started"} the connector (pid ${pid}), log ${log}`);
  if (!registered) r.warn("service", "the connector has not reported a SeaTalk connection yet", `Watch ${log}; the SeaTalk portal's Re-verify needs it connected.`);
  return null;
}

/** Gives the bot the `seatalk` MCP tool pointing at this checkout, replacing an older entry. */
export async function ensureBotTool(orca: OrcaCli, bot: string, launcher: string): Promise<string> {
  const desired = `${launcher} mcp`;
  const tools = await orca.run<{ own?: Array<{ name: string; detail?: string }> }>(["bot", "tools", "--bot", bot]);
  const current = tools.own?.find((t) => t.name === "seatalk");
  if (current?.detail === desired) return `"${bot}" already has the seatalk tool`;
  if (current) await orca.run(["bot", "tools", "rm", "seatalk", "--bot", bot]);
  await orca.run(["bot", "tools", "add", desired, "--name", "seatalk", "--bot", bot]);
  return `${current ? "updated" : "added"} the seatalk tool for "${bot}"`;
}

async function waitForLog(file: string, pattern: RegExp, timeoutMs: number): Promise<boolean> {
  const start = fs.existsSync(file) ? fs.statSync(file).size : 0;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(file, "r");
      const size = fs.fstatSync(fd).size;
      const from = size < start ? 0 : start;
      const buf = Buffer.alloc(size - from);
      fs.readSync(fd, buf, 0, buf.length, from);
      fs.closeSync(fd);
      if (pattern.test(buf.toString("utf8"))) return true;
    } catch {}
    await sleep(500);
  }
  return false;
}

export type UninstallOptions = { purge: boolean; json: boolean };

/** Stops and removes the service and the bot's tool; `purge` also deletes config, chats map,
 *  and media. */
export async function runUninstall(o: UninstallOptions): Promise<number> {
  const r = new Reporter(o.json);
  const home = defaultDataDir();
  const file = configFile();
  let raw: Raw = {};
  try {
    raw = readRawConfig(file);
  } catch {}
  const seatalk = section(raw, "seatalk");
  const orcaCfg = section(raw, "orca");
  if (process.platform === "win32") {
    const bot = real(orcaCfg.bot) ?? "<bot>";
    return r.fail(
      "uninstall",
      "unsupported_on_windows",
      "uninstall is not automated on Windows yet",
      `Remove it by hand: end the connector in Task Manager (an Orca process running orca-seatalk); delete the startup entry "${serviceLabel(home)}" ` +
        `(Settings > Apps > Startup, or: reg delete HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run /v ${serviceLabel(home)} /f); ` +
        `remove the bot's tool: orca bot tools rm seatalk --bot "${bot}"; then delete ${home}.`,
    );
  }
  if (process.platform === "darwin") {
    r.step("service", uninstallService(home) ? `removed ${serviceLabel(home)}` : "no service installed");
  }
  const bot = real(orcaCfg.bot);
  if (bot) {
    try {
      const orca = new OrcaCli(findOrcaBin(real(orcaCfg.bin)));
      const tools = await orca.run<{ own?: Array<{ name: string }> }>(["bot", "tools", "--bot", bot]);
      if (tools.own?.some((t) => t.name === "seatalk")) {
        await orca.run(["bot", "tools", "rm", "seatalk", "--bot", bot]);
        r.step("tools", `removed the seatalk tool from "${bot}"`);
      } else {
        r.step("tools", `"${bot}" has no seatalk tool`);
      }
    } catch (err) {
      r.warn("tools", `could not check the bot's tools: ${errorText(err)}`, `orca bot tools rm seatalk --bot "${bot}"`);
    }
  }
  if (o.purge) {
    const appId = real(seatalk.appId);
    if (appId && deleteLegacySecret(appId)) r.step("secret", "removed an old App Secret from the keychain");
    // The checkout may live inside the data dir (~/.orca-seatalk/app): keep it.
    const checkout = path.resolve(launcherPath(), "..", "..");
    let kept = "";
    for (const entry of fs.existsSync(home) ? fs.readdirSync(home) : []) {
      const full = path.join(home, entry);
      if (checkout === full || checkout.startsWith(`${full}${path.sep}`)) {
        kept = ` (kept the checkout ${full})`;
        continue;
      }
      fs.rmSync(full, { recursive: true, force: true });
    }
    if (!kept) fs.rmSync(home, { recursive: true, force: true });
    r.step("data", `deleted ${home}${kept}`);
  } else {
    r.skip("data", `kept ${home} (config, chat map, media); --purge deletes it`);
  }
  r.emit({ event: "result", ok: true, detail: "uninstalled; the checkout itself is untouched" });
  return 0;
}
