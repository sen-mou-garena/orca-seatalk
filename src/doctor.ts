import * as fs from "node:fs";
import { defaultDataDir, loadConfig, type Config } from "./config.ts";
import { errorText } from "./log.ts";
import { resolveBot } from "./orca/bot-sessions.ts";
import { findOrcaBin, OrcaCli } from "./orca/orca-cli.ts";
import { SeaTalkClient } from "./seatalk/client.ts";
import { launcherPath, logPath, otherConnectors, serviceLabel, serviceStatus } from "./service.ts";
import { configFileFor, readRawConfig, real, runtimeName, secretSource, section } from "./setup.ts";
import { VERSION } from "./version.ts";

type Check = { name: string; status: "ok" | "warn" | "fail" | "info"; detail: string; fix?: string };

/** Checks everything the connector needs, read-only. Exit code 1 when something fails. */
export async function runDoctor(o: { configPath?: string; json: boolean; service?: boolean }): Promise<number> {
  const checks: Check[] = [];
  const add = (c: Check) => {
    checks.push(c);
    if (!o.json) {
      const mark = { ok: "ok  ", warn: "warn", fail: "FAIL", info: "info" }[c.status];
      console.log(`${mark}  ${c.name}: ${c.detail}${c.fix ? `\n      fix: ${c.fix}` : ""}`);
    }
  };
  const launcher = launcherPath();
  const home = defaultDataDir();
  const file = configFileFor(o.configPath, home);

  add({ name: "version", status: "info", detail: `orca-seatalk ${VERSION}, Node ${process.versions.node} (${runtimeName()}), launcher ${launcher}` });

  let cfg: Config | null = null;
  try {
    cfg = loadConfig(o.configPath);
    const mode = cfg.configPath ? fs.statSync(cfg.configPath).mode & 0o777 : 0o600;
    add({
      name: "config",
      status: mode & 0o077 ? "warn" : "ok",
      detail: `${cfg.configPath ?? "(environment only)"}${mode & 0o077 ? `, readable by others (${mode.toString(8)})` : ""}`,
      fix: mode & 0o077 ? `chmod 600 ${cfg.configPath}` : undefined,
    });
  } catch (err) {
    add({ name: "config", status: "fail", detail: errorText(err), fix: `Run \`${launcher} setup\`.` });
  }

  let raw: Record<string, unknown> = {};
  try {
    raw = readRawConfig(file);
  } catch {}
  const source = secretSource(cfg?.seatalk.appId, section(raw, "seatalk"));
  if (source) {
    add({
      name: "secret",
      status: source === "config file" ? "warn" : "ok",
      detail: `from the ${source}`,
      fix: source === "config file" ? `Run \`${launcher} secret set\` to move it into the keychain.` : undefined,
    });
  }

  if (cfg) {
    const c = cfg;
    try {
      const started = Date.now();
      await new SeaTalkClient(c.seatalk.appId, c.seatalk.appSecret).getAccessToken();
      add({ name: "seatalk", status: "ok", detail: `app ${c.seatalk.appId}: token issued in ${Date.now() - started} ms` });
    } catch (err) {
      add({ name: "seatalk", status: "fail", detail: errorText(err), fix: `Check the App ID and run \`${launcher} secret set\`.` });
    }

    let orca: OrcaCli | null = null;
    try {
      orca = new OrcaCli(findOrcaBin(c.orca.bin));
      const s = await orca.status();
      add({ name: "orca", status: s.runtime?.reachable === false ? "fail" : "ok", detail: `${orca.bin} (Orca ${s.runtime?.appVersion ?? "?"}, runtime ${s.runtime?.state ?? "?"})` });
    } catch (err) {
      add({ name: "orca", status: "fail", detail: errorText(err), fix: "Start Orca or run `orca open`." });
    }
    if (orca) {
      try {
        const bot = await resolveBot(orca, c.orca.bot);
        add({ name: "bot", status: bot.paused ? "warn" : "ok", detail: `"${bot.name}" (${bot.agent}${bot.paused ? ", paused" : ""})` });
        const tools = await orca.run<{ own?: Array<{ name: string; detail?: string }> }>(["bot", "tools", "--bot", bot.name]);
        const tool = tools.own?.find((t) => t.name === "seatalk");
        const desired = `${launcher} mcp`;
        add(
          !tool
            ? { name: "tools", status: "warn", detail: "the bot has no seatalk tool, so it cannot post later (reminders) or send files", fix: `Run \`${launcher} setup\`.` }
            : tool.detail !== desired
              ? { name: "tools", status: "warn", detail: `the seatalk tool runs \`${tool.detail}\`, not this checkout`, fix: `Run \`${launcher} setup\`.` }
              : { name: "tools", status: "ok", detail: "the bot has the seatalk tool" },
        );
      } catch (err) {
        add({ name: "bot", status: "fail", detail: errorText(err), fix: `Run \`${launcher} setup --bot "<name>"\`.` });
      }
    }

    const a = c.access;
    const nobody = a.dmPolicy !== "open" && a.allowFrom.length === 0 && a.groupPolicy === "disabled";
    const open = a.dmPolicy === "open" || a.groupPolicy === "open";
    add({
      name: "access",
      status: nobody || open ? "warn" : "info",
      detail:
        `DMs ${a.dmPolicy}${a.dmPolicy === "allowlist" ? ` [${a.allowFrom.join(", ")}]` : ""}; ` +
        `groups ${a.groupPolicy}${a.groupPolicy === "allowlist" ? ` [${a.groupAllowFrom.join(", ")}]` : ""}` +
        (nobody ? "; no one can reach the bot" : open ? "; open: anyone can make the bot act on this computer" : ""),
    });
  }

  if (o.service !== false && process.platform === "darwin") {
    const label = serviceLabel(home);
    const st = serviceStatus(label);
    if (st.running) add({ name: "service", status: "ok", detail: `launchd ${label} running (pid ${st.pid}), log ${logPath(home)}` });
    else if (st.installed) add({ name: "service", status: "fail", detail: `launchd ${label} is installed but not running (last exit ${st.lastExit ?? "?"})`, fix: `Read ${logPath(home)}; then run \`${launcher} setup\`.` });
    else add({ name: "service", status: "warn", detail: "not installed as a launchd service", fix: `Run \`${launcher} setup\`.` });
    const others = otherConnectors(st.pid ? [st.pid] : []);
    if (others.length > 0) {
      add({
        name: "duplicates",
        status: "warn",
        detail: `connector(s) running outside the service: ${others.map((p) => `pid ${p.pid}`).join(", ")}`,
        fix: "Stop them; two connectors on one SeaTalk app take turns receiving messages.",
      });
    }
  }

  const ok = !checks.some((c) => c.status === "fail");
  if (o.json) process.stdout.write(`${JSON.stringify({ ok, version: VERSION, checks })}\n`);
  return ok ? 0 : 1;
}
