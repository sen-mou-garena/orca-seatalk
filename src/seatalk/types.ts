/** The envelope SeaTalk delivers every event in over the WebSocket. */
export type SeaTalkEvent = {
  event_id: string;
  event_type: string;
  timestamp: number;
  app_id: string;
  event: Record<string, unknown>;
};

export type SeaTalkMessage = {
  message_id: string;
  quoted_message_id?: string;
  thread_id?: string;
  tag: "text" | "image" | "file" | "video" | "media_text" | "combined_forwarded_chat_history" | string;
  text?: { content?: string; plain_text?: string };
  image?: { content: string };
  file?: { content: string; filename: string };
  video?: { content: string };
  combined_forwarded_chat_history?: { content: unknown[] };
  /** Images/videos (up to 9) with a caption. The caption is `content` in DM events and
   *  `plain_text` in group events and the message APIs. Each media URL ends with `?seq=N`,
   *  which selects the item: it must be requested exactly as given. */
  media_text?: {
    caption?: { content?: string; plain_text?: string } | null;
    media_list?: Array<{ type?: string; content?: string }> | null;
  };
};

/** `message_from_bot_subscriber`. */
export type SeaTalkDmEvent = {
  seatalk_id: string;
  employee_code: string;
  email?: string;
  message: SeaTalkMessage;
};

/** `new_mentioned_message_received_from_group_chat` and `new_message_received_from_thread`. */
export type SeaTalkGroupEvent = {
  group_id: string;
  message: SeaTalkMessage & {
    sender: { seatalk_id: string; employee_code: string; email?: string; sender_type?: number };
    message_sent_time?: number;
  };
};

/** Where a message goes: a DM with one employee or a group, optionally inside a thread. */
export type SeaTalkTarget = { kind: "dm" | "group"; id: string; threadId?: string };

export function formatTarget(target: SeaTalkTarget): string {
  return `${target.kind}:${target.id}`;
}

/** Parses `dm:<employee_code>`, `group:<group_id>` or an email (DM, resolved later). */
export function parseTargetRef(ref: string): { kind: "dm" | "group" | "email"; id: string } {
  const trimmed = ref.trim();
  if (trimmed.startsWith("group:")) return { kind: "group", id: trimmed.slice(6) };
  if (trimmed.startsWith("dm:")) return { kind: "dm", id: trimmed.slice(3) };
  if (trimmed.includes("@")) return { kind: "email", id: trimmed };
  return { kind: "dm", id: trimmed };
}
