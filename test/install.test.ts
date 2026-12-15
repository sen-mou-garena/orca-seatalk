import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { renderPlist, serviceLabel } from "../src/service.ts";
import { real } from "../src/setup.ts";
import { VERSION } from "../src/version.ts";

test("VERSION matches package.json", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8")) as { version: string };
  assert.equal(VERSION, pkg.version);
});

test("each data dir gets its own launchd label; the default one the plain label", () => {
  const def = path.join(os.homedir(), ".orca-seatalk");
  assert.equal(serviceLabel(def), "dev.orca-seatalk");
  assert.match(serviceLabel("/tmp/other-app"), /^dev\.orca-seatalk\.[0-9a-f]{8}$/);
  assert.notEqual(serviceLabel("/tmp/a"), serviceLabel("/tmp/b"));
});

test("the plist runs `<launcher> start`, logs under the data dir, and names a non-default home", () => {
  const def = path.join(os.homedir(), ".orca-seatalk");
  const p = renderPlist({ label: "dev.orca-seatalk", launcher: "/opt/o&s/bin/orca-seatalk", home: def });
  assert.match(p, /<string>\/opt\/o&amp;s\/bin\/orca-seatalk<\/string>\s*<string>start<\/string>/);
  assert.match(p, new RegExp(`${def}/logs/connector.log`));
  assert.doesNotMatch(p, /ORCA_SEATALK_HOME/);
  assert.match(renderPlist({ label: "x", launcher: "/l", home: "/tmp/h" }), /<key>ORCA_SEATALK_HOME<\/key><string>\/tmp\/h<\/string>/);
});

test("template placeholders count as unset", () => {
  assert.equal(real("YOUR_SEATALK_APP_ID"), undefined);
  assert.equal(real("ONLY_FOR_WEBHOOK_MODE"), undefined);
  assert.equal(real("  "), undefined);
  assert.equal(real(" abc "), "abc");
});
