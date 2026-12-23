#!/usr/bin/env node
import { runningConnector } from "./windows.ts";
import { Bridge } from "./bridge.ts";
import { defaultDataDir, loadConfig, type Config } from "./config.ts";
import { errorText, logCrashes, logger, logToFile } from "./log.ts";
import { runDoctor } from "./doctor.ts";
import { runMcpServer } from "./mcp-server.ts";
import { BotSessions, resolveBot, SessionStore } from "./orca/bot-sessions.ts";
import { findOrcaBin, OrcaCli } from "./orca/orca-cli.ts";
import { SeaTalkClient } from "./seatalk/client.ts";
import { runWebSocketGateway } from "./seatalk/ws-gateway.ts";
import { runSecret } from "./secret.ts";
import { logPath, signalSessionsReload, writeConnectorMarker } from "./service.ts";
import { runSetup, runUninstall } from "./setup.ts";
import { VERSION } from "./version.ts";

const HELP = `orca-seatalk ${VERSION}: connect an Orca bot to a SeaTalk bot app

Install and configure (AI agents: follow INSTALL.md):
  orca-seatalk setup [--bot <name>] [--app-id <id>] [--allow <email>]... [--json]
                                  Configure, run as a launchd service and give the bot its
                                  SeaTalk tools. Safe to run again; exits 0 done, 3 waiting on
                                  someone, 1 on an error.
      --replace-running           Stop a connector already running outside the service
      --allow-autostart           Windows: start at sign-in (default answer: yes)
      --no-autostart              Windows: start now only, remember this choice
      --no-service                Skip service setup and startup
  orca-seatalk secret set [--stdin] | status | delete
                                  The App Secret in the config file (set asks in a hidden
                                  prompt, or a dialog when there is no terminal)
  orca-seatalk doctor [--json]    Check everything, read-only
  orca-seatalk uninstall [--purge]
                                  Remove the service and the bot's tool; --purge also deletes
                                  ~/.orca-seatalk (except the checkout)

Run:
  orca-seatalk start              Run the connector in the foreground
  orca-seatalk mcp                Serve SeaTalk tools to the bot over MCP stdio
  orca-seatalk sessions           List SeaTalk conversations and their bot chats
  orca-seatalk sessions reset <key> | --all
                                  Forget a conversation's chat; its next message starts a new one
  orca-seatalk version

Config: ~/.orca-seatalk/config.json (mode 600), App Secret included.
Environment: ORCA_BIN (the orca CLI), ORCA_SEATALK_HOME (instead of ~/.orca-seatalk),
  ORCA_SEATALK_LOG_LEVEL (debug|info|warn|error)
`;

type Args = {
  command: string[];
  all: boolean;
  json: boolean;
  bot?: string;
  appId?: string;
  allow: string[];
  noService: boolean;
  replaceRunning: boolean;
  allowAutostart?: boolean;
  login?: boolean;
  purge: boolean;
  stdin: boolean;
};

function parseArgs(argv: string[]): Args {
  const args: Args = { command: [], all: false, json: false, allow: [], noService: false, replaceRunning: false, purge: false, stdin: false };
  const value = (i: number, flag: string): string => {
    const v = argv[i];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const eq = a.indexOf("=");
    const [flag, inline] = a.startsWith("--") && eq > 0 ? [a.slice(0, eq), a.slice(eq + 1)] : [a, undefined];
    const take = () => inline ?? value(++i, flag);
    switch (flag) {
      case "--bot": args.bot = take(); break;
      case "--app-id": args.appId = take(); break;
      case "--allow": args.allow.push(take()); break;
      case "--all": args.all = true; break;
      case "--json": args.json = true; break;
      case "--no-service": args.noService = true; break;
      case "--replace-running": args.replaceRunning = true; break;
      case "--login": args.login = true; break;
      case "--allow-autostart":
      case "--no-autostart": {
        if (inline !== undefined) throw new Error(`${flag} takes no value`);
        const enabled = flag === "--allow-autostart";
        if (args.allowAutostart === !enabled) throw new Error("Conflicting autostart options");
        args.allowAutostart = enabled;
        break;
      }
      case "--purge": args.purge = true; break;
      case "--stdin": args.stdin = true; break;
      case "-h":
      case "--help": args.command.unshift("help"); break;
      default:
        if (a.startsWith("--")) throw new Error(`Unknown option ${a}`);
        args.command.push(a);
    }
  }
  return args;
}

async function start(cfg: Config, login = false): Promise<void> {
  const log = logger("main");
  const orca = new OrcaCli(findOrcaBin(cfg.orca.bin));
  if (process.platform === "win32") {
    if (runningConnector(cfg.dataDir) !== null) throw new Error("The connector is already running.");
    process.once("exit", writeConnectorMarker(cfg.dataDir));
  }
  const checkRuntime = async () => {
    const status = await orca.status().catch((err) => {
      throw new Error(`Orca is not reachable (${errorText(err)}). Start Orca (or run \`orca open\`) first.`);
    });
    if (status.runtime && status.runtime.reachable === false) {
      throw new Error("Orca's runtime is not reachable. Start Orca (or run `orca open`) first.");
    }
    return status;
  };
  const client = new SeaTalkClient(cfg.seatalk.appId, cfg.seatalk.appSecret);
  let status;
  for (let delay = 2000; ; delay = Math.min(60000, delay * 2)) {
    try {
      status = await checkRuntime();
      await client.getAccessToken();
      break;
    } catch (err) {
      if (!login) throw err;
      log.warn("waiting for Orca and SeaTalk after sign-in", { error: errorText(err), delay });
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  const bot = await resolveBot(orca, cfg.orca.bot);
  if (bot.paused) log.warn("the Orca bot is paused; it will not answer until resumed", { bot: bot.name });

  const access = cfg.access;
  if (access.dmPolicy !== "open" && access.allowFrom.length === 0 && access.groupPolicy === "disabled") {
    log.warn("no one can reach the bot: add people to access.allowFrom or enable groups");
  }
  if (access.dmPolicy === "open" || access.groupPolicy === "open") {
    log.warn("access is open: anyone who can message the SeaTalk bot can make the Orca bot act on this computer");
  }

  const store = new SessionStore(cfg.dataDir);
  const sessions = new BotSessions({ orca, store, bot, mode: cfg.orca.sessions });
  const bridge = new Bridge({ cfg, client, orca, sessions });

  const controller = new AbortController();
  const stop = (signal: string) => {
    log.info("stopping", { signal });
    controller.abort();
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));
  // `orca-seatalk sessions reset` sends SIGHUP after editing sessions.json. The store also notices
  // the change on its own; this just re-reads it right away. Turns already running keep their chat.
  process.on("SIGHUP", () => {
    log.info("SIGHUP: re-reading sessions");
    store.reload();
  });
  if (process.platform !== "win32") process.once("exit", writeConnectorMarker(cfg.dataDir));

  log.info("starting", {
    bot: bot.name,
    agent: bot.agent,
    sessions: cfg.orca.sessions,
    orca: orca.bin,
    appVersion: status.runtime?.appVersion,
  });
  await runWebSocketGateway({
    appId: cfg.seatalk.appId,
    appSecret: cfg.seatalk.appSecret,
    onEvent: bridge.handleEvent,
    signal: controller.signal,
  });
}

async function sessionsCommand(cfg: Config, args: string[], all: boolean): Promise<void> {
  const store = new SessionStore(cfg.dataDir);
  if (args[0] === "reset") {
    if (all) console.log(`Forgot ${store.clear()} conversation(s).`);
    else if (args[1]) console.log(store.delete(args[1]) ? `Forgot ${args[1]}.` : `No conversation ${args[1]}.`);
    else throw new Error("sessions reset needs a key or --all");
    await store.flush();
    console.log(signalSessionsReload(defaultDataDir(), cfg.dataDir));
    return;
  }
  const rows = store.entries();
  if (rows.length === 0) {
    console.log("No conversations yet.");
    return;
  }
  for (const [key, r] of rows.sort((x, y) => y[1].lastUsedAt - x[1].lastUsedAt)) {
    console.log(`${key}\n  chat orca_session_id:${r.sessionId}${r.label ? `  (${r.label})` : ""}\n  last used ${new Date(r.lastUsedAt).toISOString()}`);
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const [cmd = "help", ...rest] = args.command;
  switch (cmd) {
    case "start":
      // Windows has no service manager to keep stderr: log to the file launchd uses on macOS.
      if (process.platform === "win32") {
        logToFile(logPath(defaultDataDir()));
        logCrashes();
      }
      await start(loadConfig(), process.platform === "win32" && args.login);
      return;
    case "mcp": {
      const cfg = loadConfig();
      await runMcpServer(cfg, new SeaTalkClient(cfg.seatalk.appId, cfg.seatalk.appSecret));
      return;
    }
    case "setup":
      process.exitCode = await runSetup({
        bot: args.bot,
        appId: args.appId,
        allow: args.allow,
        service: !args.noService,
        replaceRunning: args.replaceRunning,
        allowAutostart: args.allowAutostart,
        json: args.json,
      });
      return;
    case "secret":
      process.exitCode = await runSecret(rest[0], { stdin: args.stdin });
      return;
    case "doctor":
      process.exitCode = await runDoctor({ json: args.json });
      return;
    case "uninstall":
      process.exitCode = await runUninstall({ purge: args.purge, json: args.json });
      return;
    case "sessions":
      await sessionsCommand(loadConfig(), rest, args.all);
      return;
    case "version":
      console.log(VERSION);
      return;
    case "help":
      process.stdout.write(HELP);
      return;
    default:
      process.stderr.write(`Unknown command: ${cmd}\n\n${HELP}`);
      process.exitCode = 2;
  }
}

main().catch((err) => {
  logger("main").error(errorText(err));
  process.exitCode = 1;
});
