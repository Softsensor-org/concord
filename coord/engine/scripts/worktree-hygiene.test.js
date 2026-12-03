"use strict";

// COORD-1079: threshold arithmetic, config reading and the report shape. Which worktrees are releasable is
// decided by the release core and its shared table (workspace-release.test.js), not here.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const hygiene = require("./worktree-hygiene.js");

const resolve = hygiene.resolveWorktreeHygienePolicy;

test("COORD-1079: engine defaults are all off and a missing block reads as the defaults", () => {
  for (const value of [undefined, null]) assert.equal(resolve(value), hygiene.DEFAULT_WORKTREE_HYGIENE_POLICY);
  assert.deepEqual(hygiene.DEFAULT_WORKTREE_HYGIENE_POLICY, {
    warnReleasable: null, refuseReleasable: null, warnFreeDiskMb: null, refuseFreeDiskMb: null,
    doctorReport: false,
  });
  assert.equal(hygiene.thresholdsConfigured(hygiene.DEFAULT_WORKTREE_HYGIENE_POLICY), false);
  assert.deepEqual(hygiene.evaluateThresholds({ policy: hygiene.DEFAULT_WORKTREE_HYGIENE_POLICY, releasable: 100000, freeDiskMb: 0 }), { level: "ok", findings: [] });
});

test("COORD-1079: the project config block is read key by key and malformed values are refused", () => {
  const policy = resolve({ warnReleasable: 5, refuseReleasable: 9, warnFreeDiskMb: 100, refuseFreeDiskMb: 50, doctorReport: true });
  assert.deepEqual({ ...policy }, { warnReleasable: 5, refuseReleasable: 9, warnFreeDiskMb: 100, refuseFreeDiskMb: 50, doctorReport: true });
  assert.equal(hygiene.thresholdsConfigured(policy), true);
  assert.equal(resolve({ warnReleasable: null }).warnReleasable, null);
  assert.equal(resolve({ refuseReleasable: 0 }).refuseReleasable, 0);
  for (const [bad, message] of [
    ["x", /must be an object/], [[], /must be an object/], [{ nope: 1 }, /not a known policy key/],
    [{ warnReleasable: -1 }, /non-negative integer/], [{ warnFreeDiskMb: 1.5 }, /non-negative integer/], [{ refuseReleasable: "9" }, /non-negative integer/],
    [{ warnReleasable: 9, refuseReleasable: 5 }, /refuseReleasable must not be below/],
    [{ warnFreeDiskMb: 50, refuseFreeDiskMb: 100 }, /refuseFreeDiskMb must not be above/],
    [{ doctorReport: "yes" }, /doctorReport must be a boolean/], 
    // Cleanup is never scheduled or switched on by configuration, so those keys are not accepted at all.
    [{ periodicRun: { enabled: true } }, /periodicRun is not a known policy key/], [{ doctorFixRelease: true }, /doctorFixRelease is not a known policy key/],
  ]) assert.throws(() => resolve(bad), message, JSON.stringify(bad));
});

test("COORD-1079: a limit is crossed only strictly above (count) or strictly below (free space)", () => {
  const policy = resolve({ warnReleasable: 5, refuseReleasable: 9, warnFreeDiskMb: 100, refuseFreeDiskMb: 50 });
  const level = (input) => hygiene.evaluateThresholds({ policy, ...input }).level;
  const rows = [
    [{ releasable: 5 }, "ok"], [{ releasable: 6 }, "warn"], [{ releasable: 9 }, "warn"], [{ releasable: 10 }, "refuse"],
    [{ freeDiskMb: 100 }, "ok"], [{ freeDiskMb: 99 }, "warn"], [{ freeDiskMb: 50 }, "warn"], [{ freeDiskMb: 49 }, "refuse"],
    [{ releasable: 6, freeDiskMb: 49 }, "refuse"], [{ releasable: 10, freeDiskMb: 99 }, "refuse"], [{ releasable: 6, freeDiskMb: 99 }, "warn"],
    // A reading that could not be taken is not a refusal.
    [{ releasable: null, freeDiskMb: null }, "ok"], [{ releasable: undefined, freeDiskMb: Number.NaN }, "ok"],
  ];
  for (const [input, expected] of rows) assert.equal(level(input), expected, JSON.stringify(input));
  assert.deepEqual(hygiene.evaluateThresholds({ policy, releasable: 10 }).findings, [{ kind: "releasable", level: "refuse", value: 10, limit: 9 }]);
  const warnOnly = resolve({ warnReleasable: 5 });
  assert.equal(hygiene.evaluateThresholds({ policy: warnOnly, releasable: 1000 }).level, "warn");
  const refuseOnly = resolve({ refuseFreeDiskMb: 50 });
  assert.equal(hygiene.evaluateThresholds({ policy: refuseOnly, freeDiskMb: 10 }).level, "refuse");
});

test("COORD-1079: the message names the numbers, the handle and the commands that fix it", () => {
  const policy = resolve({ warnReleasable: 5, refuseReleasable: 9, warnFreeDiskMb: 100 });
  const evaluation = hygiene.evaluateThresholds({ policy, releasable: 12, freeDiskMb: 20 });
  const message = hygiene.formatHygieneMessage({ verb: "start", handle: "claudea1", evaluation });
  assert.match(message, /claudea1 at gov start: refused/);
  assert.match(message, /12 releasable worktrees \(limit 9\)/);
  assert.match(message, /20 MB free on the worktree filesystem \(limit 100 MB\)/);
  for (const command of hygiene.FIX_COMMANDS) assert.ok(message.includes(command), command);
  const warn = hygiene.formatHygieneMessage({ verb: "claim", handle: null, evaluation: hygiene.evaluateThresholds({ policy, releasable: 6 }) });
  assert.match(warn, /this handle at gov claim: warning/);
});

test("COORD-1079: doctor's counts group the core's decisions by reason and name the fix commands", () => {
  const decisions = [
    { eligible: true, reason: "merged_outside_coord" }, { eligible: true, reason: "merged_outside_coord" }, { eligible: true, reason: "issue_recorded" },
    { eligible: false, reason: "worktree_dirty" }, { eligible: false, reason: "ticket_lease_or_heartbeat_live_or_unknown" }, { eligible: false, reason: "worktree_dirty" },
  ];
  const report = hygiene.summarizeWorkspaceDecisions(decisions);
  assert.deepEqual(report, {
    releasable: { total: 3, by_reason: { merged_outside_coord: 2, issue_recorded: 1 } },
    retained: { total: 3, by_reason: { worktree_dirty: 2, ticket_lease_or_heartbeat_live_or_unknown: 1 } },
  });
  const lines = hygiene.formatWorkspaceHygieneReport(report);
  assert.equal(lines[0], "Worktree hygiene: releasable=3 (issue_recorded=1, merged_outside_coord=2); retained=3 (ticket_lease_or_heartbeat_live_or_unknown=1, worktree_dirty=2).");
  assert.ok(lines[1].includes("gov workspaces hygiene --dry-run"));
  const empty = hygiene.formatWorkspaceHygieneReport(hygiene.summarizeWorkspaceDecisions([]));
  assert.deepEqual(empty, ["Worktree hygiene: releasable=0 (none); retained=0 (none)."]);
});

// Human ruling 2026-12-01: cleanup runs only when a named session runs the command, never on a schedule.
// This reads the repository's own trigger surfaces and the engine sources, so a timer, hook, doctor repair
// or any other automatic caller added later fails here instead of passing silently.
test("COORD-1079: nothing schedules or automatically triggers a worktree removal", () => {
  const repoRoot = path.resolve(__dirname, "../../..");
  const read = (relative) => fs.readFileSync(path.join(repoRoot, relative), "utf8");
  const verbs = /workspaces\s+hygiene|cleanup-helpers|cleanupHelpers|runHelperCleanup|workspaces\s+release|removeGovernedHelperWorktree/;
  // Hook, workflow and schedule surfaces never name a removal verb. A release cut may ship without some of
  // them (the Enterprise cut has no .github/workflows, COORD-1118); a surface that is absent schedules nothing.
  const listDir = (relative) => (fs.existsSync(path.join(repoRoot, relative))
    ? fs.readdirSync(path.join(repoRoot, relative)).map((name) => `${relative}/${name}`) : []);
  const surfaces = [".claude/settings.json", ".mcp.json", ...listDir("coord/scripts/hooks"), ...listDir(".github/workflows")]
    .filter((relative) => fs.existsSync(path.join(repoRoot, relative)));
  assert.ok(surfaces.some((relative) => relative.startsWith("coord/scripts/hooks/")), "the hook surface is present and was checked");
  for (const surface of surfaces) assert.doesNotMatch(read(surface), verbs, `${surface} must not trigger a removal verb`);
  // Engine sources: only the command wiring may name them. doctor, status, start, claim and the report call the
  // read-only report and the limit check, never a removal.
  const allowed = new Set(["cli.js", "command-declaration.js", "lifecycle.js", "lifecycle-help.js", "worktree-ops.js", "workspace-release-command.js",
    "workspace-release.js", "worktree-hygiene.js", "guard-registry.js", "integration-authority.js", "runtime-authority.js", "runtime-authority-decision.js"]);
  const scripts = path.join(repoRoot, "coord/engine/scripts");
  const naming = fs.readdirSync(scripts).filter((name) => name.endsWith(".js") && !name.endsWith(".test.js") && !allowed.has(name))
    .filter((name) => verbs.test(fs.readFileSync(path.join(scripts, name), "utf8")));
  assert.deepEqual(naming, [], "an engine module outside the command wiring names a removal verb");
  for (const name of ["doctor-report.js", "doctor-recovery.js", "ticket-transitions.js", "agent-commands.js"]) {
    assert.doesNotMatch(fs.readFileSync(path.join(scripts, name), "utf8"), /cleanupHelpers|workspaces\s+hygiene|executeWorkspaceRelease|removeGoverned|releaseOwnWorkspaces/, `${name} must only report or check`);
  }
  // The only things the project can configure are limits and the report; there is no switch that schedules a run.
  assert.deepEqual(Object.keys(hygiene.DEFAULT_WORKTREE_HYGIENE_POLICY).sort(), ["doctorReport", "refuseFreeDiskMb", "refuseReleasable", "warnFreeDiskMb", "warnReleasable"]);
});

test("COORD-1079: the cleanup keep policy has two choices, defaults to reclaim, and refuses anything else", () => {
  const keep = hygiene.resolveWorktreeCleanupKeep;
  assert.deepEqual([...hygiene.CLEANUP_KEEP_CHOICES], ["reclaim", "strict"]);
  for (const value of [undefined, null, {}]) assert.equal(keep(value), "reclaim", JSON.stringify(value));
  assert.equal(keep({ keep: "reclaim" }), "reclaim");
  assert.equal(keep({ keep: "strict" }), "strict");
  for (const [bad, message] of [
    ["strict", /must be an object/], [[], /must be an object/], [{ keep: "loose" }, /must be one of reclaim, strict/], [{ keep: true }, /must be one of/],
    [{ keep: "Strict" }, /must be one of/], [{ keep: "strict", also: 1 }, /worktreeCleanup\.also is not a known key/], [{ nope: "strict" }, /not a known key/],
  ]) assert.throws(() => keep(bad), message, JSON.stringify(bad));
});

test("COORD-1117: the injected process table is filtered to the checkout, and each unreadable process is reported as unknown", () => {
  const worktree = "/fixture/wt";
  const restore = hygiene.setProcessCwdReader(() => ({
    cwds: [{ pid: 1, cwd: "/fixture/wt" }, { pid: 2, cwd: "/fixture/wt/src" }, { pid: 3, cwd: "/fixture/wt-sibling" }, { pid: 4, cwd: "/elsewhere" }],
    unreadable: 2,
  }));
  try {
    const result = hygiene.probeProcesses({ worktree });
    assert.equal(result.ok, true);
    assert.deepEqual(result.inside.map((entry) => entry.pid), [1, 2], "the checkout itself and anything under it; a sibling with the same prefix is not inside");
    assert.deepEqual(result.unknown, [{ reason: "injected" }, { reason: "injected" }]);
    assert.deepEqual(result.excluded, {});
  } finally { restore(); }
  // Once restored the shared probe answers, from the real process table.
  const real = hygiene.probeProcesses({ worktree: path.join(require("node:os").tmpdir(), "coord1117-no-such-worktree") });
  assert.equal(typeof real.ok, "boolean");
  assert.deepEqual(real.inside, []);
});
