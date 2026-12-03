"use strict";

// COORD-1100 (ADR 0034): `coord upgrade` refuses while another Coord session is live NOW.
// Human rule: identities are for live session conflicts, not future holdouts. Every fixture
// is a disposable temp tree; no real session, lock, process or installation is touched.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");

const createCoordUpgrade = require("./coord-upgrade.js");
const { createUpgradeLiveSessions } = require("./upgrade-live-sessions.js");
const gateProcRegistry = require("./gate-proc-registry.js");
const { isLiveForeignSession, AGENT_SESSION_IDLE_MS } = require("./governance-constants.js");
const { readProcStartTime, readProcState } = require("./process-identity.js");
const { DEFAULT_TTL_SECONDS } = require("./identity-v2.js");
const { SESSION_LIVE_WINDOW_MS } = require("./upgrade-live-sessions.js");

const SCRIPTS_DIR = __dirname;
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const CLI = path.join(SCRIPTS_DIR, "coord-cli.js");
const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const iso = (ageMs) => new Date(NOW - ageMs).toISOString();

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

function checksum(content) {
  const bytes = Buffer.from(content);
  return { algo: "sha256", hex: crypto.createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
}

function manifest(version, contents) {
  const items = Object.entries(contents).map(([p, text]) => ({ path: p, match_policy: "exact", checksum: checksum(text) }));
  return JSON.stringify({ schema_version: 1, manifest_version: version, items }, null, 2) + "\n";
}

// A fresh adopter: a managed per-file surface, a project-owned board and NO coord/.runtime.
function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "coord-1100-"));
  const source = path.join(tmp, "source");
  const target = path.join(tmp, "target");
  const next = { "coord/scripts/alpha.js": "module.exports = 2;\n", "coord/scripts/beta.js": "module.exports = 'beta';\n" };
  const prior = { "coord/scripts/alpha.js": "module.exports = 1;\n", "coord/scripts/beta.js": "module.exports = 'beta';\n" };
  writeFile(source, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v2", next));
  writeFile(target, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v1", prior));
  for (const [rel, text] of Object.entries(next)) writeFile(source, rel, text);
  for (const [rel, text] of Object.entries(prior)) writeFile(target, rel, text);
  writeFile(target, "coord/project.config.js", "module.exports = { repos: {} };\n");
  writeFile(target, "coord/board/tasks.json", '{"tasks":[]}\n');
  writeFile(target, "coord/engine/compatibility-fixture.js", "installed engine tree\n");
  return { tmp, source, target };
}

function treeState(root) {
  const state = {};
  const walk = (dir) => {
    state[`${path.relative(root, dir).split(path.sep).join("/")}/`] = "dir";
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(abs); continue; }
      state[path.relative(root, abs).split(path.sep).join("/")] = fs.readFileSync(abs).toString("hex");
    }
  };
  walk(root);
  return state;
}

// Environment with every identity variable removed, then only what a case names.
function cleanEnv(extra = {}) {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!/^(CLAUDE|COORD|CODEX|GEMINI|GROK|AGENT|GOVERNANCE_MCP)/.test(name) && name !== "CLAUDECODE") env[name] = value;
  }
  return { ...env, ...extra };
}

const session = (over = {}) => ({
  session_id: "S-other", handle: "claude-other", thread_id: "thread-other", status: "active",
  board_path: "/elsewhere/tasks.json", claimed_at: iso(2 * HOUR), last_seen_at: iso(5 * MIN), ...over,
});
const sessionsFile = (target, records) => writeFile(target, "coord/.runtime/agent_sessions.json", records);
const instance = (over = {}) => ({
  provider: "anthropic", provider_session_id: "provider-other", instance_id: "inst-other", owner: "claudeother",
  started_at: iso(HOUR), heartbeat_at: iso(5 * MIN), ended_at: null, status: "active", ...over,
});
const instancesFile = (target, instances, leases = {}) =>
  writeFile(target, "coord/.runtime/identity/instances.json", { version: 1, instances, leases });

function check(target, env = {}) {
  return createUpgradeLiveSessions({ env: cleanEnv(env), nowMs: () => NOW }).check(target);
}

const liveIds = (result) => result.live.map((item) => item.id).sort();
const unverifiedSources = (result) => result.unverified.map((item) => item.source).sort();

// Table of liveness decisions. `setup(target)` builds the evidence; `env` is the caller's identity.
const SESSION_TABLE = [
  { name: "no runtime at all (fresh adopter or v1 pin)", setup: () => {}, live: [] },
  { name: "another active session heartbeat 5m ago is live", setup: (t) => sessionsFile(t, [session()]), live: ["S-other"] },
  { name: "heartbeat 20m ago is a quiet or idle registered identity, not live", setup: (t) => sessionsFile(t, [session({ last_seen_at: iso(20 * MIN) })]), live: [] },
  { name: "expired session never blocks", setup: (t) => sessionsFile(t, [session({ status: "expired" })]), live: [] },
  { name: "released session never blocks", setup: (t) => sessionsFile(t, [session({ status: "released", released_at: iso(MIN) })]), live: [] },
  { name: "active record with no parseable heartbeat does not block", setup: (t) => sessionsFile(t, [session({ last_seen_at: "garbage", claimed_at: undefined })]), live: [] },
  { name: "active record with no thread_id does not block", setup: (t) => sessionsFile(t, [session({ thread_id: undefined })]), live: [] },
  { name: "active record with a blank thread_id does not block", setup: (t) => sessionsFile(t, [session({ thread_id: "  " })]), live: [] },
  { name: "active record with a non-string thread_id does not block", setup: (t) => sessionsFile(t, [session({ thread_id: 7 })]), live: [] },
  { name: "own session by GROK_THREAD_ID does not block itself", setup: (t) => sessionsFile(t, [session({ thread_id: "grok-1" })]), env: { GROK_THREAD_ID: "grok-1" }, live: [] },
  { name: "own session by GEMINI_THREAD_ID does not block itself", setup: (t) => sessionsFile(t, [session({ thread_id: "gem-1" })]), env: { GEMINI_THREAD_ID: "gem-1" }, live: [] },
  { name: "own session by AGENT_THREAD_ID does not block itself", setup: (t) => sessionsFile(t, [session({ thread_id: "agent-1" })]), env: { AGENT_THREAD_ID: "agent-1" }, live: [] },
  {
    name: "with two provider ids set the engine's order decides (Codex before Claude), as for binding",
    setup: (t) => sessionsFile(t, [session({ session_id: "S-claude", thread_id: "c-1" })]),
    env: { CODEX_THREAD_ID: "x-1", CLAUDE_CODE_SESSION_ID: "c-1" }, live: ["S-claude"],
  },
  { name: "own session by COORD_SESSION_ID does not block itself", setup: (t) => sessionsFile(t, [session({ thread_id: "thread-me" })]), env: { COORD_SESSION_ID: "thread-me" }, live: [] },
  { name: "own session by provider thread id does not block itself", setup: (t) => sessionsFile(t, [session({ thread_id: "provider-me" })]), env: { CLAUDE_CODE_SESSION_ID: "provider-me" }, live: [] },
  {
    name: "sub-agents sharing one provider session id are one session and cannot block each other",
    setup: (t) => sessionsFile(t, [session({ session_id: "S-a", thread_id: "shared" }), session({ session_id: "S-b", thread_id: "shared" })]),
    env: { CLAUDE_CODE_SESSION_ID: "shared" }, live: [],
  },
  {
    name: "a sub-agent with its own COORD_SESSION_ID is blocked by a live sibling with another one",
    setup: (t) => sessionsFile(t, [session({ session_id: "S-a", thread_id: "agent-a" }), session({ session_id: "S-b", thread_id: "agent-b" })]),
    env: { COORD_SESSION_ID: "agent-a", CLAUDE_CODE_SESSION_ID: "shared" }, live: ["S-b"],
  },
  {
    name: "the orchestrator's provider session blocks a sub-agent that set COORD_SESSION_ID",
    setup: (t) => sessionsFile(t, [session({ session_id: "S-parent", thread_id: "shared" })]),
    env: { COORD_SESSION_ID: "agent-a", CLAUDE_CODE_SESSION_ID: "shared" }, live: ["S-parent"],
  },
  { name: "a session recorded at the pre-runtime legacy path is read", setup: (t) => writeFile(t, "coord/agent_sessions.json", [session({ session_id: "S-legacy" })]), live: ["S-legacy"] },
  {
    name: "the same session in both files is named once",
    setup: (t) => { sessionsFile(t, [session()]); writeFile(t, "coord/agent_sessions.json", [session()]); },
    live: ["S-other"],
  },
];

const INSTANCE_TABLE = [
  { name: "fresh identity instance (5m) is live and holds its lease", setup: (t) => instancesFile(t, [instance()], { claudeother: { instance_id: "inst-other" } }), live: ["inst-other"] },
  { name: "instance past the 15m TTL is a stale lease, not live", setup: (t) => instancesFile(t, [instance({ heartbeat_at: iso(20 * MIN) })], { claudeother: { instance_id: "inst-other" } }), live: [] },
  { name: "ended instance never blocks", setup: (t) => instancesFile(t, [instance({ status: "ended" })]), live: [] },
  { name: "revoked instance never blocks", setup: (t) => instancesFile(t, [instance({ status: "revoked" })]), live: [] },
  { name: "own instance by COORD_INSTANCE_ID does not block itself", setup: (t) => instancesFile(t, [instance({ instance_id: "inst-me" })]), env: { COORD_PROVIDER: "anthropic", COORD_INSTANCE_ID: "inst-me" }, live: [] },
  { name: "own instance by provider session id does not block itself", setup: (t) => instancesFile(t, [instance({ provider_session_id: "provider-me" })]), env: { COORD_PROVIDER_SESSION_ID: "provider-me" }, live: [] },
  { name: "COORD_INSTANCE_TTL widens the window for the caller", setup: (t) => instancesFile(t, [instance({ heartbeat_at: iso(20 * MIN) })]), env: { COORD_INSTANCE_TTL: "3600" }, live: ["inst-other"] },
];

const NEVER_BLOCK_TABLE = [
  {
    name: "registered identity with no session and no instance",
    setup: (t) => writeFile(t, "coord/.runtime/agents.json", [{ handle: "claude-ghost", id: "ghost", provider: "anthropic", status: "active" }]),
  },
  {
    name: "ticket owned by an absent session, lock heartbeat 1h ago",
    setup: (t) => {
      writeFile(t, "coord/board/tasks.json", { tasks: [{ ID: "X-1", Status: "doing", Owner: "claude-ghost" }] });
      writeFile(t, "coord/.runtime/locks/X-1.json", { ticket: "X-1", owner: "claude-ghost", session_id: "S-gone", heartbeat_utc: iso(HOUR) });
    },
  },
  {
    name: "lock heartbeat 1 minute ago with no live owner evidence (a lock alone is not liveness)",
    setup: (t) => writeFile(t, "coord/.runtime/locks/X-2.json", { ticket: "X-2", owner: "claude-ghost", identity_model: "v2", heartbeat_utc: iso(MIN) }),
  },
  {
    name: "expired v2 lease for an owner that holds a ticket",
    setup: (t) => {
      writeFile(t, "coord/.runtime/locks/X-3.json", { ticket: "X-3", owner: "claudeother", identity_model: "v2", heartbeat_utc: iso(HOUR) });
      instancesFile(t, [instance({ heartbeat_at: iso(HOUR) })], { claudeother: { instance_id: "inst-other" } });
    },
  },
];

for (const row of [...SESSION_TABLE, ...INSTANCE_TABLE]) {
  test(`COORD-1100 liveness: ${row.name}`, () => {
    const { tmp, target } = makeFixture();
    try {
      row.setup(target);
      const result = check(target, row.env);
      assert.deepStrictEqual(liveIds(result), [...row.live].sort());
      assert.deepStrictEqual(result.unverified, []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

for (const row of NEVER_BLOCK_TABLE) {
  test(`COORD-1100 never blocks: ${row.name}`, () => {
    const { tmp, target } = makeFixture();
    try {
      row.setup(target);
      const result = check(target);
      assert.deepStrictEqual(result, { live: [], unverified: [] });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test("COORD-1100 a live instance is named with its lease state and a session with its thread", () => {
  const { tmp, target } = makeFixture();
  try {
    sessionsFile(target, [session()]);
    instancesFile(target, [instance()], { claudeother: { instance_id: "inst-other" } });
    const result = check(target);
    const named = result.live.find((item) => item.kind === "instance");
    assert.strictEqual(named.holds_lease, true);
    assert.strictEqual(named.owner, "claudeother");
    assert.strictEqual(result.live.find((item) => item.kind === "session").thread_id, "thread-other");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Unreadable evidence is reported distinctly and does not block (fail open: see the module header).
const UNREADABLE_TABLE = [
  { name: "corrupt session file", setup: (t) => writeFile(t, "coord/.runtime/agent_sessions.json", "{not json"), source: "coord/.runtime/agent_sessions.json" },
  { name: "session file that is not an array", setup: (t) => writeFile(t, "coord/.runtime/agent_sessions.json", { a: 1 }), source: "coord/.runtime/agent_sessions.json" },
  { name: "session path that is a directory", setup: (t) => fs.mkdirSync(path.join(t, "coord/.runtime/agent_sessions.json"), { recursive: true }), source: "coord/.runtime/agent_sessions.json" },
  { name: "corrupt identity registry", setup: (t) => writeFile(t, "coord/.runtime/identity/instances.json", "oops"), source: "coord/.runtime/identity/instances.json" },
  { name: "unsupported identity registry version", setup: (t) => writeFile(t, "coord/.runtime/identity/instances.json", { version: 9, instances: [], leases: {} }), source: "coord/.runtime/identity/instances.json" },
  { name: "gate-procs that is a file", setup: (t) => writeFile(t, "coord/.runtime/gate-procs", "x"), source: "coord/.runtime/gate-procs" },
  { name: "invalid gate process entry", setup: (t) => writeFile(t, "coord/.runtime/gate-procs/broken.json", "{"), source: "coord/.runtime/gate-procs/broken.json" },
];

for (const row of UNREADABLE_TABLE) {
  test(`COORD-1100 unreadable evidence is reported distinctly: ${row.name}`, () => {
    const { tmp, target } = makeFixture();
    try {
      row.setup(target);
      const result = check(target);
      assert.deepStrictEqual(result.live, []);
      assert.deepStrictEqual(unverifiedSources(result), [row.source]);
      assert.ok(result.unverified[0].reason);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test("COORD-1100 unreadable evidence does not hide a live session found elsewhere", () => {
  const { tmp, target } = makeFixture();
  try {
    writeFile(target, "coord/.runtime/identity/instances.json", "oops");
    sessionsFile(target, [session()]);
    const result = check(target);
    assert.deepStrictEqual(liveIds(result), ["S-other"]);
    assert.deepStrictEqual(unverifiedSources(result), ["coord/.runtime/identity/instances.json"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Gate processes: a registered gate run counts only while its recorded pid still runs with the recorded start time.
const HAS_PROC = process.platform === "linux" && fs.existsSync("/proc/self/stat");

function sleeper() {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  return child;
}

test("COORD-1100 a running registered gate process is live; a dead or reused pid is not", { skip: !HAS_PROC }, async () => {
  const { tmp, target } = makeFixture();
  const child = sleeper();
  try {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const registryDir = path.join(target, "coord/.runtime/gate-procs");
    gateProcRegistry.writeEntry({ gateRunId: "run-live", ticket: "X-9", lane: "full", pids: [child.pid] }, { registryDir });
    let result = check(target);
    assert.deepStrictEqual(liveIds(result), ["run-live"]);
    assert.deepStrictEqual(result.live[0].pids, [child.pid]);

    const entry = JSON.parse(fs.readFileSync(path.join(registryDir, "run-live.json"), "utf8"));
    entry.procs[0].start_time = String(Number(entry.procs[0].start_time) + 1);
    fs.writeFileSync(path.join(registryDir, "run-live.json"), JSON.stringify(entry));
    result = check(target);
    assert.deepStrictEqual(result.live, [], "a reused pid (different start time) is not the recorded gate");

    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    gateProcRegistry.writeEntry({ gateRunId: "run-dead", ticket: "X-9", pids: [child.pid] }, { registryDir });
    assert.deepStrictEqual(check(target).live, []);
  } finally {
    child.kill("SIGKILL");
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("COORD-1100 one liveness definition: constants own the idle window and predicate, consumers import them", () => {
  const read = (name) => fs.readFileSync(path.join(SCRIPTS_DIR, name), "utf8");
  const definers = fs.readdirSync(SCRIPTS_DIR)
    .filter((name) => name.endsWith(".js") && !name.endsWith(".test.js"))
    .filter((name) => /\bAGENT_SESSION_IDLE_MS\s*=\s*\d/.test(read(name)));
  assert.deepStrictEqual(definers, ["governance-constants.js"]);
  assert.match(read("governance-session.js"), /isLiveForeignSession\(session, \{ currentThreadId, now, idleMs \}\)/);
  assert.match(read("upgrade-live-sessions.js"), /require\("\.\/governance-constants\.js"\)/);
  assert.doesNotMatch(read("upgrade-live-sessions.js"), /STALLED_LOCK_MS|isWorkspaceLeaseLive\(/);
  assert.strictEqual(AGENT_SESSION_IDLE_MS, 4 * HOUR);
  const row = session();
  const verdict = isLiveForeignSession(row, { currentThreadId: null, now: NOW });
  const { tmp, target } = makeFixture();
  try {
    sessionsFile(target, [row]);
    assert.strictEqual(check(target).live.length === 1, verdict, "the upgrade check and the co-located guard share one predicate");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// In-process command: refusal before any write, the pass case, unreadable evidence, recovery.
function capture() {
  const lines = [];
  return { log: (line) => lines.push(String(line)), text: () => lines.join("\n"), lines };
}

function commandFor(over = {}) {
  const cap = capture();
  const warnings = [];
  const command = createCoordUpgrade({
    log: cap.log, warn: (line) => warnings.push(line), env: cleanEnv(over.env), nowMs: () => NOW, ...over.deps,
  });
  return { command, cap, warnings };
}

test("COORD-1100 a live session refuses before anything is written, for apply, dry-run and plan-only", () => {
  const { tmp, source, target } = makeFixture();
  try {
    sessionsFile(target, [session()]);
    const before = treeState(target);
    for (const args of [["--from", source, "--dir", target], ["--from", source, "--dir", target, "--dry-run"], ["--dir", target]]) {
      const { command, cap } = commandFor();
      const result = command.run(args);
      assert.strictEqual(result.code, 1, args.join(" "));
      assert.match(result.error, /another Coord session is live/);
      assert.match(cap.text(), /S-other/);
      assert.match(cap.text(), /gov agent-release <session-id>/);
      assert.deepStrictEqual(treeState(target), before, "no lock, no receipt, no transaction, no managed write");
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("COORD-1100 --json refusal is parseable and names the live session; --check stays read-only and unaffected", () => {
  const { tmp, source, target } = makeFixture();
  try {
    sessionsFile(target, [session()]);
    const { command, cap } = commandFor();
    const result = command.run(["--from", source, "--dir", target, "--json"]);
    const report = JSON.parse(cap.text());
    assert.strictEqual(report.verdict, "live-session");
    assert.strictEqual(report.live_sessions[0].id, "S-other");
    assert.strictEqual(result.code, 1);
    const checkRun = commandFor();
    checkRun.command.run(["--check", "--dir", target]);
    assert.doesNotMatch(checkRun.cap.text(), /another Coord session is live/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("COORD-1100 the upgrade's own session does not block itself and the upgrade applies", () => {
  const { tmp, source, target } = makeFixture();
  try {
    sessionsFile(target, [session({ thread_id: "thread-me" })]);
    const { command } = commandFor({ env: { COORD_SESSION_ID: "thread-me" } });
    const result = command.run(["--from", source, "--dir", target]);
    assert.strictEqual(result.code, 0, result.error);
    assert.strictEqual(fs.readFileSync(path.join(target, "coord/scripts/alpha.js"), "utf8"), "module.exports = 2;\n");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("COORD-1100 unreadable evidence warns on its own channel and the upgrade proceeds", () => {
  const { tmp, source, target } = makeFixture();
  try {
    writeFile(target, "coord/.runtime/agent_sessions.json", "{corrupt");
    const { command, cap, warnings } = commandFor();
    const result = command.run(["--from", source, "--dir", target, "--json"]);
    assert.strictEqual(result.code, 0, result.error);
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0], /could not verify that no other session is live: coord\/\.runtime\/agent_sessions\.json/);
    assert.doesNotMatch(cap.text(), /WARNING/, "stdout stays machine-readable");
    JSON.parse(cap.text());
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function killMidUpgrade(source, target, env = {}) {
  const script = [
    "const create = require(process.argv[1]);",
    "create({ log: () => {}, warn: () => {}, checkpoint(name) {",
    "  if (name === 'after-write:coord/scripts/alpha.js') process.kill(process.pid, 'SIGKILL');",
    "} }).run(['--from', process.argv[2], '--dir', process.argv[3]]);",
  ].join("\n");
  const child = spawnSync(process.execPath, ["-e", script, path.join(SCRIPTS_DIR, "coord-upgrade.js"), source, target], { env: cleanEnv(env) });
  assert.strictEqual(child.signal, "SIGKILL");
}

test("COORD-1100 recovery of an interrupted upgrade applies the same rule", { skip: process.platform === "win32" }, () => {
  const { tmp, source, target } = makeFixture();
  try {
    killMidUpgrade(source, target);
    sessionsFile(target, [session()]);
    const interrupted = treeState(target);

    const blocked = commandFor();
    const refused = blocked.command.run(["--from", source, "--dir", target]);
    assert.strictEqual(refused.code, 1);
    assert.match(refused.error, /another Coord session is live/);
    assert.deepStrictEqual(treeState(target), interrupted, "recovery did not start: journal, backups, lock and managed bytes unchanged");

    sessionsFile(target, [session({ status: "expired" })]);
    const recovering = commandFor({ deps: { checkpoint: (name) => { if (name === "after-interrupted-recovery") throw new Error("stop after recovery proof"); } } });
    const result = recovering.command.run(["--from", source, "--dir", target]);
    assert.strictEqual(result.error, "stop after recovery proof");
    assert.match(recovering.cap.text(), /recovered 1 interrupted transaction/);
    assert.strictEqual(fs.readFileSync(path.join(target, "coord/scripts/alpha.js"), "utf8"), "module.exports = 1;\n");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Real CLI from THIS engine against a target that has a different engine version and no runtime.
function runCli(args, env = {}) {
  return spawnSync(process.execPath, [CLI, "upgrade", ...args], { encoding: "utf8", env: cleanEnv(env), cwd: os.tmpdir() });
}

function freshSessionRecord(over = {}) {
  const now = Date.now();
  return session({ claimed_at: new Date(now - 60 * 1000).toISOString(), last_seen_at: new Date(now - 30 * 1000).toISOString(), ...over });
}

test("COORD-1100 real CLI: a live session refuses with exit 1 and writes nothing", () => {
  const { tmp, source, target } = makeFixture();
  try {
    sessionsFile(target, [freshSessionRecord()]);
    const before = treeState(target);
    const run = runCli(["--from", source, "--dir", target]);
    assert.strictEqual(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /another Coord session is live in this installation: session S-other/);
    assert.match(run.stdout, /COORD-516-F2\) is not fixed/);
    assert.deepStrictEqual(treeState(target), before);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("COORD-1100 real CLI: stale, ended, idle and ownerless evidence passes and upgrades", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const old = new Date(Date.now() - 6 * HOUR).toISOString();
    sessionsFile(target, [
      freshSessionRecord({ session_id: "S-ended", status: "released" }),
      freshSessionRecord({ session_id: "S-idle", last_seen_at: old, claimed_at: old }),
    ]);
    instancesFile(target, [instance({ heartbeat_at: new Date(Date.now() - HOUR).toISOString() })], { claudeother: { instance_id: "inst-other" } });
    writeFile(target, "coord/.runtime/locks/X-1.json", { ticket: "X-1", owner: "claude-ghost", heartbeat_utc: new Date().toISOString() });
    const run = runCli(["--from", source, "--dir", target]);
    assert.strictEqual(run.status, 0, run.stdout + run.stderr);
    assert.strictEqual(fs.readFileSync(path.join(target, "coord/scripts/alpha.js"), "utf8"), "module.exports = 2;\n");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("COORD-1100 real CLI: the caller's own session passes while another thread would block", () => {
  const { tmp, source, target } = makeFixture();
  try {
    sessionsFile(target, [freshSessionRecord({ thread_id: "thread-me" })]);
    const own = runCli(["--from", source, "--dir", target, "--dry-run"], { COORD_SESSION_ID: "thread-me" });
    assert.strictEqual(own.status, 0, own.stdout + own.stderr);
    const other = runCli(["--from", source, "--dir", target, "--dry-run"], { COORD_SESSION_ID: "thread-someone-else" });
    assert.strictEqual(other.status, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("COORD-1100 F2 stays not fixed in the help, GOVERNANCE.md and ADR 0034", () => {
  const help = spawnSync(process.execPath, [CLI, "upgrade", "--help"], { encoding: "utf8", env: cleanEnv() }).stdout;
  assert.match(help, /a symlink or rename race on those paths is NOT\s+prevented/);
  assert.match(help, /does not fix the race above \(COORD-516-F2\)/);
  const governance = fs.readFileSync(path.join(REPO_ROOT, "coord/GOVERNANCE.md"), "utf8");
  assert.match(governance, /race on those paths is documented, not prevented/);
  assert.match(governance, /does not fix that race/);
  const adr = fs.readFileSync(path.join(REPO_ROOT, "coord/docs/decisions/0034-engine-upgrade-requires-exclusive-control-of-the-installation.md"), "utf8");
  assert.match(adr, /F2 is not fixed by this decision/);
  assert.match(help, /first\s+upgrade onto a version with this check runs the engine already installed/);
  assert.match(help, /that upgrade is unprotected/);
  assert.match(help, /more\s+than 15 minutes without a gov command does not count as live/);
  assert.match(governance, /more than 15 minutes without a\ngov command does not count as live/);
  assert.match(help, /recovering an\s+interrupted upgrade within 15 minutes of its crash may be refused until the window\s+passes/);
  assert.match(governance, /within 15 minutes of its crash may be refused until the window passes/);
  assert.match(governance, /that upgrade is unprotected/);
});

// ---- Review hardening: future heartbeats, malformed and hostile evidence, own session, recovery ----

const future = (ms) => new Date(NOW + ms).toISOString();

const FUTURE_TABLE = [
  { name: "a session heartbeat 100 years ahead", at: 100 * 365 * 24 * HOUR, live: [], unverified: 1 },
  { name: "a session heartbeat 3 hours ahead", at: 3 * HOUR, live: [], unverified: 1 },
  { name: "a session heartbeat 16 minutes ahead (past one TTL)", at: 16 * MIN, live: [], unverified: 1 },
  { name: "a session heartbeat 5 minutes ahead (clock skew within one TTL)", at: 5 * MIN, live: ["S-other"], unverified: 0 },
];

for (const row of FUTURE_TABLE) {
  test(`COORD-1100 future heartbeat: ${row.name}`, () => {
    const { tmp, target } = makeFixture();
    try {
      sessionsFile(target, [session({ last_seen_at: future(row.at) })]);
      const result = check(target);
      assert.deepStrictEqual(liveIds(result), row.live);
      assert.strictEqual(result.unverified.length, row.unverified);
      if (row.unverified) assert.match(result.unverified[0].reason, /heartbeat in the future/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test("COORD-1100 the shared predicate is unchanged for the co-located guard: a future record still reads as live there", () => {
  assert.strictEqual(isLiveForeignSession(session({ last_seen_at: future(100 * 365 * 24 * HOUR) }), { now: NOW }), true);
});

// Malformed and hostile evidence never throws and never hangs.
function mkfifo(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  assert.strictEqual(spawnSync("mkfifo", [file]).status, 0);
}

function symlinkTo(target, link, content) {
  writeFile(target, "elsewhere.json", content);
  fs.mkdirSync(path.dirname(path.join(target, link)), { recursive: true });
  fs.symlinkSync(path.join(target, "elsewhere.json"), path.join(target, link));
}

function sparseFile(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
  fs.truncateSync(file, bytes);
}

const GATE_G = "coord/.runtime/gate-procs/g.json";
const HOSTILE_TABLE = [
  { name: "gate entry whose procs is a string", setup: (t) => writeFile(t, GATE_G, { gate_run_id: "g", procs: "bad" }), source: GATE_G },
  { name: "gate entry whose procs is an object", setup: (t) => writeFile(t, GATE_G, { gate_run_id: "g", procs: { a: 1 } }), source: GATE_G },
  { name: "gate entry that is JSON null", setup: (t) => writeFile(t, GATE_G, "null"), source: GATE_G },
  { name: "gate entry without a gate_run_id", setup: (t) => writeFile(t, GATE_G, { procs: [] }), source: GATE_G },
  { name: "gate entry larger than the bound", setup: (t) => writeFile(t, GATE_G, `{"gate_run_id":"g","pad":"${"x".repeat(70 * 1024)}"}`), source: GATE_G },
  { name: "gate entry that is a FIFO", setup: (t) => mkfifo(path.join(t, GATE_G)), source: GATE_G },
  { name: "gate entry that is a symlink", setup: (t) => symlinkTo(t, GATE_G, { gate_run_id: "g", procs: [] }), source: GATE_G },
  { name: "session file that is a FIFO", setup: (t) => mkfifo(path.join(t, "coord/.runtime/agent_sessions.json")), source: "coord/.runtime/agent_sessions.json" },
  { name: "session file that is a symlink", setup: (t) => symlinkTo(t, "coord/.runtime/agent_sessions.json", [session()]), source: "coord/.runtime/agent_sessions.json" },
  { name: "session file larger than the bound", setup: (t) => sparseFile(path.join(t, "coord/.runtime/agent_sessions.json"), 17 * 1024 * 1024), source: "coord/.runtime/agent_sessions.json" },
  { name: "identity registry that is a FIFO", setup: (t) => mkfifo(path.join(t, "coord/.runtime/identity/instances.json")), source: "coord/.runtime/identity/instances.json" },
  { name: "identity registry with a null instance entry", setup: (t) => writeFile(t, "coord/.runtime/identity/instances.json", { version: 1, instances: [null], leases: {} }), source: "coord/.runtime/identity/instances.json" },
];

for (const row of HOSTILE_TABLE) {
  test(`COORD-1100 hostile evidence is unverified, never a throw or a hang: ${row.name}`, { timeout: 20000 }, () => {
    const { tmp, target } = makeFixture();
    try {
      row.setup(target);
      const result = check(target);
      assert.deepStrictEqual(result.live, []);
      assert.deepStrictEqual(unverifiedSources(result), [row.source]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test("COORD-1100 one malformed gate entry does not hide a running one, and the upgrade still applies", { skip: !HAS_PROC, timeout: 20000 }, async () => {
  const { tmp, source, target } = makeFixture();
  const child = sleeper();
  try {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const registryDir = path.join(target, "coord/.runtime/gate-procs");
    writeFile(target, "coord/.runtime/gate-procs/a-bad.json", { gate_run_id: "bad", procs: "x" });
    gateProcRegistry.writeEntry({ gateRunId: "run-live", pids: [child.pid] }, { registryDir });
    const result = check(target);
    assert.deepStrictEqual(liveIds(result), ["run-live"]);
    assert.strictEqual(result.unverified.length, 1);
    fs.rmSync(path.join(registryDir, "run-live.json"));
    const { command, warnings } = commandFor();
    assert.strictEqual(command.run(["--from", source, "--dir", target]).code, 0);
    assert.strictEqual(warnings.length, 1);
  } finally {
    child.kill("SIGKILL");
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Text from records is escaped and bounded, in the refusal, the JSON and the warnings.
test("COORD-1100 hostile record text cannot forge or flood a message", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const hostile = "\u001b[2J\u001b]0;pwn\u0007evil\nUpgrade complete. Safe to proceed.\r$ rm -rf";
    sessionsFile(target, [session({ handle: hostile, session_id: `S${hostile}`, thread_id: hostile, last_seen_at: iso(MIN) })]);
    instancesFile(target, [instance({ instance_id: hostile, owner: hostile })]);
    writeFile(target, "coord/.runtime/gate-procs/x\u001b[31m.json", "{");
    const { command, cap, warnings } = commandFor();
    const result = command.run(["--from", source, "--dir", target]);
    const text = [cap.text(), ...warnings, result.error].join(" ");
    assert.doesNotMatch(text, /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/);
    assert.strictEqual(cap.lines.length, 1, "the refusal is one line");
    assert.strictEqual(warnings.length, 1);
    sessionsFile(target, [session({ handle: "h".repeat(5000), last_seen_at: iso(MIN) })]);
    assert.ok(commandFor().command.run(["--from", source, "--dir", target]).error.length < 2500);
    const json = commandFor();
    json.command.run(["--from", source, "--dir", target, "--json"]);
    assert.ok(JSON.parse(json.cap.text()).live_sessions[0].handle.length <= 90);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("COORD-1100 one thread-id resolver in governance-constants: the upgrade check and governance-session import it", () => {
  const read = (name) => fs.readFileSync(path.join(SCRIPTS_DIR, name), "utf8");
  assert.match(read("upgrade-live-sessions.js"), /currentThreadId[^;]*require\("\.\/governance-constants\.js"\)/);
  assert.match(read("governance-session.js"), /currentThreadId[^;]*\} = require\("\.\/governance-constants\.js"\)/);
  assert.doesNotMatch(read("upgrade-live-sessions.js"), /effectiveThreadId|CLAUDE_CODE_SESSION_ID|GROK_THREAD_ID/);
  const registryOwners = fs.readdirSync(SCRIPTS_DIR)
    .filter((name) => name.endsWith(".js") && !name.endsWith(".test.js"))
    .filter((name) => read(name).includes("const PROVIDER_REGISTRY = ["));
  assert.deepStrictEqual(registryOwners, ["governance-constants.js"]);
});

// Previews, and the two human decisions as one-line switches tested at either value.
const WINDOW_TABLE = [
  { windowMs: 4 * HOUR, ageMs: HOUR, live: true },
  { windowMs: 4 * HOUR, ageMs: 5 * HOUR, live: false },
  { windowMs: 15 * MIN, ageMs: 14 * MIN, live: true },
  { windowMs: 15 * MIN, ageMs: 16 * MIN, live: false },
  { windowMs: 15 * MIN, ageMs: HOUR, live: false },
  { windowMs: 15 * MIN, ageMs: 5 * MIN, live: true },
];

for (const row of WINDOW_TABLE) {
  test(`COORD-1100 session window ${row.windowMs / MIN} minutes: a record ${row.ageMs / MIN} minutes old is ${row.live ? "live" : "not live"}`, () => {
    const { tmp, target } = makeFixture();
    try {
      sessionsFile(target, [session({ last_seen_at: iso(row.ageMs) })]);
      const result = createUpgradeLiveSessions({ env: cleanEnv(), nowMs: () => NOW, sessionWindowMs: row.windowMs }).check(target);
      assert.strictEqual(result.live.length === 1, row.live);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

test("COORD-1100 the session window is one named constant defaulting to the human ruling", () => {
  assert.strictEqual(SESSION_LIVE_WINDOW_MS, DEFAULT_TTL_SECONDS * 1000, "one definition: identity-v2's TTL");
  assert.strictEqual(SESSION_LIVE_WINDOW_MS, 15 * MIN);
  assert.strictEqual(AGENT_SESSION_IDLE_MS, 4 * HOUR, "the co-located guard keeps its 4 hour window");
});

// m17: the check reads only a target whose coord root has already been validated.
test("COORD-1100 the check does not run before the target coord root is validated", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const linked = path.join(tmp, "linked");
    fs.mkdirSync(linked);
    fs.symlinkSync(path.join(target, "coord"), path.join(linked, "coord"));
    let calls = 0;
    const spy = { check: () => { calls += 1; return { live: [], unverified: [] }; }, unverifiedLines: () => [], ownIdentity: () => null };
    const { command } = commandFor({ deps: { liveSessions: spy } });
    const result = command.run(["--from", source, "--dir", linked]);
    assert.strictEqual(result.code, 1);
    assert.strictEqual(calls, 0, "the symlinked coord root is refused before any evidence is read");
    assert.doesNotMatch(result.error, /another Coord session/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("COORD-1100 bidi and zero-width characters are escaped in every message", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const tricky = "a\u202Eb\u200Bc\u2066d\uFEFFe\u061Cf\u00ADg\u180Eh";
    sessionsFile(target, [session({ handle: tricky, last_seen_at: iso(MIN) })]);
    const { command, cap } = commandFor();
    command.run(["--from", source, "--dir", target]);
    assert.doesNotMatch(cap.text(), /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/);
    assert.match(cap.text(), /a\\u202eb\\u200bc\\u2066d\\ufeffe/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("COORD-1100 at most 10 live sessions are listed and the rest are counted", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const many = Array.from({ length: 25 }, (_, i) => session({ session_id: `S-${i}`, thread_id: `t-${i}`, last_seen_at: iso(MIN) }));
    sessionsFile(target, many);
    const { command, cap } = commandFor();
    const result = command.run(["--from", source, "--dir", target]);
    assert.strictEqual((cap.text().match(/session S-\d+/g) || []).length, 10);
    assert.match(result.error, /; and 15 more\./);
    const json = commandFor();
    json.command.run(["--from", source, "--dir", target, "--json"]);
    const report = JSON.parse(json.cap.text());
    assert.strictEqual(report.live_sessions.length, 10);
    assert.strictEqual(report.live_total, 25);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// F1: an ended gate process (zombie or dead state) is not running and does not block.
test("COORD-1100 a zombie gate process is ended and does not block", { skip: !HAS_PROC || spawnSync("python3", ["-V"]).status !== 0, timeout: 20000 }, async () => {
  const { tmp, target } = makeFixture();
  // A parent that never reaps its child: the killed child stays a zombie until the parent exits.
  const script = "import subprocess, os, time\nc = subprocess.Popen(['sleep', '60'])\nprint(c.pid, flush=True)\ntime.sleep(0.3)\nos.kill(c.pid, 9)\ntime.sleep(60)";
  const parent = spawn("python3", ["-c", script], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    const childPid = await new Promise((resolve) => parent.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim()))));
    const registryDir = path.join(target, "coord/.runtime/gate-procs");
    gateProcRegistry.writeEntry({ gateRunId: "run-zombie", pids: [childPid] }, { registryDir });
    assert.deepStrictEqual(liveIds(check(target)), ["run-zombie"], "running before it is killed");
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.strictEqual(readProcState(childPid), "Z", "the killed child is a zombie until its parent reaps it");
    assert.deepStrictEqual(check(target).live, []);
  } finally {
    parent.kill("SIGKILL");
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("COORD-1100 a gate entry is read from every file however many there are", () => {
  const { tmp, target } = makeFixture();
  try {
    for (let i = 0; i < 1100; i += 1) writeFile(target, `coord/.runtime/gate-procs/g${i}.json`, { gate_run_id: `g${i}`, procs: [] });
    writeFile(target, "coord/.runtime/gate-procs/zz-bad.json", "{");
    assert.deepStrictEqual(unverifiedSources(check(target)), ["coord/.runtime/gate-procs/zz-bad.json"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("COORD-1100 no live engine file or doc still names governance-session as the home of PROVIDER_REGISTRY", () => {
  for (const rel of ["coord/engine/scripts/agent-identity-env.js", "coord/engine/scripts/test-runner.js", "coord/product/TESTING_AND_GATES.md", "coord/engine/docs/provider-thread-id-sources.md"]) {
    const text = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert.doesNotMatch(text, /governance-session(?:\.js)?`? `?PROVIDER_REGISTRY|PROVIDER_REGISTRY, governance-session/, rel);
  }
});

// Documented limit: no exemption for the crashed upgrader. Its own record blocks recovery until the window passes.
test("COORD-1100 recovering within 15 minutes of a crash is refused by the crashed upgrader's own record until the window passes", { skip: process.platform === "win32" }, () => {
  const { tmp, source, target } = makeFixture();
  try {
    killMidUpgrade(source, target, { COORD_SESSION_ID: "upgrader-thread" });
    const stop = (name) => { if (name === "after-interrupted-recovery") throw new Error("stop after recovery proof"); };
    sessionsFile(target, [session({ thread_id: "upgrader-thread", last_seen_at: iso(2 * MIN) })]);
    const interrupted = treeState(target);
    const refused = commandFor({ env: { COORD_SESSION_ID: "restarted-thread" } }).command.run(["--from", source, "--dir", target]);
    assert.strictEqual(refused.code, 1);
    assert.match(refused.error, /another Coord session is live/);
    assert.match(refused.error, /recovering an interrupted upgrade within 15 minutes of its crash can be refused until then/);
    assert.match(refused.error, /coord upgrade --dry-run/);
    assert.deepStrictEqual(treeState(target), interrupted);
    sessionsFile(target, [session({ thread_id: "upgrader-thread", last_seen_at: iso(16 * MIN) })]);
    const later = commandFor({ env: { COORD_SESSION_ID: "restarted-thread" }, deps: { checkpoint: stop } });
    assert.strictEqual(later.command.run(["--from", source, "--dir", target]).error, "stop after recovery proof");
    assert.match(later.cap.text(), /recovered 1 interrupted transaction/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("COORD-1100 a registered gate run is live even when it includes this very process (no ancestor exemption)", { skip: !HAS_PROC }, () => {
  const { tmp, target } = makeFixture();
  try {
    gateProcRegistry.writeEntry({ gateRunId: "run-self", pids: [process.pid] }, { registryDir: path.join(target, "coord/.runtime/gate-procs") });
    assert.deepStrictEqual(liveIds(check(target)), ["run-self"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Ancestors are not exempt: a registered gate run that launched this upgrade blocks it.
test("COORD-1100 an ancestor gate process blocks the upgrade", { skip: !HAS_PROC }, () => {
  const { tmp, target } = makeFixture();
  try {
    gateProcRegistry.writeEntry({ gateRunId: "run-parent", pids: [process.ppid] }, { registryDir: path.join(target, "coord/.runtime/gate-procs") });
    assert.deepStrictEqual(liveIds(check(target)), ["run-parent"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("COORD-1100 the upgrade journal stores no upgrader identity", { skip: process.platform === "win32" }, () => {
  const { tmp, source, target } = makeFixture();
  try {
    killMidUpgrade(source, target, { COORD_SESSION_ID: "upgrader-thread-xyz", COORD_INSTANCE_ID: "inst-xyz", COORD_PROVIDER: "anthropic" });
    const dirs = path.join(target, "coord/.runtime/upgrade-transactions");
    const text = fs.readFileSync(path.join(dirs, fs.readdirSync(dirs)[0], "transaction.json"), "utf8");
    assert.ok(!("upgrader" in JSON.parse(text)));
    assert.doesNotMatch(text, /upgrader-thread-xyz|inst-xyz/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// A zombie leader whose other threads still run keeps the process running: it blocks.
test("COORD-1100 a zombie leader with a running thread is live; a plain zombie is not", { skip: !HAS_PROC || spawnSync("python3", ["-V"]).status !== 0, timeout: 20000 }, async () => {
  const { tmp, target } = makeFixture();
  const script = "import ctypes, threading, time, os\nthreading.Thread(target=lambda: time.sleep(30)).start()\nprint(os.getpid(), flush=True)\nctypes.CDLL(None).pthread_exit(0)";
  const child = spawn("python3", ["-I", "-c", script], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    const pid = await new Promise((resolve) => child.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim()))));
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.strictEqual(readProcState(pid), "Z", "the leader has exited but the process is not gone");
    gateProcRegistry.writeEntry({ gateRunId: "run-threads", pids: [pid] }, { registryDir: path.join(target, "coord/.runtime/gate-procs") });
    assert.deepStrictEqual(liveIds(check(target)), ["run-threads"]);
  } finally {
    child.kill("SIGKILL");
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// COORD-1113: a fake /proc lets the gate-process rules run against exact process states.
function fakeProcRoot(tmp, processes) {
  const procRoot = path.join(tmp, "fake-proc");
  for (const [pid, { state, threads }] of Object.entries(processes)) {
    fs.mkdirSync(path.join(procRoot, pid), { recursive: true });
    fs.writeFileSync(path.join(procRoot, pid, "stat"), `${pid} (fake) ${state} ${Array(18).fill("0").join(" ")} 424242 0\n`);
    if (threads) for (const tid of threads) fs.mkdirSync(path.join(procRoot, pid, "task", String(tid)), { recursive: true });
  }
  return procRoot;
}

test("COORD-1113 an ended gate process (state X, or a zombie with no task directory) does not block; a running one is named in the refusal", { skip: process.platform === "win32" }, () => {
  const { refusalMessage } = require("./upgrade-live-sessions.js");
  const { tmp, target } = makeFixture();
  try {
    const registryDir = path.join(target, "coord/.runtime/gate-procs");
    const pid = process.pid;
    const checkWith = (state, threads) => {
      const procRoot = fakeProcRoot(tmp, { [pid]: { state, threads } });
      gateProcRegistry.writeEntry({ gateRunId: "run-fake", ticket: "X-7", pids: [pid] }, { registryDir, procRoot });
      return createUpgradeLiveSessions({ env: cleanEnv(), nowMs: () => NOW, procRoot }).check(target);
    };
    assert.deepStrictEqual(checkWith("X").live, [], "state X is ended");
    fs.rmSync(path.join(tmp, "fake-proc"), { recursive: true });
    assert.deepStrictEqual(checkWith("Z").live, [], "a zombie whose task directory is unreadable is ended");
    fs.rmSync(path.join(tmp, "fake-proc"), { recursive: true });
    assert.deepStrictEqual(checkWith("Z", [1, 2]).live.map((item) => item.id), ["run-fake"], "a zombie leader with another thread is live");
    fs.rmSync(path.join(tmp, "fake-proc"), { recursive: true });
    const running = checkWith("S");
    assert.deepStrictEqual(running.live, [{ kind: "gate-process", id: "run-fake", ticket: "X-7", pids: [pid] }]);
    assert.match(refusalMessage(running.live), new RegExp(`gate run run-fake \\(ticket X-7, pid ${pid}\\)`));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("COORD-1113 a gate entry that vanishes between listing and reading is unverified, not live", (t) => {
  const { tmp, target } = makeFixture();
  try {
    const registryDir = path.join(target, "coord/.runtime/gate-procs");
    fs.mkdirSync(registryDir, { recursive: true });
    const real = fs.readdirSync;
    t.mock.method(fs, "readdirSync", (dir, ...rest) => (dir === registryDir ? ["ghost.json"] : real(dir, ...rest)));
    const result = check(target);
    assert.deepStrictEqual(result.live, []);
    assert.deepStrictEqual(result.unverified, [{ source: "coord/.runtime/gate-procs/ghost.json", reason: "vanished" }]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("COORD-1113 records missing optional fields are named with placeholders", () => {
  const { tmp, target } = makeFixture();
  try {
    sessionsFile(target, [{ status: "active", thread_id: "thread-bare", claimed_at: iso(5 * MIN) }]);
    instancesFile(target, [{ instance_id: "inst-bare", status: "active", heartbeat_at: iso(5 * MIN) }]);
    const result = check(target);
    const session = result.live.find((item) => item.kind === "session");
    assert.deepStrictEqual(
      [session.id, session.handle, session.last_seen_at], ["?", "?", iso(5 * MIN)],
      "a session without id or handle is named ?, with its claim time as last seen",
    );
    const instance = result.live.find((item) => item.kind === "instance");
    assert.deepStrictEqual([instance.owner, instance.provider_session_id], ["?", ""]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("COORD-1113 an unreadable file that throws a bare error is reported as unreadable, and the default clock is used", (t) => {
  const { tmp, target } = makeFixture();
  try {
    const sessionFile = path.join(target, "coord/.runtime/agent_sessions.json");
    const real = fs.openSync;
    t.mock.method(fs, "openSync", (file, ...rest) => {
      if (file === sessionFile) throw new Error("");
      return real(file, ...rest);
    });
    const result = createUpgradeLiveSessions({ env: cleanEnv() }).check(target);
    assert.deepStrictEqual(result.unverified, [{ source: "coord/.runtime/agent_sessions.json", reason: "unreadable" }]);
    assert.deepStrictEqual(result.live, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("COORD-1113 evidence is still read where the platform has no O_NOFOLLOW or O_NONBLOCK", () => {
  const Module = require("node:module");
  const { tmp, target } = makeFixture();
  const modulePath = require.resolve("./upgrade-live-sessions.js");
  const realLoad = Module._load;
  // fs.constants is frozen in place, so the module under test is handed a copy of fs without those flags.
  Module._load = function load(request, parent, ...rest) {
    const loaded = realLoad.call(this, request, parent, ...rest);
    if (request !== "node:fs" || parent?.filename !== modulePath) return loaded;
    const { O_NOFOLLOW, O_NONBLOCK, ...constants } = loaded.constants;
    return { ...loaded, constants };
  };
  try {
    delete require.cache[modulePath];
    const fresh = require("./upgrade-live-sessions.js");
    sessionsFile(target, [session()]);
    const result = fresh.createUpgradeLiveSessions({ env: cleanEnv(), nowMs: () => NOW }).check(target);
    assert.deepStrictEqual(result.live.map((item) => item.id), ["S-other"]);
    assert.strictEqual(fresh.clean(undefined), "", "an absent value cleans to the empty string");
  } finally {
    Module._load = realLoad;
    delete require.cache[modulePath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
