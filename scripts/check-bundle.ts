// Fails when dist/orca-seatalk.mjs (committed, so a checkout runs without npm) is not what the
// sources build to. Run in CI and before committing: npm run check-bundle
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const committed = path.join(root, "dist", "orca-seatalk.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "orca-seatalk-bundle-"));
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
const cmd = pkg.scripts.bundle!.replace("--outfile=dist/orca-seatalk.mjs", `--outfile=${path.join(tmp, "out.mjs")}`);
execFileSync("sh", ["-c", `PATH="${path.join(root, "node_modules", ".bin")}:$PATH" ${cmd}`], { cwd: root, stdio: "inherit" });
const fresh = fs.readFileSync(path.join(tmp, "out.mjs"));
fs.rmSync(tmp, { recursive: true, force: true });
if (!fs.existsSync(committed) || !fresh.equals(fs.readFileSync(committed))) {
  console.error("dist/orca-seatalk.mjs is out of date: run `npm run bundle` and commit it.");
  process.exit(1);
}
console.log("dist/orca-seatalk.mjs matches the sources.");
