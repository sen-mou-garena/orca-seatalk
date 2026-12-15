import { execFileSync } from "node:child_process";

/** orca-seatalk 0.2.0 kept the App Secret in the login keychain (service "orca-seatalk", account =
 *  app id). The secret now lives only in the config file; setup moves an old item over and deletes it. */
const SERVICE = "orca-seatalk";

export function readLegacySecret(appId: string): string | null {
  if (process.platform !== "darwin" || !appId) return null;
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

export function deleteLegacySecret(appId: string): boolean {
  if (process.platform !== "darwin" || !appId) return false;
  try {
    execFileSync("security", ["delete-generic-password", "-s", SERVICE, "-a", appId], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
