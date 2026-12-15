import * as path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { Config } from "./config.ts";
import { errorText, logger } from "./log.ts";
import { checkSendTarget } from "./seatalk/access.ts";
import type { SeaTalkClient } from "./seatalk/client.ts";
import { sendLocalFile, sendLongText } from "./seatalk/outbound.ts";
import { parseTargetRef, type SeaTalkTarget } from "./seatalk/types.ts";
import { VERSION } from "./version.ts";

const TO_DESCRIPTION =
  'Where to send: "group:<group_id>", "dm:<employee_code>", or an email address (a DM). The SeaTalk prompt tells you the current conversation\'s value.';

function ok(value: unknown) {
  return { content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] };
}

function fail(err: unknown) {
  return { content: [{ type: "text" as const, text: `Error: ${errorText(err)}` }], isError: true };
}

async function resolveTarget(client: SeaTalkClient, to: string, threadId?: string): Promise<SeaTalkTarget & { email?: string }> {
  const ref = parseTargetRef(to);
  if (ref.kind === "email") {
    const [hit] = await client.employeeCodesByEmail([ref.id]);
    if (!hit?.employeeCode) throw new Error(`No SeaTalk employee found for ${ref.id}`);
    return { kind: "dm", id: hit.employeeCode, threadId, email: ref.id };
  }
  if (!ref.id) throw new Error(`Invalid target "${to}"`);
  return { kind: ref.kind, id: ref.id, threadId };
}

/** Keeps the send tools to the people and groups the connector lets in (`access`), so a SeaTalk
 *  asker cannot have the bot message anyone else. */
class SendGuard {
  private readonly cfg: Config;
  private readonly client: SeaTalkClient;
  private allowFromCodes: Promise<string[]> | null = null;

  constructor(cfg: Config, client: SeaTalkClient) {
    this.cfg = cfg;
    this.client = client;
  }

  async check(target: SeaTalkTarget & { email?: string }): Promise<void> {
    let decision = checkSendTarget(this.cfg.access, target);
    if (!decision.allowed && target.kind === "dm") {
      let codes: string[];
      try {
        codes = await this.codesOfAllowFrom();
      } catch (err) {
        throw new Error(
          `Not allowed to send there: access.allowFrom lists emails, and their employee codes could not be looked up (${errorText(err)}). ` +
            `Add the employee codes to access.allowFrom, or give the SeaTalk app "Get Employee Code with Email".`,
        );
      }
      decision = checkSendTarget(this.cfg.access, target, codes);
    }
    if (!decision.allowed) {
      throw new Error(`Not allowed to send there: ${decision.reason}. The bot may only send to the people and groups that may message it.`);
    }
  }

  /** `allowFrom` usually lists emails; a `dm:<employee_code>` target needs their codes. */
  private codesOfAllowFrom(): Promise<string[]> {
    const emails = this.cfg.access.allowFrom.filter((e) => e.includes("@"));
    if (emails.length === 0) return Promise.resolve([]);
    this.allowFromCodes ??= this.client
      .employeeCodesByEmail(emails)
      .then((hits) => hits.flatMap((h) => (h.employeeCode ? [h.employeeCode] : [])))
      .catch((err) => {
        this.allowFromCodes = null;
        throw err;
      });
    return this.allowFromCodes;
  }
}

/** SeaTalk tools for the Orca bot, over MCP stdio: `orca bot tools add "orca-seatalk mcp" --bot <name>`. */
export async function runMcpServer(cfg: Config, client: SeaTalkClient): Promise<void> {
  const server = new McpServer({ name: "orca-seatalk", version: VERSION });
  const guard = new SendGuard(cfg, client);
  const pageArgs = {
    pageSize: z.number().int().min(1).max(100).optional().describe("Messages per page (default 50)"),
    cursor: z.string().optional().describe("Cursor from a previous page"),
  };

  server.registerTool(
    "seatalk_send_message",
    {
      description:
        "Send a Markdown text message as the SeaTalk bot. Your final reply to a SeaTalk message already goes to the conversation that asked. " +
        "Nothing else is relayed: use this to post from a scheduled run or reminder, to post somewhere else, or for extra messages. " +
        "Only the people and groups allowed to message the bot can be sent to.",
      inputSchema: {
        to: z.string().describe(TO_DESCRIPTION),
        text: z.string().min(1).describe("Message text (Markdown). Long text is split into several messages."),
        threadId: z.string().optional().describe("Reply inside this thread"),
        quotedMessageId: z
          .string()
          .optional()
          .describe("Show the message as a quoted reply to this message id (groups only; messages from the last 7 days)"),
      },
    },
    async ({ to, text, threadId, quotedMessageId }) => {
      try {
        const target = await resolveTarget(client, to, threadId);
        await guard.check(target);
        return ok({ messageIds: await sendLongText(client, target, text, { quote: quotedMessageId }) });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "seatalk_send_file",
    {
      description:
        "Send a file from this computer as the SeaTalk bot (png/jpg/gif go as images unless asFile). Up to ~3.75 MB. " +
        "Only the people and groups allowed to message the bot can be sent to.",
      inputSchema: {
        to: z.string().describe(TO_DESCRIPTION),
        path: z.string().describe("Absolute path of the file to send"),
        threadId: z.string().optional().describe("Send inside this thread"),
        filename: z.string().optional().describe("Name shown in SeaTalk (files only)"),
        asFile: z.boolean().optional().describe("Send an image as a file attachment"),
      },
    },
    async (args) => {
      try {
        if (!path.isAbsolute(args.path)) throw new Error("path must be absolute");
        const target = await resolveTarget(client, args.to, args.threadId);
        await guard.check(target);
        return ok({ messageId: await sendLocalFile(client, target, args.path, args) });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "seatalk_get_message",
    {
      description: "Fetch one SeaTalk message by id (for example a quoted message or a thread's root).",
      inputSchema: { messageId: z.string() },
    },
    async ({ messageId }) => {
      try {
        return ok(await client.getMessage(messageId));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "seatalk_thread_history",
    {
      description: "Read the messages of a thread in a group or a DM.",
      inputSchema: {
        to: z.string().describe('"group:<group_id>" or "dm:<employee_code>"'),
        threadId: z.string(),
        ...pageArgs,
      },
    },
    async ({ to, threadId, pageSize, cursor }) => {
      try {
        const target = await resolveTarget(client, to, threadId);
        return ok(await client.getThread({ ...target, threadId }, { pageSize, cursor }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "seatalk_group_history",
    {
      description: "Read a group chat's recent messages (newest first; page with cursor).",
      inputSchema: { groupId: z.string(), ...pageArgs },
    },
    async ({ groupId, pageSize, cursor }) => {
      try {
        return ok(await client.getGroupHistory(groupId, { pageSize, cursor }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "seatalk_group_info",
    { description: "Get a group's name and members.", inputSchema: { groupId: z.string() } },
    async ({ groupId }) => {
      try {
        return ok(await client.getGroupInfo(groupId));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "seatalk_group_list",
    { description: "List the group chats the SeaTalk bot has joined.", inputSchema: { ...pageArgs } },
    async ({ pageSize, cursor }) => {
      try {
        return ok(await client.getJoinedGroups({ pageSize, cursor }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "seatalk_lookup_employees",
    {
      description: "Look up SeaTalk employee codes by email.",
      inputSchema: { emails: z.array(z.string()).min(1).max(500) },
    },
    async ({ emails }) => {
      try {
        return ok(await client.employeeCodesByEmail(emails));
      } catch (err) {
        return fail(err);
      }
    },
  );

  await server.connect(new StdioServerTransport());
  logger("mcp").info("SeaTalk MCP server ready", { appId: cfg.seatalk.appId });
}
