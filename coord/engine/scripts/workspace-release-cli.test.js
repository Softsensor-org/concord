"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createWorkspaceReleaseFixture, gitFixture } = require("./test-git-fixture.js");
const { executeCommand } = require("./governance.js");

for (const [prState, reason] of [["MERGED", "merged_outside_coord"], ["CLOSED", "closed_unmerged_pushed"]]) {
  test(`COORD-1076: public workspaces release preserves the board for ${reason}`, (t) => {
    const f = createWorkspaceReleaseFixture(t, { prState });
    // Only the hosting provider is simulated. Run the production CLI dispatcher,
    // git probes, removal and governed journal over the fixture's real checkout.
    const bin = path.join(f.coordRoot, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "gh"), [
      "#!/usr/bin/env node",
      'const args = process.argv.slice(2);',
      'if (args[0] !== "pr" || args[1] !== "list") process.exit(1);',
      'const fields = args[args.indexOf("--json") + 1].split(",");',
      'const prs = require("./prs.json").filter(pr => pr.headRefName === args[args.indexOf("--head") + 1]);',
      'console.log(JSON.stringify(prs.map(pr => Object.fromEntries(fields.map(key => [key, pr[key]])))));',
    ].join("\n"), { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "prs.json"), JSON.stringify([f.pr]));
    const oldPath = process.env.PATH;
    process.env.PATH = bin + path.delimiter + oldPath;
    t.after(() => { process.env.PATH = oldPath; });
    const journal = path.join(f.coordRoot, ".runtime", "governance-events.ndjson");
    const journalBefore = fs.readFileSync(journal);
    const boardBefore = fs.readFileSync(f.boardPath);
    const indexPath = gitFixture(f.worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
    const indexBefore = fs.readFileSync(indexPath);
    const args = ["workspaces", "release", "--repo", "B", "--ticket", f.ticketId];
    function run(extra = []) {
      const result = executeCommand([...args, ...extra]);
      assert.equal(result.ok, true, result.error || result.stderr);
      return JSON.parse(result.stdout);
    }
    const preview = run(["--dry-run"]);
    assert.equal(preview.decisions[0]?.reason, reason, JSON.stringify(preview));
    const rpc = require("./governance-mcp.js").__testing.handleRequest({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "gov_workspaces_release", arguments: { repo: "B", ticket: f.ticketId, dry_run: true } },
    });
    assert.equal(rpc.isError, undefined, JSON.stringify(rpc));
    const decisionOnly = ({ evidence, ...decision }) => decision;
    assert.deepEqual(rpc.structuredContent.decisions.map(decisionOnly), preview.decisions.map(decisionOnly));
    assert.deepEqual(fs.readFileSync(journal), journalBefore);
    assert.deepEqual(fs.readFileSync(indexPath), indexBefore);
    assert.ok(fs.existsSync(f.worktreePath));
    const release = run();
    assert.equal(release.results[0]?.released, true, JSON.stringify(release));
    assert.equal(fs.existsSync(f.worktreePath), false);
    run();
    const receipts = fs.readFileSync(journal, "utf8").trim().split("\n").map(JSON.parse)
      .filter((e) => e.details?.event_type === "workspace_released" && e.result === "succeeded");
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].details.reason, reason);
    assert.equal(receipts[0].details.pr_url, f.pr.url);
    assert.equal(receipts[0].details.merge_commit, f.pr.mergeCommit?.oid ?? null);
    assert.deepEqual(fs.readFileSync(f.boardPath), boardBefore);
  });
}

test("COORD-1076: a registered live gate process keeps the worktree through the production release wiring", (t) => {
  const f = createWorkspaceReleaseFixture(t, { gate: true });
  const gh = require("./landing-gh.js");
  gh.setRunGhForTesting(() => JSON.stringify([f.pr]));
  t.after(gh.resetRunGhForTesting);
  const { workspacesCommand } = require("./lifecycle.js");
  const boardBefore = fs.readFileSync(f.boardPath);
  const flags = () => ({ repo: "B", ticket: f.ticketId });
  assert.equal(workspacesCommand(["status"], flags).decisions[0]?.reason, "gate_process_live_or_unknown");
  const release = workspacesCommand(["release"], flags);
  assert.ok(!release.results.some((result) => result.released), JSON.stringify(release));
  assert.ok(fs.existsSync(f.worktreePath));
  assert.deepEqual(fs.readFileSync(f.boardPath), boardBefore);
});

test("COORD-1076: a restarted runtime completes the durable release after Git deregistration", (t) => {
  const f = createWorkspaceReleaseFixture(t, {});
  const gov = require("./governance.js").__testing;
  const gh = require("./landing-gh.js");
  const { INTENT_EVENT, decideWorkspaceRelease } = require("./workspace-release.js");
  gh.setRunGhForTesting(() => JSON.stringify([f.pr]));
  t.after(gh.resetRunGhForTesting);
  const { workspacesCommand } = require("./lifecycle.js");
  const flags = () => ({ repo: "B", ticket: f.ticketId });
  const preview = workspacesCommand(["status"], flags);
  const facts = preview.decisions[0].evidence;
  const candidate = { ticketId: f.ticketId, repoCode: "B", worktreePath: f.worktreePath, branch: f.branch };
  const decision = decideWorkspaceRelease({ candidate, facts });
  assert.equal(decision.eligible, true, JSON.stringify(decision));
  const boardBefore = fs.readFileSync(f.boardPath);
  // Recreate the on-disk boundary left by a stopped process. Use the real
  // transaction to persist its intent, and Git to remove and deregister it.
  gov.withGovernanceMutation({
    command: "workspaces-release-intent", ticket: f.ticketId, forceLog: true,
    details: { event_type: INTENT_EVENT, workspace_release: decision.event },
  }, () => {});
  gitFixture(f.backendRoot, ["worktree", "remove", f.worktreePath]);
  const fixed = workspacesCommand(["release"], flags);
  assert.equal(fixed.results[0]?.recovered, true, JSON.stringify(fixed));
  const events = gov.readGovernanceEventLog().filter(e => e.details?.event_type === "workspace_released");
  assert.equal(events.length, 1);
  assert.equal(events[0].details.head, f.head);
  assert.deepEqual(workspacesCommand(["release"], flags).results, []);
  assert.deepEqual(fs.readFileSync(f.boardPath), boardBefore);
});

// COORD-1080: review checkouts made outside coord. Only the hosting provider is
// simulated; registration, probes, removal and the journal are the production ones.
function simulateHosting(t, f) {
  const gh = require("./landing-gh.js");
  gh.setRunGhForTesting((cwd, args) => {
    const view = args[0] === "pr" && args[1] === "view";
    return JSON.stringify(view ? f.pr : [f.pr].filter((pr) => pr.headRefName === args[args.indexOf("--head") + 1]));
  });
  t.after(gh.resetRunGhForTesting);
}

function journalEvents() {
  return require("./governance.js").__testing.readGovernanceEventLog();
}

function runWorkspaces(args) {
  const result = executeCommand(["workspaces", ...args]);
  assert.equal(result.ok, true, result.error || result.stderr);
  return JSON.parse(result.stdout);
}

test("COORD-1080: a registered review checkout is released once its PR merged, and only when nothing local would be lost", (t) => {
  const f = createWorkspaceReleaseFixture(t, { reviewCheckout: true });
  simulateHosting(t, f);
  const { projectReviewCheckouts } = require("./workspace-release.js");
  const registered = runWorkspaces(["register-review", f.review.path, "--pr", f.pr.url]);
  const key = registered.registered.ticket_id;
  assert.deepEqual([...projectReviewCheckouts(journalEvents()).values()].map((r) => r.ticket_id), [key]);
  assert.equal(runWorkspaces(["status", "--repo", "B"]).unregistered_non_ticket_worktrees.length, 0);

  // Local-only reviewer work blocks removal even though the checkout is registered.
  gitFixture(f.review.path, ["commit", "--allow-empty", "-m", "reviewer local-only work"]);
  const kept = runWorkspaces(["release", "--repo", "B"]).results.find((r) => r.ticket_id === key);
  assert.equal(kept.released, undefined, JSON.stringify(kept));
  assert.equal(kept.reason, "worktree_has_unpushed_commits");
  assert.ok(fs.existsSync(f.review.path));

  gitFixture(f.review.path, ["reset", "--hard", "HEAD~1"]);
  // The discarded commit still lives in the reflog. Under the default policy (reclaim) that no longer keeps the
  // checkout; it is given up and the release event says so.
  const released = runWorkspaces(["release", "--repo", "B"]).results.find((r) => r.ticket_id === key);
  assert.equal(released?.released, true, JSON.stringify(released));
  assert.equal(fs.existsSync(f.review.path), false);
  const receipts = journalEvents().filter((e) => e.details?.event_type === "workspace_released" && e.ticket === key);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].details.reason, "review_checkout");
  assert.equal(receipts[0].details.keep_policy, "reclaim");
  assert.ok(receipts[0].details.given_up.reflog_only_commits >= 1, JSON.stringify(receipts[0].details.given_up));
  assert.equal(receipts[0].details.outcome, "merged");
  assert.equal(receipts[0].details.pr_url, f.pr.url);
  // The registered set is rebuilt from the journal alone: a released checkout is no longer registered.
  assert.equal(projectReviewCheckouts(journalEvents()).size, 0);
});

test("COORD-1080: an unregistered non-ticket worktree is reported by status and the release dry run, and never removed", (t) => {
  const f = createWorkspaceReleaseFixture(t, { reviewCheckout: true });
  simulateHosting(t, f);
  const gitDir = gitFixture(f.review.path, ["rev-parse", "--path-format=absolute", "--git-dir"]);
  const unregistered = (report) => report.unregistered_non_ticket_worktrees.map((w) => [w.worktree, w.action, w.reason]);
  const expected = [[fs.realpathSync(f.review.path), "keep", "unregistered_non_ticket_worktree"]];
  assert.deepEqual(unregistered(runWorkspaces(["status", "--repo", "B"])), expected);
  assert.deepEqual(unregistered(runWorkspaces(["release", "--repo", "B", "--dry-run"])), expected);
  const real = runWorkspaces(["release", "--repo", "B"]);
  assert.equal(real.results.some((r) => r.ticket_id.startsWith("REVIEW-")), false);
  assert.ok(fs.existsSync(f.review.path));
  assert.ok(fs.existsSync(gitDir));
  assert.equal(journalEvents().some((e) => e.details?.reason === "review_checkout"), false);
});

test("COORD-1080: register-review refuses anything that is not a named-branch non-ticket worktree and journals nothing", (t) => {
  const f = createWorkspaceReleaseFixture(t, { reviewCheckout: true });
  simulateHosting(t, f);
  const journalBefore = journalEvents().length;
  const refuse = (args, pattern) => {
    const result = executeCommand(["workspaces", "register-review", ...args]);
    assert.equal(result.ok, false, JSON.stringify(args));
    assert.match(result.error, pattern, JSON.stringify(args));
  };
  refuse([f.worktreePath, "--pr", f.pr.url], /not a non-ticket Git worktree/);
  refuse([f.backendRoot, "--pr", f.pr.url], /not a non-ticket Git worktree/);
  refuse([path.join(f.backendRoot, "missing"), "--pr", f.pr.url], /does not exist/);
  refuse([f.review.path], /exactly one --pr/);
  refuse([f.review.path, "--pr", "https://example.com/pull/1"], /exactly one --pr/);
  refuse([f.review.path, "--pr", f.pr.url, "--expires", "2001-01-01"], /future date/);
  refuse([f.review.path, "--pr", f.pr.url, "--expires", "whenever"], /future date/);
  refuse([f.review.path, "--pr", f.pr.url, "--dry-run"], /does not accept --dry-run/);
  refuse([], /requires a worktree path/);
  gitFixture(f.review.path, ["checkout", "--detach"]);
  refuse([f.review.path, "--pr", f.pr.url], /detached HEAD/);
  assert.equal(journalEvents().length, journalBefore);
  gitFixture(f.review.path, ["checkout", f.review.branch]);
  const ok = runWorkspaces(["register-review", f.review.path, "--pr", f.pr.url, "--expires", "2999-01-01"]);
  assert.equal(ok.registered.expires_at, "2999-01-01T00:00:00.000Z");
  assert.equal(executeCommand(["workspaces", "bogus"]).ok, false);
});

// COORD-1078: one public test per outcome type, over the shared fixture and the real runtime.
function outcomeRun(t, f) {
  const gh = require("./landing-gh.js");
  gh.setRunGhForTesting(() => JSON.stringify([]));
  t.after(gh.resetRunGhForTesting);
  const { workspacesCommand } = require("./lifecycle.js");
  const flags = () => ({ repo: "B", ticket: f.ticketId });
  const gov = require("./governance.js").__testing;
  return {
    status: () => workspacesCommand(["status"], flags).decisions[0],
    release: () => workspacesCommand(["release"], flags).results[0],
    released: () => gov.readGovernanceEventLog().filter((e) => e.details?.event_type === "workspace_released"),
  };
}
const ISSUE_URL = "https://github.com/fixture/product/issues/1078";

test("COORD-1078: an issue-backed ticket is released at review once its issue URL is recorded", (t) => {
  const f = createWorkspaceReleaseFixture(t, { prState: "NONE", outcome: "issue", issueUrl: ISSUE_URL });
  const run = outcomeRun(t, f);
  assert.equal(run.status().reason, "issue_recorded", JSON.stringify(run.status()));
  const result = run.release();
  assert.equal(result.released, true, JSON.stringify(result));
  assert.equal(fs.existsSync(f.worktreePath), false);
  assert.equal(run.released()[0].details.issue_url, ISSUE_URL);
});

test("COORD-1078: an issue-backed ticket without a recorded issue URL is never released", (t) => {
  const f = createWorkspaceReleaseFixture(t, { prState: "NONE", outcome: "issue" });
  const run = outcomeRun(t, f);
  assert.equal(run.status().reason, "issue_url_missing_or_invalid");
  assert.equal(run.release().action, "keep");
  assert.equal(fs.existsSync(f.worktreePath), true);
  assert.deepEqual(run.released(), []);
});

test("COORD-1078: an analysis ticket's ignored reports are archived, verified and recorded before release", (t) => {
  const evidencePath = "coord/evidence/MSRV-976/audit.md";
  const f = createWorkspaceReleaseFixture(t, { prState: "NONE", outcome: "analysis", evidencePath, ignored: {
    "reports/audit.md": "# findings\n", "coverage/lcov.info": "TN:\n", "node_modules/dep/index.js": "dependency",
  } });
  const run = outcomeRun(t, f);
  assert.equal(run.status().reason, "analysis_archived", JSON.stringify(run.status()));
  const result = run.release();
  assert.equal(result.released, true, JSON.stringify(result));
  assert.equal(fs.existsSync(f.worktreePath), false);
  const archive = path.join(f.coordRoot, "evidence", f.ticketId, `worktree-archive-${f.head.slice(0, 12)}`);
  assert.equal(fs.readFileSync(path.join(archive, "reports/audit.md"), "utf8"), "# findings\n");
  assert.equal(fs.readFileSync(path.join(archive, "coverage/lcov.info"), "utf8"), "TN:\n");
  assert.equal(fs.existsSync(path.join(archive, "node_modules")), false);
  const recorded = run.released()[0].details.archive;
  assert.equal(recorded.path, `coord/evidence/${f.ticketId}/worktree-archive-${f.head.slice(0, 12)}`);
  assert.equal(recorded.file_count, 2);
});

test("COORD-1081: releasing a lightweight analysis ticket never writes through or deletes a shared node_modules", (t) => {
  const f = createWorkspaceReleaseFixture(t, { prState: "NONE", outcome: "analysis", workspaceMode: "lightweight",
    evidencePath: "coord/evidence/MSRV-976/audit.md", ignored: { "reports/audit.md": "# findings\n", "node_modules/dep/index.js": "x" } });
  // node_modules is a link to a directory another checkout owns.
  const owner = path.join(path.dirname(f.worktreePath), "owner-node-modules");
  fs.mkdirSync(path.join(owner, "dep"), { recursive: true });
  fs.writeFileSync(path.join(owner, "dep", "index.js"), "owner dependency");
  fs.rmSync(path.join(f.worktreePath, "node_modules"), { recursive: true, force: true });
  fs.symlinkSync(owner, path.join(f.worktreePath, "node_modules"), "dir");
  const run = outcomeRun(t, f);
  assert.equal(run.status().reason, "analysis_archived", JSON.stringify(run.status()));
  const result = run.release();
  assert.equal(result.released, true, JSON.stringify(result));
  assert.equal(fs.existsSync(f.worktreePath), false, "the worktree is released");
  assert.equal(fs.readFileSync(path.join(owner, "dep", "index.js"), "utf8"), "owner dependency", "the owner's dependencies are untouched");
  assert.deepEqual(fs.readdirSync(path.join(owner, "dep")), ["index.js"]);
  const archive = path.join(f.coordRoot, "evidence", f.ticketId, `worktree-archive-${f.head.slice(0, 12)}`);
  assert.equal(fs.readFileSync(path.join(archive, "reports/audit.md"), "utf8"), "# findings\n");
  assert.equal(fs.existsSync(path.join(archive, "node_modules")), false, "dependency directories are never archived");
});

test("COORD-1081: workspaces status and dry run list a lingering interrupted upgrade without touching it", (t) => {
  const f = createWorkspaceReleaseFixture(t, { prState: "NONE", outcome: "issue", issueUrl: ISSUE_URL, workspaceMode: "lightweight" });
  const gh = require("./landing-gh.js");
  gh.setRunGhForTesting(() => JSON.stringify([]));
  t.after(gh.resetRunGhForTesting);
  const { workspacesCommand } = require("./lifecycle.js");
  const flags = () => ({ repo: "B", ticket: f.ticketId });
  const clean = workspacesCommand(["status"], flags);
  assert.deepEqual(clean.interrupted_workspace_upgrades, [], "a clean worktree reports none");
  const marker = gitFixture(f.worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", "coord-workspace-upgrade.json"]);
  fs.writeFileSync(marker, JSON.stringify({ version: 3, ticket: f.ticketId, started_at_ms: 1790000000000 }));
  for (const report of [workspacesCommand(["status"], flags), workspacesCommand(["release"], () => ({ ...flags(), dryRun: true }))]) {
    assert.equal(report.interrupted_workspace_upgrades.length, 1);
    const [entry] = report.interrupted_workspace_upgrades;
    assert.equal(entry.ticket_id, f.ticketId);
    assert.equal(entry.repo_code, "B");
    assert.equal(entry.worktree, f.worktreePath);
    assert.equal(entry.unreadable, false);
    assert.equal(entry.started_at_ms, 1790000000000);
    assert.equal(entry.marker, marker);
    assert.match(entry.next, new RegExp(`gov workspaces upgrade --ticket ${f.ticketId} again`));
  }
  // An unreadable marker is listed as such, never skipped.
  fs.writeFileSync(marker, "{not json");
  const [broken] = workspacesCommand(["status"], flags).interrupted_workspace_upgrades;
  assert.equal(broken.unreadable, true);
  assert.equal(broken.started_at_ms, null);
  assert.ok(fs.existsSync(marker), "reporting never removes the marker");
});

test("COORD-1078: a failed archive keeps the worktree and its ignored files", (t) => {
  const f = createWorkspaceReleaseFixture(t, { prState: "NONE", outcome: "analysis",
    evidencePath: "coord/evidence/MSRV-976/audit.md", ignored: { "reports/audit.md": "# findings\n" } });
  const run = outcomeRun(t, f);
  // A regular file where the evidence folder must be makes archiving fail for real.
  fs.mkdirSync(path.join(f.coordRoot, "evidence"), { recursive: true });
  fs.writeFileSync(path.join(f.coordRoot, "evidence", f.ticketId), "not a folder");
  const result = run.release();
  assert.equal(result.released, false, JSON.stringify(result));
  assert.match(result.detail || "", /archive failed/);
  assert.equal(fs.readFileSync(path.join(f.worktreePath, "reports/audit.md"), "utf8"), "# findings\n");
  assert.deepEqual(run.released(), []);
});

test("COORD-1078: a secret-looking ignored file keeps the worktree and is never copied to the evidence folder", (t) => {
  const f = createWorkspaceReleaseFixture(t, { prState: "NONE", outcome: "analysis",
    evidencePath: "coord/evidence/MSRV-976/audit.md", ignored: { "reports/audit.md": "# findings\n", ".env": "TOKEN=hunter2\n" } });
  const run = outcomeRun(t, f);
  const decision = run.status();
  assert.equal(decision.reason, "secret_like_files_present", JSON.stringify(decision));
  assert.ok("evidence_folder_committable" in decision.evidence.outcome, "the evidence folder's tracking was checked");
  assert.equal(run.release().action, "keep");
  assert.equal(fs.readFileSync(path.join(f.worktreePath, ".env"), "utf8"), "TOKEN=hunter2\n");
  assert.equal(fs.existsSync(path.join(f.coordRoot, "evidence", f.ticketId)), false, "nothing was written to the evidence folder");
});

test("COORD-1078: local-only commits are never released whatever the outcome", (t) => {
  for (const outcome of ["issue", "analysis"]) {
    const f = createWorkspaceReleaseFixture(t, { prState: "NONE", outcome, unpushed: true,
      issueUrl: ISSUE_URL, evidencePath: "coord/evidence/MSRV-976/audit.md", ignored: { "reports/audit.md": "# findings\n" } });
    const run = outcomeRun(t, f);
    assert.equal(run.status().reason, "worktree_has_unpushed_commits", outcome);
    assert.equal(run.release().action, "keep", outcome);
    assert.equal(fs.existsSync(f.worktreePath), true, outcome);
  }
});

test("COORD-1078: a plan without an outcome reads as pr, and an unreadable plan keeps the worktree", (t) => {
  const f = createWorkspaceReleaseFixture(t, {});
  const gh = require("./landing-gh.js");
  gh.setRunGhForTesting(() => JSON.stringify([f.pr]));
  t.after(gh.resetRunGhForTesting);
  const { workspacesCommand } = require("./lifecycle.js");
  const flags = () => ({ repo: "B", ticket: f.ticketId });
  const status = () => workspacesCommand(["status"], flags).decisions[0];
  assert.equal(status().reason, "merged_outside_coord", "no plan record: the pr rules apply");
  assert.equal(status().evidence.outcome, undefined);
  fs.mkdirSync(path.join(f.coordRoot, ".runtime", "plans"), { recursive: true });
  fs.writeFileSync(path.join(f.coordRoot, ".runtime", "plans", `${f.ticketId}.json`), "{ not json");
  assert.equal(status().reason, "expected_outcome_unknown");
  assert.equal(workspacesCommand(["release"], flags).results[0].action, "keep");
  assert.equal(fs.existsSync(f.worktreePath), true);
});

test("COORD-1078: an unclassifiable ignored file keeps the worktree until the project's config classifies it", (t) => {
  const f = createWorkspaceReleaseFixture(t, { prState: "NONE", outcome: "analysis",
    evidencePath: "coord/evidence/MSRV-976/audit.md", ignored: { "reports/audit.md": "# findings\n", "scratch.bin": "??" } });
  const run = outcomeRun(t, f);
  const decision = run.status();
  assert.equal(decision.reason, "unclassified_ignored_files_present", JSON.stringify(decision));
  assert.deepEqual(decision.evidence.outcome.archive_scan.unclassified, ["scratch.bin"]);
  assert.equal(run.release().action, "keep");
  assert.equal(fs.existsSync(path.join(f.worktreePath, "scratch.bin")), true);
  const configPath = path.join(f.coordRoot, "project.config.js");
  const previous = process.env.COORD_PROJECT_CONFIG;
  fs.writeFileSync(configPath, 'module.exports = { workspaceArchive: { archiveExtensions: [".md", ".bin"] } };\n');
  process.env.COORD_PROJECT_CONFIG = configPath;
  t.after(() => { if (previous === undefined) delete process.env.COORD_PROJECT_CONFIG; else process.env.COORD_PROJECT_CONFIG = previous; });
  assert.equal(run.status().reason, "analysis_archived", JSON.stringify(run.status()));
});

// COORD-1079: the on-demand hygiene run and cleanup-helpers over real helper checkouts. Every case is one real
// checkout; only one of them satisfies every rule, and the rest must each be kept for their own reason.
function hygieneSetup(t, { processInside = null, realProcesses = false } = {}) {
  const os = require("node:os");
  const f = createWorkspaceReleaseFixture(t, {});
  const board = JSON.parse(fs.readFileSync(f.boardPath, "utf8"));
  const template = board.sections[0].rows[0];
  for (const [id, status] of [["MSRV-889", "done"], ["MSRV-890", "review"], ["MSRV-891", "superseded"], ["MSRV-892", "done"]]) {
    board.sections[0].rows.push({ ...template, ID: id, Status: status, Owner: "claudea99" });
  }
  fs.writeFileSync(f.boardPath, `${JSON.stringify(board, null, 2)}\n`);
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), "hygiene-helpers-"));
  t.after(() => fs.rmSync(holder, { recursive: true, force: true }));
  const idle = new Date(Date.now() - 2 * require("./governance-constants.js").STALLED_LOCK_MS);
  const made = {};
  function helper(name, { mutate = null, aged = true } = {}) {
    const dir = path.join(holder, name);
    gitFixture(f.backendRoot, ["worktree", "add", "--detach", dir, "dev"]);
    if (mutate) mutate(dir);
    if (aged) for (const file of gitFixture(dir, ["ls-files", "-z"]).split("\0").filter(Boolean)) fs.utimesSync(path.join(dir, file), idle, idle);
    made[name] = dir;
    return dir;
  }
  helper("merge-MSRV-889-clean");
  helper("merge-MSRV-891-superseded");
  helper("merge-MSRV-890-evidence");
  helper("merge-MSRV-889-dirty", { mutate: (dir) => fs.writeFileSync(path.join(dir, "notes.txt"), "uncommitted") });
  helper("merge-MSRV-889-unpushed", { mutate: (dir) => gitFixture(dir, ["commit", "--allow-empty", "-m", "local only"]) });
  helper("merge-MSRV-889-locked", { mutate: (dir) => gitFixture(f.backendRoot, ["worktree", "lock", dir]) });
  helper("merge-MSRV-889-recent", { aged: false });
  helper("merge-MSRV-892-gate");
  helper("merge-MSRV-889-modules");
  helper("merge-MSRV-889-inuse");
  helper("merge-unattributable");
  helper("merge-MSRV-889-MSRV-890-both");
  helper("merge-MSRV-1-unknown-ticket");
  // Attacks on data loss. Each one passes every rule except the one named in its reason below.
  // .env is ignored in every checkout of this repository but exists in only one of them.
  fs.appendFileSync(gitFixture(f.backendRoot, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]), "/.env\n");
  helper("merge-MSRV-889-ignored", { mutate: (dir) => fs.writeFileSync(path.join(dir, ".env"), "TOKEN=hunter2\n") });
  // A commit only a stale remote-tracking ref holds: git rev-list HEAD --not --remotes calls it pushed.
  helper("merge-MSRV-889-ghost", { mutate: (dir) => {
    gitFixture(dir, ["commit", "--allow-empty", "-m", "only a stale tracking ref has this"]);
    gitFixture(dir, ["update-ref", "refs/remotes/origin/ghost", gitFixture(dir, ["rev-parse", "HEAD"])]);
  } });
  // A lightweight tag is not a pushed branch.
  helper("merge-MSRV-889-tagged", { mutate: (dir) => {
    gitFixture(dir, ["commit", "--allow-empty", "-m", "only a lightweight tag has this"]);
    gitFixture(dir, ["tag", "keep-this-work"]);
  } });
  // Helper checkouts: what only the checkout's own git state holds, and edits git status cannot show.
  helper("merge-MSRV-889-reflogonly", { mutate: (dir) => {
    gitFixture(dir, ["commit", "--allow-empty", "-m", "only the reflog holds this"]); gitFixture(dir, ["reset", "-q", "--hard", "HEAD~1"]); gitFixture(dir, ["update-ref", "-d", "ORIG_HEAD"]);
  } });
  helper("merge-MSRV-889-wtref", { mutate: (dir) => {
    gitFixture(dir, ["commit", "--allow-empty", "-m", "only refs/worktree holds this"]); gitFixture(dir, ["update-ref", "refs/worktree/saved", "HEAD"]);
    gitFixture(dir, ["reset", "-q", "--hard", "HEAD~1"]); dropHeadReflog(dir); gitFixture(dir, ["update-ref", "-d", "ORIG_HEAD"]);
  } });
  helper("merge-MSRV-889-bisect", { mutate: (dir) => { gitFixture(dir, ["bisect", "start"]); } });
  helper("merge-MSRV-889-assume", { mutate: (dir) => {
    fs.appendFileSync(path.join(dir, "README.md"), "\nSECRET EDIT assume\n"); gitFixture(dir, ["update-index", "--assume-unchanged", "README.md"]);
  } });
  helper("merge-MSRV-889-skipwt", { mutate: (dir) => {
    fs.appendFileSync(path.join(dir, "README.md"), "\nSECRET EDIT skip\n"); gitFixture(dir, ["update-index", "--skip-worktree", "README.md"]);
  } });
  // An unregistered review checkout whose branch names a closed ticket: clean, pushed and idle, but not coord's own.
  const review = path.join(holder, "pr-7");
  gitFixture(f.backendRoot, ["worktree", "add", "-b", "review/MSRV-889", review, "dev"]);
  made["pr-7"] = review;
  // A live gate run for the ticket, a sibling's node_modules pointing into one checkout, and a live lease.
  require("./gate-proc-registry.js").writeEntry({ gateRunId: "hygiene-gate", ticket: "MSRV-892", repo: "B", pids: [process.pid] },
    { registryDir: path.join(f.coordRoot, ".runtime", "gate-procs") });
  const sibling = path.join(f.backendRoot, ".worktrees", "claudea0000", "MSRV-977");
  gitFixture(f.backendRoot, ["worktree", "add", "-b", "agent/fixture-msrv-977", sibling, "dev"]);
  fs.symlinkSync(made["merge-MSRV-889-modules"], path.join(sibling, "node_modules"), "dir");
  const lifecycle = require("./lifecycle.js");
  // realProcesses reads the host's own process table through the production probe instead.
  if (!realProcesses) {
    const restore = require("./worktree-hygiene.js").setProcessCwdReader(() => ({
      cwds: [{ pid: 4242, cwd: path.join(made["merge-MSRV-889-inuse"], "src") }, ...(processInside ? [{ pid: 4243, cwd: made[processInside] }] : [])], unreadable: 0,
    }));
    t.after(restore);
  }
  const gh = require("./landing-gh.js");
  gh.setRunGhForTesting(() => JSON.stringify([f.pr]));
  t.after(gh.resetRunGhForTesting);
  require("./governance.js").__testing.advanceGovernanceProvenanceBaseline("hygiene fixture");
  const sessionsPath = path.join(f.coordRoot, ".runtime", "agent_sessions.json");
  const journalPath = path.join(f.coordRoot, ".runtime", "governance-events.ndjson");
  return { f, made, holder, journalPath,
    // The fixture's session is claudea0000-coord003. Ending it leaves a run with no session to name.
    endSession: () => { fs.writeFileSync(sessionsPath, "[]\n"); },
    // Always scoped to the fixture's repository: the control-plane repository is the surrounding checkout.
    run: (args, flags) => lifecycle.workspacesCommand(args, () => ({ repo: "B", ...flags })) };
}

test("COORD-1079: the hygiene dry run needs no session, lists the one checkout it would remove and the reason each other is kept", (t) => {
  const { f, made, holder, run, endSession } = hygieneSetup(t);
  endSession();
  const journal = path.join(f.coordRoot, ".runtime", "governance-events.ndjson");
  const before = fs.readFileSync(journal);
  const report = run(["hygiene", "--dry-run"], { dryRun: true });
  assert.equal(report.read_only, true);
  // The control-plane repository is the surrounding checkout, whose own worktrees are not this fixture's.
  const mine = report.helpers.decisions.filter((entry) => entry.worktree.startsWith(holder) || entry.worktree === path.join(f.backendRoot, ".worktrees", "claudea0000", "MSRV-977"));
  const byName = Object.fromEntries(mine.map((entry) => [path.basename(entry.worktree), entry]));
  const reasons = Object.fromEntries(Object.entries(byName).map(([name, entry]) => [name, entry.reason]));
  assert.deepEqual(reasons, {
    "merge-MSRV-889-clean": "helper_of_closed_ticket",
    "merge-MSRV-891-superseded": "helper_of_closed_ticket",
    "merge-MSRV-890-evidence": "helper_ticket_not_done_or_superseded",
    "merge-MSRV-889-dirty": "worktree_dirty",
    "merge-MSRV-889-unpushed": "worktree_has_unpushed_commits",
    "merge-MSRV-889-locked": "worktree_locked_or_lock_state_unknown",
    "merge-MSRV-889-recent": "ticket_lease_or_heartbeat_live_or_unknown",
    "merge-MSRV-892-gate": "gate_process_live_or_unknown",
    "merge-MSRV-889-modules": "worktree_has_node_modules_dependents",
    "merge-MSRV-889-inuse": "process_cwd_inside_worktree",
    "merge-unattributable": "helper_ticket_not_attributable",
    "merge-MSRV-889-MSRV-890-both": "helper_ticket_match_ambiguous",
    "merge-MSRV-1-unknown-ticket": "helper_ticket_not_attributable",
    "merge-MSRV-889-ignored": "helper_of_closed_ticket",
    "merge-MSRV-889-ghost": "worktree_has_unpushed_commits",
    "merge-MSRV-889-tagged": "worktree_has_unpushed_commits",
    "merge-MSRV-889-reflogonly": "helper_of_closed_ticket",
    "merge-MSRV-889-wtref": "helper_of_closed_ticket",
    "merge-MSRV-889-bisect": "worktree_operation_in_progress",
    "merge-MSRV-889-assume": "worktree_has_hidden_changes",
    "merge-MSRV-889-skipwt": "worktree_has_hidden_changes",
    "MSRV-977": "helper_ticket_not_attributable",
  });
  assert.equal(mine.filter((entry) => entry.eligible).length, 5, "clean, superseded, and the three that only give up an ignored file or reflog-only commits");
  assert.equal(mine.filter((entry) => !entry.eligible).length, 17);
  assert.equal(byName["pr-7"], undefined, "an unregistered review checkout is not a helper, whatever its branch says");
  assert.deepEqual(report.unregistered_non_ticket_worktrees.filter((entry) => entry.worktree.startsWith(holder)).map((entry) => path.basename(entry.worktree)), ["pr-7"]);
  assert.equal(report.summary.helpers.releasable.total, 5, "nothing outside the fixture is removable either");
  assert.equal(report.release.decisions.length, 1, "only the ticket's canonical worktree is in the release family");
  for (const dir of Object.values(made)) assert.ok(fs.existsSync(dir), dir);
  assert.deepEqual(fs.readFileSync(journal), before, "a dry run journals nothing");
  assert.throws(() => run(["hygiene"], { owner: "x" }), /does not accept --owner/, "the owner scope is internal, not a command flag");
});

test("COORD-1079: the hygiene run removes only what every rule clears, journals it under the session that ran it, and a second run is a no-op", (t) => {
  const { f, made, run } = hygieneSetup(t);
  const result = run(["hygiene"], {});
  const removed = result.helpers.results.filter((entry) => entry.removed === true).map((entry) => path.basename(entry.worktree)).sort();
  assert.deepEqual(removed, ["merge-MSRV-889-clean", "merge-MSRV-889-ignored", "merge-MSRV-889-reflogonly", "merge-MSRV-889-wtref", "merge-MSRV-891-superseded"]);
  for (const [name, dir] of Object.entries(made)) assert.equal(fs.existsSync(dir), !removed.includes(name), name);
  assert.equal(fs.readFileSync(path.join(made["merge-MSRV-889-dirty"], "notes.txt"), "utf8"), "uncommitted");
  assert.equal(gitFixture(made["merge-MSRV-889-tagged"], ["rev-parse", "--verify", "keep-this-work"]).length, 40);
  for (const name of ["assume", "skipwt"]) assert.match(fs.readFileSync(path.join(made[`merge-MSRV-889-${name}`], "README.md"), "utf8"), /SECRET EDIT/, `${name} edit survives`);
  gitFixture(made["merge-MSRV-889-bisect"], ["status", "--porcelain"]);
  const journal = fs.readFileSync(path.join(f.coordRoot, ".runtime", "governance-events.ndjson"), "utf8").trim().split("\n").map(JSON.parse)
    .filter((entry) => entry.details?.event_type === "workspace_helper_removed" && entry.result === "succeeded");
  assert.deepEqual(journal.map((entry) => entry.details.ticket_id).sort(), ["MSRV-889", "MSRV-889", "MSRV-889", "MSRV-889", "MSRV-891"]);
  // Every removal names the policy in force and what it gave up, in the journal and in the output.
  const gave = (suffix) => journal.find((entry) => entry.details.worktree_path.endsWith(suffix)).details;
  assert.deepEqual([gave("merge-MSRV-889-ignored").keep_policy, gave("merge-MSRV-889-ignored").given_up.ignored_files], ["reclaim", [".env"]]);
  assert.equal(gave("merge-MSRV-889-reflogonly").given_up.reflog_only_commits, 1);
  assert.ok(gave("merge-MSRV-889-wtref").given_up.reflog_only_commits >= 1);
  assert.equal(gave("merge-MSRV-889-clean").given_up.reflog_only_commits, 0);
  const outputGave = result.helpers.results.find((entry) => entry.removed === true && entry.worktree.endsWith("merge-MSRV-889-ignored")).event;
  assert.deepEqual(outputGave.given_up, gave("merge-MSRV-889-ignored").given_up);
  assert.equal(result.keep_policy, "reclaim");
  for (const entry of journal) {
    assert.equal(entry.identity.owner, "claudea0000");
    assert.equal(entry.identity.session_id, "claudea0000-coord003", "the journal names the session that ran it");
  }
  assert.deepEqual(result.run_by, { owner: "claudea0000", session_id: "claudea0000-coord003" });
  const released = fs.readFileSync(path.join(f.coordRoot, ".runtime", "governance-events.ndjson"), "utf8").trim().split("\n").map(JSON.parse)
    .filter((entry) => entry.details?.event_type === "workspace_released" && entry.result === "succeeded");
  assert.ok(released.length >= 1 && released.every((entry) => entry.identity.session_id === "claudea0000-coord003"), "release removals are attributed too");
  const again = run(["hygiene"], {});
  assert.deepEqual(again.helpers.results.filter((entry) => entry.removed === true), []);
});

test("COORD-1079: with no named session, hygiene and cleanup-helpers refuse before removing or journaling anything", (t) => {
  const { f, made, run, endSession, journalPath } = hygieneSetup(t);
  endSession();
  const before = fs.readFileSync(journalPath);
  const { cleanupHelperWorktrees } = require("./lifecycle.js").commands;
  assert.throws(() => run(["hygiene"], {}), /only for a named session/);
  assert.throws(() => cleanupHelperWorktrees("B", { yes: true }), /only for a named session/);
  assert.deepEqual(fs.readFileSync(journalPath), before, "nothing was journaled");
  for (const dir of [...Object.values(made), f.worktreePath]) assert.ok(fs.existsSync(dir), dir);
  assert.doesNotThrow(() => run(["hygiene", "--dry-run"], { dryRun: true }), "a preview removes nothing and needs no session");
});

test("COORD-1079: a session that starts working in a checkout after the decision keeps it, because the removal re-checks under the lock", (t) => {
  const { f, made, run, journalPath } = hygieneSetup(t);
  const lifecycle = require("./lifecycle.js");
  let calls = 0;
  let evaluationCalls = Infinity;
  const restore = require("./worktree-hygiene.js").setProcessCwdReader(() => {
    calls += 1;
    const late = calls > evaluationCalls;
    const always = [{ pid: 4242, cwd: path.join(made["merge-MSRV-889-inuse"], "src") }];
    const arrivals = ["merge-MSRV-889-clean", "merge-MSRV-891-superseded", "merge-MSRV-889-ignored", "merge-MSRV-889-reflogonly", "merge-MSRV-889-wtref"]
      .map((name, index) => ({ pid: 4300 + index, cwd: path.join(made[name], "src") }));
    return { cwds: late ? [...always, ...arrivals] : always, unreadable: 0 };
  });
  t.after(restore);
  run(["hygiene", "--dry-run"], { dryRun: true });
  evaluationCalls = calls * 2; // the dry run read the table once per candidate; the real run reads it as often before it removes
  const before = fs.readFileSync(journalPath, "utf8").split("\n").filter(Boolean).length;
  const result = run(["hygiene"], {});
  assert.ok(calls > evaluationCalls, "the removal looked again");
  assert.deepEqual(result.helpers.results.filter((entry) => entry.removed === true), []);
  assert.deepEqual(result.helpers.results.filter((entry) => entry.reason === "helper_recheck_refused").map((entry) => path.basename(entry.worktree)).sort(),
    ["merge-MSRV-889-clean", "merge-MSRV-889-ignored", "merge-MSRV-889-reflogonly", "merge-MSRV-889-wtref", "merge-MSRV-891-superseded"]);
  for (const dir of Object.values(made)) assert.ok(fs.existsSync(dir), dir);
  const added = fs.readFileSync(journalPath, "utf8").split("\n").filter(Boolean).slice(before).map(JSON.parse);
  assert.equal(added.some((entry) => entry.details?.event_type === "workspace_helper_removed" && entry.result === "succeeded"), false, "no removal was journaled as done");
  assert.equal(f.ticketId.length > 0, true);
});

test("COORD-1079: the hygiene run keeps an analysis ticket's worktree when a secret is ignored in it, and archives nothing", (t) => {
  const f = createWorkspaceReleaseFixture(t, { prState: "NONE", outcome: "analysis",
    evidencePath: "coord/evidence/MSRV-976/audit.md", ignored: { "reports/audit.md": "# findings\n", ".env": "TOKEN=hunter2\n" } });
  outcomeRun(t, f);
  const { workspacesCommand } = require("./lifecycle.js");
  const result = workspacesCommand(["hygiene"], () => ({ repo: "B" }));
  const mine = result.release.results.find((entry) => entry.ticket_id === f.ticketId);
  assert.equal(mine.action, "keep", JSON.stringify(mine));
  assert.equal(fs.readFileSync(path.join(f.worktreePath, ".env"), "utf8"), "TOKEN=hunter2\n");
  assert.equal(fs.existsSync(path.join(f.coordRoot, "evidence", f.ticketId)), false, "nothing was written to the evidence folder");
});

// COORD-1079: the cleanup policy (project config worktreeCleanup.keep) through the real CLI. Each case is one real
// ticket worktree whose PR merged, run through `gov workspaces release` AND `gov workspaces hygiene`, under BOTH
// policies. The control, which has none of these traces, is released by every run, so a keep is the rule and not the
// harness. A released worktree names the policy and what it gave up in its journal event and in the output.
function useCleanupPolicy(t, f, keep) {
  // The fixture's own project config stays (it names the repositories); only the cleanup choice is added to it.
  const configPath = path.join(f.coordRoot, "project.config.js");
  const original = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : null;
  const basePath = path.join(f.coordRoot, "project.config.base.js");
  if (original !== null) fs.writeFileSync(basePath, original);
  const baseRequire = original !== null ? "require(\"./project.config.base.js\")" : `require(${JSON.stringify(path.resolve(__dirname, "../../project.config.js"))})`;
  fs.writeFileSync(configPath, `const base = ${baseRequire};\nmodule.exports = { ...base, worktreeCleanup: { keep: ${JSON.stringify(keep)} } };\n`);
  const previous = process.env.COORD_PROJECT_CONFIG;
  process.env.COORD_PROJECT_CONFIG = configPath;
  t.after(() => { if (previous === undefined) delete process.env.COORD_PROJECT_CONFIG; else process.env.COORD_PROJECT_CONFIG = previous; });
  require("./governance.js").__testing.advanceGovernanceProvenanceBaseline("cleanup policy fixture");
}

function dropHeadReflog(wt) {
  fs.rmSync(path.join(gitFixture(wt, ["rev-parse", "--absolute-git-dir"]), "logs", "HEAD"), { force: true });
}

function commitHere(wt, message) {
  fs.writeFileSync(path.join(wt, `work-${message}.txt`), `${message}\n`);
  gitFixture(wt, ["add", "-A"]);
  gitFixture(wt, ["commit", "-q", "-m", message]);
  return gitFixture(wt, ["rev-parse", "HEAD"]);
}

const excludeFile = (wt) => gitFixture(wt, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]);
const KEPT_BY_BOTH = (reason) => ({ reclaim: { reason }, strict: { reason } });
// [name, setup, what reclaim does, what strict does]. `gave` is what the released event must say it gave up.
const CLEANUP_CASES = [
  ["control: nothing to give up", () => {}, { removed: true, gave: { reflog: 0, ignored: [] } }, { removed: true, gave: { reflog: 0, ignored: [] } }],
  ["a commit only the HEAD reflog holds", (wt, c) => {
    c.lost = commitHere(wt, "reflog-only"); gitFixture(wt, ["reset", "-q", "--hard", "HEAD~1"]); gitFixture(wt, ["update-ref", "-d", "ORIG_HEAD"]);
  }, { removed: true, gave: { reflogAtLeast: 1, ignored: [] } }, { reason: "worktree_git_state_holds_unpushed_commits" }],
  ["a commit only ORIG_HEAD holds", (wt) => {
    commitHere(wt, "orig-head"); gitFixture(wt, ["reset", "-q", "--hard", "HEAD~1"]);
    gitFixture(wt, ["reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"]);
  }, { removed: true, gave: { reflogAtLeast: 1, ignored: [] } }, { reason: "worktree_git_state_holds_unpushed_commits" }],
  ["a commit only refs/worktree/* holds", (wt) => {
    const oid = commitHere(wt, "wt-ref"); gitFixture(wt, ["update-ref", "refs/worktree/saved", oid]); gitFixture(wt, ["reset", "-q", "--hard", "HEAD~1"]);
    gitFixture(wt, ["reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"]); gitFixture(wt, ["update-ref", "-d", "ORIG_HEAD"]);
  }, { removed: true, gave: { reflogAtLeast: 1, ignored: [] } }, { reason: "worktree_git_state_holds_unpushed_commits" }],
  ["a commit only a custom pseudo ref in the git directory holds", (wt) => {
    const oid = commitHere(wt, "custom-pseudo-ref"); fs.writeFileSync(path.join(gitFixture(wt, ["rev-parse", "--absolute-git-dir"]), "MY_SAVED_WORK"), `${oid}\n`);
    gitFixture(wt, ["reset", "-q", "--hard", "HEAD~1"]); gitFixture(wt, ["reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"]); gitFixture(wt, ["update-ref", "-d", "ORIG_HEAD"]);
  }, { removed: true, gave: { reflogAtLeast: 1, ignored: [] } }, { reason: "worktree_git_state_holds_unpushed_commits" }],
  ["a bisect in progress", (wt) => { gitFixture(wt, ["bisect", "start"]); }, KEPT_BY_BOTH("worktree_operation_in_progress").reclaim, KEPT_BY_BOTH("worktree_operation_in_progress").strict],
  ["an assume-unchanged edit", (wt, c) => {
    fs.appendFileSync(path.join(wt, "README.md"), "\nSECRET EDIT assume\n"); gitFixture(wt, ["update-index", "--assume-unchanged", "README.md"]); c.file = path.join(wt, "README.md");
  }, { reason: "worktree_has_hidden_changes" }, { reason: "worktree_has_hidden_changes" }],
  ["a skip-worktree edit", (wt, c) => {
    fs.appendFileSync(path.join(wt, "README.md"), "\nSECRET EDIT skip\n"); gitFixture(wt, ["update-index", "--skip-worktree", "README.md"]); c.file = path.join(wt, "README.md");
  }, { reason: "worktree_has_hidden_changes" }, { reason: "worktree_has_hidden_changes" }],
  ["an uncommitted tracked change", (wt, c) => {
    fs.appendFileSync(path.join(wt, "README.md"), "\nSECRET EDIT tracked\n"); c.file = path.join(wt, "README.md");
  }, { reason: "worktree_dirty" }, { reason: "worktree_dirty" }],
  ["a commit on the branch whose changes are on no remote branch", (wt, c) => {
    c.lost = commitHere(wt, "branch-only"); c.file = path.join(wt, "work-branch-only.txt");
  }, { reason: "worktree_has_unpushed_commits" }, { reason: "worktree_has_unpushed_commits" }],
  ["an ignored .env", (wt) => {
    fs.appendFileSync(excludeFile(wt), "\n.env\n"); fs.writeFileSync(path.join(wt, ".env"), "TOKEN=hunter2\n");
  }, { removed: true, gave: { reflog: 0, ignored: [".env"] } }, { reason: "ticket_worktree_has_ignored_files" }],
  ["a nested node_modules", (wt) => {
    fs.appendFileSync(excludeFile(wt), "\n/src/pkg/node_modules/\n"); fs.mkdirSync(path.join(wt, "src/pkg/node_modules/x"), { recursive: true });
    fs.writeFileSync(path.join(wt, "src/pkg/node_modules/x/i.js"), "1");
  }, { removed: true, gave: { reflog: 0, ignored: ["src/pkg/", "src/pkg/node_modules/"] } }, { reason: "ticket_worktree_has_ignored_files" }],
  ["only a top-level node_modules", (wt) => {
    fs.appendFileSync(excludeFile(wt), "\n/node_modules/\n"); fs.mkdirSync(path.join(wt, "node_modules/x"), { recursive: true });
    fs.writeFileSync(path.join(wt, "node_modules/x/i.js"), "1");
  }, { removed: true, gave: { reflog: 0, ignored: ["node_modules/"] } }, { removed: true, gave: { reflog: 0, ignored: ["node_modules/"] } }],
  ["an amended and force-pushed branch (the old commit is in the reflog)", (wt, c) => {
    fs.appendFileSync(path.join(wt, "README.md"), "\namended\n"); gitFixture(wt, ["add", "-A"]); gitFixture(wt, ["commit", "-q", "-m", "tracked change"]);
    gitFixture(wt, ["commit", "-q", "--amend", "-m", "tracked change, amended"]);
    gitFixture(wt, ["push", "-q", "--force", "origin", "HEAD"]);
    c.advanced = true;
  }, { removed: true, gave: { reflogAtLeast: 1, ignored: [] } }, { reason: "worktree_git_state_holds_unpushed_commits" }],
];
for (const verb of ["release", "hygiene"]) {
  for (const policy of ["reclaim", "strict"]) {
    for (const [name, setup, reclaim, strict] of CLEANUP_CASES) {
      const expected = policy === "reclaim" ? reclaim : strict;
      if (!expected) continue;
      test(`COORD-1079: gov workspaces ${verb} under ${policy}: ${name}`, (t) => {
        const f = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
        useCleanupPolicy(t, f, policy);
        const gh = require("./landing-gh.js");
        gh.setRunGhForTesting(() => JSON.stringify([f.pr]));
        t.after(gh.resetRunGhForTesting);
        const context = {};
        setup(f.worktreePath, context);
        const idle = new Date(Date.now() - 2 * require("./governance-constants.js").STALLED_LOCK_MS);
        for (const file of gitFixture(f.worktreePath, ["ls-files", "-z", "--cached"]).split("\0").filter(Boolean)) {
          try { fs.utimesSync(path.join(f.worktreePath, file), idle, idle); } catch { /* a skipped file may be absent */ }
        }
        const { workspacesCommand } = require("./lifecycle.js");
        const refsBefore = gitFixture(f.backendRoot, ["for-each-ref", "--format=%(refname) %(objectname)"]);
        const run = verb === "release"
          ? { results: workspacesCommand(["release"], () => ({ repo: "B", ticket: f.ticketId })).results }
          : (() => { const out = workspacesCommand(["hygiene"], () => ({ repo: "B" })); assert.equal(out.keep_policy, policy, "the output names the policy"); return { results: out.release.results }; })();
        const mine = run.results.find((entry) => entry.ticket_id === f.ticketId);
        if (expected.removed) {
          assert.equal(mine.released, true, JSON.stringify(mine));
          assert.equal(fs.existsSync(f.worktreePath), false);
          // The policy in force and what was given up are in the output and in the journal.
          const journaled = require("./governance.js").__testing.readGovernanceEventLog()
            .filter((entry) => entry.details?.event_type === "workspace_released" && entry.ticket === f.ticketId).pop().details;
          for (const event of [mine.event, journaled]) {
            assert.equal(event.keep_policy, policy);
            assert.deepEqual(event.given_up.ignored_files, expected.gave.ignored);
            assert.equal(event.given_up.ignored_file_count, expected.gave.ignored.length);
            if (expected.gave.reflogAtLeast) {
              assert.ok(event.given_up.reflog_only_commits >= expected.gave.reflogAtLeast, JSON.stringify(event.given_up));
              // The lost commits are named by id, in the output and in the journal, beside the exact count.
              assert.equal(event.given_up.reflog_only_commit_ids.length, Math.min(event.given_up.reflog_only_commits, 20));
              assert.ok(event.given_up.reflog_only_commit_ids.every((id) => /^[0-9a-f]{40}$/.test(id)));
              if (context.lost) assert.ok(event.given_up.reflog_only_commit_ids.includes(context.lost), "the commit that would be lost is named");
            }
            else assert.equal(event.given_up.reflog_only_commits, expected.gave.reflog);
          }
          return;
        }
        assert.equal(mine.action, "keep", JSON.stringify(mine));
        assert.equal(mine.reason, expected.reason, JSON.stringify(mine));
        assert.equal(fs.existsSync(f.worktreePath), true, "the worktree is still there");
        if (context.lost) gitFixture(f.worktreePath, ["cat-file", "-e", `${context.lost}^{commit}`]);
        if (context.file) assert.ok(fs.readFileSync(context.file, "utf8").length > 0, "the file's bytes are intact");
        assert.equal(gitFixture(f.backendRoot, ["for-each-ref", "--format=%(refname) %(objectname)"]), refsBefore, "no ref moved");
      });
    }
  }
}

// COORD-1079: a squash-merged PR whose branch was deleted. The branch has two commits; the squash commit on dev holds
// their combined change, so no commit of the branch is on a remote branch by id or by patch. The host keeps the PR head
// at refs/pull/<n>/head. That head counts as preserved only when the PR is merged and the remote returns exactly that
// sha right now, and only for the commits it contains.
const SQUASH_CASES = [
  ["the remote proves the PR head: released", { pullRef: "head" }, { removed: true }],
  ["refs/pull/<n>/head is missing: kept", { pullRef: null }, { reason: "worktree_has_unpushed_commits" }],
  ["refs/pull/<n>/head names another commit: kept", { pullRef: "other" }, { reason: "worktree_has_unpushed_commits" }],
  ["a commit made on the branch after the PR head: kept", { pullRef: "head", afterHead: true }, { reason: "worktree_has_unpushed_commits" }],
  ["the host cannot say the PR merged: kept", { pullRef: "head", prState: "OPEN" }, null],
];
// The clone is a default one: fetch prunes the tracking ref of a branch the host deleted, so `rev-list HEAD --not --remotes`
// calls the branch's commits unpushed by id. The decision and the removal must both judge by the proof instead.
const pruneTrackingRef = (f) => gitFixture(f.backendRoot, ["update-ref", "-d", `refs/remotes/origin/${f.branch}`]);
for (const verb of ["release", "hygiene"]) {
 for (const policy of ["reclaim", "strict"]) {
  for (const [name, options, expected] of SQUASH_CASES) {
    test(`COORD-1079: gov workspaces ${verb} under ${policy}: squash-merged PR with a deleted branch, ${name}`, (t) => {
      const f = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
      useCleanupPolicy(t, f, policy);
      const origin = gitFixture(f.backendRoot, ["remote", "get-url", "origin"]);
      const base = gitFixture(f.worktreePath, ["rev-parse", "HEAD~1"]);
      const prHead = commitHere(f.worktreePath, "second commit of the pr");
      // The squash commit has the combined tree and does not contain either branch commit; the remote branch is
      // deleted without pruning the local tracking ref, as after a merge with "delete branch".
      const squash = gitFixture(f.backendRoot, ["commit-tree", `${prHead}^{tree}`, "-p", base, "-m", "squash"]);
      gitFixture(f.worktreePath, ["push", "-q", "origin", "HEAD"]);
      gitFixture(f.backendRoot, ["push", "-q", "--force", "origin", `${squash}:refs/heads/dev`]);
      gitFixture(origin, ["update-ref", "-d", `refs/heads/${f.branch}`]);
      pruneTrackingRef(f);
      if (options.pullRef) gitFixture(origin, ["update-ref", "refs/pull/1/head", options.pullRef === "head" ? prHead : squash]);
      if (options.afterHead) commitHere(f.worktreePath, "after the pr head");
      const pr = { ...f.pr, headRefOid: prHead, mergeCommit: { oid: squash }, ...(options.prState === "OPEN" ? { state: "OPEN", mergedAt: null, mergeCommit: null } : {}) };
      const gh = require("./landing-gh.js");
      gh.setRunGhForTesting(() => JSON.stringify([pr]));
      t.after(gh.resetRunGhForTesting);
      const idle = new Date(Date.now() - 2 * require("./governance-constants.js").STALLED_LOCK_MS);
      for (const file of gitFixture(f.worktreePath, ["ls-files", "-z"]).split("\0").filter(Boolean)) fs.utimesSync(path.join(f.worktreePath, file), idle, idle);
      const { workspacesCommand } = require("./lifecycle.js");
      const out = verb === "release"
        ? workspacesCommand(["release"], () => ({ repo: "B", ticket: f.ticketId })).results
        : workspacesCommand(["hygiene"], () => ({ repo: "B" })).release.results;
      const mine = out.find((entry) => entry.ticket_id === f.ticketId);
      if (expected && expected.removed) {
        assert.equal(mine.released, true, JSON.stringify(mine));
        assert.equal(fs.existsSync(f.worktreePath), false);
      } else {
        assert.equal(mine.action, "keep", JSON.stringify(mine));
        if (expected) assert.equal(mine.reason, expected.reason, JSON.stringify(mine));
        assert.equal(fs.existsSync(f.worktreePath), true);
        gitFixture(f.worktreePath, ["cat-file", "-e", `${prHead}^{commit}`]);
      }
    });
  }
 }
}

for (const verb of ["release", "hygiene"]) {
  for (const [policy, expectation] of [["reclaim", { removed: true }], ["strict", { reason: "worktree_git_state_holds_unpushed_commits" }]]) {
    test(`COORD-1079: gov workspaces ${verb} under ${policy}: a branch rebase-merged onto a moved dev, its patches on the remote under other ids`, (t) => {
      const f = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
      useCleanupPolicy(t, f, policy);
      const branchCommit = gitFixture(f.worktreePath, ["rev-parse", "HEAD"]);
      // dev moved on and the same change landed on it by cherry-pick (a different id, the same patch); the branch is
      // deleted on the host and pruned from this clone.
      const side = path.join(path.dirname(f.worktreePath), "side");
      gitFixture(f.backendRoot, ["worktree", "add", "--detach", side, `${branchCommit}~1`]);
      fs.writeFileSync(path.join(side, "moved.txt"), "dev moved\n"); gitFixture(side, ["add", "-A"]); gitFixture(side, ["commit", "-q", "-m", "dev moved"]);
      gitFixture(side, ["cherry-pick", branchCommit]);
      const landed = gitFixture(side, ["rev-parse", "HEAD"]);
      gitFixture(side, ["push", "-q", "--force", "origin", "HEAD:refs/heads/dev"]);
      gitFixture(f.backendRoot, ["worktree", "remove", "--force", side]);
      gitFixture(gitFixture(f.backendRoot, ["remote", "get-url", "origin"]), ["update-ref", "-d", `refs/heads/${f.branch}`]);
      pruneTrackingRef(f);
      assert.equal(require("./test-git-fixture.js").gitFixtureSpawn(f.backendRoot, ["merge-base", "--is-ancestor", branchCommit, landed]).status, 1, "not on dev by id");
      assert.notEqual(gitFixture(f.worktreePath, ["rev-list", "HEAD", "--not", "--remotes"]), "", "by id the branch is unpushed: the old removal check would refuse");
      const gh = require("./landing-gh.js");
      gh.setRunGhForTesting(() => JSON.stringify([{ ...f.pr, mergeCommit: { oid: landed } }]));
      t.after(gh.resetRunGhForTesting);
      const idle = new Date(Date.now() - 2 * require("./governance-constants.js").STALLED_LOCK_MS);
      for (const file of gitFixture(f.worktreePath, ["ls-files", "-z"]).split("\0").filter(Boolean)) fs.utimesSync(path.join(f.worktreePath, file), idle, idle);
      const { workspacesCommand } = require("./lifecycle.js");
      const out = verb === "release"
        ? workspacesCommand(["release"], () => ({ repo: "B", ticket: f.ticketId })).results
        : workspacesCommand(["hygiene"], () => ({ repo: "B" })).release.results;
      const mine = out.find((entry) => entry.ticket_id === f.ticketId);
      if (expectation.removed) {
        assert.equal(mine.released, true, JSON.stringify(mine));
        assert.equal(fs.existsSync(f.worktreePath), false);
      } else {
        assert.equal(mine.reason, expectation.reason, JSON.stringify(mine));
        assert.equal(fs.existsSync(f.worktreePath), true);
      }
    });
  }
}

test("COORD-1079: cleanup removes worktrees only: no branch or ref, local or remote, is deleted or moved, and a commit held by a remote branch stays reachable", (t) => {
  const { f, made, run } = hygieneSetup(t);
  const lifecycle = require("./lifecycle.js");
  const origin = gitFixture(f.backendRoot, ["remote", "get-url", "origin"]);
  // A commit that exists only on a remote branch (the shape of an immutable source commit a release build needs),
  // checked out in an otherwise removable helper checkout.
  const sourceDir = path.join(made["merge-MSRV-889-clean"], "..", "merge-MSRV-889-source");
  gitFixture(f.backendRoot, ["worktree", "add", "--detach", sourceDir, "dev"]);
  gitFixture(sourceDir, ["commit", "--allow-empty", "-m", "immutable source commit"]);
  const sourceSha = gitFixture(sourceDir, ["rev-parse", "HEAD"]);
  const idle = new Date(Date.now() - 2 * require("./governance-constants.js").STALLED_LOCK_MS);
  for (const file of gitFixture(sourceDir, ["ls-files", "-z"]).split("\0").filter(Boolean)) fs.utimesSync(path.join(sourceDir, file), idle, idle);
  gitFixture(sourceDir, ["push", "-q", "origin", "HEAD:refs/heads/agent/claudea767-coverage-source"]);
  const refs = (dir) => gitFixture(dir, ["for-each-ref", "--format=%(refname) %(objectname)"]).split("\n").sort();
  const snapshot = () => ({ local: refs(f.backendRoot), remote: refs(origin), tags: gitFixture(origin, ["tag", "-l"]) });
  const before = snapshot();
  const first = run(["hygiene"], {});
  assert.ok(first.helpers.results.some((entry) => entry.removed === true && path.basename(entry.worktree) === "merge-MSRV-889-source"), JSON.stringify(first.helpers.results.map((e) => [path.basename(e.worktree), e.reason])));
  assert.equal(fs.existsSync(sourceDir), false, "the checkout holding the source commit was itself removed");
  const { cleanupHelperWorktrees } = lifecycle.commands;
  const log = console.log;
  console.log = () => {};
  try { cleanupHelperWorktrees("B", { yes: true, deleteBranch: true }); } finally { console.log = log; }
  assert.deepEqual(snapshot(), before, "every local and remote ref, and every tag, is exactly as before");
  assert.equal(gitFixture(origin, ["rev-parse", "agent/claudea767-coverage-source"]), sourceSha);
  gitFixture(origin, ["cat-file", "-e", sourceSha]);
  gitFixture(origin, ["merge-base", "--is-ancestor", sourceSha, "refs/heads/agent/claudea767-coverage-source"]);
});

test("COORD-1079: the only branch cleanup can delete is the removed helper's own local branch, by the explicit --delete-branch flag, never a remote one", (t) => {
  const { f, made } = hygieneSetup(t);
  const origin = gitFixture(f.backendRoot, ["remote", "get-url", "origin"]);
  const branchDir = path.join(path.dirname(made["merge-MSRV-889-clean"]), "merge-MSRV-889-branch");
  gitFixture(f.backendRoot, ["worktree", "add", "-b", "helper-branch", branchDir, "dev"]);
  const idle = new Date(Date.now() - 2 * require("./governance-constants.js").STALLED_LOCK_MS);
  for (const file of gitFixture(branchDir, ["ls-files", "-z"]).split("\0").filter(Boolean)) fs.utimesSync(path.join(branchDir, file), idle, idle);
  const refs = (dir) => gitFixture(dir, ["for-each-ref", "--format=%(refname) %(objectname)"]).split("\n").sort();
  const remoteBefore = refs(origin);
  const localBefore = refs(f.backendRoot);
  const { cleanupHelperWorktrees } = require("./lifecycle.js").commands;
  const log = console.log;
  console.log = () => {};
  try { cleanupHelperWorktrees("B", { yes: true }); } finally { console.log = log; }
  assert.equal(fs.existsSync(branchDir), false, "the helper checkout is removed");
  assert.deepEqual(refs(f.backendRoot), localBefore, "without the flag its branch stays");
  // The same again with the flag, on a second helper: exactly its own local branch goes.
  const second = path.join(path.dirname(branchDir), "merge-MSRV-889-branch2");
  gitFixture(f.backendRoot, ["worktree", "add", "-b", "helper-branch2", second, "dev"]);
  for (const file of gitFixture(second, ["ls-files", "-z"]).split("\0").filter(Boolean)) fs.utimesSync(path.join(second, file), idle, idle);
  const withSecond = refs(f.backendRoot);
  console.log = () => {};
  try { cleanupHelperWorktrees("B", { yes: true, deleteBranch: true }); } finally { console.log = log; }
  assert.deepEqual(withSecond.filter((line) => !refs(f.backendRoot).includes(line)).map((line) => line.split(" ")[0]), ["refs/heads/helper-branch2"]);
  assert.deepEqual(refs(origin), remoteBefore, "no remote ref is touched");
});

test("COORD-1079: a real process working inside a checkout keeps it, through the production probe and the real process table", (t) => {
  const { made, run } = hygieneSetup(t, { realProcesses: true });
  // The shared fixture also installs a quiet table; remove it so the production probe reads /proc.
  t.after(require("./worktree-hygiene.js").setProcessCwdReader(null));
  const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: made["merge-MSRV-889-clean"], stdio: "ignore" });
  t.after(() => child.kill());
  const entry = (report) => report.helpers.decisions.find((item) => path.basename(item.worktree) === "merge-MSRV-889-clean");
  const dry = entry(run(["hygiene", "--dry-run"], { dryRun: true }));
  assert.equal(dry.reason, "process_cwd_inside_worktree", JSON.stringify(dry.evidence.process_cwd));
  assert.ok(dry.evidence.process_cwd.inside.includes(child.pid));
  run(["hygiene"], {});
  assert.ok(fs.existsSync(made["merge-MSRV-889-clean"]), "a checkout with a live process in it is never removed");
});

test("COORD-1079: a live agent whose cwd is the repo root is invisible to the process rule, and the other keep rules still hold its checkout", (t) => {
  const { f, made, run } = hygieneSetup(t);
  // The agent works in these checkouts by absolute path from the repository root. No process is inside any of them.
  const restore = require("./worktree-hygiene.js").setProcessCwdReader(() => ({ cwds: [{ pid: 4400, cwd: f.backendRoot }], unreadable: 0 }));
  t.after(restore);
  const report = run(["hygiene", "--dry-run"], { dryRun: true });
  const reason = (name) => report.helpers.decisions.find((entry) => path.basename(entry.worktree) === name).reason;
  // Each trace an agent leaves in a checkout is caught by its own rule.
  assert.equal(reason("merge-MSRV-889-recent"), "ticket_lease_or_heartbeat_live_or_unknown", "tracked files it just edited");
  assert.equal(reason("merge-MSRV-889-dirty"), "worktree_dirty", "uncommitted edits");
  assert.equal(reason("merge-MSRV-889-unpushed"), "worktree_has_unpushed_commits", "commits it made");
  assert.equal(reason("merge-MSRV-889-ghost"), "worktree_has_unpushed_commits", "commits only a stale tracking ref holds");
  assert.equal(reason("merge-MSRV-889-ignored"), "helper_of_closed_ticket", "ignored files are given up under the default policy, and reported");
  assert.equal(reason("merge-MSRV-892-gate"), "gate_process_live_or_unknown", "a gate run it started");
  assert.equal(reason("merge-MSRV-889-locked"), "worktree_locked_or_lock_state_unknown", "a git lock it took");
  // Documented limit: a checkout that carries NO trace and has no process inside is cleared, whoever is at the root.
  assert.equal(reason("merge-MSRV-889-inuse"), "helper_of_closed_ticket");
  const result = run(["hygiene"], {});
  for (const name of ["merge-MSRV-889-recent", "merge-MSRV-889-dirty", "merge-MSRV-889-unpushed", "merge-MSRV-889-ghost", "merge-MSRV-892-gate", "merge-MSRV-889-locked"]) {
    assert.ok(fs.existsSync(made[name]), name);
  }
  assert.ok(result.helpers.results.some((entry) => entry.removed === true));
});

test("COORD-1079: a ticket's canonical worktree is decided only by the release rules, never by the helper rules", (t) => {
  // A done ticket whose branch is pushed and clean but has no pull request: the release rules keep it
  // (no pull request to tie it to). The helper rules would clear it, so a helper pass over it would remove
  // what release keeps.
  const f = createWorkspaceReleaseFixture(t, { prState: "NONE" });
  const board = JSON.parse(fs.readFileSync(f.boardPath, "utf8"));
  board.sections[0].rows.find((row) => row.ID === f.ticketId).Status = "done";
  fs.writeFileSync(f.boardPath, `${JSON.stringify(board, null, 2)}\n`);
  require("./governance.js").__testing.advanceGovernanceProvenanceBaseline("canonical worktree fixture");
  outcomeRun(t, f);
  const { workspacesCommand } = require("./lifecycle.js");
  const dry = workspacesCommand(["hygiene", "--dry-run"], () => ({ repo: "B", dryRun: true }));
  assert.equal(dry.release.decisions.find((entry) => entry.ticket_id === f.ticketId).eligible, false, "release keeps it");
  assert.equal(dry.helpers.decisions.some((entry) => entry.worktree === f.worktreePath), false, "not a helper candidate");
  const result = workspacesCommand(["hygiene"], () => ({ repo: "B" }));
  assert.equal(result.helpers.results.some((entry) => entry.worktree === f.worktreePath), false);
  assert.equal(fs.existsSync(f.worktreePath), true);
});

test("COORD-1079: the production dispatcher runs hygiene for a named session, previews without one, and cannot be reached through the MCP tools", (t) => {
  const { made, endSession, journalPath } = hygieneSetup(t);
  const preview = JSON.parse((() => { const r = executeCommand(["workspaces", "hygiene", "--repo", "B", "--dry-run"]); assert.equal(r.ok, true, r.error || r.stderr); return r.stdout; })());
  assert.equal(preview.read_only, true);
  const named = executeCommand(["workspaces", "hygiene", "--repo", "B"]);
  assert.equal(named.ok, true, named.error || named.stderr);
  assert.equal(JSON.parse(named.stdout).run_by.session_id, "claudea0000-coord003");
  assert.equal(fs.existsSync(made["merge-MSRV-889-clean"]), false);
  endSession();
  const before = fs.readFileSync(journalPath);
  const anonymous = executeCommand(["workspaces", "hygiene", "--repo", "B"]);
  assert.equal(anonymous.ok, false);
  assert.match(String(anonymous.error || anonymous.stderr), /only for a named session/);
  assert.deepEqual(fs.readFileSync(journalPath), before);
  const tools = require("./governance-mcp.js").__testing.handleRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.deepEqual(JSON.stringify(tools).match(/gov_(?:workspaces|cleanup)[a-z_]*/g).sort().filter((name, index, all) => all.indexOf(name) === index), ["gov_workspaces_release", "gov_workspaces_status"]);
});

test("COORD-1079: under the strict policy the helpers that only give up an ignored file or reflog-only commits are kept, and the output names the policy", (t) => {
  const { f, made, run, journalPath } = hygieneSetup(t);
  useCleanupPolicy(t, f, "strict");
  const report = run(["hygiene", "--dry-run"], { dryRun: true });
  assert.equal(report.keep_policy, "strict");
  const reason = (name) => report.helpers.decisions.find((entry) => path.basename(entry.worktree) === name).reason;
  assert.equal(reason("merge-MSRV-889-ignored"), "helper_checkout_has_ignored_files");
  assert.equal(reason("merge-MSRV-889-reflogonly"), "worktree_git_state_holds_unpushed_commits");
  assert.equal(reason("merge-MSRV-889-wtref"), "worktree_git_state_holds_unpushed_commits");
  assert.equal(report.summary.helpers.releasable.total, 2, "only clean and superseded remain");
  const before = fs.readFileSync(journalPath);
  const result = run(["hygiene"], {});
  assert.equal(result.keep_policy, "strict");
  assert.deepEqual(result.helpers.results.filter((entry) => entry.removed === true).map((entry) => path.basename(entry.worktree)).sort(), ["merge-MSRV-889-clean", "merge-MSRV-891-superseded"]);
  assert.equal(fs.readFileSync(path.join(made["merge-MSRV-889-ignored"], ".env"), "utf8"), "TOKEN=hunter2\n");
  assert.notDeepEqual(fs.readFileSync(journalPath), before);
});

test("COORD-1079: a cleanup policy the project config does not define is refused before anything is evaluated or removed", (t) => {
  const { f, made, run, journalPath } = hygieneSetup(t);
  useCleanupPolicy(t, f, "loose");
  const before = fs.readFileSync(journalPath);
  assert.throws(() => run(["hygiene"], {}), /worktreeCleanup\.keep must be one of reclaim, strict/);
  assert.throws(() => run(["hygiene", "--dry-run"], { dryRun: true }), /must be one of reclaim, strict/);
  // Through the production dispatcher it is one clean line, not a stack trace.
  for (const args of [["workspaces", "hygiene", "--repo", "B", "--dry-run"], ["workspaces", "status", "--repo", "B"], ["workspaces", "release", "--repo", "B"]]) {
    const refused = executeCommand(args);
    assert.equal(refused.ok, false, args.join(" "));
    const text = String(refused.error || refused.stderr || "").trim();
    assert.match(text, /worktreeCleanup\.keep must be one of reclaim, strict/);
    assert.doesNotMatch(text, /\n\s+at /, "no stack trace");
    assert.equal(text.split("\n").filter(Boolean).length, 1, text);
  }
  assert.deepEqual(fs.readFileSync(journalPath), before);
  for (const dir of Object.values(made)) assert.ok(fs.existsSync(dir), dir);
});

test("COORD-1079: cleanup-helpers routes through the same core and no longer force-removes dirty or unpushed checkouts", (t) => {
  const { f, made } = hygieneSetup(t, { processInside: "merge-MSRV-889-clean" });
  const { cleanupHelperWorktrees } = require("./lifecycle.js").commands;
  assert.throws(() => cleanupHelperWorktrees("B", {}), /rerun with --yes/);
  const log = console.log;
  console.log = () => {};
  try { cleanupHelperWorktrees("B", { yes: true }); } finally { console.log = log; }
  const removedBy = fs.readFileSync(path.join(f.coordRoot, ".runtime", "governance-events.ndjson"), "utf8").trim().split("\n").map(JSON.parse)
    .filter((entry) => entry.details?.event_type === "workspace_helper_removed" && entry.result === "succeeded");
  assert.ok(removedBy.length >= 2, "superseded, and the ones that only give up ignored files or reflog-only commits");
  assert.deepEqual([...new Set(removedBy.map((entry) => entry.identity.session_id))], ["claudea0000-coord003"], "every helper removal names its session");
  assert.equal(fs.existsSync(made["merge-MSRV-889-clean"]), true, "a process working inside keeps it");
  assert.equal(fs.existsSync(made["merge-MSRV-891-superseded"]), false);
  for (const name of ["merge-MSRV-889-dirty", "merge-MSRV-889-unpushed", "merge-MSRV-890-evidence", "merge-unattributable", "merge-MSRV-889-ghost", "merge-MSRV-889-tagged", "merge-MSRV-889-bisect", "merge-MSRV-889-assume", "merge-MSRV-889-skipwt", "pr-7"]) assert.ok(fs.existsSync(made[name]), name);
});

test("COORD-1079: the release family in the hygiene run releases the canonical ticket worktree and leaves a non-canonical checkout alone", (t) => {
  const { f, run } = hygieneSetup(t);
  const dry = run(["hygiene", "--dry-run"], { dryRun: true });
  const ticket = dry.release.decisions.find((entry) => entry.ticket_id === f.ticketId);
  assert.equal(ticket.reason, "merged_outside_coord");
  const sibling = dry.release.decisions.find((entry) => entry.ticket_id === "MSRV-977");
  assert.equal(sibling, undefined, "a worktree that is not a ticket's canonical one is not in the release family");
  const result = run(["hygiene"], {});
  assert.equal(result.release.results.find((entry) => entry.ticket_id === f.ticketId).released, true);
  assert.equal(fs.existsSync(f.worktreePath), false);
});

test("COORD-1078: an issue ticket's ignored reports or secrets are never deleted silently", (t) => {
  for (const [name, ignored, reason] of [
    ["report", { "reports/audit.md": "# findings\n" }, "ignored_reports_present"],
    ["secret", { ".env": "TOKEN=1\n" }, "secret_like_files_present"],
    ["secret directory", { "secrets/db.json": "{}" }, "secret_like_files_present"],
    ["unclassified", { "scratch.bin": "??" }, "unclassified_ignored_files_present"],
  ]) {
    const f = createWorkspaceReleaseFixture(t, { prState: "NONE", outcome: "issue", issueUrl: ISSUE_URL, ignored });
    const run = outcomeRun(t, f);
    assert.equal(run.status().reason, reason, name);
    assert.equal(run.release().action, "keep", name);
    assert.equal(fs.existsSync(f.worktreePath), true, name);
  }
  // Only dependency caches (and policy-disposable names) may be dropped.
  const clean = createWorkspaceReleaseFixture(t, { prState: "NONE", outcome: "issue", issueUrl: ISSUE_URL, ignored: { "node_modules/dep/index.js": "dependency" } });
  const run = outcomeRun(t, clean);
  assert.equal(run.status().reason, "issue_recorded");
  assert.equal(run.release().released, true);
});

test("COORD-1080: doctor's unregistered-worktree warning is driven by the real worktree audit and the real journal registration", (t) => {
  const f = createWorkspaceReleaseFixture(t, { reviewCheckout: true });
  simulateHosting(t, f);
  // The production audit-worktrees command (real git, real worktree list) reports the review checkout as non-ticket.
  const audit = executeCommand(["audit-worktrees"]);
  assert.equal(audit.ok, true, audit.error || audit.stderr);
  const backend = Object.values(JSON.parse(audit.stdout)).find((repo) => Array.isArray(repo.non_ticket_worktrees) && repo.non_ticket_worktrees.length > 0);
  assert.ok(backend, audit.stdout);
  const reportFor = (journal) => {
    const noop = () => {};
    const none = () => [];
    const logs = [];
    const original = console.log;
    console.log = (...a) => logs.push(a.join(" "));
    try {
      require("./doctor-report.js")({
        fail: (message) => { throw new Error(message); },
        readBoard: () => ({ sections: [] }), getTicketRef: () => null, getRows: () => [], rowsById: () => new Map(),
        runBoardValidate: noop, runBoardSync: noop, readAgentSessions: none, repoNameForCode: (code) => String(code),
        auditRepoWorktrees: (code) => ({ ...backend, stale_ticket_worktrees: [], unknown_ticket_worktrees: [], missing_doing_worktrees: [],
          non_ticket_worktrees: code === "B" ? backend.non_ticket_worktrees : [] }),
        appendGovernanceProvenanceIssues: noop, detectColocatedForeignSessions: () => ({ foreign_sessions: [] }),
        detectOutOfBandBoardMutation: () => ({ detected: false }),
        verifyGovernanceChain: () => ({ ok: true, preChainCount: 0, chainedCount: 0, broken: [] }),
        readGovernanceEventLog: () => journal, collectStaleTemplateFeedbackErrors: none,
        detectRollbackDrift: () => ({ reasons: [] }), computeSyncDelta: () => [], canonicalSyncablePaths: none,
        buildQuestionQueueReport: () => ({ total: 0, by_type: {}, by_severity: {}, by_aging: {} }),
        readActiveOrchestratorQuestionRows: none, formatBucketCounts: () => "", buildDoctorResolutionGuidance: () => "",
        collectLandingAuditReport: () => ({}), formatLandingAuditSummary: none,
      }).doctor({});
    } finally {
      console.log = original;
    }
    return logs.join("\n");
  };
  const reviewPath = fs.realpathSync(f.review.path);
  assert.match(reportFor(journalEvents()), new RegExp(`unregistered non-ticket worktree: ${reviewPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(branch pr-1\\)`));
  runWorkspaces(["register-review", f.review.path, "--pr", f.pr.url]);
  assert.doesNotMatch(reportFor(journalEvents()), /unregistered non-ticket worktree/);
});

// COORD-1080 review follow-up: the registration is tied to the PR's head commit and to one checkout.
function unrelatedCommit(f, parent) {
  const tree = gitFixture(f.review.path, ["rev-parse", "HEAD^{tree}"]);
  return gitFixture(f.review.path, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", parent ? "descendant" : "unrelated"]);
}
const reviewKeyOf = (registered) => registered.registered.ticket_id;
function releaseResult(key) {
  return runWorkspaces(["release", "--repo", "B"]).results.find((r) => r.ticket_id === key);
}
function refusesRegistration(f, pattern, message, asked = f.pr.url) {
  const before = journalEvents().length;
  const result = executeCommand(["workspaces", "register-review", f.review.path, "--pr", asked]);
  assert.equal(result.ok, false, message);
  assert.match(result.error, pattern, message);
  assert.equal(journalEvents().length, before, `${message}: nothing is journaled`);
}

test("COORD-1080: registration requires the PR's head to be the checkout's commit or a descendant, never an unrelated or unknown one", (t) => {
  const f = createWorkspaceReleaseFixture(t, { reviewCheckout: true });
  simulateHosting(t, f);
  const registeredHead = f.pr.headRefOid;
  f.pr.headRefOid = unrelatedCommit(f);
  refusesRegistration(f, /does not correspond/, "unrelated PR head");
  f.pr.headRefOid = "f".repeat(40);
  refusesRegistration(f, /does not correspond|could not be read/, "PR head not present locally");
  delete f.pr.headRefOid;
  refusesRegistration(f, /does not correspond|could not be read/, "PR head not reported");
  const real = f.pr.url;
  f.pr.headRefOid = registeredHead;
  f.pr.url = "https://github.com/fixture/product/pull/2";
  refusesRegistration(f, /does not correspond/, "the host answered for a different PR", real);
  f.pr.url = real;
  f.pr.headRefOid = unrelatedCommit(f, registeredHead);
  const ok = runWorkspaces(["register-review", f.review.path, "--pr", f.pr.url]);
  assert.equal(ok.registered.head, registeredHead);
  assert.ok(ok.registered.identity?.git_dir && ok.registered.identity.ino, "the registration binds the checkout identity");
});

test("COORD-1080: release re-ties the registered PR to the checkout; force-pushed, unknown and unrelated PR heads keep it, squash-merge releases", (t) => {
  const f = createWorkspaceReleaseFixture(t, { reviewCheckout: true });
  simulateHosting(t, f);
  const registeredHead = f.pr.headRefOid;
  const key = reviewKeyOf(runWorkspaces(["register-review", f.review.path, "--pr", f.pr.url]));
  f.pr.headRefOid = unrelatedCommit(f);
  let kept = releaseResult(key);
  assert.equal(kept.reason, "registered_pull_request_not_for_checkout", JSON.stringify(kept));
  assert.ok(fs.existsSync(f.review.path), "a force-pushed or unrelated PR never releases the checkout");
  f.pr.headRefOid = "e".repeat(40);
  kept = releaseResult(key);
  assert.equal(kept.reason, "registered_pull_request_head_unknown", JSON.stringify(kept));
  delete f.pr.headRefOid;
  assert.equal(releaseResult(key).reason, "registered_pull_request_head_unknown");
  assert.ok(fs.existsSync(f.review.path));
  // Squash-merged: the PR head is still the registered commit while the merge commit is unrelated.
  f.pr.headRefOid = registeredHead;
  f.pr.mergeCommit = { oid: unrelatedCommit(f) };
  assert.equal(releaseResult(key).released, true);
  assert.equal(fs.existsSync(f.review.path), false);
});

test("COORD-1080: a checkout recreated at the same path does not inherit the old registration", (t) => {
  for (const [name, recreateFrom] of [["from an unrelated commit", (f) => unrelatedCommit(f)], ["from the registered commit", (f) => f.pr.headRefOid]]) {
    const f = createWorkspaceReleaseFixture(t, { reviewCheckout: true });
    simulateHosting(t, f);
    const key = reviewKeyOf(runWorkspaces(["register-review", f.review.path, "--pr", f.pr.url]));
    const base = recreateFrom(f);
    // The recreated checkout's commit is on origin, so only the registration rules can keep it.
    gitFixture(f.review.path, ["push", "origin", `${base}:refs/heads/recreated-${base.slice(0, 8)}`]);
    gitFixture(f.backendRoot, ["worktree", "remove", "--force", f.review.path]);
    gitFixture(f.backendRoot, ["branch", "-D", f.review.branch]);
    gitFixture(f.backendRoot, ["worktree", "add", "-b", f.review.branch, f.review.path, base]);
    const kept = releaseResult(key);
    assert.equal(kept.released, undefined, `${name}: ${JSON.stringify(kept)}`);
    assert.equal(kept.reason, "review_checkout_identity_changed", name);
    assert.ok(fs.existsSync(f.review.path), name);
  }
});

test("COORD-1080: the same checkout moved to a commit that no longer contains the registered head is not the registered one", (t) => {
  const f = createWorkspaceReleaseFixture(t, { reviewCheckout: true });
  simulateHosting(t, f);
  const key = reviewKeyOf(runWorkspaces(["register-review", f.review.path, "--pr", f.pr.url]));
  const other = unrelatedCommit(f);
  gitFixture(f.review.path, ["push", "origin", `${other}:refs/heads/moved-${other.slice(0, 8)}`]);
  gitFixture(f.review.path, ["reset", "--hard", other]);
  const kept = releaseResult(key);
  assert.equal(kept.reason, "review_checkout_head_changed", JSON.stringify(kept));
  assert.ok(fs.existsSync(f.review.path));
});

test("COORD-1080: an open PR registered with an expiry is released by the CLI once the expiry has passed, and not before", (t) => {
  const f = createWorkspaceReleaseFixture(t, { reviewCheckout: true, prState: "OPEN" });
  simulateHosting(t, f);
  const realNow = Date.now.bind(Date);
  const expires = new Date(realNow() + 24 * 60 * 60 * 1000).toISOString();
  const key = reviewKeyOf(runWorkspaces(["register-review", f.review.path, "--pr", f.pr.url, "--expires", expires]));
  const early = releaseResult(key);
  assert.equal(early.reason, "review_checkout_not_yet_releasable", JSON.stringify(early));
  assert.ok(fs.existsSync(f.review.path));
  // The clock is injected through Date.now for the second run: two days later, with the PR still open.
  t.mock.method(Date, "now", () => realNow() + 2 * 24 * 60 * 60 * 1000);
  const late = releaseResult(key);
  assert.equal(late.released, true, JSON.stringify(late));
  assert.equal(journalEvents().filter((e) => e.details?.reason === "review_checkout").at(-1).details.outcome, "expired");
});

test("COORD-1080: under the strict policy a node_modules-only ignored entry does not block release, any other ignored file does", (t) => {
  const f = createWorkspaceReleaseFixture(t, { reviewCheckout: true });
  useCleanupPolicy(t, f, "strict");
  simulateHosting(t, f);
  fs.writeFileSync(path.join(f.review.path, ".gitignore"), "node_modules/\nlocal-only.env\n");
  gitFixture(f.review.path, ["add", ".gitignore"]);
  gitFixture(f.review.path, ["commit", "-m", "ignore"]);
  const idle = new Date(Date.now() - 24 * 60 * 60 * 1000);
  fs.utimesSync(path.join(f.review.path, ".gitignore"), idle, idle);
  f.pr.headRefOid = gitFixture(f.review.path, ["rev-parse", "HEAD"]);
  gitFixture(f.review.path, ["push", "origin", `${f.review.branch}:${f.review.branch}`]);
  fs.mkdirSync(path.join(f.review.path, "node_modules", "dep"), { recursive: true });
  fs.writeFileSync(path.join(f.review.path, "node_modules", "dep", "index.js"), "x");
  fs.writeFileSync(path.join(f.review.path, "local-only.env"), "SECRET=1");
  const key = reviewKeyOf(runWorkspaces(["register-review", f.review.path, "--pr", f.pr.url]));
  const kept = releaseResult(key);
  assert.equal(kept.reason, "review_checkout_has_ignored_files", JSON.stringify(kept));
  fs.rmSync(path.join(f.review.path, "local-only.env"));
  const released = releaseResult(key);
  assert.equal(released.released, true, JSON.stringify(released));
});

test("COORD-1080: a stale local remote-tracking ref cannot make local-only work look pushed", (t) => {
  const f = createWorkspaceReleaseFixture(t, { reviewCheckout: true });
  simulateHosting(t, f);
  const key = reviewKeyOf(runWorkspaces(["register-review", f.review.path, "--pr", f.pr.url]));
  gitFixture(f.review.path, ["commit", "--allow-empty", "-m", "reviewer local-only work"]);
  const localOnly = gitFixture(f.review.path, ["rev-parse", "HEAD"]);
  // A tracking ref that claims the commit is on origin while origin never received it.
  gitFixture(f.review.path, ["update-ref", `refs/remotes/origin/${f.review.branch}`, localOnly]);
  const kept = releaseResult(key);
  assert.equal(kept.released, undefined, JSON.stringify(kept));
  // Dev's own rule (head not on the remote) also holds it; the shared check on the checkout's own git state now speaks first.
  assert.equal(kept.reason, "worktree_has_unpushed_commits", JSON.stringify(kept));
  assert.ok(fs.existsSync(f.review.path));
});
