import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { errorText, logger } from "../log.ts";
import type { OrcaBot, OrcaCli } from "./orca-cli.ts";

export type SessionRecord = { sessionId: string; createdAt: number; lastUsedAt: number; label?: string };

/** conversation key -> bot chat, persisted so a SeaTalk thread keeps its chat across restarts. */
export class SessionStore {
  private readonly file: string;
  private data: { version: 1; bot: string | null; sessions: Record<string, SessionRecord> };
  private writing: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "sessions.json");
    this.data = { version: 1, bot: null, sessions: {} };
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (raw && raw.version === 1 && raw.sessions) this.data = raw;
    } catch {}
  }

  /** Mappings belong to one bot; switching bots starts fresh chats. */
  bindBot(botId: string): void {
    if (this.data.bot !== botId) {
      if (this.data.bot) logger("sessions").info("bot changed, forgetting old chats", { from: this.data.bot, to: botId });
      this.data = { version: 1, bot: botId, sessions: {} };
      this.save();
    }
  }

  get(key: string): SessionRecord | undefined {
    return this.data.sessions[key];
  }

  set(key: string, record: SessionRecord): void {
    this.data.sessions[key] = record;
    this.save();
  }

  touch(key: string): void {
    const r = this.data.sessions[key];
    if (r) {
      r.lastUsedAt = Date.now();
      this.save();
    }
  }

  delete(key: string): boolean {
    const had = key in this.data.sessions;
    delete this.data.sessions[key];
    if (had) this.save();
    return had;
  }

  clear(): number {
    const n = Object.keys(this.data.sessions).length;
    this.data.sessions = {};
    this.save();
    return n;
  }

  entries(): Array<[string, SessionRecord]> {
    return Object.entries(this.data.sessions);
  }

  private save(): void {
    const snapshot = JSON.stringify(this.data, null, 2);
    this.writing = this.writing
      .then(async () => {
        await fsp.mkdir(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.${process.pid}.tmp`;
        await fsp.writeFile(tmp, snapshot, { mode: 0o600 });
        await fsp.rename(tmp, this.file);
      })
      .catch((err) => logger("sessions").error("save failed", { err: errorText(err) }));
  }

  flush(): Promise<void> {
    return this.writing;
  }
}

export type ResolvedBot = OrcaBot & { home: string };

/** Finds the bot by name or id, and its home folder (`~/.orca/bots/<slug>`, where bot.json names it). */
export async function resolveBot(orca: OrcaCli, nameOrId: string): Promise<ResolvedBot> {
  const bots = await orca.listBots();
  const wanted = nameOrId.trim().toLowerCase();
  const bot = bots.find((b) => b.id === nameOrId || b.name.toLowerCase() === wanted);
  if (!bot) {
    const names = bots.map((b) => `"${b.name}"`).join(", ") || "none";
    throw new Error(`Orca bot "${nameOrId}" not found on this computer. Bots: ${names}`);
  }
  const home = findBotHome(bot.id);
  if (!home) {
    throw new Error(`Cannot find the home folder of Orca bot "${bot.name}" under ${botsRoot()}`);
  }
  return { ...bot, home };
}

function botsRoot(): string {
  return path.join(process.env.ORCA_HOME ?? path.join(os.homedir(), ".orca"), "bots");
}

function findBotHome(botId: string): string | null {
  const root = botsRoot();
  let dirs: string[];
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return null;
  }
  for (const dir of dirs) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(root, dir, "bot.json"), "utf8")) as { id?: string };
      if (meta.id === botId) return path.join(root, dir);
    } catch {}
  }
  return null;
}

/** Gives each conversation key its bot chat, starting one when it has none. */
export class BotSessions {
  private readonly orca: OrcaCli;
  private readonly store: SessionStore;
  private readonly bot: ResolvedBot;
  private readonly mode: "per-conversation" | "home";
  private readonly creating = new Map<string, Promise<string>>();
  private readonly log = logger("sessions");

  constructor(opts: { orca: OrcaCli; store: SessionStore; bot: ResolvedBot; mode: "per-conversation" | "home" }) {
    this.orca = opts.orca;
    this.store = opts.store;
    this.bot = opts.bot;
    this.mode = opts.mode;
    this.store.bindBot(opts.bot.id);
  }

  storeKey(key: string): string {
    return this.mode === "home" ? "home" : key;
  }

  async ensure(key: string, label: string): Promise<{ sessionId: string; isNew: boolean }> {
    const k = this.storeKey(key);
    const existing = this.store.get(k);
    if (existing) {
      this.store.touch(k);
      return { sessionId: existing.sessionId, isNew: false };
    }
    let pending = this.creating.get(k);
    if (!pending) {
      pending = this.create(k, label).finally(() => this.creating.delete(k));
      this.creating.set(k, pending);
    }
    return { sessionId: await pending, isNew: true };
  }

  /** Forgets a chat Orca no longer has, so the next message starts a new one. */
  forget(key: string): void {
    this.store.delete(this.storeKey(key));
  }

  private async create(k: string, label: string): Promise<string> {
    let sessionId: string;
    if (this.mode === "home") {
      const chats = await this.orca.botChats(this.bot.name);
      const home = chats.find((c) => c.home && !c.closed) ?? chats.find((c) => !c.closed);
      if (!home) throw new Error(`Orca bot "${this.bot.name}" has no open chat`);
      sessionId = home.id;
    } else {
      sessionId = await this.orca.launchChat({ agent: this.bot.agent, worktree: `path:${this.bot.home}` });
      this.log.info("started bot chat", { key: k, sessionId });
    }
    const now = Date.now();
    this.store.set(k, { sessionId, createdAt: now, lastUsedAt: now, label });
    return sessionId;
  }
}
