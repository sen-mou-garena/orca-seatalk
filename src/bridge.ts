import * as path from "node:path";
import type { Config } from "./config.ts";
import { errorText, logger } from "./log.ts";
import { type BotSessions } from "./orca/bot-sessions.ts";
import { OrcaCliError, type AgentReadEntry, type AgentWaitResult, type OrcaCli } from "./orca/orca-cli.ts";
import { buildTurnPrompt, extractReply, isNoReply, renderProgress } from "./prompt.ts";
import { PlainResponder, StreamResponder, type Responder } from "./responder.ts";
import { checkAccess } from "./seatalk/access.ts";
import type { SeaTalkClient } from "./seatalk/client.ts";
import {
  ContentResolver,
  conversationKeyOf,
  parseInboundEvent,
  renderThreadContext,
  replyTargetOf,
  type InboundMessage,
  type ResolvedAttachment,
} from "./seatalk/inbound.ts";
import type { SeaTalkEvent, SeaTalkTarget } from "./seatalk/types.ts";

const DEDUP_TTL_MS = 30 * 60 * 1000;
const TYPING_REFRESH_MS = 3000;
const MAX_CONCURRENT_TURNS = 4;
/** How much of a thread is read for context: pages of this size, at most this many. */
const THREAD_PAGE_SIZE = 100;
const THREAD_MAX_PAGES = 5;
/** Codes `orca agent send` refuses with when the chat is gone, so a new one should be started. */
const CHAT_GONE_CODES = new Set(["agent_unknown", "agent_invalid_id"]);

type Verdict = AgentWaitResult | { status: "deadline" };

/** The bot turn a conversation is waiting on, which DM messages may be steered into. */
type ActiveTurn = {
  sessionId: string;
  /** False once the turn's own wait has ended: later messages make the next turn instead. */
  open: boolean;
  /** Messages steered into this turn, oldest first. */
  steers: Array<{ ref: string; requestId: string }>;
};

type Conversation = {
  key: string;
  kind: "dm" | "group";
  pending: InboundMessage[];
  timer: NodeJS.Timeout | null;
  running: boolean;
  active: ActiveTurn | null;
  /** Steers in flight, one at a time, in arrival order. */
  steering: Promise<void>;
};

class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
  }
  async acquire(): Promise<() => void> {
    if (this.active >= this.max) await new Promise<void>((r) => this.queue.push(r));
    this.active++;
    return () => {
      this.active--;
      this.queue.shift()?.();
    };
  }
}

/** Moves SeaTalk messages into Orca bot chats and the bot's replies back, one turn at a time per conversation. */
export class Bridge {
  private readonly cfg: Config;
  private readonly client: SeaTalkClient;
  private readonly orca: OrcaCli;
  private readonly sessions: BotSessions;
  private readonly resolver: ContentResolver;
  private readonly seen = new Map<string, number>();
  private readonly conversations = new Map<string, Conversation>();
  private readonly groupNames = new Map<string, string | null>();
  private readonly turns = new Semaphore(MAX_CONCURRENT_TURNS);
  private readonly log = logger("bridge");

  constructor(opts: { cfg: Config; client: SeaTalkClient; orca: OrcaCli; sessions: BotSessions }) {
    this.cfg = opts.cfg;
    this.client = opts.client;
    this.orca = opts.orca;
    this.sessions = opts.sessions;
    this.resolver = new ContentResolver(opts.client, path.join(opts.cfg.dataDir, "media"), opts.cfg.seatalk.mediaAllowHosts);
  }

  /** Called by the gateway for every SeaTalk event; never throws. */
  handleEvent = (event: SeaTalkEvent): void => {
    try {
      this.onEvent(event);
    } catch (err) {
      this.log.error("event failed", { eventType: event?.event_type, err: errorText(err) });
    }
  };

  private onEvent(event: SeaTalkEvent): void {
    if (!event?.event_id || this.isDuplicate(event.event_id)) return;
    const msg = parseInboundEvent(event);
    if (!msg) {
      this.log.info("event", { eventType: event.event_type, groupId: (event.event as { group_id?: string })?.group_id });
      return;
    }
    if (msg.chat === "group" && !msg.mentioned && this.cfg.behavior.threadRequireMention) {
      this.log.info("thread message ignored: bot not mentioned", { groupId: msg.groupId, sender: msg.senderCode, eventType: event.event_type });
      return;
    }
    // A mention inside a thread may come both as a mention and as a thread message.
    if (msg.chat === "group" && this.isDuplicate(`message:${msg.message.message_id}`)) return;
    const access = checkAccess(this.cfg.access, msg);
    if (!access.allowed) {
      this.log.warn("message refused", { chat: msg.chat, sender: msg.senderCode, groupId: msg.groupId, reason: access.reason });
      if (msg.chat === "dm" && this.cfg.access.denyReply) {
        const target = replyTargetOf(msg, this.cfg.behavior);
        this.client.sendText(target, this.cfg.access.denyReply).catch(() => {});
      }
      return;
    }
    const target = replyTargetOf(msg, this.cfg.behavior);
    const key = conversationKeyOf(target, this.cfg.behavior);
    this.log.info("message", { key, sender: msg.senderCode, tag: msg.message.tag, eventType: event.event_type });
    let conv = this.conversations.get(key);
    if (!conv) {
      conv = { key, kind: target.kind, pending: [], timer: null, running: false, active: null, steering: Promise.resolve() };
      this.conversations.set(key, conv);
    }
    conv.pending.push(msg);
    this.schedule(conv);
  }

  private isDuplicate(eventId: string): boolean {
    const now = Date.now();
    if (this.seen.size > 2000) {
      for (const [id, at] of this.seen) if (now - at > DEDUP_TTL_MS) this.seen.delete(id);
    }
    if (this.seen.has(eventId)) return true;
    this.seen.set(eventId, now);
    return false;
  }

  private schedule(conv: Conversation): void {
    if (conv.running && !this.canSteer(conv)) return; // picked up when the running turn ends
    if (conv.timer) clearTimeout(conv.timer);
    conv.timer = setTimeout(() => {
      conv.timer = null;
      if (conv.running) this.steer(conv);
      else void this.drain(conv);
    }, this.cfg.behavior.debounceMs);
  }

  /** DMs with their own bot chat steer new messages into the running turn. Groups never do: there,
   *  someone else's message would change what the bot is doing for the first asker. */
  private canSteer(conv: Conversation): boolean {
    return (
      conv.kind === "dm" &&
      this.cfg.behavior.steerDm &&
      this.cfg.orca.sessions === "per-conversation" &&
      conv.active?.open === true
    );
  }

  /** Sends the pending messages into the running turn. Whatever cannot be steered stays pending
   *  and becomes the next turn. */
  private steer(conv: Conversation): void {
    conv.steering = conv.steering.then(async () => {
      const active = conv.active;
      if (!active?.open || !this.canSteer(conv) || conv.pending.length === 0) return;
      const batch = conv.pending.splice(0);
      try {
        const first = batch[0]!;
        const last = batch[batch.length - 1]!;
        const target = replyTargetOf(last, this.cfg.behavior);
        const { body, attachments, multipleSenders } = await this.collect(batch);
        if (!active.open) {
          conv.pending.unshift(...batch);
          return;
        }
        const ref = `${conv.key}#${last.message.message_id}`;
        const prompt = buildTurnPrompt({
          ref,
          senderCode: first.senderCode,
          senderEmail: first.senderEmail,
          target,
          sentAt: last.sentAt,
          multipleSenders,
          body,
          attachments,
          firstInChat: false,
          steer: true,
        });
        const requestId = await this.orca.send(active.sessionId, prompt, { now: true });
        active.steers.push({ ref, requestId });
        this.log.info("steered into running turn", { key: conv.key, sessionId: active.sessionId, requestId, messages: batch.length });
      } catch (err) {
        this.log.warn("steer failed; the message waits for the next turn", { key: conv.key, err: errorText(err) });
        conv.pending.unshift(...batch);
      }
    });
  }

  private async drain(conv: Conversation): Promise<void> {
    if (conv.running || conv.pending.length === 0) return;
    conv.running = true;
    const release = await this.turns.acquire();
    try {
      while (conv.pending.length > 0) {
        const batch = conv.pending.splice(0);
        await this.runTurn(conv, batch).catch(async (err) => {
          this.log.error("turn failed", { key: conv.key, err: errorText(err) });
          const target = replyTargetOf(batch[batch.length - 1] ?? batch[0]!, this.cfg.behavior);
          await this.status(target, `Sorry, I couldn't pass that to the Orca bot: ${errorText(err)}`);
        });
      }
    } finally {
      release();
      conv.running = false;
      if (conv.pending.length > 0) this.schedule(conv);
      else if (!conv.timer) this.conversations.delete(conv.key);
    }
  }

  private async runTurn(conv: Conversation, batch: InboundMessage[]): Promise<void> {
    const first = batch[0];
    if (!first) return;
    const last = batch[batch.length - 1] ?? first;
    // Without thread sessions one chat spans threads: answer where the newest message was.
    const target = replyTargetOf(last, this.cfg.behavior);
    const collected = await this.collect(batch);
    const { attachments, multipleSenders } = collected;
    const context = await this.threadContext(target, first);
    const body = context ? `${context}\n\n${collected.body}` : collected.body;
    const groupName = target.kind === "group" ? await this.groupName(target.id) : undefined;
    const ref = `${conv.key}#${last.message.message_id}`;
    const label = target.kind === "dm" ? `DM ${first.senderEmail ?? first.senderCode}` : `group ${groupName ?? target.id}`;

    const typing = this.startTyping(target);
    const options = { statusReplies: this.cfg.behavior.statusReplies, quote: this.quoteFor(target, last) };
    const responder: Responder = this.cfg.behavior.streaming
      ? new StreamResponder(this.client, target, options)
      : new PlainResponder(this.client, target, options);
    try {
      let session = await this.sessions.ensure(conv.key, label);
      const prompt = (firstInChat: boolean) =>
        buildTurnPrompt({
          ref,
          senderCode: first.senderCode,
          senderEmail: first.senderEmail,
          target,
          groupName,
          sentAt: last.sentAt,
          multipleSenders,
          body,
          attachments,
          firstInChat,
        });
      let requestId: string;
      try {
        requestId = await this.orca.send(session.sessionId, prompt(session.isNew));
      } catch (err) {
        if (session.isNew || !(err instanceof OrcaCliError) || !CHAT_GONE_CODES.has(err.code ?? "")) throw err;
        this.log.warn("bot chat gone, starting a new one", { key: conv.key, sessionId: session.sessionId, code: err.code });
        this.sessions.forget(conv.key);
        session = await this.sessions.ensure(conv.key, label);
        requestId = await this.orca.send(session.sessionId, prompt(true));
      }
      this.log.info("sent to bot", { key: conv.key, sessionId: session.sessionId, requestId, messages: batch.length });
      const active: ActiveTurn = { sessionId: session.sessionId, open: true, steers: [] };
      conv.active = active;
      // Messages that came in while this turn was being set up join it too.
      if (conv.pending.length > 0 && this.canSteer(conv)) this.steer(conv);

      const deadline = Date.now() + this.cfg.orca.turnTimeoutSec * 1000;
      const polling = this.cfg.behavior.streaming
        ? this.pollProgress(session.sessionId, ref, responder, typing)
        : null;
      let verdict: Verdict;
      try {
        verdict = await this.waitForTurn(requestId, responder, deadline);
      } finally {
        active.open = false;
        await polling?.stop();
        await conv.steering;
      }
      const segments = await this.settleSteers(active, { ref, verdict }, responder, deadline);
      typing.stop();
      const anyDone = segments.some((s) => s.verdict.status === "done");
      const entries = anyDone ? ((await this.orca.read(session.sessionId, 100)).entries ?? []) : [];
      for (const [i, seg] of segments.entries()) {
        // A steer that missed the turn and ran as its own gets its own reply.
        const out = i === 0 ? responder : new PlainResponder(this.client, target, this.cfg.behavior);
        await this.deliver(entries, seg.ref, segments[i + 1]?.ref, seg.verdict, out);
      }
    } catch (err) {
      // A stream left open would show progress forever; settle it on the error instead.
      if (responder.showing) {
        await responder.status(`Sorry, I couldn't finish passing that to the Orca bot: ${errorText(err)}`);
        this.log.error("turn failed", { key: conv.key, err: errorText(err) });
        return;
      }
      throw err;
    } finally {
      conv.active = null;
      typing.stop();
      await responder.close();
    }
  }

  /** When only @mentions in a group thread reach the bot, the rest of the thread since its last
   *  reply comes along as context. Reading the thread is best effort. */
  private async threadContext(target: SeaTalkTarget, first: InboundMessage): Promise<string | null> {
    const b = this.cfg.behavior;
    const threadId = first.message.thread_id;
    if (target.kind !== "group" || !threadId || !b.threadRequireMention || !b.threadContext) return null;
    try {
      const messages: Record<string, unknown>[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < THREAD_MAX_PAGES; page++) {
        const res = (await this.client.getThread({ ...target, threadId }, { pageSize: THREAD_PAGE_SIZE, cursor })) as {
          thread_messages?: Record<string, unknown>[];
          next_cursor?: string;
        };
        messages.push(...(res.thread_messages ?? []));
        cursor = res.next_cursor || undefined;
        if (!cursor) break;
      }
      return renderThreadContext(messages, first.sentAt);
    } catch (err) {
      this.log.warn("thread context unavailable", { groupId: target.id, threadId, err: errorText(err) });
      return null;
    }
  }

  /** In a group the reply quotes the message it answers, also when that message is the root of the
   *  thread the reply starts. */
  private quoteFor(target: SeaTalkTarget, answered: InboundMessage): string | undefined {
    if (target.kind !== "group" || !this.cfg.behavior.groupQuoteReply) return undefined;
    return answered.message.message_id;
  }

  /** Waits for the messages steered into a turn. A steer normally joins the running turn and ends
   *  with it; one that reached Orca just after the turn ended ran as a turn of its own, and starts a
   *  new reply segment. */
  private async settleSteers(
    active: ActiveTurn,
    head: { ref: string; verdict: Verdict },
    responder: Responder,
    deadline: number,
  ): Promise<Array<{ ref: string; verdict: Verdict }>> {
    const segments = [head];
    for (const s of active.steers) {
      const v = await this.waitForTurn(s.requestId, responder, deadline);
      const current = segments[segments.length - 1]!;
      if (v.status === "done" && v.turn === "own") segments.push({ ref: s.ref, verdict: v });
      else if (v.status === "done") current.verdict = current.verdict.status === "done" ? v : current.verdict;
      else if (v.status === "deadline") current.verdict = v;
      else this.log.warn("steered message not answered", { requestId: s.requestId, status: v.status });
    }
    return segments;
  }

  /** Reads the bot's chat every `streamPollMs` while the turn runs and streams what it shows. */
  private pollProgress(
    sessionId: string,
    ref: string,
    responder: Responder,
    typing: { stop: () => void },
  ): { stop: () => Promise<void> } {
    let stopped = false;
    let wake: (() => void) | null = null;
    const loop = (async () => {
      while (!stopped) {
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, this.cfg.behavior.streamPollMs);
        });
        if (stopped) break;
        try {
          const history = await this.orca.read(sessionId, 30);
          if (stopped) break;
          await responder.progress(renderProgress(history.entries ?? [], ref));
          if (responder.showing) typing.stop();
        } catch (err) {
          this.log.debug("progress read failed", { err: errorText(err) });
        }
      }
    })();
    return {
      stop: async () => {
        stopped = true;
        wake?.();
        await loop;
      },
    };
  }

  private async collect(batch: InboundMessage[]): Promise<{ body: string; attachments: ResolvedAttachment[]; multipleSenders: boolean }> {
    const senders = new Set(batch.map((m) => m.senderCode));
    const multipleSenders = senders.size > 1;
    const parts: string[] = [];
    const attachments: ResolvedAttachment[] = [];
    const quoted = new Set<string>();
    for (const m of batch) {
      const qid = m.message.quoted_message_id;
      if (qid && !quoted.has(qid)) {
        quoted.add(qid);
        const q = await this.resolver.resolveQuoted(qid);
        if (q) {
          parts.push(q.text);
          attachments.push(...q.attachments);
        }
      }
      const r = await this.resolver.resolve(m.message);
      attachments.push(...r.attachments);
      if (r.text) parts.push(multipleSenders ? `[${m.senderEmail ?? m.senderCode}] ${r.text}` : r.text);
    }
    return { body: parts.join("\n"), attachments, multipleSenders };
  }

  private async waitForTurn(requestId: string, responder: Responder, deadline: number): Promise<Verdict> {
    let toldBlocked = false;
    for (;;) {
      const remaining = Math.floor((deadline - Date.now()) / 1000);
      if (remaining <= 0) return { status: "deadline" };
      // Short waits while streaming, so a block on the owner is noticed soon.
      const slice = this.cfg.behavior.streaming ? Math.min(60, remaining) : Math.min(600, remaining);
      const r = await this.orca.wait(requestId, slice);
      if (r.status !== "timed_out") return r;
      if (r.blockedOn && !toldBlocked) {
        toldBlocked = true;
        await responder.notice(
          r.blockedOn === "permission"
            ? "The bot is waiting for its owner to approve an action in Orca."
            : "The bot asked its owner a question in Orca and is waiting for the answer.",
        );
      }
    }
  }

  private async deliver(
    entries: readonly AgentReadEntry[],
    ref: string,
    endRef: string | undefined,
    verdict: Verdict,
    responder: Responder,
  ): Promise<void> {
    if (verdict.status === "deadline") {
      await responder.status(`The bot is still working after ${Math.round(this.cfg.orca.turnTimeoutSec / 60)} minutes; I stopped waiting. Its owner can see the result in Orca.`);
      return;
    }
    if (verdict.status !== "done") {
      const reason = "reason" in verdict ? verdict.reason : verdict.status;
      this.log.warn("turn not done", { status: verdict.status, reason });
      await responder.status(`The bot did not answer (${verdict.status}: ${reason}).`);
      return;
    }
    const reply = extractReply(entries, ref, endRef);
    if (reply.text && !isNoReply(reply.text)) {
      const text = reply.shortened ? `${reply.text}\n\n_(reply shortened; the full answer is in Orca)_` : reply.text;
      await responder.final(text);
      this.log.info("replied", { chars: text.length, outcome: verdict.outcome, streamed: responder.showing });
      return;
    }
    if (verdict.outcome !== "success") {
      await responder.status(verdict.outcome === "cancellation" ? "The bot's turn was cancelled." : "The bot's turn failed before it answered.");
    } else if (reply.pending.length > 0) {
      await responder.status("The bot is waiting on its owner in Orca before it can answer.");
    } else {
      this.log.info("no reply posted", { noReply: reply.text !== null });
    }
  }

  private async status(target: SeaTalkTarget, text: string): Promise<void> {
    if (!this.cfg.behavior.statusReplies) return;
    await this.client.sendText(target, text, "plain").catch((err) => this.log.warn("status reply failed", { err: errorText(err) }));
  }

  private startTyping(target: SeaTalkTarget): { stop: () => void } {
    if (!this.cfg.behavior.typingIndicator) return { stop: () => {} };
    const until = Date.now() + this.cfg.behavior.typingMaxSec * 1000;
    let failed = 0;
    const tick = () => {
      if (Date.now() > until || failed >= 3) {
        clearInterval(timer);
        return;
      }
      this.client.setTyping(target).catch((err) => {
        failed++;
        this.log.debug("typing failed", { err: errorText(err) });
      });
    };
    const timer = setInterval(tick, TYPING_REFRESH_MS);
    tick();
    return { stop: () => clearInterval(timer) };
  }

  private async groupName(groupId: string): Promise<string | undefined> {
    if (!this.groupNames.has(groupId)) {
      try {
        const info = await this.client.getGroupInfo(groupId);
        this.groupNames.set(groupId, findString(info, ["group_name", "name"]) ?? null);
      } catch (err) {
        this.log.debug("group info unavailable", { groupId, err: errorText(err) });
        this.groupNames.set(groupId, null);
      }
    }
    return this.groupNames.get(groupId) ?? undefined;
  }
}

function findString(obj: unknown, keys: string[], depth = 0): string | undefined {
  if (!obj || typeof obj !== "object" || depth > 2) return undefined;
  const rec = obj as Record<string, unknown>;
  for (const k of keys) if (typeof rec[k] === "string" && rec[k]) return rec[k] as string;
  for (const v of Object.values(rec)) {
    const found = findString(v, keys, depth + 1);
    if (found) return found;
  }
  return undefined;
}
