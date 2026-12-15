import type { Config } from "../config.ts";
import type { InboundMessage } from "./inbound.ts";

function senderMatches(list: readonly string[], code: string, email?: string): boolean {
  return list.some((entry) => {
    const e = entry.trim();
    return e === "*" || e === code || (!!email && e.toLowerCase() === email.toLowerCase());
  });
}

export type AccessDecision = { allowed: true } | { allowed: false; reason: string };

const allow: AccessDecision = { allowed: true };
const deny = (reason: string): AccessDecision => ({ allowed: false, reason });

/** Where the bot's own SeaTalk tools may send: only the people and groups that may reach it.
 *  `allowFromCodes` are the employee codes of the emails in `allowFrom`, when known. */
export function checkSendTarget(
  access: Config["access"],
  target: { kind: "dm" | "group"; id: string; email?: string },
  allowFromCodes: readonly string[] = [],
): AccessDecision {
  if (target.kind === "group") {
    if (access.groupPolicy === "disabled") return deny("groups are disabled (access.groupPolicy)");
    if (access.groupPolicy === "allowlist" && !access.groupAllowFrom.includes(target.id)) {
      return deny(`group ${target.id} is not in access.groupAllowFrom`);
    }
    return allow;
  }
  if (access.dmPolicy === "disabled") return deny("DMs are disabled (access.dmPolicy)");
  if (access.dmPolicy === "open") return allow;
  if (senderMatches(access.allowFrom, target.id, target.email) || allowFromCodes.includes(target.id)) return allow;
  return deny(`${target.email ?? `employee ${target.id}`} is not in access.allowFrom`);
}

/** Who may reach the Orca bot. The bot runs on its owner's computer, so the default is closed. */
export function checkAccess(access: Config["access"], msg: InboundMessage): AccessDecision {
  if (msg.chat === "dm") {
    switch (access.dmPolicy) {
      case "disabled":
        return { allowed: false, reason: "dmPolicy is disabled" };
      case "open":
        return { allowed: true };
      case "allowlist":
        return senderMatches(access.allowFrom, msg.senderCode, msg.senderEmail)
          ? { allowed: true }
          : { allowed: false, reason: "sender not in allowFrom" };
    }
  }
  if (access.groupPolicy === "disabled") return { allowed: false, reason: "groupPolicy is disabled" };
  if (access.groupPolicy === "allowlist" && !access.groupAllowFrom.includes(msg.groupId ?? "")) {
    return { allowed: false, reason: "group not in groupAllowFrom" };
  }
  if (
    access.groupSenderAllowFrom.length > 0 &&
    !senderMatches(access.groupSenderAllowFrom, msg.senderCode, msg.senderEmail)
  ) {
    return { allowed: false, reason: "sender not in groupSenderAllowFrom" };
  }
  return { allowed: true };
}
