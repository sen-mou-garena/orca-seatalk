import * as crypto from "node:crypto";
import WebSocket from "ws";
import { errorText, logger } from "../log.ts";
import type { SeaTalkEvent } from "./types.ts";

// SeaTalk Open Platform's bot WebSocket endpoint (the official SDK's default). The bot must be
// switched to WebSocket event delivery in its Event Callback settings.
export const SEATALK_WS_URL = "wss://ws-openapi.haiserve.com/ws/bot";

const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_PING_MS = 15_000;
const STALE_TIMEOUT_MS = 75_000;
const MAX_PAYLOAD_BYTES = 1024 * 1024;

type Envelope = {
  cmd: string;
  header?: { app_id?: string; app_secret?: string; token?: string; sid?: string; callback_id?: string; rid?: string };
  data?: unknown;
  code?: number;
  message?: string;
};

export class SeaTalkRegisterRejected extends Error {}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Holds a WebSocket to SeaTalk open until `signal` aborts, reconnecting with backoff. Acks each
 *  event on receipt; `onEvent` runs detached so a slow bot turn never blows the ack window. */
export async function runWebSocketGateway(opts: {
  appId: string;
  appSecret: string;
  onEvent: (event: SeaTalkEvent) => void;
  signal: AbortSignal;
  url?: string;
}): Promise<void> {
  const log = logger("ws");
  const url = opts.url ?? SEATALK_WS_URL;
  let backoff = INITIAL_BACKOFF_MS;

  while (!opts.signal.aborted) {
    const outcome = await new Promise<"retry" | "kicked" | Error>((resolve) => {
      const ws = new WebSocket(url, { maxPayload: MAX_PAYLOAD_BYTES, handshakeTimeout: HANDSHAKE_TIMEOUT_MS });
      let token = "";
      let registered = false;
      let staleMs = STALE_TIMEOUT_MS;
      let pingTimer: NodeJS.Timeout | undefined;
      let staleTimer: NodeJS.Timeout | undefined;
      let settled = false;
      const finish = (value: "retry" | "kicked" | Error) => {
        if (settled) return;
        settled = true;
        clearInterval(pingTimer);
        clearTimeout(staleTimer);
        opts.signal.removeEventListener("abort", onAbort);
        try {
          ws.close();
        } catch {}
        resolve(value);
      };
      const onAbort = () => finish("retry");
      opts.signal.addEventListener("abort", onAbort, { once: true });

      const armStale = () => {
        clearTimeout(staleTimer);
        staleTimer = setTimeout(() => {
          log.warn("connection silent, reconnecting", { timeoutMs: staleMs });
          ws.terminate();
          finish("retry");
        }, staleMs);
      };
      const send = (env: Envelope) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const rid = crypto.randomBytes(16).toString("hex");
        ws.send(JSON.stringify({ ...env, header: { rid, ...env.header } }));
      };

      ws.on("upgrade", (res) => res.socket.setKeepAlive(true, 60_000));
      ws.on("open", () => {
        armStale();
        log.info("connected, registering");
        send({ cmd: "register", header: { app_id: opts.appId, app_secret: opts.appSecret } });
      });
      ws.on("message", (raw, isBinary) => {
        armStale();
        if (isBinary) return;
        let env: Envelope;
        try {
          env = JSON.parse(String(raw)) as Envelope;
        } catch {
          log.warn("invalid frame json");
          return;
        }
        if (!registered) {
          if (env.cmd !== "register") {
            log.warn("unexpected frame before register", { cmd: env.cmd });
            finish(env.cmd === "kick" ? "kicked" : "retry");
            return;
          }
          if ((env.code ?? 0) !== 0 || !env.header?.token) {
            finish(new SeaTalkRegisterRejected(`SeaTalk register rejected: code=${env.code ?? "?"} ${env.message ?? ""}`.trim()));
            return;
          }
          token = env.header.token;
          registered = true;
          backoff = INITIAL_BACKOFF_MS;
          const hb = (env.data as { heartbeat_interval?: number } | undefined)?.heartbeat_interval;
          const pingMs = hb && hb > 0 ? hb * 1000 : DEFAULT_PING_MS;
          staleMs = Math.max(STALE_TIMEOUT_MS, pingMs * 2);
          log.info("registered", { sid: env.header.sid, pingMs });
          pingTimer = setInterval(() => send({ cmd: "ping", header: { token } }), pingMs);
          return;
        }
        switch (env.cmd) {
          case "event": {
            const callbackId = env.header?.callback_id;
            if (env.data) {
              try {
                opts.onEvent(env.data as SeaTalkEvent);
              } catch (err) {
                log.error("event handler threw", { err: errorText(err) });
              }
            }
            if (callbackId) send({ cmd: "ack", header: { token, callback_id: callbackId } });
            break;
          }
          case "pong":
            break;
          case "kick":
            // Usually another process registered the same app: back off fully so two never fight.
            log.warn("connection kicked (another connector running for this app?)", { message: env.message });
            finish("kicked");
            break;
          default:
            log.warn("unknown frame", { cmd: env.cmd, frame: String(raw).slice(0, 500) });
        }
      });
      ws.on("close", (code, reason) => {
        if (registered) log.info("disconnected", { code, reason: String(reason) });
        finish("retry");
      });
      ws.on("error", (err) => {
        log.error("connection error", { err: errorText(err) });
        finish("retry");
      });
    });

    if (outcome instanceof Error) throw outcome;
    if (opts.signal.aborted) break;
    if (outcome === "kicked") backoff = MAX_BACKOFF_MS;
    log.info("reconnecting", { backoffMs: backoff });
    await sleep(backoff, opts.signal);
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  }
}
