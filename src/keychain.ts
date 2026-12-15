import { execFileSync } from "node:child_process";

/** The SeaTalk App Secret lives in the macOS login keychain, one item per app id, so the config
 *  file holds no secret. */
const SERVICE = "orca-seatalk";

export function keychainAvailable(): boolean {
  return process.platform === "darwin";
}

export function readSecret(appId: string): string | null {
  if (!keychainAvailable() || !appId) return null;
  try {
    const out = execFileSync("security", ["find-generic-password", "-s", SERVICE, "-a", appId, "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.replace(/\n$/, "") || null;
  } catch {
    return null;
  }
}

/** Stores the secret through `security -i` on stdin, so it never appears in a process's arguments. */
export function writeSecret(appId: string, secret: string): void {
  if (!keychainAvailable()) throw new Error("The keychain is only available on macOS; use SEATALK_APP_SECRET instead.");
  if (/[\n\r]/.test(secret)) throw new Error("The secret must be a single line.");
  const q = (s: string) => `"${s.replace(/(["\\])/g, "\\$1")}"`;
  execFileSync("security", ["-i"], {
    input: `add-generic-password -U -s ${q(SERVICE)} -a ${q(appId)} -l ${q(`orca-seatalk ${appId}`)} -w ${q(secret)}\n`,
    stdio: ["pipe", "ignore", "pipe"],
  });
  if (readSecret(appId) !== secret) throw new Error("The keychain did not keep the secret.");
}

export function deleteSecret(appId: string): boolean {
  if (!keychainAvailable() || !appId) return false;
  try {
    execFileSync("security", ["delete-generic-password", "-s", SERVICE, "-a", appId], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
