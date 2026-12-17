import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { BotSessions, SessionStore, type ResolvedBot } from "../src/orca/bot-sessions.ts";
import type { OrcaCli } from "../src/orca/orca-cli.ts";

const rec = (sessionId: string) => ({ sessionId, createdAt: 1, lastUsedAt: 1 });
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "orca-seatalk-sessions-"));
const onDisk = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, "sessions.json"), "utf8"));

test("a reset from another process is not written back by the running connector's touch()", () => {
  const dir = tmpDir();
  const daemon = new SessionStore(dir);
  daemon.bindBot("bot1");
  daemon.set("dm:1", rec("old-1"));
  daemon.set("dm:2", rec("old-2"));

  const cli = new SessionStore(dir); // `orca-seatalk sessions reset dm:1`
  assert.equal(cli.delete("dm:1"), true);

  daemon.touch("dm:1");
  daemon.touch("dm:2");
  assert.equal(daemon.get("dm:1"), undefined);
  assert.deepEqual(Object.keys(onDisk(dir).sessions), ["dm:2"]);
  assert.equal(onDisk(dir).bot, "bot1");
});

test("reset --all from another process empties the running connector's view too", () => {
  const dir = tmpDir();
  const daemon = new SessionStore(dir);
  daemon.bindBot("bot1");
  daemon.set("dm:1", rec("old-1"));
  daemon.set("dm:2", rec("old-2"));

  assert.equal(new SessionStore(dir).clear(), 2);

  daemon.touch("dm:1");
  assert.deepEqual(daemon.entries(), []);
  assert.deepEqual(onDisk(dir).sessions, {});
});

test("the running connector's writes keep other processes' changes", () => {
  const dir = tmpDir();
  const daemon = new SessionStore(dir);
  daemon.bindBot("bot1");
  daemon.set("dm:1", rec("old-1"));
  daemon.set("dm:2", rec("old-2"));
  new SessionStore(dir).delete("dm:2");
  daemon.set("dm:3", rec("new-3"));
  assert.deepEqual(Object.keys(onDisk(dir).sessions).sort(), ["dm:1", "dm:3"]);
});

test("reload() picks up an external change at once (SIGHUP)", () => {
  const dir = tmpDir();
  const daemon = new SessionStore(dir);
  daemon.bindBot("bot1");
  daemon.set("dm:1", rec("old-1"));
  new SessionStore(dir).delete("dm:1");
  daemon.reload();
  assert.equal(daemon.get("dm:1"), undefined);
});

test("after a reset the next message starts a new bot chat; the store never resurrects the old one", async () => {
  const dir = tmpDir();
  let launched = 0;
  const orca = { launchChat: async () => `new-${++launched}` } as unknown as OrcaCli;
  const bot = { id: "bot1", name: "Bot", agent: "claude", home: dir } as unknown as ResolvedBot;
  const sessions = new BotSessions({ orca, store: new SessionStore(dir), bot, mode: "per-conversation" });

  const first = await sessions.ensure("dm:7686", "DM");
  assert.deepEqual(first, { sessionId: "new-1", isNew: true });
  assert.deepEqual(await sessions.ensure("dm:7686", "DM"), { sessionId: "new-1", isNew: false });

  new SessionStore(dir).delete("dm:7686");

  assert.deepEqual(await sessions.ensure("dm:7686", "DM"), { sessionId: "new-2", isNew: true });
  assert.equal(onDisk(dir).sessions["dm:7686"].sessionId, "new-2");
});

test("a missing or corrupt sessions file starts empty", () => {
  const dir = tmpDir();
  assert.deepEqual(new SessionStore(dir).entries(), []);
  fs.writeFileSync(path.join(dir, "sessions.json"), "{not json");
  assert.deepEqual(new SessionStore(dir).entries(), []);
});
