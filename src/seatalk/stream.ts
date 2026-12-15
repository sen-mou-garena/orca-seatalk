import { errorText, logger } from "../log.ts";
import type { SeaTalkClient } from "./client.ts";
import type { SeaTalkTarget } from "./types.ts";

/** SeaTalk caps a stream's whole content at 4096 characters. */
export const STREAM_TEXT_LIMIT = 4000;
/** SeaTalk ends a stream that gets no update for 30 s. */
const KEEPALIVE_MS = 20_000;

/** Keeps a progress view inside the stream limit by dropping its oldest text. */
export function clampStreamText(text: string, limit = STREAM_TEXT_LIMIT): string {
  if (text.length <= limit) return text;
  const tail = text.slice(text.length - (limit - 2));
  const cut = tail.indexOf("\n");
  return `…\n${cut >= 0 && cut < 400 ? tail.slice(cut + 1) : tail}`;
}

/** One SeaTalk streaming message: init_stream, then whole-content snapshots with seq 1, 2, 3…,
 *  then a final snapshot with finish. Calls run one at a time in order; any failure marks the
 *  stream broken so the caller falls back to ordinary messages. */
export class StreamingMessage {
  private readonly client: SeaTalkClient;
  private readonly target: SeaTalkTarget;
  private readonly keepaliveMs: number;
  private streamId: string | null = null;
  private seq = 0;
  private chain: Promise<void> = Promise.resolve();
  private lastSent = "";
  private lastAt = 0;
  private keepalive: NodeJS.Timeout | null = null;
  private finished = false;
  broken = false;
  private readonly log = logger("stream");

  constructor(client: SeaTalkClient, target: SeaTalkTarget, opts: { keepaliveMs?: number } = {}) {
    this.client = client;
    this.target = target;
    this.keepaliveMs = opts.keepaliveMs ?? KEEPALIVE_MS;
  }

  get started(): boolean {
    return this.streamId !== null;
  }

  /** Whether it can still take updates. */
  get open(): boolean {
    return this.streamId !== null && !this.broken && !this.finished;
  }

  async start(initial: string, quote?: string): Promise<boolean> {
    if (this.streamId || this.broken) return this.open;
    const text = clampStreamText(initial);
    try {
      this.streamId = await this.client.initStream(this.target, text, quote);
    } catch (err) {
      this.broken = true;
      this.log.warn("init_stream failed; falling back to plain messages", { err: errorText(err) });
      return false;
    }
    this.lastSent = text;
    this.lastAt = Date.now();
    this.keepalive = setInterval(() => {
      if (this.open && Date.now() - this.lastAt >= this.keepaliveMs) void this.push(this.lastSent, false);
    }, Math.min(5000, this.keepaliveMs));
    this.keepalive.unref?.();
    return true;
  }

  update(content: string): Promise<void> {
    const text = clampStreamText(content);
    if (!this.open || text === this.lastSent) return this.chain;
    return this.push(text, false);
  }

  /** Closes the stream with `content` as the permanent message. False if it could not. */
  async finish(content: string): Promise<boolean> {
    if (!this.open) return false;
    this.finished = true;
    this.stopKeepalive();
    await this.push(clampStreamText(content), true);
    return !this.broken;
  }

  private push(text: string, finish: boolean): Promise<void> {
    const streamId = this.streamId;
    if (!streamId) return this.chain;
    // Recorded now so keepalive and duplicate checks see what is queued, not only what landed.
    this.lastSent = text;
    this.lastAt = Date.now();
    this.chain = this.chain.then(async () => {
      if (this.broken) return;
      const seq = ++this.seq;
      try {
        await this.client.updateStream(this.target, streamId, seq, text, finish);
      } catch (err) {
        this.broken = true;
        this.stopKeepalive();
        this.log.warn("update_stream failed", { seq, finish, err: errorText(err) });
      }
    });
    return this.chain;
  }

  private stopKeepalive(): void {
    if (this.keepalive) clearInterval(this.keepalive);
    this.keepalive = null;
  }

  /** Stops timers without closing the stream (process shutdown). */
  dispose(): void {
    this.stopKeepalive();
  }
}
