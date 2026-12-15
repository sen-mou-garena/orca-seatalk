#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { Bridge } from "./bridge.ts";
import { CONFIG_TEMPLATE, defaultDataDir, loadConfig, type Config } from "./config.ts";
import { errorText, logger } from "./log.ts";
import { runDoctor } from "./doctor.ts";
import { runMcpServer } from "./mcp-server.ts";
import { BotSessions, resolveBot, SessionStore } from "./orca/bot-sessions.ts";
import { findOrcaBin, OrcaCli } from "./orca/orca-cli.ts";
import { SeaTalkClient } from "./seatalk/client.ts";
import { runWebhookGateway } from "./seatalk/webhook-gateway.ts";
import { runWebSocketGateway } from "./seatalk/ws-gateway.ts";
import { runSecret } from "./secret.ts";
import { runSetup, runUninstall } from "./setup.ts";
import { VERSION } from "./version.ts";

const HELP = `orca-seatalk ${VERSION}: connect an Orca bot to a SeaTalk bot app

Install and configure (AI agents: follow INSTALL.md):
  orca-seatalk setup [--bot <name>] [--app-id <id>] [--allow <email>]... [--json]
                                  Configure, store nothing secret in files, run as a launchd
                                  service and give the bot its SeaTalk tools. Safe to run again;
                                  exits 0 done, 3 waiting on someone, 1 on an error.
      --no-service                Do not install the launchd service
      --no-tools                  Do not add the seatalk tool to the bot
      --replace-running           Stop a connector already running outside the service
  orca-seatalk secret set [--stdin] | status | delete
                                  The App Secret in the login keychain (set asks in a hidden
                                  prompt, or a dialog when there is no terminal)
  orca-seatalk doctor [--json]    Check everything, read-only (probe is the same)
  orca-seatalk uninstall [--purge]
                                  Remove the service and the bot's tool; --purge also deletes
                                  the data dir and the keychain item

Run:
  orca-seatalk start              Run the connector in the foreground
  orca-seatalk mcp                Serve SeaTalk tools to the bot over MCP stdio
  orca-seatalk sessions           List SeaTalk conversations and their bot chats
  orca-seatalk sessions reset <key> | --all
                                  Forget a conversation's chat; its next message starts a new one
  orca-seatalk init               Write a config template to ${path.join(defaultDataDir(), "config.json")}
  orca-seatalk version

Options:
  --config <path>                 Config file (default: $ORCA_SEATALK_CONFIG or ~/.orca-seatalk/config.json)

Environment:
  SEATALK_APP_ID, SEATALK_APP_SECRET, SEATALK_SIGNING_SECRET, ORCA_SEATALK_BOT, ORCA_BIN,
  ORCA_SEATALK_HOME (data dir), ORCA_SEATALK_LOG_LEVEL (debug|info|warn|error)
`;

type Args = {
  command: string[];
  config?: string;
  all: boolean;
  json: boolean;
  bot?: string;
  appId?: string;
  allow: string[];
  noService: boolean;
  noTools: boolean;
  replaceRunning: boolean;
  purge: boolean;
  stdin: boolean;
};

function parseArgs(argv: string[]): Args {
  const args: Args = { command: [], all: false, json: false, allow: [], noService: false, noTools: false, replaceRunning: false, purge: false, stdin: false };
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
      case "--config": args.config = take(); break;
      case "--bot": args.bot = take(); break;
      case "--app-id": args.appId = take(); break;
      case "--allow": args.allow.push(take()); break;
      case "--all": args.all = true; break;
      case "--json": args.json = true; break;
      case "--no-service": args.noService = true; break;
      case "--no-tools": args.noTools = true; break;
      case "--replace-running": args.replaceRunning = true; break;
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

async function start(cfg: Config): Promise<void> {
  const log = logger("main");
  const orca = new OrcaCli(findOrcaBin(cfg.orca.bin));
  const status = await orca.status().catch((err) => {
    throw new Error(`Orca is not reachable (${errorText(err)}). Start Orca (or run \`orca open\`) first.`);
  });
  if (status.runtime && status.runtime.reachable === false) {
    throw new Error("Orca's runtime is not reachable. Start Orca (or run `orca open`) first.");
  }
  const client = new SeaTalkClient(cfg.seatalk.appId, cfg.seatalk.appSecret);
  await client.getAccessToken();
  const bot = await resolveBot(orca, cfg.orca.bot);
  if (bot.paused) log.warn("the Orca bot is paused; it will not answer until resumed", { bot: bot.name });

  const access = cfg.access;
  if (access.dmPolicy !== "open" && access.allowFrom.length === 0 && access.groupPolicy === "disabled") {
    log.warn("no one can reach the bot: add people to access.allowFrom or enable groups");
  }
  if (access.dmPolicy === "open" || access.groupPolicy === "open") {
    log.warn("access is open: anyone who can message the SeaTalk bot can make the Orca bot act on this computer");
  }

  const sessions = new BotSessions({ orca, store: new SessionStore(cfg.dataDir), bot, mode: cfg.orca.sessions });
  const bridge = new Bridge({ cfg, client, orca, sessions });

  const controller = new AbortController();
  const stop = (signal: string) => {
    log.info("stopping", { signal });
    controller.abort();
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));

  log.info("starting", {
    mode: cfg.seatalk.mode,
    bot: bot.name,
    agent: bot.agent,
    sessions: cfg.orca.sessions,
    orca: orca.bin,
    appVersion: status.runtime?.appVersion,
  });
  if (cfg.seatalk.mode === "webhook") {
    await runWebhookGateway({
      ...cfg.seatalk.webhook,
      signingSecret: cfg.seatalk.signingSecret ?? "",
      onEvent: bridge.handleEvent,
      signal: controller.signal,
    });
  } else {
    await runWebSocketGateway({
      appId: cfg.seatalk.appId,
      appSecret: cfg.seatalk.appSecret,
      onEvent: bridge.handleEvent,
      signal: controller.signal,
    });
  }
}

function init(): void {
  const dir = defaultDataDir();
  const file = path.join(dir, "config.json");
  if (fs.existsSync(file)) {
    console.log(`${file} already exists; edit it instead.`);
    return;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(CONFIG_TEMPLATE, null, 2)}\n`, { mode: 0o600 });
  console.log(`Wrote ${file}. \`orca-seatalk setup\` fills it in for you; to edit by hand, set the App ID, the bot and allowFrom, then run \`orca-seatalk secret set\` and \`orca-seatalk doctor\`.`);
}

async function sessionsCommand(cfg: Config, args: string[], all: boolean): Promise<void> {
  const store = new SessionStore(cfg.dataDir);
  if (args[0] === "reset") {
    if (all) console.log(`Forgot ${store.clear()} conversation(s).`);
    else if (args[1]) console.log(store.delete(args[1]) ? `Forgot ${args[1]}.` : `No conversation ${args[1]}.`);
    else throw new Error("sessions reset needs a key or --all");
    await store.flush();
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
  const { config } = args;
  const [cmd = "help", ...rest] = args.command;
  switch (cmd) {
    case "start":
      await start(loadConfig(config));
      return;
    case "mcp": {
      const cfg = loadConfig(config);
      await runMcpServer(cfg, new SeaTalkClient(cfg.seatalk.appId, cfg.seatalk.appSecret));
      return;
    }
    case "setup":
      process.exitCode = await runSetup({
        configPath: config,
        bot: args.bot,
        appId: args.appId,
        allow: args.allow,
        service: !args.noService,
        tools: !args.noTools,
        replaceRunning: args.replaceRunning,
        json: args.json,
      });
      return;
    case "secret":
      process.exitCode = await runSecret(rest[0], { configPath: config, appId: args.appId, stdin: args.stdin });
      return;
    case "doctor":
    case "probe":
      process.exitCode = await runDoctor({ configPath: config, json: args.json });
      return;
    case "uninstall":
      process.exitCode = await runUninstall({ configPath: config, purge: args.purge, json: args.json });
      return;
    case "init":
      init();
      return;
    case "sessions":
      await sessionsCommand(loadConfig(config), rest, args.all);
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
