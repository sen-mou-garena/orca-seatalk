import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { errorText, logger } from "../log.ts";
import type { OrcaBot, OrcaCli } from "./orca-cli.ts";

export type SessionRecord = { sessionId: string; createdAt: number; lastUsedAt: number; label?: string };

type StoreData = { version: 1; bot: string | null; sessions: Record<string, SessionRecord> };

/** conversation key -> bot chat, persisted so a SeaTalk thread keeps its chat across restarts.
 *
 *  The file is the source of truth, not memory: `orca-seatalk sessions reset` runs in another
 *  process while the connector is running, so every call first re-reads sessions.json when it
 *  changed on disk (inode, size or mtime differ from what this process last read or wrote).
 *  Otherwise the connector's next touch() would write the forgotten mapping back. Writes are
 *  synchronous (the file is small) and atomic (temp file + rename), so the re-read and the
 *  write that follows it leave no window for another process's change to be lost. */
export class SessionStore {
  private readonly file: string;
  private data: StoreData = { version: 1, bot: null, sessions: {} };
  /** Stamp of the file as this process last saw it; null when it did not exist. */
  private stamp: string | null = null;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "sessions.json");
    this.reload();
  }

  /** Re-reads sessions.json now (the connector does this on SIGHUP). */
  reload(): void {
    const stamp = this.fileStamp();
    let sessions: Record<string, SessionRecord> = {};
    let bot = this.data.bot;
    if (stamp !== null) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
        if (raw && raw.version === 1 && raw.sessions && typeof raw.sessions === "object") {
          sessions = raw.sessions;
          bot = raw.bot ?? null;
        }
      } catch (err) {
        logger("sessions").warn("cannot read sessions file, starting empty", { file: this.file, err: errorText(err) });
      }
    }
    this.data = { version: 1, bot, sessions };
    this.stamp = stamp;
  }

  /** Mappings belong to one bot; switching bots starts fresh chats. */
  bindBot(botId: string): void {
    this.refresh();
    if (this.data.bot !== botId) {
      if (this.data.bot) logger("sessions").info("bot changed, forgetting old chats", { from: this.data.bot, to: botId });
      this.data = { version: 1, bot: botId, sessions: {} };
      this.save();
    }
  }

  get(key: string): SessionRecord | undefined {
    this.refresh();
    return this.data.sessions[key];
  }

  set(key: string, record: SessionRecord): void {
    this.refresh();
    this.data.sessions[key] = record;
    this.save();
  }

  /** Marks a conversation used; does nothing (and writes nothing) when it was reset meanwhile. */
  touch(key: string): void {
    this.refresh();
    const r = this.data.sessions[key];
    if (r) {
      r.lastUsedAt = Date.now();
      this.save();
    }
  }

  delete(key: string): boolean {
    this.refresh();
    const had = key in this.data.sessions;
    delete this.data.sessions[key];
    if (had) this.save();
    return had;
  }

  clear(): number {
    this.refresh();
    const n = Object.keys(this.data.sessions).length;
    this.data.sessions = {};
    this.save();
    return n;
  }

  entries(): Array<[string, SessionRecord]> {
    this.refresh();
    return Object.entries(this.data.sessions);
  }

  /** Re-reads the file when another process changed it since this one last read or wrote it. */
  private refresh(): void {
    if (this.fileStamp() !== this.stamp) {
      logger("sessions").info("sessions file changed on disk, re-reading", { file: this.file });
      this.reload();
    }
  }

  private fileStamp(): string | null {
    try {
      const st = fs.statSync(this.file, { bigint: true });
      return `${st.ino}:${st.size}:${st.mtimeNs}`;
    } catch {
      return null;
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      this.stamp = this.fileStamp();
    } catch (err) {
      logger("sessions").error("save failed", { err: errorText(err) });
    }
  }

  /** Writes are synchronous; kept so callers can still await a flush. */
  flush(): Promise<void> {
    return Promise.resolve();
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
