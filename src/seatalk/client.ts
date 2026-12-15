import { logger } from "../log.ts";
import type { SeaTalkTarget } from "./types.ts";

const BASE_URL = "https://openapi.seatalk.io";
const HTTP_TIMEOUT_MS = 15_000;
const TOKEN_REFRESH_MARGIN_S = 600;
const RATE_LIMIT_RETRY_DELAYS_MS = [10_000, 60_000];

/** SeaTalk API error codes: 100 = token expired, 101 = rate limited. */
const CODE_TOKEN_EXPIRED = 100;
const CODE_RATE_LIMITED = 101;

export class SeaTalkApiError extends Error {
  readonly code: number | undefined;
  readonly httpStatus: number | undefined;
  constructor(message: string, opts: { code?: number; httpStatus?: number } = {}) {
    super(message);
    this.name = "SeaTalkApiError";
    this.code = opts.code;
    this.httpStatus = opts.httpStatus;
  }
}

type Token = { token: string; expireAt: number };

export type SeaTalkTextFormat = "markdown" | "plain";

export class SeaTalkClient {
  readonly appId: string;
  private readonly appSecret: string;
  private token: Token | null = null;
  private tokenPromise: Promise<Token> | null = null;

  constructor(appId: string, appSecret: string) {
    this.appId = appId;
    this.appSecret = appSecret;
  }

  async getAccessToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    if (this.token && this.token.expireAt - now > TOKEN_REFRESH_MARGIN_S) {
      return this.token.token;
    }
    return (await this.refreshToken()).token;
  }

  async refreshToken(): Promise<Token> {
    this.tokenPromise ??= this.fetchToken().finally(() => {
      this.tokenPromise = null;
    });
    this.token = await this.tokenPromise;
    return this.token;
  }

  private async fetchToken(): Promise<Token> {
    const res = await fetch(`${BASE_URL}/auth/app_access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new SeaTalkApiError(`SeaTalk token request failed: HTTP ${res.status}`, {
        httpStatus: res.status,
      });
    }
    const data = (await res.json()) as {
      code: number;
      app_access_token?: string;
      expire?: number;
      message?: string;
    };
    if (data.code !== 0 || !data.app_access_token || !data.expire) {
      throw new SeaTalkApiError(
        `SeaTalk token error: code=${data.code} ${data.message ?? ""}`.trim(),
        { code: data.code },
      );
    }
    return { token: data.app_access_token, expireAt: data.expire };
  }

  async call<T extends object = Record<string, unknown>>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    attempt = { tokenRetried: false, rateLimited: 0 },
  ): Promise<T & { code: number }> {
    const token = await this.getAccessToken();
    const res = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    const rid = res.headers.get("x-rid") ?? undefined;
    if (!res.ok) {
      throw new SeaTalkApiError(`SeaTalk ${path}: HTTP ${res.status} (x-rid: ${rid})`, {
        httpStatus: res.status,
      });
    }
    const data = (await res.json()) as T & { code: number; message?: string };
    if (data.code === CODE_TOKEN_EXPIRED && !attempt.tokenRetried) {
      await this.refreshToken();
      return this.call<T>(method, path, body, { ...attempt, tokenRetried: true });
    }
    if (data.code === CODE_RATE_LIMITED) {
      const delay = RATE_LIMIT_RETRY_DELAYS_MS[attempt.rateLimited];
      if (delay !== undefined) {
        logger("seatalk").warn("rate limited, retrying", { path, delayMs: delay, rid });
        await new Promise((r) => setTimeout(r, delay));
        return this.call<T>(method, path, body, {
          ...attempt,
          rateLimited: attempt.rateLimited + 1,
        });
      }
    }
    if (data.code !== 0) {
      throw new SeaTalkApiError(
        `SeaTalk ${path}: code=${data.code} ${data.message ?? ""} (x-rid: ${rid})`.trim(),
        { code: data.code },
      );
    }
    return data;
  }

  /** Sends one message (already shaped as SeaTalk's `message` object) and returns its id. */
  async send(target: SeaTalkTarget, message: Record<string, unknown>): Promise<string> {
    const msg = target.threadId ? { ...message, thread_id: target.threadId } : message;
    const res =
      target.kind === "group"
        ? await this.call<{ message_id?: string }>("POST", "/messaging/v2/group_chat", {
            group_id: target.id,
            message: msg,
          })
        : await this.call<{ message_id?: string }>("POST", "/messaging/v2/single_chat", {
            employee_code: target.id,
            message: msg,
          });
    return res.message_id ?? "";
  }

  /** format 1 is Markdown, 2 plain text. `quote` (a message id) shows it as a quoted reply; SeaTalk
   *  supports that in groups only, so it is dropped for DMs. */
  sendText(target: SeaTalkTarget, text: string, format: SeaTalkTextFormat = "markdown", quote?: string) {
    return this.send(target, {
      tag: "text",
      text: { format: format === "markdown" ? 1 : 2, content: text },
      ...quoteField(target, quote),
    });
  }

  sendImage(target: SeaTalkTarget, base64: string) {
    return this.send(target, { tag: "image", image: { content: base64 } });
  }

  sendFile(target: SeaTalkTarget, base64: string, filename: string) {
    return this.send(target, { tag: "file", file: { content: base64, filename } });
  }

  /** Posts a streaming placeholder (SeaTalk 3.67+ renders it progressively) and returns its stream id. */
  async initStream(target: SeaTalkTarget, text: string, quote?: string): Promise<string> {
    const message: Record<string, unknown> = { tag: "text", text: { format: 1, content: text }, ...quoteField(target, quote) };
    if (target.threadId) message.thread_id = target.threadId;
    const res = await this.call<{ stream_id?: string }>(
      "POST",
      target.kind === "group" ? "/messaging/v2/group_chat/init_stream" : "/messaging/v2/single_chat/init_stream",
      {
        ...(target.kind === "group" ? { group_id: target.id } : { employee_code: target.id }),
        ...(target.threadId ? { thread_id: target.threadId } : {}),
        message,
      },
    );
    if (!res.stream_id) throw new SeaTalkApiError("SeaTalk init_stream returned no stream_id");
    return res.stream_id;
  }

  /** Replaces a stream's content with `text` (the whole message so far). `finish` closes it for good. */
  async updateStream(target: SeaTalkTarget, streamId: string, seq: number, text: string, finish: boolean): Promise<void> {
    await this.call(
      "POST",
      target.kind === "group" ? "/messaging/v2/group_chat/update_stream" : "/messaging/v2/single_chat/update_stream",
      {
        ...(target.kind === "group" ? { group_id: target.id } : { employee_code: target.id }),
        stream_id: streamId,
        seq,
        finish,
        message: { text: { format: 1, content: text } },
      },
    );
  }

  async setTyping(target: SeaTalkTarget): Promise<void> {
    const body: Record<string, string> =
      target.kind === "group" ? { group_id: target.id } : { employee_code: target.id };
    if (target.threadId) body.thread_id = target.threadId;
    await this.call(
      "POST",
      target.kind === "group"
        ? "/messaging/v2/group_chat_typing"
        : "/messaging/v2/single_chat_typing",
      body,
    );
  }

  async downloadMedia(url: string): Promise<{ buffer: Buffer; contentType: string }> {
    const token = await this.getAccessToken();
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new SeaTalkApiError(`SeaTalk media download: HTTP ${res.status}`);
    return {
      buffer: Buffer.from(await res.arrayBuffer()),
      contentType: res.headers.get("content-type") ?? "application/octet-stream",
    };
  }

  getMessage(messageId: string) {
    return this.call(
      "GET",
      `/messaging/v2/get_message_by_message_id?message_id=${encodeURIComponent(messageId)}`,
    );
  }

  getGroupHistory(groupId: string, opts: { pageSize?: number; cursor?: string } = {}) {
    const q = new URLSearchParams({ group_id: groupId, page_size: String(opts.pageSize ?? 50) });
    if (opts.cursor) q.set("cursor", opts.cursor);
    return this.call("GET", `/messaging/v2/group_chat/history?${q}`);
  }

  getThread(target: SeaTalkTarget & { threadId: string }, opts: { pageSize?: number; cursor?: string } = {}) {
    const q = new URLSearchParams({ thread_id: target.threadId });
    q.set(target.kind === "group" ? "group_id" : "employee_code", target.id);
    if (opts.pageSize) q.set("page_size", String(opts.pageSize));
    if (opts.cursor) q.set("cursor", opts.cursor);
    const path =
      target.kind === "group"
        ? "/messaging/v2/group_chat/get_thread_by_thread_id"
        : "/messaging/v2/single_chat/get_thread_by_thread_id";
    return this.call("GET", `${path}?${q}`);
  }

  getGroupInfo(groupId: string) {
    return this.call(
      "GET",
      `/messaging/v2/group_chat/info?group_id=${encodeURIComponent(groupId)}`,
    );
  }

  getJoinedGroups(opts: { pageSize?: number; cursor?: string } = {}) {
    const q = new URLSearchParams();
    if (opts.pageSize) q.set("page_size", String(opts.pageSize));
    if (opts.cursor) q.set("cursor", opts.cursor);
    const qs = q.toString();
    return this.call("GET", `/messaging/v2/group_chat/joined${qs ? `?${qs}` : ""}`);
  }

  async employeeCodesByEmail(
    emails: string[],
  ): Promise<Array<{ email: string; employeeCode: string | null; status: number }>> {
    const out: Array<{ email: string; employeeCode: string | null; status: number }> = [];
    for (let i = 0; i < emails.length; i += 500) {
      const data = await this.call<{
        employees?: Array<{ email: string; employee_code: string | null; employee_status: number }>;
      }>("POST", "/contacts/v2/get_employee_code_with_email", { emails: emails.slice(i, i + 500) });
      for (const e of data.employees ?? []) {
        out.push({ email: e.email, employeeCode: e.employee_code, status: e.employee_status });
      }
    }
    return out;
  }
}

/** SeaTalk quotes a message in a reply only in group chats, and only messages from the last 7 days. */
function quoteField(target: SeaTalkTarget, quote: string | undefined): { quoted_message_id?: string } {
  return quote && target.kind === "group" ? { quoted_message_id: quote } : {};
}
