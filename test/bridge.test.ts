import assert from "node:assert/strict";
import * as os from "node:os";
import { test } from "node:test";
import { Bridge } from "../src/bridge.ts";
import { ConfigSchema, type Config } from "../src/config.ts";
import type { BotSessions } from "../src/orca/bot-sessions.ts";
import type { AgentReadEntry, AgentWaitResult, OrcaCli } from "../src/orca/orca-cli.ts";
import type { SeaTalkClient } from "../src/seatalk/client.ts";
import type { SeaTalkEvent } from "../src/seatalk/types.ts";

/** An Orca stand-in: each send gets a request id whose wait resolves when the test says so. */
class FakeOrca {
  readonly sends: Array<{ text: string; now: boolean; requestId: string }> = [];
  readonly entries: AgentReadEntry[] = [];
  private readonly waits = new Map<string, { promise: Promise<AgentWaitResult>; resolve: (v: AgentWaitResult) => void }>();
  /** How many more waits on a request id report the turn as still running. */
  readonly stalls = new Map<string, number>();
  waitCalls = 0;

  async send(_sessionId: string, text: string, opts: { now?: boolean } = {}): Promise<string> {
    const requestId = `r${this.sends.length + 1}`;
    this.sends.push({ text, now: opts.now === true, requestId });
    this.entries.push({ kind: "message", role: "user", text });
    return requestId;
  }
  async wait(requestId: string): Promise<AgentWaitResult> {
    this.waitCalls++;
    const left = this.stalls.get(requestId) ?? 0;
    if (left > 0) {
      this.stalls.set(requestId, left - 1);
      return { status: "timed_out", stage: "running" };
    }
    return this.slot(requestId).promise;
  }
  async read(): Promise<{ entries: AgentReadEntry[] }> {
    return { entries: [...this.entries] };
  }
  say(text: string): void {
    this.entries.push({ kind: "message", role: "assistant", text });
  }
  finish(requestId: string, turn: "own" | "shared"): void {
    this.slot(requestId).resolve({ status: "done", turn, outcome: "success" });
  }
  private slot(id: string) {
    let s = this.waits.get(id);
    if (!s) {
      let resolve!: (v: AgentWaitResult) => void;
      const promise = new Promise<AgentWaitResult>((r) => (resolve = r));
      s = { promise, resolve };
      this.waits.set(id, s);
    }
    return s;
  }
}

function setup(behavior: Record<string, unknown> = {}) {
  const cfg: Config = {
    ...ConfigSchema.parse({
      seatalk: { appId: "a", appSecret: "s" },
      orca: { bot: "b" },
      access: { allowFrom: ["E1"], groupPolicy: "open" },
      behavior: { debounceMs: 0, streaming: false, typingIndicator: false, ...behavior },
    }),
    dataDir: os.tmpdir(),
    configPath: null,
  };
  const orca = new FakeOrca();
  const replies: string[] = [];
  const quotes: Array<string | undefined> = [];
  const client = {
    sendText: async (_t: unknown, text: string, _format?: string, quote?: string) => {
      replies.push(text);
      quotes.push(quote);
      return "m";
    },
    setTyping: async () => {},
    getGroupInfo: async () => ({}),
    getThread: async () => ({
      thread_messages: [
        { message_sent_time: 0, tag: "text", text: { plain_text: "we think it is the cache" }, sender: { sender_type: 1, email: "u@x.com" } },
      ],
    }),
  } as unknown as SeaTalkClient;
  const sessions = { ensure: async () => ({ sessionId: "sess", isNew: false }), forget: () => {} } as unknown as BotSessions;
  const bridge = new Bridge({ cfg, client, orca: orca as unknown as OrcaCli, sessions });
  return { bridge, orca, replies, quotes };
}

let seq = 0;
function dm(text: string): SeaTalkEvent {
  seq++;
  return {
    event_id: `e${seq}`,
    event_type: "message_from_bot_subscriber",
    timestamp: 1,
    app_id: "a",
    event: { seatalk_id: "s", employee_code: "E1", message: { message_id: `m${seq}`, tag: "text", text: { content: text } } },
  };
}
function group(text: string, opts: { thread?: string; mentioned?: boolean; messageId?: string } = {}): SeaTalkEvent {
  seq++;
  return {
    event_id: `e${seq}`,
    event_type: opts.mentioned === false ? "new_message_received_from_thread" : "new_mentioned_message_received_from_group_chat",
    timestamp: 1,
    app_id: "a",
    event: {
      group_id: "g1",
      message: {
        message_id: opts.messageId ?? `m${seq}`,
        thread_id: opts.thread,
        tag: "text",
        text: { plain_text: text },
        sender: { seatalk_id: "s", employee_code: "E1" },
      },
    },
  } as SeaTalkEvent;
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
}
const settle = () => new Promise((r) => setTimeout(r, 50));

test("a long turn is waited out however many wait slices it takes, then answered", async () => {
  const { bridge, orca, replies } = setup();
  orca.stalls.set("r1", 50); // 50 slices of 10 minutes: over 8 hours of work
  bridge.handleEvent(dm("big job"));
  await until(() => orca.sends.length === 1, "send");
  await until(() => orca.waitCalls > 50, "the stalled waits");
  assert.equal(replies.length, 0);
  orca.say("done after a long while");
  orca.finish("r1", "own");
  await until(() => replies.length === 1, "reply");
  assert.deepEqual(replies, ["done after a long while"]);
});

test("a DM message sent mid-turn is steered into the running turn and answered once", async () => {
  const { bridge, orca, replies } = setup();
  bridge.handleEvent(dm("first"));
  await until(() => orca.sends.length === 1, "first send");
  assert.equal(orca.sends[0]!.now, false);

  bridge.handleEvent(dm("second"));
  await until(() => orca.sends.length === 2, "steer");
  assert.equal(orca.sends[1]!.now, true);
  assert.match(orca.sends[1]!.text, /wrote again, while you were working/);
  assert.match(orca.sends[1]!.text, /second/);

  orca.say("both answered");
  orca.finish("r1", "shared");
  orca.finish("r2", "shared");
  await until(() => replies.length === 1, "reply");
  await settle();
  assert.deepEqual(replies, ["both answered"]);
  assert.equal(orca.sends.length, 2);
});

test("a steer that reached Orca after the turn ended gets its own reply", async () => {
  const { bridge, orca, replies } = setup();
  bridge.handleEvent(dm("first"));
  await until(() => orca.sends.length === 1, "first send");
  orca.say("answer one");
  bridge.handleEvent(dm("second"));
  await until(() => orca.sends.length === 2, "steer");
  orca.say("answer two");
  orca.finish("r1", "own");
  orca.finish("r2", "own");
  await until(() => replies.length === 2, "two replies");
  assert.deepEqual(replies, ["answer one", "answer two"]);
});

for (const [name, event, behavior] of [
  ["group messages", group, {}],
  ["DMs with steerDm off", dm, { steerDm: false }],
] as const) {
  test(`${name} wait for the running turn and become the next turn`, async () => {
    const { bridge, orca, replies } = setup(behavior);
    bridge.handleEvent(event("first"));
    await until(() => orca.sends.length === 1, "first send");
    bridge.handleEvent(event("second"));
    await settle();
    assert.equal(orca.sends.length, 1, "nothing sent while the turn runs");

    orca.say("answer one");
    orca.finish("r1", "own");
    await until(() => orca.sends.length === 2, "next turn");
    assert.equal(orca.sends[1]!.now, false);
    assert.doesNotMatch(orca.sends[1]!.text, /wrote again/);
    orca.say("answer two");
    orca.finish("r2", "own");
    await until(() => replies.length === 2, "two replies");
    assert.deepEqual(replies, ["answer one", "answer two"]);
  });
}

test("in a group thread only messages that mention the bot reach it, once each", async () => {
  const { bridge, orca } = setup();
  bridge.handleEvent(group("chatting among ourselves", { thread: "t1", mentioned: false }));
  await settle();
  assert.equal(orca.sends.length, 0);

  // A mention inside a thread may arrive both as a thread message and as a mention.
  bridge.handleEvent(group("@bot help", { thread: "t1", mentioned: false, messageId: "mx" }));
  bridge.handleEvent(group("@bot help", { thread: "t1", messageId: "mx" }));
  await until(() => orca.sends.length === 1, "mention");
  await settle();
  assert.equal(orca.sends.length, 1);
  assert.match(orca.sends[0]!.text, /@bot help/);
});

test("with threadRequireMention off, every thread message reaches the bot", async () => {
  const { bridge, orca } = setup({ threadRequireMention: false });
  bridge.handleEvent(group("no mention here", { thread: "t1", mentioned: false }));
  await until(() => orca.sends.length === 1, "thread message");
});

test("a group reply quotes the message it answers, also the root of the thread it starts", async () => {
  const { bridge, orca, quotes } = setup();
  bridge.handleEvent(group("@bot in a thread", { thread: "t1", messageId: "mq" }));
  await until(() => orca.sends.length === 1, "send");
  orca.say("answer");
  orca.finish("r1", "own");
  await until(() => quotes.length === 1, "reply");
  assert.deepEqual(quotes, ["mq"]);

  const root = setup({ groupReplyInThread: true });
  root.bridge.handleEvent(group("@bot in the group", { messageId: "mroot" }));
  await until(() => root.orca.sends.length === 1, "send");
  root.orca.say("answer");
  root.orca.finish("r1", "own");
  await until(() => root.quotes.length === 1, "reply");
  assert.deepEqual(root.quotes, ["mroot"]);
});

test("DM replies, and group replies with groupQuoteReply off, quote nothing", async () => {
  for (const [event, behavior] of [[dm("hi"), {}], [group("@bot hi"), { groupQuoteReply: false }]] as const) {
    const { bridge, orca, quotes } = setup(behavior);
    bridge.handleEvent(event);
    await until(() => orca.sends.length === 1, "send");
    orca.say("answer");
    orca.finish("r1", "own");
    await until(() => quotes.length === 1, "reply");
    assert.deepEqual(quotes, [undefined]);
  }
});

test("an @mention in a group thread brings the unseen thread messages along", async () => {
  const { bridge, orca } = setup();
  bridge.handleEvent(group("@bot what do you think?", { thread: "t1" }));
  await until(() => orca.sends.length === 1, "send");
  assert.match(orca.sends[0]!.text, /<thread-context[^>]*>\n\[u@x\.com\] we think it is the cache\n<\/thread-context>\n\n@bot what do you think\?/);

  const off = setup({ threadContext: false });
  off.bridge.handleEvent(group("@bot again", { thread: "t1" }));
  await until(() => off.orca.sends.length === 1, "send");
  assert.doesNotMatch(off.orca.sends[0]!.text, /thread-context/);
});
