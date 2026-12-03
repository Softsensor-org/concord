"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { describePreviousWorkspaceRetained } = require("./claim-transfer-preview.js");
const { createWorkspaceReleaseProbes } = require("./workspace-release-probes.js");
const { createWorkspaceReleaseFixture, gitFixture } = require("./test-git-fixture.js");
const { gitTry } = require("./git-ops.js");

function describeFor(fixture, extra = {}) {
  return describePreviousWorkspaceRetained({
    ticketId: fixture.ticketId, repoCode: "B", worktree: fixture.worktreePath, branch: fixture.branch,
    previousOwner: "claudea0000", workspaceOwner: "claudea0000", ...extra,
  });
}

function snapshot(fixture) {
  return {
    board: fs.readFileSync(fixture.boardPath),
    status: gitFixture(fixture.worktreePath, ["status", "--porcelain", "--untracked-files=all"]),
    head: gitFixture(fixture.worktreePath, ["rev-parse", "HEAD"]),
    worktrees: gitFixture(fixture.backendRoot, ["worktree", "list", "--porcelain"]),
  };
}

for (const [label, options, expected] of [
  ["clean and pushed", {}, { uncommitted_changes: false, unpushed_commits: false }],
  ["uncommitted changes", { dirty: true }, { uncommitted_changes: true, unpushed_commits: false }],
  ["unpushed commits", { unpushed: true }, { uncommitted_changes: false, unpushed_commits: true }],
]) {
  test(`COORD-1077 reports the retained workspace as ${label} without touching it`, (t) => {
    const fixture = createWorkspaceReleaseFixture(t, options);
    const before = snapshot(fixture);
    const report = describeFor(fixture);
    assert.equal(report.path, path.resolve(fixture.worktreePath));
    assert.equal(report.reason, "new_owner_continues_in_it");
    assert.equal(report.uncommitted_changes, expected.uncommitted_changes);
    assert.equal(report.unpushed_commits, expected.unpushed_commits);
    assert.deepEqual(report.other_worktrees, []);
    assert.deepEqual(snapshot(fixture), before, "reporting must not change the board or worktree");
    assert.deepEqual(describeFor(fixture), report, "the report is deterministic, so receipt and preview agree");
  });
}

test("COORD-1077 reports unknown, never an error, when a state probe fails", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  const failing = createWorkspaceReleaseProbes({
    gitTry: (root, args, opts) => (args[0] === "status" || args[0] === "rev-list")
      ? { status: 128, stdout: "", stderr: "simulated probe failure" } : gitTry(root, args, opts),
  });
  const report = describeFor(fixture, { probes: failing });
  assert.equal(report.uncommitted_changes, "unknown");
  assert.equal(report.unpushed_commits, "unknown");
  assert.equal(report.state_reason, "probe_failed");
  const broken = describeFor(fixture, { probes: { inspectCandidate() { throw new Error("boom"); }, worktreeList() { throw new Error("boom"); } } });
  assert.equal(broken.uncommitted_changes, "unknown");
  assert.equal(broken.state_reason, "probe_failed");
  assert.equal(broken.other_worktrees, "unknown");
  assert.equal(describePreviousWorkspaceRetained({ ticketId: fixture.ticketId }), undefined);
});

test("COORD-1077 lists a separate worktree for the same ticket under another namespace and removes nothing", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  const stale = path.join(fixture.backendRoot, ".worktrees", "someoneelse", fixture.ticketId);
  gitFixture(fixture.backendRoot, ["worktree", "add", "-b", "agent/stale-copy", stale, "dev"]);
  fs.writeFileSync(path.join(stale, "scratch.txt"), "stale work");
  const report = describeFor(fixture);
  assert.equal(report.other_worktrees.length, 1);
  assert.equal(fs.realpathSync(report.other_worktrees[0].path), fs.realpathSync(stale));
  assert.equal(report.other_worktrees[0].namespace, "someoneelse");
  assert.equal(report.other_worktrees[0].uncommitted_changes, true);
  assert.ok(fs.existsSync(stale) && fs.existsSync(fixture.worktreePath), "nothing is removed");
});

// COORD-1077 review fixes: the report names what it cannot read, and what it reads is the retained worktree itself.
const { describeTransferWorkspace } = require("./claim-transfer-preview.js");

test("COORD-1077 reports exactly the retained checkout: path, branch, owners, state and no other worktree", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  fs.mkdirSync(path.join(fixture.worktreePath, "sub"));
  const unnormalized = `${fixture.worktreePath}/sub/../`;
  const report = describeFor(fixture, { worktree: unnormalized });
  assert.deepEqual(report, {
    path: path.resolve(fixture.worktreePath), branch: fixture.branch, reason: "new_owner_continues_in_it",
    previous_owner: "claudea0000", workspace_owner: "claudea0000",
    uncommitted_changes: false, unpushed_commits: false, state_reason: null, other_worktrees: [],
  });
});

test("COORD-1077 takes branch and workspace owner from the lock first, then the review workspace, then the previous owner", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  const row = { Repo: "B" };
  const report = (input) => describeTransferWorkspace({ ticketId: fixture.ticketId, row, previousOwner: "prev", ...input }).previous_workspace_retained;
  const preserved = { worktree: fixture.worktreePath, branch: "review-branch", workspace_owner: "review-owner" };
  const withLock = (extra) => ({ worktree: fixture.worktreePath, branch: "lock-branch", owner: "lock-owner", ...extra });

  // a review ticket holds no lock: the preserved PR workspace is what the new owner continues in
  const review = report({ lock: null, preservedWorkspace: preserved });
  assert.equal(review.path, path.resolve(fixture.worktreePath));
  assert.equal(review.branch, "review-branch");
  assert.equal(review.workspace_owner, "review-owner");
  assert.equal(review.previous_owner, "prev");
  assert.equal(review.uncommitted_changes, false);

  assert.equal(report({ lock: withLock({ workspace_owner: " ns-owner " }), preservedWorkspace: preserved }).workspace_owner, "ns-owner");
  assert.equal(report({ lock: withLock(), preservedWorkspace: preserved }).workspace_owner, "lock-owner");
  assert.equal(report({ lock: withLock(), preservedWorkspace: preserved }).branch, "lock-branch");
  assert.equal(report({ lock: { worktree: fixture.worktreePath }, preservedWorkspace: null }).workspace_owner, "prev");
  assert.deepEqual(describeTransferWorkspace({ ticketId: fixture.ticketId, row, previousOwner: "prev", lock: null, preservedWorkspace: null }), {});
});

test("COORD-1077 lists the other worktrees of the ticket in path order", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  for (const namespace of ["zeta", "alpha", "mid"]) {
    gitFixture(fixture.backendRoot, ["worktree", "add", "-b", `agent/${namespace}-copy`, path.join(fixture.backendRoot, ".worktrees", namespace, fixture.ticketId), "dev"]);
  }
  const real = createWorkspaceReleaseProbes({});
  const reversed = { inspectCandidate: real.inspectCandidate, worktreeList: (root) => real.worktreeList(root).reverse() };
  for (const probes of [undefined, reversed]) {
    const listed = describeFor(fixture, { probes });
    assert.deepEqual(listed.other_worktrees.map((entry) => entry.namespace), ["alpha", "mid", "zeta"]);
  }
  const report = describeFor(fixture);
  assert.deepEqual(report.other_worktrees.map((entry) => entry.namespace), ["alpha", "mid", "zeta"]);
  assert.deepEqual(report.other_worktrees.map((entry) => entry.branch), ["agent/alpha-copy", "agent/mid-copy", "agent/zeta-copy"]);
});

test("COORD-1077 reads the state of a worktree root only, never of the repository around a directory", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  const plain = path.join(fixture.backendRoot, "plain-notes");
  fs.mkdirSync(plain);
  fs.writeFileSync(path.join(plain, "hand-work.txt"), "unsaved");
  const inside = path.join(fixture.worktreePath, "src-dir");
  fs.mkdirSync(inside);
  for (const directory of [plain, inside]) {
    const report = describeFor(fixture, { worktree: directory });
    assert.equal(report.uncommitted_changes, "unknown", directory);
    assert.equal(report.unpushed_commits, "unknown", directory);
    assert.equal(report.state_reason, "not_a_worktree_root", directory);
  }
  assert.equal(describeFor(fixture).state_reason, null);
});

test("COORD-1077 a registered directory whose git link is gone reads unknown, not the enclosing repository", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  fs.unlinkSync(path.join(fixture.worktreePath, ".git"));
  const report = describeFor(fixture);
  assert.equal(report.state_reason, "not_a_worktree_root");
  assert.equal(report.uncommitted_changes, "unknown");
  assert.equal(report.unpushed_commits, "unknown");
});

test("COORD-1077 requires the repository to list the path, by real path", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  const real = createWorkspaceReleaseProbes({});
  const withList = (rows) => ({ inspectCandidate: real.inspectCandidate, worktreeList: () => rows });
  const alias = path.join(fixture.backendRoot, "list-alias");
  fs.symlinkSync(fixture.worktreePath, alias, "dir");
  assert.equal(describeFor(fixture, { probes: withList([{ path: "/somewhere/else", branch: "x" }]) }).state_reason, "not_a_worktree_root");
  assert.equal(describeFor(fixture, { probes: withList([{ path: alias, branch: fixture.branch }]) }).state_reason, null);
  assert.equal(describeFor(fixture, { probes: withList([{ branch: "no-path" }, { path: fixture.worktreePath }]) }).state_reason, null);
});

test("COORD-1077 reports a missing path as missing", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  const gone = path.join(fixture.backendRoot, ".worktrees", "nobody", "gone");
  const report = describeFor(fixture, { worktree: gone });
  assert.equal(report.path, gone);
  assert.equal(report.state_reason, "path_missing");
  assert.equal(report.uncommitted_changes, "unknown");
  assert.equal(report.unpushed_commits, "unknown");
});

test("COORD-1077 does not list a symbolic-link alias of the retained worktree as another worktree", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  const alias = path.join(fixture.backendRoot, "alias-to-retained");
  fs.symlinkSync(fixture.worktreePath, alias, "dir");
  const report = describeFor(fixture, { worktree: alias });
  assert.deepEqual(report.other_worktrees, []);
  assert.equal(report.state_reason, null);
  assert.equal(report.uncommitted_changes, false);
  assert.equal(report.path, alias);
});

test("COORD-1077 a worktree list that is not an array reads unknown, never an empty list", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  const real = createWorkspaceReleaseProbes({});
  const report = describeFor(fixture, { probes: { inspectCandidate: real.inspectCandidate, worktreeList: () => ({ not: "an array" }) } });
  assert.equal(report.other_worktrees, "unknown");
  assert.equal(report.state_reason, "probe_failed");
});

test("COORD-1077 bounds every git call and reads unknown with probe_timeout instead of hanging or failing", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  const calls = [];
  const hung = (dir, args, options) => { calls.push({ args, timeout: options?.timeout }); return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) }; };
  const report = describeFor(fixture, { gitTry: hung });
  assert.equal(report.state_reason, "probe_timeout");
  assert.equal(report.uncommitted_changes, "unknown");
  assert.equal(report.unpushed_commits, "unknown");
  assert.equal(report.other_worktrees, "unknown");
  assert.ok(calls.length > 0 && calls.every((call) => Number.isFinite(call.timeout) && call.timeout > 0 && call.timeout <= 5000), JSON.stringify(calls));

  const none = [];
  const spent = describeFor(fixture, { gitTry: (...args) => { none.push(args); return { status: 0, stdout: "" }; }, timeoutMs: 0 });
  assert.equal(spent.state_reason, "probe_timeout");
  assert.deepEqual(none, [], "an exhausted budget starts no further git call");
});

test("COORD-1077 asks the probes about the retained worktree itself", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  const real = createWorkspaceReleaseProbes({});
  const asked = [];
  const spy = { inspectCandidate: (candidate) => { asked.push(candidate); return real.inspectCandidate(candidate); }, worktreeList: (root) => real.worktreeList(root) };
  const report = describeFor(fixture, { probes: spy });
  const root = fs.realpathSync(fixture.worktreePath);
  assert.equal(report.state_reason, null);
  assert.deepEqual(asked.map((candidate) => [candidate.worktreePath, candidate.repoRoot, candidate.ticketId, candidate.repoCode]), [[root, root, fixture.ticketId, "B"]]);
});

// COORD-1077 re-review: a timed-out or signalled call is a failure, never a value; the probes ignore GIT_* location variables.
function withGitShim(t, body) {
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "coord1077-shim-"));
  const real = require("node:child_process").execSync("command -v git", { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(shimDir, "git"), `#!/bin/bash\n${body}\nexec ${real} "$@"\n`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${shimDir}:${before}`;
  t.after(() => { process.env.PATH = before; fs.rmSync(shimDir, { recursive: true, force: true }); });
}

for (const [mode, body] of [
  // SIGTERM is ignored and the call later exits 0: it must not read as a clean worktree
  ["a call that ignores SIGTERM", 'if [ "$3" = status ]; then trap "" TERM; sleep 20; exit 0; fi'],
  // a child outlives the git process and keeps the pipe open
  ["a call whose orphaned child holds the pipe", 'if [ "$3" = status ]; then (sleep 40 &); exec sleep 600; fi'],
]) {
  test(`COORD-1077 reads unknown and returns within the budget for ${mode}`, (t) => {
    const fixture = createWorkspaceReleaseFixture(t, {});
    withGitShim(t, body);
    const started = Date.now();
    const report = describeFor(fixture, { timeoutMs: 1500 });
    assert.ok(Date.now() - started < 10000, `took ${Date.now() - started}ms`);
    assert.equal(report.uncommitted_changes, "unknown");
    assert.equal(report.unpushed_commits, "unknown");
    assert.equal(report.state_reason, "probe_timeout");
  });
}

test("COORD-1077 a result that carries an error or a signal is a failure even when its status is 0", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  const real = require("./git-ops.js").gitTry;
  const flawed = (extra) => (dir, args, options) => (args[0] === "status" ? { ...real(dir, args, options), ...extra } : real(dir, args, options));
  const timedOut = describeFor(fixture, { gitTry: flawed({ status: 0, error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) }) });
  assert.deepEqual([timedOut.uncommitted_changes, timedOut.state_reason], ["unknown", "probe_timeout"]);
  const signalled = describeFor(fixture, { gitTry: flawed({ status: 0, signal: "SIGKILL" }) });
  assert.deepEqual([signalled.uncommitted_changes, signalled.state_reason], ["unknown", "probe_failed"]);
  const spawnFailure = describeFor(fixture, { gitTry: flawed({ status: 0, error: Object.assign(new Error("spawn"), { code: "EACCES" }) }) });
  assert.deepEqual([spawnFailure.uncommitted_changes, spawnFailure.state_reason], ["unknown", "probe_failed"]);
});

test("COORD-1077 only 'not a git repository' means not a worktree root; other git failures are probe failures", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  const failing = (stderr) => (dir, args) => ({ status: 128, stdout: "", stderr });
  assert.equal(describeFor(fixture, { gitTry: failing("fatal: not a git repository (or any of the parent directories): .git") }).state_reason, "not_a_worktree_root");
  for (const stderr of ["fatal: detected dubious ownership in repository", "fatal: cannot change to '/x': Permission denied", "fatal: unable to read submodule"]) {
    const report = describeFor(fixture, { gitTry: failing(stderr) });
    assert.deepEqual([report.uncommitted_changes, report.state_reason], ["unknown", "probe_failed"], stderr);
  }
});

test("COORD-1077 runs every git call without the GIT_* variables that relocate a repository", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  const real = require("./git-ops.js").gitTry;
  const seen = [];
  const relocating = { GIT_DIR: "/nonexistent/git-dir", GIT_WORK_TREE: "/nonexistent/tree", GIT_INDEX_FILE: "/nonexistent/index", GIT_OBJECT_DIRECTORY: "/nonexistent/objects", GIT_COMMON_DIR: "/nonexistent/common" };
  const saved = Object.fromEntries(Object.keys(relocating).map((key) => [key, process.env[key]]));
  const spy = (dir, args, options) => { seen.push(options?.env); return real(dir, args, options); };
  Object.assign(process.env, relocating);
  let report;
  try { report = describeFor(fixture, { gitTry: spy }); } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
  assert.ok(seen.length > 0);
  assert.ok(seen.some((env) => env?.GIT_OPTIONAL_LOCKS === "0"), "a caller's own environment for a call is kept");
  for (const env of seen) for (const key of Object.keys(relocating)) assert.equal(env?.[key], undefined, key);
  assert.equal(report.state_reason, null);
  assert.equal(report.uncommitted_changes, false);
});

test("COORD-1077 the 5 s per-call limit and the 15 s budget are shared by every call of one report", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  gitFixture(fixture.backendRoot, ["worktree", "add", "-b", "agent/other-copy", path.join(fixture.backendRoot, ".worktrees", "other", fixture.ticketId), "dev"]);
  const real = require("./git-ops.js").gitTry;
  const timeouts = [];
  let clock = 1_000_000;
  t.mock.method(Date, "now", () => clock);
  const slow = (dir, args, options) => { timeouts.push(options.timeout); const result = real(dir, args, options); clock += 4000; return result; };
  const report = describeFor(fixture, { gitTry: slow });
  assert.deepEqual(timeouts, [5000, 5000, 5000, 3000], "four calls fit in 15 s; the fifth is not started");
  assert.equal(report.state_reason, "probe_timeout");
});

test("COORD-1077 kills the process group of a failed call, and never for pid 0 or 1 (kill(-1) would signal every process the user owns)", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  const run = (pid) => {
    const signals = [];
    const options = [];
    const failing = (dir, args, callOptions) => {
      options.push(callOptions);
      return { status: null, stdout: "", stderr: "", pid, error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) };
    };
    const report = describeFor(fixture, { gitTry: failing, kill: (target, signal) => signals.push([target, signal]) });
    return { signals, options, report };
  };

  const killed = run(4242);
  assert.ok(killed.signals.length > 0);
  assert.ok(killed.signals.every(([target, signal]) => target === -4242 && signal === "SIGKILL"), JSON.stringify(killed.signals));
  assert.ok(killed.options.every((option) => option.detached === true && option.killSignal === "SIGKILL"), "each call leads its own process group, so the group kill reaches an orphan");
  assert.equal(killed.report.state_reason, "probe_timeout");

  for (const pid of [0, 1, undefined, null, -7, 1.5, "4242", NaN]) {
    const { signals, report } = run(pid);
    assert.deepEqual(signals, [], `no signal is sent for pid ${String(pid)}`);
    assert.equal(report.state_reason, "probe_timeout", String(pid));
  }

  // a group that is already gone is not an error
  const gone = describeFor(fixture, {
    gitTry: () => ({ status: null, stdout: "", stderr: "", pid: 4243, error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) }),
    kill: () => { throw Object.assign(new Error("no such process"), { code: "ESRCH" }); },
  });
  assert.equal(gone.state_reason, "probe_timeout");
});

test("COORD-1077 runs git with the C locale so the not-a-repository label does not depend on the user's language", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  const real = require("./git-ops.js").gitTry;
  const seen = [];
  const spy = (dir, args, options) => { seen.push(options?.env?.LC_ALL); return real(dir, args, options); };
  const previous = process.env.LC_ALL;
  process.env.LC_ALL = "de_DE.UTF-8";
  try { describeFor(fixture, { gitTry: spy }); } finally { if (previous === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = previous; }
  assert.ok(seen.length > 0);
  assert.ok(seen.every((value) => value === "C"), JSON.stringify(seen));
});

// COORD-1113 coverage: the empty-output and missing-field fallbacks of the retained-workspace report.
test("COORD-1113 a failed rev-parse with no stderr is a probe failure naming the command, not a non-worktree", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  const silent = describeFor(fixture, { gitTry: () => ({ status: 128, stdout: "", stderr: "" }) });
  assert.deepEqual([silent.uncommitted_changes, silent.unpushed_commits, silent.state_reason], ["unknown", "unknown", "probe_failed"]);
  const absent = describeFor(fixture, { gitTry: () => ({ status: 128 }) });
  assert.equal(absent.state_reason, "probe_failed");
});

test("COORD-1113 a rev-parse that succeeds with no toplevel output is not a worktree root", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  for (const result of [{ status: 0, stdout: "" }, { status: 0 }]) {
    const report = describeFor(fixture, { gitTry: () => result });
    assert.deepEqual([report.uncommitted_changes, report.unpushed_commits, report.state_reason], ["unknown", "unknown", "not_a_worktree_root"]);
  }
});

test("COORD-1113 inspection facts without a worktree section read unknown, never clean", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  const real = createWorkspaceReleaseProbes({});
  for (const facts of [{}, null]) {
    const report = describeFor(fixture, { probes: { inspectCandidate: () => facts, worktreeList: real.worktreeList } });
    assert.deepEqual([report.uncommitted_changes, report.unpushed_commits, report.state_reason], ["unknown", "unknown", "probe_failed"]);
  }
});

test("COORD-1113 a transfer without owners reports null owners, and a listed worktree with no branch or no directory is still reported", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  const real = createWorkspaceReleaseProbes({});
  const gone = path.join(fixture.backendRoot, ".worktrees", "gone", fixture.ticketId);
  const detached = path.join(fixture.backendRoot, ".worktrees", "detached", fixture.ticketId);
  fs.mkdirSync(detached, { recursive: true });
  const probes = {
    inspectCandidate: real.inspectCandidate,
    worktreeList: () => [{ path: fixture.worktreePath, branch: fixture.branch }, { path: gone }, { path: detached }],
  };
  const report = describeFor(fixture, { probes, previousOwner: undefined, workspaceOwner: undefined });
  assert.equal(report.previous_owner, null);
  assert.equal(report.workspace_owner, null);
  assert.deepEqual(report.other_worktrees.map((entry) => [entry.path, entry.namespace, entry.branch]), [
    [detached, "detached", null],
    [gone, "gone", null],
  ]);
  const missing = report.other_worktrees.find((entry) => entry.path === gone);
  assert.deepEqual([missing.uncommitted_changes, missing.state_reason], ["unknown", "path_missing"]);
});

test("COORD-1113 a timeout earlier in the report makes a later non-worktree read probe_timeout, not not_a_worktree_root", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  const real = createWorkspaceReleaseProbes({});
  const other = path.join(fixture.backendRoot, ".worktrees", "other", fixture.ticketId);
  fs.mkdirSync(other, { recursive: true });
  let calls = 0;
  const gitTryFake = () => (calls++ === 0
    ? { status: null, stdout: "", stderr: "", error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) }
    : { status: 128, stdout: "", stderr: "fatal: not a git repository" });
  const probes = { inspectCandidate: real.inspectCandidate, worktreeList: () => [{ path: other, branch: "x" }] };
  const report = describeFor(fixture, { probes, gitTry: gitTryFake });
  assert.equal(report.state_reason, "probe_timeout");
  assert.equal(report.other_worktrees.length, 1);
  assert.deepEqual([report.other_worktrees[0].uncommitted_changes, report.other_worktrees[0].state_reason], ["unknown", "probe_timeout"]);
});

test("COORD-1113 when the default probes cannot be built the report reads unknown with the ticket's other worktrees unknown", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, {});
  const probesPath = require.resolve("./workspace-release-probes.js");
  const cached = require.cache[probesPath];
  require.cache[probesPath] = { ...cached, exports: { createWorkspaceReleaseProbes() { throw new Error("cannot build probes"); } } };
  t.after(() => { require.cache[probesPath] = cached; });
  const report = describeFor(fixture, {});
  assert.deepEqual([report.uncommitted_changes, report.unpushed_commits, report.state_reason], ["unknown", "unknown", "probe_failed"]);
  assert.equal(report.other_worktrees, "unknown");
  assert.equal(report.path, path.resolve(fixture.worktreePath));
});
