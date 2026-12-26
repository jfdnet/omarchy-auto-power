const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const marker = "MANAGED BY OMARCHY PLUGIN io.github.jfdnet.auto-power";

// Service.qml builds the migration script from adjacent string literals; join
// them so the tests run exactly what the shell will run.
function migrationScript() {
  const lines = fs.readFileSync(path.join(root, "Service.qml"), "utf8").split("\n");
  const start = lines.findIndex(line => /^\s*readonly property string migrationScript:/.test(line));
  assert.notEqual(start, -1, "migrationScript is declared");
  const parts = [];
  for (const line of lines.slice(start + 1)) {
    const match = /^\s*("(?:[^"\\]|\\.)*")( \+)?$/.exec(line);
    if (!match) break;
    parts.push(JSON.parse(match[1]));
  }
  assert.ok(parts.length > 0, "migrationScript has string literals");
  return parts.join("");
}

// Runs the migration against a fake home and a systemctl that only records
// what it was asked to do. `hypridle` seeds the service state is-active /
// is-enabled report.
function run({ conf, backup, active, enabled }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-power-migration-"));
  const home = path.join(dir, "home");
  const bin = path.join(dir, "bin");
  fs.mkdirSync(path.join(home, ".config/hypr"), { recursive: true });
  fs.mkdirSync(bin);
  if (conf !== undefined) fs.writeFileSync(path.join(home, ".config/hypr/hypridle.conf"), conf);
  if (backup) fs.writeFileSync(path.join(home, ".config/hypr/hypridle.conf.omarchy-auto-power-backup"), "# backup\n");
  const calls = path.join(dir, "systemctl-calls");
  fs.writeFileSync(path.join(bin, "systemctl"), [
    "#!/usr/bin/env bash",
    `echo "$*" >> "${calls}"`,
    `case "$*" in`,
    `  "--user is-active hypridle.service") exit ${active ? 0 : 3 } ;;`,
    `  "--user is-enabled hypridle.service") exit ${enabled ? 0 : 1 } ;;`,
    "  *) exit 0 ;;",
    "esac"
  ].join("\n"));
  fs.chmodSync(path.join(bin, "systemctl"), 0o755);
  const script = migrationScript();
  const result = spawnSync("bash", ["-c", script], {
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    encoding: "utf8"
  });
  const state = () => ({
    confExists: fs.existsSync(path.join(home, ".config/hypr/hypridle.conf")),
    backupExists: fs.existsSync(path.join(home, ".config/hypr/hypridle.conf.omarchy-auto-power-backup")),
    systemctlCalls: fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) : []
  });
  const after = state();
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: result.status, stdout: result.stdout, after };
}

test("a legacy install: the managed config is removed and its daemon stopped", () => {
  const { status, stdout, after } = run({ conf: `# ${marker}\nlistener { timeout = 600 }\n`, backup: true, active: true, enabled: true });
  assert.equal(status, 0);
  assert.equal(after.confExists, false);
  assert.equal(after.backupExists, true, "the pre-takeover backup is left alone");
  assert.ok(after.systemctlCalls.includes("--user disable --now hypridle.service"));
  assert.match(stdout, /removed managed hypridle\.conf/);
  assert.match(stdout, /disabled hypridle\.service/);
});

test("a fresh install never stops a hypridle.service the user set up", () => {
  const { status, stdout, after } = run({ conf: undefined, active: true, enabled: true });
  assert.equal(status, 0);
  assert.deepEqual(after.systemctlCalls, []);
  assert.equal(stdout, "");
});

test("a hypridle.conf the user wrote is kept together with its service", () => {
  const { status, stdout, after } = run({ conf: "listener { timeout = 900 }\n", active: true, enabled: true });
  assert.equal(status, 0);
  assert.equal(after.confExists, true);
  assert.deepEqual(after.systemctlCalls, []);
  assert.equal(stdout, "");
});

test("the managed config without a running service only removes the config", () => {
  const { status, stdout, after } = run({ conf: `# ${marker}\n`, active: false, enabled: false });
  assert.equal(status, 0);
  assert.equal(after.confExists, false);
  assert.deepEqual(after.systemctlCalls, [
    "--user is-active hypridle.service",
    "--user is-enabled hypridle.service"
  ]);
  assert.doesNotMatch(stdout, /disabled/);
});
