import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { logger, logToFile } from "../src/log.ts";
import { bundledOrcaBins, findOrcaBin } from "../src/orca/orca-cli.ts";
import { launcherPath } from "../src/service.ts";
import { startupChoice, parseStartupAnswer, autostartCommand, isConnectorCommandLine, psQuote } from "../src/windows.ts";

// macOS behaviour that Windows support must leave exactly as it was.

test("macOS: the launcher is bin/orca-seatalk", () => {
  const saved = process.env.ORCA_SEATALK_LAUNCHER;
  delete process.env.ORCA_SEATALK_LAUNCHER;
  try {
    assert.equal(launcherPath("darwin"), path.resolve(import.meta.dirname, "..", "bin", "orca-seatalk"));
    assert.equal(launcherPath("win32"), path.resolve(import.meta.dirname, "..", "bin", "orca-seatalk.cmd"));
  } finally {
    if (saved !== undefined) process.env.ORCA_SEATALK_LAUNCHER = saved;
  }
});

test("macOS: orca is found on PATH first, then in Orca.app", () => {
  assert.deepEqual(bundledOrcaBins("darwin", {}), [
    "/Applications/Orca.app/Contents/Resources/bin/orca",
    path.join(os.homedir(), "Applications/Orca.app/Contents/Resources/bin/orca"),
  ]);
  const has = (...files: string[]) => (p: string) => files.includes(p);
  const env = { PATH: "/usr/local/bin:/opt/bin" };
  assert.equal(findOrcaBin(undefined, "darwin", env, has("/opt/bin/orca", "/Applications/Orca.app/Contents/Resources/bin/orca")), "/opt/bin/orca");
  assert.equal(findOrcaBin(undefined, "darwin", env, has("/Applications/Orca.app/Contents/Resources/bin/orca")), "/Applications/Orca.app/Contents/Resources/bin/orca");
  assert.equal(findOrcaBin("/explicit/orca", "darwin", env, has()), "/explicit/orca");
  assert.throws(() => findOrcaBin(undefined, "darwin", env, has()), /Cannot find the `orca` CLI/);
});

// Windows

test("Windows: orca.exe is found on PATH, then in a per-user, then a per-machine Orca install", () => {
  const env = { Path: "C:\\tools;C:\\bin", LOCALAPPDATA: "C:\\Users\\张 三\\AppData\\Local", ProgramFiles: "C:\\Program Files" };
  const user = "C:\\Users\\张 三\\AppData\\Local\\Programs\\Orca\\resources\\bin\\orca.exe";
  const machine = "C:\\Program Files\\Orca\\resources\\bin\\orca.exe";
  assert.deepEqual(bundledOrcaBins("win32", env), [user, machine]);
  const has = (...files: string[]) => (p: string) => files.includes(p);
  assert.equal(findOrcaBin(undefined, "win32", env, has("C:\\bin\\orca.exe", user)), "C:\\bin\\orca.exe");
  assert.equal(findOrcaBin(undefined, "win32", env, has(user, machine)), user);
  assert.equal(findOrcaBin(undefined, "win32", env, has(machine)), machine);
  // The old lookup wanted orca.cmd, which Orca does not ship (and Node cannot exec without a shell).
  assert.throws(() => findOrcaBin(undefined, "win32", env, has("C:\\bin\\orca.cmd")), /Cannot find/);
});

test("Windows: the startup entry runs the launcher through a headless conhost", () => {
  assert.equal(
    autostartCommand("C:\\Users\\张 三\\.orca-seatalk\\app\\bin\\orca-seatalk.cmd", "C:\\WINDOWS"),
    '"C:\\WINDOWS\\System32\\conhost.exe" --headless "C:\\WINDOWS\\System32\\cmd.exe" /d /s /c ""C:\\Users\\张 三\\.orca-seatalk\\app\\bin\\orca-seatalk.cmd" start --login"',
  );
});

test("Windows: only a connector's command line counts as one (a reused pid must not be killed)", () => {
  assert.equal(isConnectorCommandLine('"C:\\Program Files\\Orca\\Orca.exe" "C:\\Users\\a\\.orca-seatalk\\app\\dist\\orca-seatalk.mjs" start'), true);
  assert.equal(isConnectorCommandLine('"C:\\Program Files\\nodejs\\node.exe" C:\\dev\\orca-seatalk\\src\\cli.ts start'), true);
  assert.equal(isConnectorCommandLine('"C:\\Program Files\\Orca\\Orca.exe"'), false);
  assert.equal(isConnectorCommandLine('"C:\\Program Files\\Orca\\Orca.exe" "C:\\x\\dist\\orca-seatalk.mjs" mcp'), false);
  assert.equal(isConnectorCommandLine('"C:\\Program Files\\Orca\\Orca.exe" "C:\\x\\dist\\orca-seatalk.mjs" setup'), false);
});

test("Windows: PowerShell literals double their single quotes", () => {
  assert.equal(psQuote("C:\\Users\\O'Neil\\x"), "'C:\\Users\\O''Neil\\x'");
});

test("the log file rotates to <file>.1 once it passes its size limit", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orca-seatalk-log-"));
  const file = path.join(dir, "logs", "connector.log");
  const stderr = process.stderr.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    logToFile(file, 300);
    const log = logger("t");
    for (let i = 0; i < 10; i++) log.info(`line ${i}`, { pad: "x".repeat(40) });
    assert.ok(fs.existsSync(`${file}.1`), "rotated");
    assert.ok(fs.statSync(file).size < 300 + 200);
    const all = fs.readFileSync(`${file}.1`, "utf8") + fs.readFileSync(file, "utf8");
    assert.match(all, /"msg":"line 9"/);
  } finally {
    process.stderr.write = stderr;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows: new and legacy shortcut-only installs need an answer, Enter selects yes", () => {
  assert.equal(startupChoice(undefined, null, false), undefined);
  assert.equal(parseStartupAnswer(""), true);
  assert.equal(parseStartupAnswer(" Y "), true);
  assert.equal(parseStartupAnswer("no"), false);
  assert.equal(parseStartupAnswer("否"), false);
  assert.equal(parseStartupAnswer("maybe"), undefined);
});

test("Windows: updates preserve a previous choice and explicit flags override it", () => {
  assert.equal(startupChoice(undefined, null, true), false);
  assert.equal(startupChoice(undefined, "old command", false), true);
  assert.equal(startupChoice(true, null, true), true);
  assert.equal(startupChoice(false, "old command", false), false);
  assert.equal(isConnectorCommandLine('Orca.exe "C:\\app\\orca-seatalk.mjs" start --login'), true);
});
