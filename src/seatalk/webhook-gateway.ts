import * as crypto from "node:crypto";
import * as http from "node:http";
import { errorText, logger } from "../log.ts";
import type { SeaTalkEvent } from "./types.ts";

const MAX_BODY_BYTES = 1024 * 1024;

/** SeaTalk signs a callback as sha256(rawBody ‖ signingSecret), hex, in the `Signature` header. */
export function verifySeaTalkSignature(rawBody: Buffer, signingSecret: string, signature: string): boolean {
  const expected = crypto
    .createHash("sha256")
    .update(Buffer.concat([rawBody, Buffer.from(signingSecret, "latin1")]))
    .digest();
  const given = Buffer.from(signature, "hex");
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

class TooLarge extends Error {}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy(new TooLarge("body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** Serves SeaTalk's Event Callback until `signal` aborts. Answers the URL verification
 *  challenge, rejects unsigned calls, and acks before `onEvent` runs. */
export async function runWebhookGateway(opts: {
  host: string;
  port: number;
  path: string;
  signingSecret: string;
  onEvent: (event: SeaTalkEvent) => void;
  signal: AbortSignal;
}): Promise<void> {
  const log = logger("webhook");
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (req.method === "GET" && pathname === "/healthz") {
      res.writeHead(200).end("ok");
      return;
    }
    if (req.method !== "POST" || pathname !== opts.path) {
      res.writeHead(404).end("Not Found");
      return;
    }
    try {
      const raw = await readBody(req);
      const signature = req.headers.signature;
      if (typeof signature !== "string" || !verifySeaTalkSignature(raw, opts.signingSecret, signature)) {
        log.warn("signature verification failed");
        res.writeHead(403).end("Forbidden");
        return;
      }
      const body = JSON.parse(raw.toString("utf8")) as SeaTalkEvent;
      if (body.event_type === "event_verification") {
        const challenge = (body.event as { seatalk_challenge?: string })?.seatalk_challenge;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ seatalk_challenge: challenge }));
        log.info("callback URL verified");
        return;
      }
      res.writeHead(200).end("OK");
      opts.onEvent(body);
    } catch (err) {
      log.error("callback failed", { err: errorText(err) });
      if (!res.headersSent) {
        res.writeHead(err instanceof TooLarge ? 413 : 400).end();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => {
      server.off("error", reject);
      log.info("listening", { host: opts.host, port: opts.port, path: opts.path });
      resolve();
    });
  });
  await new Promise<void>((resolve) => {
    const stop = () => server.close(() => resolve());
    if (opts.signal.aborted) stop();
    else opts.signal.addEventListener("abort", stop, { once: true });
  });
}
