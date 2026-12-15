import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";

/** SeaTalk events arrive over the WebSocket the connector opens to SeaTalk: no public URL. */
/** A required string whose message also covers the key being absent. */
const required = (message: string) => z.string({ error: message }).min(1, message);

const SeaTalkSchema = z.object({
  appId: required("seatalk.appId is required: run `orca-seatalk setup --app-id <id>`"),
  appSecret: required("the SeaTalk App Secret is missing: run `orca-seatalk secret set`"),
  /** Hosts inbound media may be downloaded from (https only). */
  mediaAllowHosts: z.array(z.string()).default(["openapi.seatalk.io"]),
});

const OrcaSchema = z.object({
  /** Path to the `orca` CLI; found on PATH or in Orca.app when unset. */
  bin: z.string().optional(),
  /** The Orca bot that answers, by name or id (see `orca bot list`). */
  bot: required("orca.bot is required: run `orca-seatalk setup --bot <name>`"),
  /** per-conversation: one bot chat per SeaTalk DM / group / thread. home: everything goes to the bot's Home Chat. */
  sessions: z.enum(["per-conversation", "home"]).default("per-conversation"),
  /** How long to wait for one bot turn before giving up on posting its reply. */
  turnTimeoutSec: z.number().int().positive().default(1800),
});

const AccessSchema = z.object({
  /** allowlist: only `allowFrom`. open: anyone who can DM the SeaTalk bot. disabled: ignore DMs. */
  dmPolicy: z.enum(["allowlist", "open", "disabled"]).default("allowlist"),
  /** Employee codes or emails; "*" allows everyone. */
  allowFrom: z.array(z.string()).default([]),
  /** disabled: ignore groups. allowlist: only `groupAllowFrom` group ids. open: any group the bot is in. */
  groupPolicy: z.enum(["disabled", "allowlist", "open"]).default("disabled"),
  groupAllowFrom: z.array(z.string()).default([]),
  /** When non-empty, only these senders (employee codes or emails) may ask in groups. */
  groupSenderAllowFrom: z.array(z.string()).default([]),
  /** Sent back to a DM sender who is not allowed; null stays silent. */
  denyReply: z.string().nullable().default(null),
});

const BehaviorSchema = z.object({
  /** Show SeaTalk's typing indicator while the bot works. */
  typingIndicator: z.boolean().default(true),
  /** Stop refreshing the typing indicator after this long. */
  typingMaxSec: z.number().int().positive().default(300),
  /** A SeaTalk thread gets its own bot chat, apart from the DM or group it is in. */
  threadSessions: z.boolean().default(true),
  /** In a group thread the bot is in, only messages that @mention it get an answer. Off: every
   *  message in such a thread reaches the bot, which can stay quiet with NO_REPLY. */
  threadRequireMention: z.boolean().default(true),
  /** With threadRequireMention, an @mention in a group thread brings along the thread's messages
   *  since the bot's last reply (needs "Get Thread by Thread ID" for groups). */
  threadContext: z.boolean().default(true),
  /** In a group, the bot's reply quotes the message it answers (SeaTalk quotes in groups only). */
  groupQuoteReply: z.boolean().default(true),
  /** Answer a group @mention in a thread under it rather than in the group itself. */
  groupReplyInThread: z.boolean().default(false),
  /** Messages a sender sends within this window are handed to the bot as one. */
  debounceMs: z.number().int().min(0).default(1500),
  /** In a DM, a message sent while the bot is still working joins its running turn (Orca's steer),
   *  so one answer covers both. Groups always wait for the running turn to end. */
  steerDm: z.boolean().default(true),
  /** Tell the asker when a turn fails, times out, or waits on the owner in Orca. */
  statusReplies: z.boolean().default(true),
  /** Show the reply as a SeaTalk streaming message that fills in while the bot works (SeaTalk 3.67+);
   *  falls back to ordinary messages when streaming is refused. */
  streaming: z.boolean().default(true),
  /** How often the bot's progress is read from Orca while streaming. */
  streamPollMs: z.number().int().min(300).default(1000),
});

export const ConfigSchema = z.object({
  seatalk: SeaTalkSchema,
  orca: OrcaSchema,
  access: AccessSchema.prefault({}),
  behavior: BehaviorSchema.prefault({}),
  /** State, downloaded media and the default config live here. */
  dataDir: z.string().optional(),
});

export type Config = z.infer<typeof ConfigSchema> & { dataDir: string; configPath: string | null };

export function defaultDataDir(): string {
  return process.env.ORCA_SEATALK_HOME ?? path.join(os.homedir(), ".orca-seatalk");
}

function expandHome(p: string): string {
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p;
}

/** The one config file: ~/.orca-seatalk/config.json (mode 600), App Secret included. */
export function configFile(): string {
  return path.join(defaultDataDir(), "config.json");
}

function readJson(file: string): Record<string, unknown> {
  const raw = fs.readFileSync(file, "utf8");
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`Config ${file} is not valid JSON: ${(err as Error).message}`);
  }
}

function section(obj: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = obj[key];
  return value && typeof value === "object" ? { ...(value as Record<string, unknown>) } : {};
}

/** Reads the config file. Only ORCA_BIN may override it (where the `orca` CLI is). */
export function loadConfig(): Config {
  const file = configFile();
  const configPath = fs.existsSync(file) ? file : null;
  const raw = configPath ? readJson(configPath) : {};

  const seatalk = section(raw, "seatalk");
  const orca = section(raw, "orca");
  if (process.env.ORCA_BIN) orca.bin = process.env.ORCA_BIN;

  const parsed = ConfigSchema.safeParse({ ...raw, seatalk, orca });
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid orca-seatalk config (${file}${configPath ? "" : ", not found"}):\n${issues}`);
  }
  const cfg = parsed.data;
  return {
    ...cfg,
    dataDir: expandHome(cfg.dataDir ?? defaultDataDir()),
    configPath,
  };
}
