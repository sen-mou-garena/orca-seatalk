import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { SeaTalkClient } from "./client.ts";
import type { SeaTalkTarget } from "./types.ts";

/** SeaTalk caps a text message at 4096 characters; leave room for fence repair. */
export const TEXT_CHUNK_LIMIT = 4000;
/** SeaTalk takes media as base64 up to ~5 MB, so ~3.75 MB raw. */
export const MAX_MEDIA_BYTES = Math.floor(3.75 * 1024 * 1024);
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif"]);

const FENCE = /^\s*(```+|~~~+)(.*)$/;

/** Splits Markdown into chunks of at most `limit` characters, preferring paragraph then line
 *  breaks, and closes/reopens a code fence a split lands inside so each chunk renders alone. */
export function chunkMarkdown(text: string, limit = TEXT_CHUNK_LIMIT): string[] {
  const body = text.replace(/\r\n/g, "\n").trim();
  if (body.length <= limit) return body ? [body] : [];

  const chunks: string[] = [];
  let current = "";
  let openFence: string | null = null; // the opening line of a fence still open at `current`'s end

  const pushCurrent = () => {
    if (!current.trim()) {
      current = "";
      return;
    }
    if (openFence) {
      chunks.push(`${current.replace(/\n+$/, "")}\n${openFence.trim().match(FENCE)?.[1] ?? "```"}`);
      current = `${openFence}\n`;
    } else {
      chunks.push(current.replace(/\n+$/, ""));
      current = "";
    }
  };

  // Room for the closing fence a chunk may need.
  const budget = limit - 8;
  for (const rawLine of body.split("\n")) {
    const pieces: string[] = [];
    // A single line longer than the budget is cut hard.
    for (let i = 0; i < rawLine.length || i === 0; i += budget - 200) {
      pieces.push(rawLine.slice(i, i + budget - 200));
      if (rawLine.length === 0) break;
    }
    for (const line of pieces) {
      const fenceMatch = line.match(FENCE);
      const blankBreak = line.trim() === "" && !openFence;
      if (current.length + line.length + 1 > budget) pushCurrent();
      else if (blankBreak && current.length > budget * 0.75) {
        pushCurrent();
        continue;
      }
      current += `${line}\n`;
      if (fenceMatch) openFence = openFence ? null : line;
    }
  }
  if (current.trim() && current.trim() !== openFence?.trim()) {
    chunks.push(current.replace(/\n+$/, ""));
  }
  return chunks;
}

/** Sends Markdown text as one or more messages; only the first quotes `opts.quote`. */
export async function sendLongText(
  client: SeaTalkClient,
  target: SeaTalkTarget,
  text: string,
  opts: { quote?: string } = {},
): Promise<string[]> {
  const ids: string[] = [];
  for (const [i, chunk] of chunkMarkdown(text).entries()) {
    ids.push(await client.sendText(target, chunk, "markdown", i === 0 ? opts.quote : undefined));
  }
  return ids;
}

/** Sends a local file as an image (png/jpg/gif) or a file message. */
export async function sendLocalFile(
  client: SeaTalkClient,
  target: SeaTalkTarget,
  filePath: string,
  opts: { filename?: string; asFile?: boolean } = {},
): Promise<string> {
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) throw new Error(`Not a file: ${filePath}`);
  if (stat.size > MAX_MEDIA_BYTES) {
    throw new Error(`File is ${(stat.size / 1024 / 1024).toFixed(1)} MB; SeaTalk takes up to ~3.75 MB`);
  }
  const base64 = (await fs.readFile(filePath)).toString("base64");
  const ext = path.extname(filePath).toLowerCase();
  if (!opts.asFile && IMAGE_EXTENSIONS.has(ext)) {
    return client.sendImage(target, base64);
  }
  const name = (opts.filename ?? path.basename(filePath)).slice(0, 100);
  return client.sendFile(target, base64, name);
}
