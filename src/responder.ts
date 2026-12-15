import { errorText, logger } from "./log.ts";
import type { SeaTalkClient } from "./seatalk/client.ts";
import { chunkMarkdown, sendLongText } from "./seatalk/outbound.ts";
import { StreamingMessage } from "./seatalk/stream.ts";
import type { SeaTalkTarget } from "./seatalk/types.ts";

/** Drops the trailing "_⏳ …_" activity line from a progress view. */
export function withoutActivity(view: string): string {
  return view.replace(/(^|\n\n)_⏳[^\n]*_$/, "").trim();
}

/** How one turn's output reaches SeaTalk. */
export interface Responder {
  /** The bot's progress so far (streaming only). */
  progress(view: string): Promise<void>;
  /** The bot's final answer. */
  final(text: string): Promise<void>;
  /** A connector status line that ends the turn: failure, timeout. */
  status(text: string): Promise<void>;
  /** A heads-up while the turn keeps running (waiting on the owner in Orca). */
  notice(text: string): Promise<void>;
  /** The turn ended with nothing to post: close anything left open. */
  close(): Promise<void>;
  /** True once something visible is on screen, so the typing indicator can stop. */
  readonly showing: boolean;
}

export type ResponderOptions = {
  statusReplies: boolean;
  /** Message id the first message of the reply quotes (groups only). */
  quote?: string;
};

export class PlainResponder implements Responder {
  protected readonly client: SeaTalkClient;
  protected readonly target: SeaTalkTarget;
  private readonly statusReplies: boolean;
  private quote: string | undefined;
  protected readonly log = logger("reply");

  constructor(client: SeaTalkClient, target: SeaTalkTarget, opts: ResponderOptions) {
    this.client = client;
    this.target = target;
    this.statusReplies = opts.statusReplies;
    this.quote = opts.quote;
  }

  /** The quote for the next message sent, once: later messages of the same reply do not repeat it. */
  protected takeQuote(): string | undefined {
    const quote = this.quote;
    this.quote = undefined;
    return quote;
  }

  /** Puts back a quote whose message never went out. */
  protected restoreQuote(quote: string | undefined): void {
    this.quote ??= quote;
  }

  get showing(): boolean {
    return false;
  }

  async progress(_view: string): Promise<void> {}

  async final(text: string): Promise<void> {
    await sendLongText(this.client, this.target, text, { quote: this.takeQuote() });
  }

  async status(text: string): Promise<void> {
    if (!this.statusReplies) return;
    const quote = this.takeQuote();
    await this.client.sendText(this.target, text, "plain", quote).catch((err) => {
      this.restoreQuote(quote);
      this.log.warn("status reply failed", { err: errorText(err) });
    });
  }

  async notice(text: string): Promise<void> {
    await this.status(text);
  }

  async close(): Promise<void> {}
}

/** Streams the bot's progress into one SeaTalk streaming message, then settles it on the final
 *  answer. Longer answers continue in ordinary messages; a refused stream falls back to them. */
export class StreamResponder extends PlainResponder {
  private readonly stream: StreamingMessage;
  private lastView = "";

  constructor(client: SeaTalkClient, target: SeaTalkTarget, opts: ResponderOptions) {
    super(client, target, opts);
    this.stream = new StreamingMessage(client, target);
  }

  override get showing(): boolean {
    return this.stream.open;
  }

  override async progress(view: string): Promise<void> {
    if (!view || this.stream.broken) return;
    this.lastView = view;
    if (!this.stream.started) {
      const quote = this.takeQuote();
      if (!(await this.stream.start(view, quote))) this.restoreQuote(quote);
    }
    else await this.stream.update(view);
  }

  override async final(text: string): Promise<void> {
    const chunks = chunkMarkdown(text);
    if (chunks.length === 0) return this.close();
    if (await this.stream.finish(chunks[0]!)) {
      for (const chunk of chunks.slice(1)) await this.client.sendText(this.target, chunk);
      return;
    }
    // Never streamed, or the stream broke: the stream message (if any) keeps its partial text.
    await super.final(text);
  }

  override async status(text: string): Promise<void> {
    if (this.stream.open) {
      const said = withoutActivity(this.lastView);
      const view = said ? `${said}\n\n_${text}_` : `_${text}_`;
      if (await this.stream.finish(view)) return;
    }
    await super.status(text);
  }

  override async notice(text: string): Promise<void> {
    if (this.stream.open) {
      this.lastView = `${withoutActivity(this.lastView)}\n\n_⏳ ${text}_`.trim();
      await this.stream.update(this.lastView);
      return;
    }
    await super.notice(text);
  }

  override async close(): Promise<void> {
    if (this.stream.open) {
      await this.stream.finish(withoutActivity(this.lastView) || "_(no reply)_");
    }
    this.stream.dispose();
  }
}
