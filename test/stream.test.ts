import assert from "node:assert/strict";
import { test } from "node:test";
import { renderProgress } from "../src/prompt.ts";
import { StreamResponder, withoutActivity } from "../src/responder.ts";
import type { SeaTalkClient } from "../src/seatalk/client.ts";
import { clampStreamText, StreamingMessage } from "../src/seatalk/stream.ts";
import type { AgentReadEntry } from "../src/orca/orca-cli.ts";

type Call = { op: string; seq?: number; text: string; finish?: boolean; quote?: string };

function fakeClient(opts: { failInit?: boolean; failUpdateAt?: number } = {}) {
  const calls: Call[] = [];
  const client = {
    initStream: async (_t: unknown, text: string, quote?: string) => {
      if (opts.failInit) throw new Error("streaming not allowed");
      calls.push({ op: "init", text, ...(quote ? { quote } : {}) });
      return "s1";
    },
    updateStream: async (_t: unknown, _id: string, seq: number, text: string, finish: boolean) => {
      if (seq === opts.failUpdateAt) throw new Error("stream expired");
      calls.push({ op: "update", seq, text, finish });
    },
    sendText: async (_t: unknown, text: string, format?: string, quote?: string) => {
      calls.push({ op: format === "plain" ? "plain" : "send", text, ...(quote ? { quote } : {}) });
      return "m";
    },
  } as unknown as SeaTalkClient;
  return { client, calls };
}

const target = { kind: "dm" as const, id: "E1" };

test("StreamingMessage numbers updates from 1, skips repeats, and refuses updates after finish", async () => {
  const { client, calls } = fakeClient();
  const s = new StreamingMessage(client, target);
  assert.equal(await s.start("a"), true);
  await s.update("a");
  await s.update("ab");
  await s.update("abc");
  assert.equal(await s.finish("final"), true);
  await s.update("late");
  assert.deepEqual(calls, [
    { op: "init", text: "a" },
    { op: "update", seq: 1, text: "ab", finish: false },
    { op: "update", seq: 2, text: "abc", finish: false },
    { op: "update", seq: 3, text: "final", finish: true },
  ]);
});

test("StreamingMessage keeps a quiet stream alive before SeaTalk's 30 s cutoff", async () => {
  const { client, calls } = fakeClient();
  const s = new StreamingMessage(client, target, { keepaliveMs: 30 });
  await s.start("working");
  await new Promise((r) => setTimeout(r, 120));
  await s.finish("done");
  const keepalives = calls.filter((c) => c.op === "update" && !c.finish);
  assert.ok(keepalives.length >= 1, "expected a keepalive update");
  assert.ok(keepalives.every((c) => c.text === "working"));
  const seqs = calls.filter((c) => c.seq).map((c) => c.seq);
  assert.deepEqual(seqs, seqs.map((_, i) => i + 1));
});

test("clampStreamText keeps the newest text under the limit", () => {
  const text = Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n");
  const out = clampStreamText(text, 1000);
  assert.ok(out.length <= 1000);
  assert.ok(out.startsWith("…\n"));
  assert.ok(out.endsWith("line 499"));
});

test("StreamResponder settles the stream on the final answer and sends overflow as messages", async () => {
  const { client, calls } = fakeClient();
  const r = new StreamResponder(client, target, { statusReplies: true });
  await r.progress("_⏳ running shell…_");
  assert.equal(r.showing, true);
  await r.progress("Partial answer\n\n_⏳ working…_");
  const long = Array.from({ length: 80 }, (_, i) => `Paragraph ${i} ${"z".repeat(90)}`).join("\n\n");
  await r.final(long);
  await r.close();
  const finish = calls.find((c) => c.finish);
  assert.ok(finish && finish.text.length <= 4000);
  const sends = calls.filter((c) => c.op === "send");
  assert.ok(sends.length >= 1);
  assert.equal([finish!.text, ...sends.map((s) => s.text)].join("\n\n").replace(/\s+/g, " "), long.replace(/\s+/g, " "));
  assert.equal(calls.filter((c) => c.finish).length, 1);
});

test("StreamResponder falls back to plain messages when streaming is refused", async () => {
  const { client, calls } = fakeClient({ failInit: true });
  const r = new StreamResponder(client, target, { statusReplies: true });
  await r.progress("Partial");
  assert.equal(r.showing, false);
  await r.final("Final");
  assert.deepEqual(calls, [{ op: "send", text: "Final" }]);
});

test("StreamResponder resends the whole answer when the stream broke mid-way", async () => {
  const { client, calls } = fakeClient({ failUpdateAt: 2 });
  const r = new StreamResponder(client, target, { statusReplies: true });
  await r.progress("a");
  await r.progress("ab");
  await r.progress("abc"); // seq 2 fails
  await r.final("Final");
  assert.deepEqual(calls.at(-1), { op: "send", text: "Final" });
});

test("StreamResponder ends an open stream on a status line or with no reply", async () => {
  const a = fakeClient();
  const r1 = new StreamResponder(a.client, target, { statusReplies: true });
  await r1.progress("Half done\n\n_⏳ running shell…_");
  await r1.status("The bot's turn failed before it answered.");
  assert.deepEqual(a.calls.at(-1), { op: "update", seq: 1, text: "Half done\n\n_The bot's turn failed before it answered._", finish: true });

  const b = fakeClient();
  const r2 = new StreamResponder(b.client, target, { statusReplies: true });
  await r2.progress("_⏳ working…_");
  await r2.close();
  assert.deepEqual(b.calls.at(-1), { op: "update", seq: 1, text: "_(no reply)_", finish: true });
});

test("renderProgress shows what the bot said and what it is doing", () => {
  const ref = "dm:E1#m1";
  const head: AgentReadEntry[] = [
    { kind: "message", role: "assistant", text: "old" },
    { kind: "message", role: "user", text: `q\nseatalk-ref: ${ref}` },
  ];
  assert.equal(renderProgress(head, ref), "");
  assert.equal(renderProgress([...head, { kind: "tool", name: "shell", state: "running" }], ref), "_⏳ running shell…_");
  assert.equal(
    renderProgress([...head, { kind: "message", role: "assistant", text: "Checking." }, { kind: "tool", name: "shell", state: "completed" }, { kind: "message", role: "assistant", text: "The answer" }], ref),
    "Checking.\n\nThe answer",
  );
  assert.equal(renderProgress([...head, { kind: "message", role: "assistant", text: "NO_RE" }], ref), "_⏳ working…_");
  assert.equal(withoutActivity("Text\n\n_⏳ running shell…_"), "Text");
  assert.equal(withoutActivity("_⏳ working…_"), "");
});

test("StreamResponder quotes only the first message of a reply, also after a refused stream", async () => {
  const group = { kind: "group" as const, id: "g1" };
  const streamed = fakeClient();
  const r = new StreamResponder(streamed.client, group, { statusReplies: true, quote: "q1" });
  await r.progress("working");
  await r.final("x".repeat(5000));
  assert.equal(streamed.calls[0]!.op, "init");
  assert.equal(streamed.calls[0]!.quote, "q1");
  assert.ok(streamed.calls.slice(1).every((c) => c.quote === undefined));

  const refused = fakeClient({ failInit: true });
  const f = new StreamResponder(refused.client, group, { statusReplies: true, quote: "q2" });
  await f.progress("working");
  await f.final("answer");
  assert.deepEqual(refused.calls.map((c) => [c.op, c.quote]), [["send", "q2"]]);
});
