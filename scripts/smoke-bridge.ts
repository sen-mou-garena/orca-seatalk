// Dev smoke test: feeds a synthetic SeaTalk DM through the real Bridge into a real Orca bot, with a
// stub SeaTalk client that prints what would be posted. Usage: node scripts/smoke-bridge.ts "<bot>" "<text>"
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Bridge } from "../src/bridge.ts";
import { ConfigSchema, type Config } from "../src/config.ts";
import { BotSessions, resolveBot, SessionStore } from "../src/orca/bot-sessions.ts";
import { findOrcaBin, OrcaCli } from "../src/orca/orca-cli.ts";
import type { SeaTalkClient } from "../src/seatalk/client.ts";

const [botName = "Default Orca Bot", text = "Reply with exactly: pong"] = process.argv.slice(2);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-seatalk-smoke-"));
const cfg: Config = {
  ...ConfigSchema.parse({
    seatalk: { appId: "smoke", appSecret: "smoke" },
    orca: { bot: botName, turnTimeoutSec: 600 },
    access: { allowFrom: ["E-SMOKE"] },
    behavior: { debounceMs: 10 },
  }),
  dataDir,
  configPath: null,
};

const t0 = Date.now();
let done: () => void;
const finished = new Promise<void>((r) => (done = r));
const stub = {
  sendText: async (target: unknown, body: string, format?: string) => {
    console.log(`\n>>> SeaTalk ${JSON.stringify(target)} (${format ?? "markdown"}):\n${body}\n`);
    if (format !== "plain") done();
    return "msg-id";
  },
  setTyping: async () => {},
  initStream: async (_t: unknown, text: string) => {
    console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] init_stream: ${JSON.stringify(text.slice(0, 80))}`);
    return "stream-1";
  },
  updateStream: async (_t: unknown, _id: string, seq: number, text: string, finish: boolean) => {
    console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] update_stream seq=${seq} finish=${finish} len=${text.length}: ${JSON.stringify(text.slice(-70))}`);
    if (finish) done();
  },
  getGroupInfo: async () => ({}),
  getMessage: async () => ({}),
} as unknown as SeaTalkClient;

const orca = new OrcaCli(findOrcaBin());
const bot = await resolveBot(orca, botName);
console.log("bot", bot);
const store = new SessionStore(dataDir);
const bridge = new Bridge({ cfg, client: stub, orca, sessions: new BotSessions({ orca, store, bot, mode: "per-conversation" }) });
bridge.handleEvent({
  event_id: `smoke-${Date.now()}`,
  event_type: "message_from_bot_subscriber",
  timestamp: Math.floor(Date.now() / 1000),
  app_id: "smoke",
  event: { seatalk_id: "s", employee_code: "E-SMOKE", email: "smoke@example.com", message: { message_id: "m-smoke", tag: "text", text: { content: text } } },
});
await Promise.race([finished, new Promise((r) => setTimeout(r, 600_000))]);
await store.flush();
console.log("sessions", store.entries());
process.exit(0);
