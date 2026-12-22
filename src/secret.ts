import { execFileSync } from "node:child_process";
import { configFile } from "./config.ts";
import { deleteLegacySecret } from "./keychain.ts";
import { errorText } from "./log.ts";
import { SeaTalkClient } from "./seatalk/client.ts";
import { readRawConfig, real, section, writeRawConfig } from "./setup.ts";

export type SecretOptions = { stdin: boolean };

/** `secret set | status | delete`: the App Secret in the config file (mode 600). `set` never shows
 *  the secret: it reads a hidden terminal prompt, a macOS dialog when there is no terminal (an agent
 *  can run it and the user types into the dialog), or stdin with --stdin; and it saves only a secret
 *  SeaTalk accepts. */
export async function runSecret(action: string | undefined, o: SecretOptions): Promise<number> {
  const file = configFile();
  const raw = readRawConfig(file);
  const seatalk = section(raw, "seatalk");
  const appId = real(seatalk.appId);
  if (!appId) {
    console.error("No SeaTalk App ID yet: run `orca-seatalk setup --app-id <id>` first.");
    return 1;
  }
  switch (action) {
    case "status":
      console.log(real(seatalk.appSecret) ? `${file} has the App Secret of app ${appId}.` : `${file} has no App Secret for app ${appId}.`);
      return 0;
    case "delete":
      if (seatalk.appSecret === undefined) {
        console.log(`${file} had no App Secret.`);
      } else {
        delete seatalk.appSecret;
        writeRawConfig(file, raw);
        console.log(`Removed the App Secret from ${file}.`);
      }
      return 0;
    case "set": {
      let secret: string;
      try {
        secret = o.stdin ? await readStdin() : process.stdin.isTTY ? await readHidden(`SeaTalk App Secret for app ${appId}: `) : askWithDialog(appId);
      } catch (err) {
        console.error(`No secret saved: ${errorText(err)}`);
        return 1;
      }
      secret = secret.trim();
      if (!secret) {
        console.error("No secret saved: it was empty.");
        return 1;
      }
      try {
        await new SeaTalkClient(appId, secret).getAccessToken();
      } catch (err) {
        console.error(`No secret saved: SeaTalk refused it for app ${appId} (${errorText(err)}). Check the App ID and the secret.`);
        return 1;
      }
      seatalk.appSecret = secret;
      writeRawConfig(file, raw);
      deleteLegacySecret(appId);
      console.log(`Checked the App Secret of app ${appId} with SeaTalk and saved it to ${file} (mode 600).`);
      return 0;
    }
    default:
      console.error("Usage: orca-seatalk secret set [--stdin] | status | delete");
      return 2;
  }
}

function askWithDialog(appId: string): string {
  if (process.platform !== "darwin") throw new Error("no terminal to ask in: the user should run `orca-seatalk secret set` in their own terminal");
  const prompt = `Paste the App Secret of SeaTalk app ${appId.replace(/["\\]/g, "")} (open.seatalk.io > Basic Info & Credentials). It is saved in ${configFile().replace(/["\\]/g, "")}, readable only by you.`;
  try {
    return execFileSync(
      "osascript",
      [
        "-e",
        `set r to display dialog "${prompt}" default answer "" with hidden answer with title "orca-seatalk" buttons {"Cancel", "Save"} default button "Save"`,
        "-e",
        "text returned of r",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10 * 60 * 1000 },
    ).replace(/\n$/, "");
  } catch (err) {
    throw new Error(/-128|cancel/i.test(errorText(err)) ? "the dialog was cancelled" : `the dialog failed: ${errorText(err)}`);
  }
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const done = (err?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
      process.stderr.write("\n");
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return done();
        if (ch === "\u0003") return done(new Error("cancelled"));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}
