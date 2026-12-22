import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { ContentResolver, renderThreadContext } from "../src/seatalk/inbound.ts";
import type { SeaTalkClient } from "../src/seatalk/client.ts";

const FILE_URL = "https://openapi.seatalk.io/messaging/v2/file/asjewnJHe7dfjsWK8LksdmsMN90JjsdwekjU1efwefscvLKJ";

/** A resolver over a fake client that records the URLs it is asked to download. */
function setup(opts: { fail?: (url: string) => boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-seatalk-media-"));
  const requested: string[] = [];
  const client = {
    async downloadMedia(url: string) {
      requested.push(url);
      if (opts.fail?.(url)) throw new Error("HTTP 404");
      const video = url.endsWith("seq=2");
      return { buffer: Buffer.from(url), contentType: video ? "video/mp4" : "image/jpeg" };
    },
  } as unknown as SeaTalkClient;
  return { resolver: new ContentResolver(client, dir, ["openapi.seatalk.io"]), requested, dir };
}

test("media_text (group shape): caption kept, every item downloaded with its seq URL as given", async () => {
  const { resolver, requested } = setup();
  const r = await resolver.resolve({
    message_id: "msg-1",
    tag: "media_text",
    media_text: {
      caption: { plain_text: "photos from the site visit" },
      media_list: [
        { type: "image", content: `${FILE_URL}?seq=1` },
        { type: "video", content: `${FILE_URL}?seq=2` },
        { type: "image", content: `${FILE_URL}?seq=3` },
      ],
    },
  });
  assert.deepEqual(requested, [`${FILE_URL}?seq=1`, `${FILE_URL}?seq=2`, `${FILE_URL}?seq=3`]);
  assert.equal(r.attachments.length, 3);
  assert.deepEqual(
    r.attachments.map((a) => [a.kind, a.contentType]),
    [
      ["image", "image/jpeg"],
      ["video", "video/mp4"],
      ["image", "image/jpeg"],
    ],
  );
  // Three items of one message land in three distinct files, each holding its own item.
  assert.equal(new Set(r.attachments.map((a) => a.path)).size, 3);
  assert.equal(fs.readFileSync(r.attachments[1]!.path, "utf8"), `${FILE_URL}?seq=2`);
  const lines = r.text.split("\n");
  assert.equal(lines[0], "photos from the site visit");
  assert.equal(lines[1], `[image 1/3: ${r.attachments[0]!.path}]`);
  assert.equal(lines[2], `[video 2/3: ${r.attachments[1]!.path}]`);
});

test("media_text (DM shape): caption.content is read; no caption and a failed item still render", async () => {
  const { resolver } = setup({ fail: (url) => url.endsWith("seq=2") });
  const dm = await resolver.resolve({
    message_id: "msg-2",
    tag: "media_text",
    media_text: { caption: { content: "receipts" }, media_list: [{ type: "image", content: `${FILE_URL}?seq=1` }] },
  });
  assert.equal(dm.text.split("\n")[0], "receipts");
  assert.match(dm.text, /^\[image: .+\]$/m);

  const bare = await resolver.resolve({
    message_id: "msg-3",
    tag: "media_text",
    media_text: {
      caption: { plain_text: "" },
      media_list: [
        { type: "image", content: `${FILE_URL}?seq=1` },
        { type: "image", content: `${FILE_URL}?seq=2` },
      ],
    },
  });
  assert.equal(bare.attachments.length, 1);
  assert.equal(bare.text.split("\n")[1], "[image 2/2 could not be downloaded]");

  const empty = await resolver.resolve({ message_id: "msg-4", tag: "media_text", media_text: { caption: null, media_list: null } });
  assert.deepEqual(empty, { text: "[media message]", attachments: [] });
});

test("media_text media off the allowed hosts is not downloaded", async () => {
  const { resolver, requested } = setup();
  const r = await resolver.resolve({
    message_id: "msg-5",
    tag: "media_text",
    media_text: { caption: { plain_text: "hi" }, media_list: [{ type: "image", content: "https://evil.example/x.png?seq=1" }] },
  });
  assert.deepEqual(requested, []);
  assert.equal(r.text, "hi\n[image could not be downloaded]");
});

test("media_text inside forwarded chat history is resolved with its attachments", async () => {
  const { resolver, requested } = setup();
  const r = await resolver.resolve({
    message_id: "msg-6",
    tag: "combined_forwarded_chat_history",
    combined_forwarded_chat_history: {
      content: [
        [
          { tag: "text", text: { plain_text: "look" }, sender: { email: "a@x.com" } },
          {
            tag: "media_text",
            sender: { email: "b@x.com" },
            media_text: { caption: { plain_text: "two shots" }, media_list: [{ type: "image", content: `${FILE_URL}?seq=4` }] },
          },
        ],
      ],
    },
  });
  assert.deepEqual(requested, [`${FILE_URL}?seq=4`]);
  assert.equal(r.attachments.length, 1);
  assert.match(r.text, /^<forwarded-messages /);
  assert.match(r.text, /\[a@x\.com\] look/);
  assert.match(r.text, /\[b@x\.com\] two shots\n\[image: /);
});

test("thread context shows a media_text message as its caption and media counts, without downloading", () => {
  const ctx = renderThreadContext(
    [
      {
        tag: "media_text",
        message_sent_time: 10,
        sender: { email: "a@x.com", sender_type: 1 },
        media_text: {
          caption: { plain_text: "see these" },
          media_list: [
            { type: "image", content: `${FILE_URL}?seq=1` },
            { type: "image", content: `${FILE_URL}?seq=2` },
            { type: "video", content: `${FILE_URL}?seq=3` },
          ],
        },
      },
    ],
    100,
  );
  assert.match(ctx ?? "", /see these \[2 images, video\]/);
});
