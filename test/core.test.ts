import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { ConfigSchema, loadConfig } from "../src/config.ts";
import { extractReply, buildTurnPrompt } from "../src/prompt.ts";
import { checkAccess, checkSendTarget } from "../src/seatalk/access.ts";
import { conversationKeyOf, parseInboundEvent, renderThreadContext, replyTargetOf } from "../src/seatalk/inbound.ts";
import { chunkMarkdown } from "../src/seatalk/outbound.ts";
import { verifySeaTalkSignature } from "../src/seatalk/webhook-gateway.ts";
import type { AgentReadEntry } from "../src/orca/orca-cli.ts";

test("chunkMarkdown keeps short text whole and splits long text under the limit", () => {
  assert.deepEqual(chunkMarkdown("hello"), ["hello"]);
  assert.deepEqual(chunkMarkdown("   "), []);
  const paras = Array.from({ length: 60 }, (_, i) => `Paragraph ${i} ${"x".repeat(150)}`).join("\n\n");
  const chunks = chunkMarkdown(paras, 1000);
  assert.ok(chunks.length > 1);
  for (const c of chunks) assert.ok(c.length <= 1000, `chunk of ${c.length}`);
  assert.equal(chunks.join("\n\n").replace(/\s+/g, " "), paras.replace(/\s+/g, " "));
});

test("chunkMarkdown closes and reopens a code fence it splits", () => {
  const code = Array.from({ length: 200 }, (_, i) => `line ${i};`).join("\n");
  const chunks = chunkMarkdown(`Intro\n\n\`\`\`ts\n${code}\n\`\`\`\n\nOutro`, 500);
  assert.ok(chunks.length > 2);
  for (const c of chunks) {
    const fences = c.split("\n").filter((l) => l.trim().startsWith("```")).length;
    assert.equal(fences % 2, 0, `unbalanced fences in chunk:\n${c}`);
    assert.ok(c.length <= 500);
  }
  assert.ok(chunks[1]!.startsWith("```ts"));
});

test("chunkMarkdown hard-cuts a single huge line", () => {
  const chunks = chunkMarkdown("y".repeat(9000), 4000);
  assert.ok(chunks.length >= 3);
  assert.equal(chunks.join(""), "y".repeat(9000));
  for (const c of chunks) assert.ok(c.length <= 4000);
});

test("verifySeaTalkSignature accepts sha256(body+secret) and rejects anything else", () => {
  const body = Buffer.from('{"event_id":"1"}');
  const sig = crypto.createHash("sha256").update(Buffer.concat([body, Buffer.from("s3cret")])).digest("hex");
  assert.equal(verifySeaTalkSignature(body, "s3cret", sig), true);
  assert.equal(verifySeaTalkSignature(body, "other", sig), false);
  assert.equal(verifySeaTalkSignature(Buffer.from("{}"), "s3cret", sig), false);
  assert.equal(verifySeaTalkSignature(body, "s3cret", "zz"), false);
  assert.equal(verifySeaTalkSignature(body, "s3cret", ""), false);
});

const baseCfg = ConfigSchema.parse({ seatalk: { appId: "a", appSecret: "b" }, orca: { bot: "x" } });

test("config defaults are closed: DMs allowlist, groups disabled, websocket", () => {
  assert.equal(baseCfg.seatalk.mode, "websocket");
  assert.equal(baseCfg.access.dmPolicy, "allowlist");
  assert.equal(baseCfg.access.groupPolicy, "disabled");
  assert.equal(baseCfg.seatalk.webhook.port, 8080);
  assert.equal(baseCfg.behavior.threadSessions, true);
});

test("loadConfig requires a signing secret in webhook mode and reads env secrets", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-seatalk-"));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify({ seatalk: { mode: "webhook" }, orca: { bot: "b" } }));
  const saved = { ...process.env };
  try {
    process.env.SEATALK_APP_ID = "id";
    process.env.SEATALK_APP_SECRET = "secret";
    delete process.env.SEATALK_SIGNING_SECRET;
    assert.throws(() => loadConfig(file), /signingSecret/);
    process.env.SEATALK_SIGNING_SECRET = "sig";
    const cfg = loadConfig(file);
    assert.equal(cfg.seatalk.appSecret, "secret");
    assert.equal(cfg.seatalk.signingSecret, "sig");
  } finally {
    process.env = saved;
  }
});

const dmEvent = (code: string, email?: string) =>
  parseInboundEvent({
    event_id: "e1",
    event_type: "message_from_bot_subscriber",
    timestamp: 1,
    app_id: "a",
    event: { seatalk_id: "s", employee_code: code, email, message: { message_id: "m1", tag: "text", text: { content: "hi" } } },
  })!;

const groupEvent = (opts: { thread?: string; senderType?: number } = {}) =>
  parseInboundEvent({
    event_id: "e2",
    event_type: "new_mentioned_message_received_from_group_chat",
    timestamp: 1,
    app_id: "a",
    event: {
      group_id: "g1",
      message: {
        message_id: "m2",
        thread_id: opts.thread,
        tag: "text",
        text: { plain_text: "@bot hi" },
        sender: { seatalk_id: "s", employee_code: "E2", email: "b@x.com", sender_type: opts.senderType },
      },
    },
  });

test("access: allowlist matches employee code or email (case-insensitive); groups closed by default", () => {
  const access = { ...baseCfg.access, allowFrom: ["E1", "Alice@X.com"] };
  assert.equal(checkAccess(access, dmEvent("E1")).allowed, true);
  assert.equal(checkAccess(access, dmEvent("E9", "alice@x.com")).allowed, true);
  assert.equal(checkAccess(access, dmEvent("E9", "eve@x.com")).allowed, false);
  assert.equal(checkAccess({ ...access, dmPolicy: "disabled" }, dmEvent("E1")).allowed, false);
  const g = groupEvent()!;
  assert.equal(checkAccess(access, g).allowed, false);
  assert.equal(checkAccess({ ...access, groupPolicy: "allowlist", groupAllowFrom: ["g1"] }, g).allowed, true);
  assert.equal(checkAccess({ ...access, groupPolicy: "allowlist", groupAllowFrom: ["g2"] }, g).allowed, false);
  assert.equal(
    checkAccess({ ...access, groupPolicy: "open", groupSenderAllowFrom: ["E1"] }, g).allowed,
    false,
  );
});

test("group events from bots are ignored; targets and keys follow threads", () => {
  assert.equal(groupEvent({ senderType: 2 }), null);
  const plain = groupEvent()!;
  assert.deepEqual(replyTargetOf(plain, { groupReplyInThread: false }), { kind: "group", id: "g1", threadId: undefined });
  assert.deepEqual(replyTargetOf(plain, { groupReplyInThread: true }), { kind: "group", id: "g1", threadId: "m2" });
  const threaded = groupEvent({ thread: "t1" })!;
  const t = replyTargetOf(threaded, { groupReplyInThread: false });
  assert.equal(conversationKeyOf(t, { threadSessions: true }), "group:g1:thread:t1");
  assert.equal(conversationKeyOf(t, { threadSessions: false }), "group:g1");
  assert.equal(conversationKeyOf(replyTargetOf(dmEvent("E1"), { groupReplyInThread: true }), { threadSessions: true }), "dm:E1");
});

test("extractReply takes the last assistant message after this turn's prompt", () => {
  const ref = "dm:E1#m5";
  const entries: AgentReadEntry[] = [
    { kind: "message", role: "user", text: "old\nseatalk-ref: dm:E1#m1" },
    { kind: "message", role: "assistant", text: "old answer" },
    { kind: "message", role: "user", text: `new\nseatalk-ref: ${ref}` },
    { kind: "message", role: "assistant", text: "Let me check." },
    { kind: "tool", name: "shell" },
    { kind: "message", role: "assistant", text: "Final answer" },
  ];
  assert.deepEqual(extractReply(entries, ref), { text: "Final answer", shortened: false, pending: [] });
  assert.equal(extractReply(entries.slice(0, 3), ref).text, null);
});

test("extractReply falls back to the last user message when the prompt scrolled away", () => {
  const entries: AgentReadEntry[] = [
    { kind: "tool", name: "shell" },
    { kind: "message", role: "assistant", text: "Done", shortened: true },
    { kind: "question", text: "Proceed?", pending: true },
  ];
  assert.deepEqual(extractReply(entries, "missing"), { text: "Done", shortened: true, pending: ["Proceed?"] });
});

test("buildTurnPrompt carries the ref, the sender and the reply rules", () => {
  const p = buildTurnPrompt({
    ref: "group:g1#m2",
    senderCode: "E2",
    senderEmail: "b@x.com",
    target: { kind: "group", id: "g1", threadId: "t1" },
    groupName: "Team",
    sentAt: 1_700_000_000,
    body: "hi",
    attachments: [{ path: "/tmp/a.png", kind: "image", contentType: "image/png" }],
    firstInChat: true,
  });
  assert.match(p, /seatalk-ref: group:g1#m2$/);
  assert.match(p, /b@x\.com \(employee code E2\)/);
  assert.match(p, /"Team"/);
  assert.match(p, /\/tmp\/a\.png/);
  assert.match(p, /NO_REPLY/);
  assert.match(p, /not your owner/);
  assert.match(p, /scheduled run or a reminder/);
  assert.match(p, /seatalk_send_message tool \(to: "group:g1", threadId: "t1"\)/);
});

test("send tools may only reach the people and groups allowed to message the bot", () => {
  const access = {
    ...baseCfg.access,
    allowFrom: ["a@x.com"],
    groupPolicy: "allowlist" as const,
    groupAllowFrom: ["g1"],
  };
  assert.equal(checkSendTarget(access, { kind: "group", id: "g1" }).allowed, true);
  assert.equal(checkSendTarget(access, { kind: "group", id: "g2" }).allowed, false);
  assert.equal(checkSendTarget({ ...access, groupPolicy: "disabled" }, { kind: "group", id: "g1" }).allowed, false);
  assert.equal(checkSendTarget({ ...access, groupPolicy: "open" }, { kind: "group", id: "g9" }).allowed, true);
  assert.equal(checkSendTarget(access, { kind: "dm", id: "E1", email: "A@x.com" }).allowed, true);
  assert.equal(checkSendTarget(access, { kind: "dm", id: "E1" }).allowed, false);
  assert.equal(checkSendTarget(access, { kind: "dm", id: "E1" }, ["E1"]).allowed, true);
  assert.equal(checkSendTarget(access, { kind: "dm", id: "E2" }, ["E1"]).allowed, false);
  assert.equal(checkSendTarget({ ...access, dmPolicy: "open" }, { kind: "dm", id: "E2" }).allowed, true);
});

test("thread context keeps what came after the bot's last message and before this turn", () => {
  const msg = (t: number, text: string, bot = false, tag = "text") => ({
    message_sent_time: t,
    tag,
    text: { plain_text: text },
    file: { filename: "a.log" },
    sender: bot ? { sender_type: 2 } : { sender_type: 1, email: "u@x.com" },
  });
  const thread = [msg(5, "later"), msg(1, "old question"), msg(2, "old answer", true), msg(3, "chat"), msg(4, "", false, "file"), msg(6, "@bot now")];
  const ctx = renderThreadContext(thread, 6)!;
  assert.match(ctx, /^<thread-context note=/);
  assert.doesNotMatch(ctx, /old question|old answer|@bot now/);
  assert.match(ctx, /u@x\.com .*\] chat\n.*\[file: a\.log\]\n.*later/);
  assert.equal(renderThreadContext([msg(1, "q"), msg(2, "a", true)], 3), null);
  assert.match(renderThreadContext([msg(1, "a"), msg(2, "b"), msg(3, "c")], 9, 2)!, /\(1 earlier messages left out\)\n.*\] b\n.*\] c\n/);
});
