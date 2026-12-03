"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createWorkspaceReleaseProbes } = require("./workspace-release-probes.js");
const { createWorkspaceReleaseFixture, gitFixture } = require("./test-git-fixture.js");
const { gitTry } = require("./git-ops.js");

function inspectFor(fixture, overrides = {}) {
  const { backendRoot, worktreePath, branch, ticketId, pr } = fixture;
  const deps = {
    listPullRequests: () => [pr],
    listAllWorktrees: () => gitFixture(backendRoot, ["worktree", "list", "--porcelain"]).trim().split(/\n\s*\n/).filter(Boolean).map((block) => ({ path: block.split("\n").find((line) => line.startsWith("worktree "))?.slice(9) })),
    readLease: () => null,
    newestTrackedFileMtime: () => 0,
    listGateProcesses: () => [],
    ...overrides,
  };
  for (const [key, value] of Object.entries(overrides)) if (value === undefined) delete deps[key];
  return createWorkspaceReleaseProbes(deps).inspectCandidate({
    ticketId, repoCode: "B", worktreePath, branch, pr, repoRoot: backendRoot,
    integrationRef: "dev", classification: "merged_without_closeout",
    matchingTicketIds: [ticketId], ...overrides.candidate,
  });
}

test("COORD-1076 probes clean merged workspace, verified ancestry and remote containment", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const facts = inspectFor(fixture);
  assert.equal(facts.worktree.registered, true);
  assert.equal(facts.worktree.clean, true);
  assert.deepEqual(facts.worktree.unpushed_commits, []);
  assert.equal(facts.ancestry_status, "confirmed");
  assert.equal(facts.remote_branch.exists, true);
  assert.equal(facts.remote_branch.contains_head, true);
  assert.equal(facts.remote_branch.fresh, true);
  assert.equal(typeof facts.remote_branch.checkedAt, "string");
  assert.equal(facts.integration_contains_worktree_head, true);
  assert.equal(facts.integration_fresh, true);
  assert.equal(facts.open_pr_exists, false);
  assert.equal(facts.lease.live, false);
  assert.equal(facts.gate_processes.present, false);
  assert.deepEqual(facts.node_modules_dependents, []);
  assert.deepEqual(facts.probe_errors, []);
});

test("COORD-1076 normalizes GitHub's closed state for a merged pull request", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const facts = inspectFor(fixture, { listPullRequests: () => [{ ...fixture.pr, state: "CLOSED", mergedAt: fixture.pr.mergedAt }] });
  assert.equal(facts.pr.state, "merged");
  assert.equal(facts.classification, "merged_without_closeout");
});

test("COORD-1076 reports a closed-unmerged PR only when the remote branch retains its head", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "CLOSED", remoteBranch: true });
  const facts = inspectFor(fixture);
  assert.equal(facts.pr.state, "closed");
  assert.equal(facts.remote_branch.exists, true);
  assert.equal(facts.remote_branch.contains_head, true);
  assert.equal(facts.open_pr_exists, false);
});

test("COORD-1076 marks a closed-unmerged branch without a remote ref as unavailable", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "CLOSED", remoteBranch: false });
  const facts = inspectFor(fixture);
  assert.equal(facts.classification, "closed_unmerged");
  assert.equal(facts.remote_branch.exists, false);
  assert.equal(facts.remote_branch.contains_head, false);
  assert.equal(facts.remote_branch.fresh, true);
});

test("COORD-1076 finds nested node_modules symlinks resolving beneath the candidate", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const sibling = path.join(fixture.backendRoot, ".worktrees", "nested-dependent");
  gitFixture(fixture.backendRoot, ["worktree", "add", "-b", "agent/nested-dependent", sibling, "dev"]);
  const nested = path.join(sibling, "node_modules", "scope", "package");
  fs.mkdirSync(nested, { recursive: true });
  const target = path.join(fixture.worktreePath, "tracked.txt");
  fs.writeFileSync(target, "tracked\n");
  fs.symlinkSync(target, path.join(nested, "a-linked-file"));
  fs.symlinkSync(fixture.backendRoot, path.join(nested, "z-external"));
  const facts = inspectFor(fixture);
  assert.deepEqual(facts.node_modules_dependents, [sibling]);
});

test("COORD-1076 scans the shared fixture's cross-worktree node_modules dependency", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED", dependent: true });
  const facts = inspectFor(fixture);
  assert.equal(facts.node_modules_dependents.length, 1);
  assert.match(facts.node_modules_dependents[0], /MSRV-977$/);
});

test("COORD-1076 treats incomplete PR and lease probes as unknown with errors", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const facts = inspectFor(fixture, {
    listPullRequests: () => { throw new Error("PR listing truncated"); },
    readLease: () => { throw new Error("lock unreadable"); },
  });
  assert.equal(facts.open_pr_exists, null);
  assert.equal(facts.lease.live, null, JSON.stringify({ lease: facts.lease, errors: facts.probe_errors }));
  assert.deepEqual(facts.probe_errors.map((entry) => entry.probe), ["pull-requests", "ticket-lease"]);
});

test("COORD-1076 requires a fresh full PR list and derives all branch ticket matches", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const other = { ...fixture.pr, number: 2, state: "OPEN", mergedAt: null, url: "https://fixture/pull/2", body: "COORD-712" };
  const facts = inspectFor(fixture, {
    listPullRequests: () => [fixture.pr, other],
    candidate: { matchingTicketIds: undefined, candidateTicketIds: undefined, pr: fixture.pr },
  });
  assert.equal(facts.open_pr_exists, true);
  assert.equal(facts.pr.state, "merged");
  assert.deepEqual(facts.matching_ticket_ids.sort(), ["COORD-712", fixture.ticketId].sort());
  const missingReader = inspectFor(fixture, { listPullRequests: undefined });
  assert.equal(missingReader.open_pr_exists, null);
  assert.ok(missingReader.probe_errors.some((error) => error.probe === "pull-requests"));
  const invalidResult = inspectFor(fixture, { listPullRequests: () => ({ incomplete: true }) });
  assert.ok(invalidResult.probe_errors.some((error) => /invalid result/.test(error.error)));
  const fallbackTicket = inspectFor(fixture, { listPullRequests: () => { throw "provider failed"; }, candidate: { matchingTicketIds: undefined, candidateTicketIds: undefined } });
  assert.deepEqual(fallbackTicket.matching_ticket_ids, [fixture.ticketId]);
});

test("COORD-1076 exposes dirty and unpushed work without treating either as a probe failure", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED", dirty: true, unpushed: true });
  const facts = inspectFor(fixture);
  assert.equal(facts.worktree.clean, false);
  assert.equal(facts.worktree.status_entries.length > 0, true);
  assert.equal(facts.worktree.unpushed_commits.length, 1);
  assert.deepEqual(facts.probe_errors, []);
});

test("COORD-1076 uses heartbeat timestamps for lock liveness and allows stale lock expiry", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED", lease: true });
  const lock = JSON.parse(fs.readFileSync(fixture.lockPath, "utf8"));
  lock.heartbeat_utc = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  fs.writeFileSync(fixture.lockPath, `${JSON.stringify(lock)}\n`);
  const facts = inspectFor(fixture, {
    readLease: () => JSON.parse(fs.readFileSync(fixture.lockPath, "utf8")),
    heartbeatTtlMs: 1000,
  });
  assert.equal(facts.lease.live, false);
  assert.equal(facts.lease.source, "ticket-lock");
  assert.match(facts.lease.reason, /stale/);
});

test("COORD-1076 accepts legacy heartbeat fields and handles unavailable tracked-file metadata", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED", lease: true });
  const facts = inspectFor(fixture, {
    readLease: () => ({ heartbeat: new Date(Date.now() - 60 * 60 * 1000).toISOString() }),
    newestTrackedFileMtime: () => null,
    heartbeatTtlMs: 1000,
  });
  assert.equal(facts.lease.live, false);
  assert.equal(facts.lease.source, "ticket-lock");
});

test("COORD-1076 handles an empty legacy lease heartbeat when identity proves the owner stale", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED", lease: true });
  const facts = inspectFor(fixture, { readLease: () => ({}), isLeaseLive: () => false, newestTrackedFileMtime: () => null });
  assert.equal(facts.lease.live, false);
});

test("COORD-1076 uses a recent tracked file when a process lease has no heartbeat timestamp", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED", lease: true });
  const facts = inspectFor(fixture, { readLease: () => ({}), isLeaseLive: () => false, newestTrackedFileMtime: () => Date.now() });
  assert.equal(facts.lease.live, true);
  assert.equal(facts.lease.source, "tracked-file");
});

test("COORD-1076 uses tracked-file fallback when an owner lease process is not live", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED", lease: true });
  const tracked = gitFixture(fixture.worktreePath, ["ls-files"]).split("\n").filter(Boolean)[0];
  fs.utimesSync(path.join(fixture.worktreePath, tracked), new Date(), new Date());
  const facts = inspectFor(fixture, {
    readLease: () => ({ heartbeat_utc: new Date(Date.now() - 60 * 60 * 1000).toISOString() }),
    isLeaseLive: () => false,
    newestTrackedFileMtime: undefined,
  });
  assert.equal(facts.lease.source, "tracked-file");
});

test("COORD-1076 respects the shared process-identity lease adapter", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED", lease: true });
  const facts = inspectFor(fixture, { readLease: () => ({ heartbeat_utc: new Date().toISOString() }), isLeaseLive: () => true });
  assert.deepEqual(facts.lease, { live: true, source: "ticket-lock", reason: "ticket lease is live" });
  const tracked = inspectFor(fixture, { readLease: () => ({ heartbeat_utc: new Date(Date.now() - 60 * 60 * 1000).toISOString() }), isLeaseLive: () => false, newestTrackedFileMtime: () => Date.now() });
  assert.equal(tracked.lease.live, true);
  assert.equal(tracked.lease.source, "tracked-file");
  const unknown = inspectFor(fixture, { readLease: () => ({ heartbeat_utc: new Date().toISOString() }), isLeaseLive: () => null });
  assert.equal(unknown.lease.live, null);
  assert.ok(unknown.probe_errors.some((error) => error.probe === "lease-liveness"));
});

test("COORD-1076 derives fallback liveness from tracked files, never folder timestamps", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const files = gitFixture(fixture.worktreePath, ["ls-files", "-z"]).split("\0").filter(Boolean);
  assert.ok(files.length > 0);
  const tracked = path.join(fixture.worktreePath, files[0]);
  fs.utimesSync(tracked, new Date(), new Date());
  const facts = inspectFor(fixture, { newestTrackedFileMtime: undefined, now: () => Date.now() });
  assert.equal(facts.lease.source, "tracked-file");
  assert.equal(facts.lease.live, true);
});

test("COORD-1076 refuses a stale PR URL missing from the latest complete branch listing", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const facts = inspectFor(fixture, { listPullRequests: () => [] });
  assert.equal(facts.pr.url, null);
  assert.equal(facts.pr.mergeCommit, null);
  assert.ok(facts.probe_errors.some((error) => /previously discovered PR is absent/.test(error.error)), JSON.stringify(facts.probe_errors));
});

test("COORD-1076 accepts a branch with no known PR URL only when the fresh list is empty", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "CLOSED" });
  const facts = inspectFor(fixture, { listPullRequests: () => [], candidate: { pr: { state: null, mergedAt: null, url: null } } });
  assert.equal(facts.open_pr_exists, false);
  assert.equal(facts.pr.url, null);
  assert.equal(facts.probe_errors.some((error) => error.probe === "pull-requests"), false);
});

test("COORD-1076 handles an absent lease and tracked files deleted since git tracked them", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  gitFixture(fixture.worktreePath, ["checkout", "-b", "tracked-then-deleted"]);
  fs.writeFileSync(path.join(fixture.worktreePath, "old-tracked.txt"), "x");
  gitFixture(fixture.worktreePath, ["add", "old-tracked.txt"]);
  gitFixture(fixture.worktreePath, ["commit", "-m", "add tracked file"]);
  fs.unlinkSync(path.join(fixture.worktreePath, "old-tracked.txt"));
  const fakeFs = { ...fs, lstatSync(file) { if (file.endsWith("old-tracked.txt")) { const error = new Error("gone"); error.code = "ENOENT"; throw error; } return fs.lstatSync(file); } };
  const facts = inspectFor(fixture, { newestTrackedFileMtime: undefined, fs: fakeFs, listAllWorktrees: () => [] });
  assert.equal(facts.lease.live, false);
  assert.deepEqual(facts.node_modules_dependents, []);
});

test("COORD-1076 preserves filesystem errors as unknown dependent and lease probes", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const fakeFs = { ...fs, lstatSync() { const error = new Error("permission denied"); error.code = "EACCES"; throw error; } };
  const facts = inspectFor(fixture, { newestTrackedFileMtime: undefined, fs: fakeFs, listAllWorktrees: () => [{ path: path.join(fixture.backendRoot, "other") }] });
  assert.equal(facts.lease.live, null, JSON.stringify({ lease: facts.lease, errors: facts.probe_errors }));
  assert.equal(facts.node_modules_dependents, null);
  assert.ok(facts.probe_errors.some((error) => error.probe === "tracked-file-liveness"));
  assert.ok(facts.probe_errors.some((error) => error.probe === "node-modules-dependents"));
});

test("COORD-1076 rejects malformed gate registry records and unreadable registry paths", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const registryDir = path.join(fixture.coordRoot, ".runtime", "gate-procs");
  fs.mkdirSync(registryDir, { recursive: true });
  fs.writeFileSync(path.join(registryDir, "bad-shape.json"), JSON.stringify({}));
  const candidate = { ticketId: fixture.ticketId, repoCode: "B", worktreePath: fixture.worktreePath, branch: fixture.branch, pr: fixture.pr, repoRoot: fixture.backendRoot, integrationRef: "dev", classification: "merged_without_closeout" };
  const invalid = createWorkspaceReleaseProbes({ listPullRequests: () => [fixture.pr], readLease: () => null, newestTrackedFileMtime: () => 0, listAllWorktrees: () => [], gateRegistryDir: registryDir }).inspectCandidate(candidate);
  assert.equal(invalid.gate_processes.present, null);
  assert.ok(invalid.probe_errors.some((error) => error.probe === "gate-registry"));
  fs.unlinkSync(path.join(registryDir, "bad-shape.json"));
  fs.writeFileSync(path.join(registryDir, "bad-identity.json"), JSON.stringify({ gate_run_id: "bad", procs: [{ pid: 0, start_time: "" }] }));
  const invalidIdentity = createWorkspaceReleaseProbes({ listPullRequests: () => [fixture.pr], readLease: () => null, newestTrackedFileMtime: () => 0, listAllWorktrees: () => [], gateRegistryDir: registryDir }).inspectCandidate(candidate);
  assert.ok(invalidIdentity.probe_errors.some((error) => /invalid process identity/.test(error.error)));
  fs.unlinkSync(path.join(registryDir, "bad-identity.json"));
  fs.writeFileSync(path.join(registryDir, "no-process.json"), JSON.stringify({ gate_run_id: "no-process", procs: [] }));
  const noProcessEvidence = createWorkspaceReleaseProbes({ listPullRequests: () => [fixture.pr], readLease: () => null, newestTrackedFileMtime: () => 0, listAllWorktrees: () => [], gateRegistryDir: registryDir }).inspectCandidate(candidate);
  assert.equal(noProcessEvidence.gate_processes.present, null);
  assert.ok(noProcessEvidence.probe_errors.some((error) => /no process evidence/.test(error.error)));
  const unreadable = createWorkspaceReleaseProbes({ listPullRequests: () => [fixture.pr], readLease: () => null, newestTrackedFileMtime: () => 0, listAllWorktrees: () => [], gateRegistryDir: path.join(registryDir, "missing") }).inspectCandidate(candidate);
  assert.equal(unreadable.gate_processes.present, false);
});

test("COORD-1076 blocks on a live gate registry row and ignores an adapter-verified stale row", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const active = inspectFor(fixture, { listGateProcesses: () => [{ gate_run_id: "live", ticket: fixture.ticketId }] });
  assert.equal(active.gate_processes.present, true);
  const stale = inspectFor(fixture, { listGateProcesses: () => [] });
  assert.equal(stale.gate_processes.present, false);
  const unscoped = inspectFor(fixture, { listGateProcesses: () => [{ gate_run_id: "unknown-path", repo: "B" }] });
  assert.equal(unscoped.gate_processes.present, true);
  const foreign = inspectFor(fixture, { listGateProcesses: () => [{ gate_run_id: "foreign", repo: "A" }] });
  assert.equal(foreign.gate_processes.present, false);
  const pathMatch = inspectFor(fixture, { listGateProcesses: () => [{ gate_run_id: "by-path", ticket: "COORD-000", cwd: path.join(fixture.worktreePath, "nested") }] });
  assert.equal(pathMatch.gate_processes.present, true);
  const ancestorPathMatch = inspectFor(fixture, { listGateProcesses: () => [{ gate_run_id: "by-parent", ticket: "COORD-000", repo_root: fixture.backendRoot }] });
  assert.equal(ancestorPathMatch.gate_processes.present, true);
});

test("COORD-1076 validates the native gate registry and uses process identity to ignore stale rows", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED", gate: true });
  const registryDir = path.join(fixture.coordRoot, ".runtime", "gate-procs");
  const live = createWorkspaceReleaseProbes({
    listPullRequests: () => [fixture.pr],
    readLease: () => null,
    newestTrackedFileMtime: () => 0,
    listAllWorktrees: () => [{ path: fixture.worktreePath }],
    gateRegistryDir: registryDir,
  }).inspectCandidate({
    ticketId: fixture.ticketId, repoCode: "B", worktreePath: fixture.worktreePath,
    branch: fixture.branch, repoRoot: fixture.backendRoot, integrationRef: "dev",
    classification: "merged_without_closeout", matchingTicketIds: [fixture.ticketId],
  });
  assert.equal(live.gate_processes.present, true);

  const entryPath = path.join(registryDir, "fixture-gate.json");
  const staleEntry = JSON.parse(fs.readFileSync(entryPath, "utf8"));
  staleEntry.procs = [{ pid: 2147483647, start_time: "0" }];
  fs.writeFileSync(entryPath, `${JSON.stringify(staleEntry)}\n`);
  const stale = createWorkspaceReleaseProbes({
    listPullRequests: () => [fixture.pr], readLease: () => null,
    newestTrackedFileMtime: () => 0, listAllWorktrees: () => [{ path: fixture.worktreePath }],
    gateRegistryDir: registryDir,
  }).inspectCandidate({
    ticketId: fixture.ticketId, repoCode: "B", worktreePath: fixture.worktreePath,
    branch: fixture.branch, repoRoot: fixture.backendRoot, integrationRef: "dev",
    classification: "merged_without_closeout", matchingTicketIds: [fixture.ticketId],
  });
  assert.equal(stale.gate_processes.present, false);
  assert.deepEqual(stale.probe_errors, []);
});

test("COORD-1076 keeps a live gate PID when its process start time is unreadable", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED", gate: true });
  const registryDir = path.join(fixture.coordRoot, ".runtime", "gate-procs");
  const facts = createWorkspaceReleaseProbes({
    listPullRequests: () => [fixture.pr], readLease: () => null,
    newestTrackedFileMtime: () => 0, listAllWorktrees: () => [{ path: fixture.worktreePath }],
    gateRegistryDir: registryDir,
    processIdentityOptions: {
      isProcessAlive: () => true,
      readProcessState: () => "S",
      readProcessStartTime: () => null,
    },
  }).inspectCandidate({
    ticketId: fixture.ticketId, repoCode: "B", worktreePath: fixture.worktreePath,
    branch: fixture.branch, repoRoot: fixture.backendRoot, integrationRef: "dev",
  });
  assert.equal(facts.gate_processes.present, true);
  assert.equal(facts.gate_processes.entries.length, 1);
  assert.deepEqual(facts.probe_errors, []);
});

test("COORD-1076 distinguishes PR ancestry from the local HEAD's live integration reachability", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  gitFixture(fixture.worktreePath, ["commit", "--allow-empty", "-m", "local descendant"]);
  const facts = inspectFor(fixture);
  assert.equal(facts.ancestry_status, "confirmed");
  assert.equal(facts.integration_contains_worktree_head, false);
  assert.equal(facts.integration_fresh, true);
});

test("COORD-1076 reports unavailable remote metadata when branch identity is absent", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const facts = inspectFor(fixture, { candidate: { branch: null } });
  assert.equal(facts.remote_branch.fresh, null);
  assert.ok(facts.probe_errors.some((error) => error.probe === "remote-branch"));
});

test("COORD-1076 fails closed when live ancestry comparisons cannot inspect local objects", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  let mergeBaseCalls = 0;
  const facts = inspectFor(fixture, {
    gitTry(root, args, options) {
      if (args[0] === "merge-base") {
        mergeBaseCalls += 1;
        if (mergeBaseCalls === 1) return { status: 128, stderr: "missing local integration object", stdout: "" };
      }
      return gitTry(root, args, options);
    },
  });
  assert.equal(facts.ancestry_status, "unknown");
  assert.equal(facts.integration_contains_worktree_head, null);
  assert.ok(facts.probe_errors.some((error) => error.probe === "integration-ancestry"));
});

test("COORD-1076 treats a successful but empty integration ref query as unmerged", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const facts = inspectFor(fixture, { candidate: { integrationRef: "missing-integration" } });
  assert.equal(facts.integration_fresh, true);
  assert.equal(facts.ancestry_status, "not_ancestor");
  assert.equal(facts.integration_contains_worktree_head, null);
});

test("COORD-1076 distinguishes unavailable integration remotes from empty refs", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const facts = inspectFor(fixture, { gitTry(root, args, options) { if (args[0] === "ls-remote" && args.at(-1) === "refs/heads/dev") return null; return gitTry(root, args, options); } });
  assert.equal(facts.integration_fresh, null);
  assert.equal(facts.ancestry_status, "unknown");
});

test("COORD-1076 fails closed when PR merge ancestry is absent from the advertised integration tip", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  let mergeBaseCalls = 0;
  const facts = inspectFor(fixture, {
    gitTry(root, args, options) {
      if (args[0] === "merge-base") {
        mergeBaseCalls += 1;
        if (mergeBaseCalls === 2) return { status: 128, stderr: "merge object unavailable", stdout: "" };
      }
      return gitTry(root, args, options);
    },
  });
  assert.equal(facts.integration_contains_worktree_head, true);
  assert.equal(facts.ancestry_status, "unknown");
  assert.ok(facts.probe_errors.some((error) => error.probe === "integration-ancestry"));
});

test("COORD-1076 reports fallback detail for git failures without stderr", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const headFailure = inspectFor(fixture, { gitTry(root, args, options) { if (args[0] === "merge-base") return { status: 128, stderr: null }; return gitTry(root, args, options); } });
  assert.ok(headFailure.probe_errors.some((error) => /could not compare worktree HEAD to live integration tip/.test(error.error)));
  let calls = 0;
  const mergeFailure = inspectFor(fixture, { gitTry(root, args, options) { if (args[0] === "merge-base" && ++calls === 2) return { status: 128, stderr: null }; return gitTry(root, args, options); } });
  assert.ok(mergeFailure.probe_errors.some((error) => /could not compare merge commit to live integration tip/.test(error.error)));
  const queryFailure = inspectFor(fixture, { gitTry(root, args, options) { if (args[0] === "ls-remote" && args.at(-1) === "refs/heads/dev") return { status: 128, stderr: null }; return gitTry(root, args, options); } });
  assert.ok(queryFailure.probe_errors.some((error) => /integration remote query failed/.test(error.error)));
});

test("COORD-1076 reports fallback detail for remote branch query and ancestry errors", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "CLOSED", remoteBranch: true });
  const queryFailure = inspectFor(fixture, { gitTry(root, args, options) { if (args[0] === "ls-remote" && args.at(-1) === `refs/heads/${fixture.branch}`) return { status: 128, stderr: null }; return gitTry(root, args, options); } });
  assert.ok(queryFailure.probe_errors.some((error) => /remote branch query failed/.test(error.error)));
  const comparisonFailure = inspectFor(fixture, { gitTry(root, args, options) { if (args[0] === "merge-base") return { status: 128, stderr: null }; return gitTry(root, args, options); } });
  assert.ok(comparisonFailure.probe_errors.some((error) => /could not compare remote branch tip/.test(error.error)));
});

test("COORD-1076 returns unknown remote evidence when origin is unreachable", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "CLOSED", remoteBranch: true });
  gitFixture(fixture.backendRoot, ["remote", "remove", "origin"]);
  const facts = inspectFor(fixture);
  assert.equal(facts.remote_branch.exists, null);
  assert.equal(facts.remote_branch.fresh, null);
  assert.ok(facts.probe_errors.some((error) => error.probe === "remote-branch"));
});

test("COORD-1076 distinguishes an unmerged commit from the live integration ref", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  gitFixture(fixture.worktreePath, ["commit", "--allow-empty", "-m", "not merged to integration"]);
  const localTip = gitFixture(fixture.worktreePath, ["rev-parse", "HEAD"]);
  const pr = { ...fixture.pr, mergeCommit: localTip, headRefOid: localTip };
  const facts = inspectFor(fixture, { listPullRequests: () => [pr], candidate: { pr } });
  assert.equal(facts.ancestry_status, "not_ancestor");
  assert.equal(facts.integration_contains_worktree_head, false);
});

test("COORD-1076 catches unreadable native gate registry paths", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const registryDir = path.join(fixture.coordRoot, ".runtime", "gate-procs");
  const fakeFs = { ...fs, readdirSync(dir, options) { if (dir === registryDir) { const error = new Error("denied"); error.code = "EACCES"; throw error; } return fs.readdirSync(dir, options); } };
  const facts = createWorkspaceReleaseProbes({
    fs: fakeFs, gateRegistryDir: registryDir, listPullRequests: () => [fixture.pr],
    readLease: () => null, newestTrackedFileMtime: () => 0, listAllWorktrees: () => [],
  }).inspectCandidate({ ticketId: fixture.ticketId, repoCode: "B", worktreePath: fixture.worktreePath, branch: fixture.branch, pr: fixture.pr, repoRoot: fixture.backendRoot, integrationRef: "dev" });
  assert.equal(facts.gate_processes.present, null);
  assert.ok(facts.probe_errors.some((error) => error.probe === "gate-registry"));
});

test("COORD-1076 reports no tracked-file activity without using the worktree directory mtime", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const facts = inspectFor(fixture, { newestTrackedFileMtime: () => null });
  assert.equal(facts.lease.live, false);
  assert.match(facts.lease.reason, /no ticket lease or tracked files/);
});

test("COORD-1076 keeps an incomplete candidate and reports every missing probe", () => {
  const facts = createWorkspaceReleaseProbes().inspectCandidate();
  assert.equal(facts.ticket_id, null);
  assert.equal(facts.worktree.head, null);
  assert.equal(facts.open_pr_exists, null);
  assert.equal(facts.remote_branch.fresh, null);
  assert.equal(facts.lease.live, null);
  assert.equal(facts.gate_processes.present, null);
  assert.equal(facts.node_modules_dependents, null);
  assert.ok(facts.probe_errors.length >= 6);
});

test("COORD-1076 preserves unknown result shapes from injected sources and worktree listing", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const prUnknown = inspectFor(fixture, { listPullRequests: () => undefined, candidate: { pr: { state: null, mergedAt: null, url: "stale", headRefName: null, headRefOid: null, mergeCommit: null } } });
  assert.equal(prUnknown.pr.state, null);
  assert.equal(prUnknown.open_pr_exists, null);
  assert.ok(prUnknown.probe_errors.some((error) => /returned undefined/.test(error.error)));
  const inventoryUnknown = inspectFor(fixture, { listAllWorktrees: () => undefined });
  assert.equal(inventoryUnknown.node_modules_dependents, null);
  assert.ok(inventoryUnknown.probe_errors.some((error) => /returned undefined/.test(error.error)));
  const inventoryMissing = inspectFor(fixture, { listAllWorktrees: undefined });
  assert.equal(inventoryMissing.node_modules_dependents, null);
  assert.ok(inventoryMissing.probe_errors.some((error) => /full registered worktree inventory/.test(error.error)));
  const gitUnknown = inspectFor(fixture, { gitTry(root, args, options) { if (args[0] === "rev-parse") return null; return gitTry(root, args, options); } });
  assert.equal(gitUnknown.worktree.head, null);
  assert.ok(gitUnknown.probe_errors.some((error) => error.probe === "worktree-head"));
});

test("COORD-1076 skips ordinary files and duplicate real directories under node_modules", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const other = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "release-probe-nm-"));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  const modules = path.join(other, "node_modules");
  fs.mkdirSync(path.join(modules, "pkg"), { recursive: true });
  fs.writeFileSync(path.join(modules, "file"), "ordinary file");
  const fakeFs = { ...fs, readdirSync(dir, options) {
    const entries = fs.readdirSync(dir, options);
    return dir === modules ? [...entries, entries.find((entry) => entry.name === "pkg")] : entries;
  } };
  const facts = inspectFor(fixture, { fs: fakeFs, listAllWorktrees: () => [{ path: other }] });
  assert.deepEqual(facts.node_modules_dependents, []);
});

test("COORD-1076 skips non-directory node_modules roots", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const other = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "release-probe-file-nm-"));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  fs.writeFileSync(path.join(other, "node_modules"), "not a directory");
  const facts = inspectFor(fixture, { listAllWorktrees: () => [{ path: other }] });
  assert.deepEqual(facts.node_modules_dependents, []);
});

test("COORD-1076 accepts a selected PR with optional metadata absent and checks source ancestry failures", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "CLOSED", remoteBranch: true });
  const sparse = { state: null, mergedAt: null, url: fixture.pr.url, headRefName: fixture.branch, headRefOid: null, mergeCommit: null };
  const facts = inspectFor(fixture, { listPullRequests: () => [sparse], candidate: { pr: sparse } });
  assert.equal(facts.pr.state, null);
  assert.equal(facts.pr.headSha, null);
  assert.equal(facts.remote_branch.contains_head, true);
  const unknown = inspectFor(fixture, { gitTry(root, args, options) { if (args[0] === "merge-base") return { status: 128, stderr: "object unavailable" }; return gitTry(root, args, options); } });
  assert.equal(unknown.remote_branch.contains_head, null);
  assert.ok(unknown.probe_errors.some((error) => error.probe === "remote-branch"));
});

test("COORD-1076 allows empty optional PR labels for an unnamed branch", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "CLOSED" });
  const sparse = { state: "CLOSED", mergedAt: null, url: null, headRefName: null, headRefOid: null, mergeCommit: null };
  const facts = inspectFor(fixture, { listPullRequests: () => [sparse], candidate: { branch: null, pr: sparse } });
  assert.equal(facts.pr.url, null);
  assert.equal(facts.pr.headRefName, null);
  assert.equal(facts.open_pr_exists, false);
});

test("COORD-1076 accepts injected worktree inventories and handles failed git commands", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const facts = inspectFor(fixture, {
    listWorktrees: () => [{ path: fixture.worktreePath, branch: fixture.branch }],
    candidate: { matchingTicketIds: undefined, candidateTicketIds: [fixture.ticketId] },
  });
  assert.equal(facts.worktree.registered, true);
  assert.deepEqual(facts.matching_ticket_ids, [fixture.ticketId]);
  const failed = inspectFor(fixture, { gitTry(root, args, options) { if (args[0] === "rev-parse") return { status: 128, stderr: "bad repository" }; return gitTry(root, args, options); } });
  assert.equal(failed.worktree.head, null);
  assert.ok(failed.probe_errors.some((error) => error.probe === "worktree-head"));
});

test("COORD-1076 validates ticket heartbeat records when no identity adapter is available", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED", lease: true });
  const facts = inspectFor(fixture, { readLease: () => ({ heartbeat_utc: "not-a-date" }) });
  assert.equal(facts.lease.live, null);
  assert.ok(facts.probe_errors.some((error) => error.probe === "lease-liveness"));
});

// COORD-1079: process, git-lock and helper-checkout evidence.
const quiet = () => ({ ok: true, inside: [], unknown: [], excluded: {} });

test("COORD-1079 reports the probe's processes inside the checkout and the ones it could not rule out", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const result = { ok: true, inside: [{ pid: 9, cwd: "/x/src" }, { pid: 3, cwd: "/x" }], unknown: [{ pid: 5, reason: "r" }], excluded: {} };
  assert.deepEqual(inspectFor(fixture, { probeProcesses: () => result }).process_cwd, { checked: true, inside: [3, 9], unreadable: 1 });
  assert.deepEqual(inspectFor(fixture, { probeProcesses: quiet }).process_cwd, { checked: true, inside: [], unreadable: 0 });
  // No readable process table is not "nobody is there".
  assert.deepEqual(inspectFor(fixture, { probeProcesses: () => ({ ok: false, error: "process table unreadable: ENOENT", inside: [], unknown: [], excluded: {} }) }).process_cwd,
    { checked: false, inside: [], unreadable: 0, error: "process table unreadable: ENOENT" });
  for (const broken of [() => { throw new Error("no process table"); }, () => ({ ok: true, inside: "x", unknown: [] }), () => null]) {
    const facts = inspectFor(fixture, { probeProcesses: broken });
    assert.equal(facts.process_cwd, null);
    assert.ok(facts.probe_errors.some((entry) => entry.probe === "process-cwd"));
  }
});

test("COORD-1079 reads a real process working inside the checkout through the shared probe", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const { spawn } = require("node:child_process");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: fixture.worktreePath, stdio: "ignore" });
  t.after(() => child.kill());
  const facts = inspectFor(fixture, { probeProcesses: undefined }).process_cwd;
  assert.equal(facts.checked, true);
  assert.ok(facts.inside.includes(child.pid), JSON.stringify(facts));
});

test("COORD-1079 reports a git-locked worktree as locked", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const readLocked = () => inspectFor(fixture, { listWorktrees: undefined }).worktree.locked;
  assert.equal(readLocked(), false);
  gitFixture(fixture.backendRoot, ["worktree", "lock", "--reason", "in use", fixture.worktreePath]);
  assert.equal(readLocked(), true);
  gitFixture(fixture.backendRoot, ["worktree", "unlock", fixture.worktreePath]);
  gitFixture(fixture.backendRoot, ["worktree", "lock", fixture.worktreePath]);
  assert.equal(readLocked(), true);
});

test("COORD-1079 inspects a helper checkout without pull-request evidence and without a ticket lease", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const helper = { ticketId: null, repoCode: "B", worktreePath: fixture.worktreePath, branch: null, repoRoot: fixture.backendRoot, helper: true, matchingTicketIds: [fixture.ticketId] };
  let calls = 0;
  const probes = (extra) => createWorkspaceReleaseProbes({
    listPullRequests: () => { calls += 1; return []; },
    listAllWorktrees: () => [], readLease: () => { calls += 1; return null; }, listGateProcesses: () => [],
    probeProcesses: quiet, ...extra,
  });
  const recent = probes({ newestTrackedFileMtime: () => Date.now() }).inspectCandidate(helper);
  assert.equal(calls, 0, "no pull-request or lease reads for a helper");
  assert.deepEqual(recent.probe_errors, []);
  assert.deepEqual(recent.matching_ticket_ids, [fixture.ticketId]);
  assert.equal(recent.open_pr_exists, false);
  assert.deepEqual([recent.lease.live, recent.lease.source], [true, "tracked-file"]);
  const idle = probes({ newestTrackedFileMtime: () => 0 }).inspectCandidate(helper);
  assert.equal(idle.lease.live, false);
  assert.equal(idle.worktree.clean, true);
});

test("COORD-1079 commits of HEAD are unpushed when their changes are on no remote branch, judged by id and by patch against the remote as it is now", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const base = { ticketId: null, repoCode: "B", branch: null, repoRoot: fixture.backendRoot, helper: true, matchingTicketIds: [fixture.ticketId], integrationRef: "dev" };
  const holder = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "helper-remote-"));
  t.after(() => fs.rmSync(holder, { recursive: true, force: true }));
  const checkout = (name, ref) => {
    const dir = path.join(holder, name);
    gitFixture(fixture.backendRoot, ["worktree", "add", "--detach", dir, ref]);
    return { ...base, worktreePath: dir };
  };
  const probes = createWorkspaceReleaseProbes({ listAllWorktrees: () => [], readLease: () => null, newestTrackedFileMtime: () => 0, probeProcesses: quiet });
  const unpushed = (helper) => probes.inspectCandidate(helper).worktree.unpushed_commits;
  // On the pushed integration branch: nothing unpushed.
  assert.deepEqual(unpushed(checkout("pushed", "dev")), []);
  // A commit held only by a stale remote-tracking ref (and by a lightweight tag): the remote does not have it.
  gitFixture(fixture.backendRoot, ["commit", "--allow-empty", "-m", "only here"]);
  const local = gitFixture(fixture.backendRoot, ["rev-parse", "HEAD"]);
  gitFixture(fixture.backendRoot, ["update-ref", "refs/remotes/origin/ghost", local]);
  gitFixture(fixture.backendRoot, ["tag", "keep-me", local]);
  const ghost = checkout("ghost", local);
  assert.equal(gitFixture(ghost.worktreePath, ["rev-list", "HEAD", "--not", "--remotes"]), "", "the stale ref makes it look pushed locally");
  assert.deepEqual(unpushed(ghost), [local]);
  // The same change on the remote under another id (a rebase or cherry-pick) is preserved.
  const work = checkout("work", "dev");
  fs.writeFileSync(path.join(work.worktreePath, "work-a.txt"), "a\n"); gitFixture(work.worktreePath, ["add", "-A"]); gitFixture(work.worktreePath, ["commit", "-q", "-m", "work a"]);
  const a = gitFixture(work.worktreePath, ["rev-parse", "HEAD"]);
  assert.deepEqual([...unpushed(work)].sort(), [a, local].sort(), "on no remote branch yet");
  const rebased = checkout("rebased", "dev");
  fs.writeFileSync(path.join(rebased.worktreePath, "other.txt"), "b\n"); gitFixture(rebased.worktreePath, ["add", "-A"]); gitFixture(rebased.worktreePath, ["commit", "-q", "-m", "other"]);
  gitFixture(rebased.worktreePath, ["cherry-pick", a]);
  gitFixture(rebased.worktreePath, ["push", "-q", "--force", "origin", "HEAD:refs/heads/dev"]);
  assert.deepEqual(unpushed(work), [], "its patch is on the remote under another id");
  // A different change is still unpushed.
  fs.writeFileSync(path.join(work.worktreePath, "work-b.txt"), "b\n"); gitFixture(work.worktreePath, ["add", "-A"]); gitFixture(work.worktreePath, ["commit", "-q", "-m", "work b"]);
  const b = gitFixture(work.worktreePath, ["rev-parse", "HEAD"]);
  assert.deepEqual(unpushed(work), [b]);
  // A remote branch this repository has not fetched does not keep anything once the patch is proven by the rest.
  const other = path.join(holder, "other-clone");
  gitFixture(holder, ["clone", "-q", gitFixture(fixture.backendRoot, ["remote", "get-url", "origin"]), other]);
  gitFixture(other, ["commit", "--allow-empty", "-m", "unfetched remote work"]);
  gitFixture(other, ["push", "-q", "origin", "HEAD:refs/heads/unfetched"]);
  const unfetched = probes.inspectCandidate(checkout("unfetched", "dev"));
  assert.deepEqual([unfetched.probe_errors, unfetched.worktree.unpushed_commits], [[], []]);
  // A remote that cannot be asked is a probe error, and nothing is guessed.
  gitFixture(fixture.backendRoot, ["remote", "set-url", "origin", path.join(holder, "no-such-remote")]);
  const unreachable = probes.inspectCandidate(checkout("unreachable", "dev"));
  assert.ok(unreachable.probe_errors.some((error) => error.probe === "remote-heads"));
  assert.equal(unreachable.worktree.unpushed_commits, null);
  assert.equal(unreachable.worktree.own_state, null);
});

test("COORD-1079 the keep policy is read through the probes' dependency, and facts without one read as strict", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const candidate = { ticketId: fixture.ticketId, repoCode: "B", worktreePath: fixture.worktreePath, repoRoot: fixture.backendRoot, branch: fixture.branch };
  const policyOf = (extra) => createWorkspaceReleaseProbes({ listAllWorktrees: () => [], readLease: () => null, newestTrackedFileMtime: () => 0, probeProcesses: quiet, ...extra }).inspectCandidate(candidate).keep_policy;
  assert.equal(policyOf({}), "strict");
  assert.equal(policyOf({ keepPolicy: () => "reclaim" }), "reclaim");
  assert.equal(policyOf({ keepPolicy: () => "strict" }), "strict");
});

test("COORD-1079 every checkout's ignored files are listed for the report; an unreadable listing is unknown, not an error", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED", ignored: { ".env": "TOKEN=1\n", "node_modules/pkg/index.js": "x" } });
  const helper = { ticketId: null, repoCode: "B", worktreePath: fixture.worktreePath, branch: null, repoRoot: fixture.backendRoot, helper: true, matchingTicketIds: [fixture.ticketId] };
  const make = (extra = {}) => createWorkspaceReleaseProbes({ listAllWorktrees: () => [], readLease: () => null, newestTrackedFileMtime: () => 0, probeProcesses: quiet, ...extra });
  assert.deepEqual([...make().inspectCandidate(helper).ignored_entries].sort(), [".env", "node_modules/"]);
  const broken = make().inspectCandidate({ ...helper, worktreePath: path.join(fixture.backendRoot, "missing") });
  assert.equal(broken.ignored_entries, null);
});

test("COORD-1080: a checkout identity is its own git directory, distinct per checkout and recreated checkouts", (t) => {
  const f = createWorkspaceReleaseFixture(t, { reviewCheckout: true });
  const { checkoutIdentity, commitContains } = require("./workspace-release-probes.js");
  const review = checkoutIdentity(f.review.path, { gitTry });
  const ticket = checkoutIdentity(f.worktreePath, { gitTry });
  const gitDir = fs.statSync(review.git_dir);
  assert.equal(review.ino, String(gitDir.ino));
  assert.equal(review.birthtime_ms, Math.trunc(gitDir.birthtimeMs));
  assert.notEqual(review.git_dir, ticket.git_dir);
  assert.notEqual(review.ino, ticket.ino);
  assert.throws(() => checkoutIdentity(path.join(f.backendRoot, "missing"), { gitTry }), /git directory/);
  const head = gitFixture(f.review.path, ["rev-parse", "HEAD"]);
  gitFixture(f.review.path, ["commit", "--allow-empty", "-m", "next"]);
  const next = gitFixture(f.review.path, ["rev-parse", "HEAD"]);
  const at = (ancestor, descendant) => commitContains({ gitTry, root: f.review.path, ancestor, descendant });
  assert.equal(at(head, head), true);
  assert.equal(at(head, next), true);
  assert.equal(at(next, head), false);
  assert.equal(at(head, "d".repeat(40)), null, "a commit not present locally is unknown, not unrelated");
  assert.equal(at("not-a-sha", head), null);
});

test("COORD-1080: commitContains rejects option-like and non-hex values before Git is called", () => {
  const { commitContains } = require("./workspace-release-probes.js");
  const calls = [];
  const spy = (root, args) => { calls.push(args); return { status: 0, stdout: "", stderr: "" }; };
  const good = "a".repeat(40);
  for (const bad of ["--upload-pack=x", "-h", "--all", "HEAD", "main", "", "g".repeat(40), "a".repeat(39), `${good}\n--help`, null, undefined, 42]) {
    assert.equal(commitContains({ gitTry: spy, root: "/r", ancestor: bad, descendant: good }), null, `ancestor ${String(bad)}`);
    assert.equal(commitContains({ gitTry: spy, root: "/r", ancestor: good, descendant: bad }), null, `descendant ${String(bad)}`);
  }
  assert.deepEqual(calls, [], "Git was never called with an unvalidated value");
  assert.equal(commitContains({ gitTry: spy, root: "/r", ancestor: good, descendant: "b".repeat(64) }), true);
  assert.equal(calls.length, 1);
});

// COORD-1079: the facts behind the shared keep rules for hidden state. Each case is a real checkout.
function ownState(fixture, mutate, extra = {}) {
  const probes = createWorkspaceReleaseProbes({ listAllWorktrees: () => [], readLease: () => null, newestTrackedFileMtime: () => 0, probeProcesses: quiet, ...extra });
  const wt = fixture.worktreePath;
  mutate(wt);
  return probes.inspectCandidate({ ticketId: fixture.ticketId, repoCode: "B", worktreePath: wt, repoRoot: fixture.backendRoot, branch: fixture.branch });
}

test("COORD-1079 lists files git status cannot show, and counts commits only the checkout's own git state holds", (t) => {
  const f = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const clean = ownState(f, () => {});
  assert.deepEqual(clean.worktree.hidden_changes, []);
  assert.deepEqual(clean.worktree.own_state, { in_progress: [], uncontained_count: 0, reflog_only_commits: 0, reflog_only_commit_ids: [] });
  assert.deepEqual(clean.ignored_entries, []);
  const dropReflog = (wt) => fs.rmSync(path.join(gitFixture(wt, ["rev-parse", "--absolute-git-dir"]), "logs", "HEAD"), { force: true });
  const hidden = ownState(f, (wt) => {
    gitFixture(wt, ["update-index", "--assume-unchanged", "README.md"]);
    fs.writeFileSync(path.join(wt, "skipped.txt"), "x"); gitFixture(wt, ["add", "skipped.txt"]); gitFixture(wt, ["commit", "-q", "-m", "tracked"]);
    gitFixture(wt, ["update-index", "--skip-worktree", "skipped.txt"]);
  });
  assert.deepEqual([...hidden.worktree.hidden_changes].sort(), ["README.md", "skipped.txt"]);
  // Commits only the HEAD reflog, refs/worktree, refs/bisect or ORIG_HEAD hold. Each is isolated by removing the others.
  const lone = (wt, how) => {
    fs.writeFileSync(path.join(wt, `lone-${how}.txt`), how); gitFixture(wt, ["add", "-A"]); gitFixture(wt, ["commit", "-q", "-m", `lone ${how}`]);
    const oid = gitFixture(wt, ["rev-parse", "HEAD"]);
    if (how === "worktree-ref") gitFixture(wt, ["update-ref", "refs/worktree/keep", oid]);
    if (how === "bisect-ref") gitFixture(wt, ["update-ref", "refs/bisect/bad", oid]);
    if (how === "rewritten-ref") gitFixture(wt, ["update-ref", "refs/rewritten/onto", oid]);
    const gitDir = gitFixture(wt, ["rev-parse", "--absolute-git-dir"]);
    if (how === "fetch-head") fs.writeFileSync(path.join(gitDir, "FETCH_HEAD"), `${oid}\t\tbranch 'topic' of origin\n`);
    // Any top-level pseudo ref counts, not only the ones git writes itself.
    if (how === "custom-pseudo-ref") fs.writeFileSync(path.join(gitDir, "MY_SAVED_WORK"), `${oid}\n`);
    if (how === "lowercase-file-is-not-a-pseudo-ref") fs.writeFileSync(path.join(gitDir, "my_saved_work"), `${oid}\n`);
    gitFixture(wt, ["reset", "-q", "--hard", "HEAD~1"]);
    if (how !== "reflog") dropReflog(wt);
    if (how !== "orig-head") gitFixture(wt, ["update-ref", "-d", "ORIG_HEAD"]);
    if (how === "reflog") assert.ok(gitFixture(wt, ["reflog", "show", "--format=%H", "HEAD"]).includes(oid));
    return oid;
  };
  const wt = f.worktreePath;
  gitFixture(wt, ["update-index", "--no-assume-unchanged", "README.md"]); gitFixture(wt, ["update-index", "--no-skip-worktree", "skipped.txt"]);
  gitFixture(wt, ["reset", "-q", "--hard", f.head]);
  // Detached, so no branch reflog stands in for the HEAD reflog: each source below is the only holder in its case.
  gitFixture(wt, ["checkout", "-q", "--detach"]);
  for (const how of ["reflog", "orig-head", "worktree-ref", "bisect-ref", "rewritten-ref", "fetch-head", "custom-pseudo-ref", "lowercase-file-is-not-a-pseudo-ref"]) {
    let oid = null;
    const facts = ownState(f, () => { oid = lone(wt, how); });
    if (how !== "lowercase-file-is-not-a-pseudo-ref") assert.ok(facts.worktree.own_state.reflog_only_commit_ids.includes(oid), `${how}: the commit is named by id`);
    if (how === "lowercase-file-is-not-a-pseudo-ref") {
      assert.deepEqual([facts.worktree.own_state.uncontained_count, facts.worktree.own_state.reflog_only_commits], [0, 0], "only names of upper-case letters, digits and underscores are scanned");
      fs.rmSync(path.join(gitFixture(wt, ["rev-parse", "--absolute-git-dir"]), "my_saved_work"));
      continue;
    }
    // The commit is also counted for the report of what a removal would give up.
    assert.ok(facts.worktree.own_state.reflog_only_commits >= 1, `${how}: ${JSON.stringify(facts.worktree.own_state)}`);
    if (how === "orig-head") assert.ok(fs.existsSync(path.join(gitFixture(wt, ["rev-parse", "--absolute-git-dir"]), "ORIG_HEAD")));
    assert.equal(facts.worktree.own_state.uncontained_count >= 1, true, `${how}: ${JSON.stringify(facts.worktree.own_state)}`);
    assert.deepEqual(facts.probe_errors.filter((error) => error.probe === "worktree-own-state"), [], how);
    // reset the checkout to a state with nothing of the kind, for the next case
    for (const ref of ["refs/worktree/keep", "refs/bisect/bad", "refs/rewritten/onto"]) gitFixture(wt, ["update-ref", "-d", ref]);
    for (const name of ["FETCH_HEAD", "MY_SAVED_WORK"]) fs.rmSync(path.join(gitFixture(wt, ["rev-parse", "--absolute-git-dir"]), name), { force: true });
    dropReflog(wt); gitFixture(wt, ["update-ref", "-d", "ORIG_HEAD"]);
    gitFixture(f.backendRoot, ["reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"]);
  }
});

test("COORD-1079 an operation in progress is reported, and commits only the reflog holds are counted for the report", (t) => {
  const f = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const bisecting = ownState(f, (wt) => gitFixture(wt, ["bisect", "start"]));
  assert.deepEqual(bisecting.worktree.own_state.in_progress, ["BISECT_LOG", "BISECT_START"]);
  assert.ok(bisecting.worktree.own_state.in_progress.length > 0, JSON.stringify(bisecting.worktree.own_state));
  gitFixture(f.worktreePath, ["bisect", "reset"]);
  // A remote branch this repository has not fetched does not stop the count.
  const holder = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "own-state-"));
  t.after(() => fs.rmSync(holder, { recursive: true, force: true }));
  const other = path.join(holder, "other");
  gitFixture(holder, ["clone", "-q", gitFixture(f.backendRoot, ["remote", "get-url", "origin"]), other]);
  gitFixture(other, ["commit", "--allow-empty", "-m", "unfetched"]);
  gitFixture(other, ["push", "-q", "origin", "HEAD:refs/heads/unfetched"]);
  const unknown = ownState(f, (wt) => { gitFixture(wt, ["commit", "--allow-empty", "-m", "local only"]); gitFixture(wt, ["reset", "-q", "--hard", "HEAD~1"]); });
  assert.deepEqual(unknown.probe_errors.filter((error) => error.probe === "worktree-own-state"), []);
  assert.equal(unknown.worktree.own_state.reflog_only_commits, 1, "the commit made and then reset away is held only by the reflog");
  assert.ok(unknown.worktree.own_state.uncontained_count >= 1);
});

test("COORD-1079 every checkout's ignored files are listed, so a ticket worktree is judged like a helper", (t) => {
  const f = createWorkspaceReleaseFixture(t, { prState: "MERGED", ignored: { "local-notes.log": "x", "node_modules/pkg/i.js": "y" } });
  assert.deepEqual([...ownState(f, () => {}).ignored_entries].sort(), ["local-notes.log", "node_modules/"]);
});

test("COORD-1079 the PR head counts as preserved only when the PR is merged and the remote returns exactly that sha for refs/pull/<n>/head", (t) => {
  const f = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const origin = gitFixture(f.backendRoot, ["remote", "get-url", "origin"]);
  const wt = f.worktreePath;
  // Remote branches no longer contain the work: the branch is deleted and dev holds an unrelated squash commit.
  const squash = gitFixture(f.backendRoot, ["commit-tree", `${f.head}^{tree}`, "-p", `${f.head}~1`, "-m", "squash"]);
  gitFixture(f.backendRoot, ["push", "-q", "--force", "origin", `${squash}:refs/heads/dev`]);
  gitFixture(origin, ["update-ref", "-d", `refs/heads/${f.branch}`]);
  const count = (pr, extra = {}) => {
    const probes = createWorkspaceReleaseProbes({ listAllWorktrees: () => [], readLease: () => null, newestTrackedFileMtime: () => 0, probeProcesses: quiet,
      listPullRequests: () => [{ ...f.pr, ...pr }], ...extra });
    const facts = probes.inspectCandidate({ ticketId: f.ticketId, repoCode: "B", worktreePath: wt, repoRoot: f.backendRoot, branch: f.branch });
    return facts.worktree.own_state?.uncontained_count;
  };
  assert.ok(count({}) > 0, "no refs/pull ref: not proven");
  gitFixture(origin, ["update-ref", "refs/pull/1/head", f.head]);
  assert.equal(count({}), 0, "merged, and the remote returns exactly the PR head");
  assert.ok(count({ state: "OPEN", mergedAt: null }) > 0, "an open PR proves nothing");
  assert.ok(count({ headRefOid: squash }) > 0, "the remote returns a different sha than the PR head");
  assert.ok(count({ url: "https://github.com/fixture/product/pull/2" }) > 0, "another pull number has no such ref");
  assert.ok(count({ url: "https://github.com/fixture/product/issues/1" }) > 0, "no pull number in the url");
  // A branch or tag whose name ends in the same path is listed too, but is not the PR head ref.
  gitFixture(origin, ["update-ref", "refs/tags/refs/pull/1/head", squash]);
  assert.equal(count({}), 0, "the exact ref still answers");
  gitFixture(origin, ["update-ref", "refs/pull/1/head", squash]);
  assert.ok(count({}) > 0, "refs/pull/1/head moved off the PR head, whatever a lookalike ref says");
  gitFixture(origin, ["update-ref", "-d", "refs/pull/1/head"]);
  gitFixture(origin, ["update-ref", "refs/tags/refs/pull/1/head", f.head]);
  assert.ok(count({}) > 0, "a lookalike ref naming the PR head is not the PR head ref");
});

test("COORD-1079 every operation marker in the git directory is reported as an operation in progress", (t) => {
  const f = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const markers = [["rebase-merge", "dir"], ["rebase-apply", "dir"], ["sequencer", "dir"], ["MERGE_HEAD", "file"], ["CHERRY_PICK_HEAD", "file"],
    ["REVERT_HEAD", "file"], ["REBASE_HEAD", "file"], ["BISECT_LOG", "file"], ["BISECT_START", "file"]];
  for (const [name, kind] of markers) {
    let gitDir;
    const facts = ownState(f, (wt) => {
      gitDir = gitFixture(wt, ["rev-parse", "--absolute-git-dir"]);
      if (kind === "dir") fs.mkdirSync(path.join(gitDir, name)); else fs.writeFileSync(path.join(gitDir, name), "x\n");
    });
    assert.deepEqual(facts.worktree.own_state.in_progress, [name], name);
    fs.rmSync(path.join(gitDir, name), { recursive: true, force: true });
  }
  assert.deepEqual(ownState(f, () => {}).worktree.own_state.in_progress, []);
});

test("COORD-1079 a proven PR head this repository does not have is ignored, not an error", (t) => {
  const f = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const origin = gitFixture(f.backendRoot, ["remote", "get-url", "origin"]);
  const holder = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "unknown-pr-head-"));
  t.after(() => fs.rmSync(holder, { recursive: true, force: true }));
  const other = path.join(holder, "other");
  gitFixture(holder, ["clone", "-q", origin, other]);
  gitFixture(other, ["commit", "--allow-empty", "-m", "a PR head only the host has"]);
  const elsewhere = gitFixture(other, ["rev-parse", "HEAD"]);
  gitFixture(other, ["push", "-q", "origin", "HEAD:refs/pull/1/head"]);
  gitFixture(f.backendRoot, ["cat-file", "-e", `${f.head}^{commit}`]);
  assert.notEqual(require("./test-git-fixture.js").gitFixtureSpawn(f.backendRoot, ["cat-file", "-e", `${elsewhere}^{commit}`]).status, 0, "not fetched here");
  const probes = createWorkspaceReleaseProbes({ listAllWorktrees: () => [], readLease: () => null, newestTrackedFileMtime: () => 0, probeProcesses: quiet,
    listPullRequests: () => [{ ...f.pr, headRefOid: elsewhere }] });
  const facts = probes.inspectCandidate({ ticketId: f.ticketId, repoCode: "B", worktreePath: f.worktreePath, repoRoot: f.backendRoot, branch: f.branch });
  assert.deepEqual(facts.probe_errors.filter((error) => error.probe === "worktree-own-state" || error.probe === "remote-heads"), []);
  assert.notEqual(facts.worktree.own_state, null);
});

test("COORD-1079 a remote that does not answer is bounded: the probe returns within the timeout and nothing is guessed", (t) => {
  const f = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  // A remote whose upload-pack never answers. Without the bound this test would wait for it.
  gitFixture(f.backendRoot, ["config", "remote.origin.uploadpack", "sleep 20 #"]);
  const unbounded = Date.now();
  assert.equal(require("./test-git-fixture.js").gitFixtureSpawn(f.backendRoot, ["ls-remote", "--heads", "origin"], { timeout: 700 }).status === 0, false, "the fixture really hangs");
  assert.ok(Date.now() - unbounded < 5000);
  const probes = createWorkspaceReleaseProbes({ listAllWorktrees: () => [], readLease: () => null, newestTrackedFileMtime: () => 0, probeProcesses: quiet,
    listPullRequests: () => [f.pr], remoteTimeoutMs: 400 });
  const started = Date.now();
  const facts = probes.inspectCandidate({ ticketId: f.ticketId, repoCode: "B", worktreePath: f.worktreePath, repoRoot: f.backendRoot, branch: f.branch, integrationRef: "dev" });
  assert.ok(Date.now() - started < 10000, `took ${Date.now() - started} ms`);
  for (const probe of ["remote-heads", "remote-branch"]) assert.ok(facts.probe_errors.some((error) => error.probe === probe), `${probe}: ${JSON.stringify(facts.probe_errors)}`);
  assert.equal(facts.worktree.unpushed_commits, null);
  assert.equal(facts.worktree.own_state, null);
  assert.equal(facts.remote_branch.fresh, null);
});

test("COORD-1080: checkoutIdentity refuses an unanswered or failed Git query instead of inventing an identity", () => {
  const { checkoutIdentity } = require("./workspace-release-probes.js");
  assert.throws(() => checkoutIdentity("/w/pr-1", { gitTry: () => undefined }), /could not read the checkout's git directory/);
  assert.throws(() => checkoutIdentity("/w/pr-1", { gitTry: () => ({ status: 128, stdout: "/x" }) }), /git directory/);
  const seen = [];
  const identity = checkoutIdentity("/w/pr-1", {
    gitTry: (cwd, args) => { seen.push([cwd, args]); return { status: 0, stdout: " /w/.git/worktrees/pr-1 \n" }; },
    fileSystem: { statSync: (dir) => { seen.push(dir); return { ino: 7, birthtimeMs: 1790000000000.9 }; } },
  });
  assert.deepEqual(identity, { git_dir: "/w/.git/worktrees/pr-1", ino: "7", birthtime_ms: 1790000000000 });
  assert.deepEqual(seen, [["/w/pr-1", ["rev-parse", "--absolute-git-dir"]], "/w/.git/worktrees/pr-1"]);
});

test("COORD-1078: an outcome ticket without a configured archive scanner keeps unknown archive facts and a probe error", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const outcome = { kind: "analysis", status: "review", issue: null, evidence: null };
  const unconfigured = inspectFor(fixture, { candidate: { outcome } });
  assert.equal(unconfigured.outcome.archive_scan, null);
  assert.equal(unconfigured.outcome.evidence_folder_committable, undefined);
  assert.ok(unconfigured.probe_errors.some((e) => e.probe === "archive-scan" && /workspace archive scanner is not configured/.test(e.error)));
  // Secrets found but no tracking probe wired: committability stays unknown (null), never assumed safe.
  const secrets = inspectFor(fixture, { candidate: { outcome }, scanArchive: () => ({ secrets: [".env"] }) });
  assert.deepEqual(secrets.outcome.archive_scan, { secrets: [".env"] });
  assert.equal(secrets.outcome.evidence_folder_committable, null);
  assert.equal(secrets.probe_errors.some((e) => e.probe === "evidence-folder-tracking"), false);
  const tracked = inspectFor(fixture, { candidate: { outcome }, scanArchive: () => ({ secrets: [".env"] }), evidenceFolderCommittable: () => true });
  assert.equal(tracked.outcome.evidence_folder_committable, true);
});

test("COORD-1080: a review checkout's registered PR is read back by URL or reported unknown with the reason", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED", reviewCheckout: true });
  const url = "https://github.com/o/r/pull/1";
  const reviewFacts = (overrides = {}) => {
    const deps = {
      listPullRequests: () => [fixture.pr], listAllWorktrees: () => [{ path: fixture.review.path }], readLease: () => null,
      newestTrackedFileMtime: () => 0, listGateProcesses: () => [], now: () => 4242, ...overrides,
    };
    for (const [key, value] of Object.entries(overrides)) if (value === undefined) delete deps[key];
    return createWorkspaceReleaseProbes(deps).inspectReviewCheckout({
      ticketId: "REVIEW-B-pr-1", repoCode: "B", worktreePath: fixture.review.path, branch: fixture.review.branch,
      repoRoot: fixture.backendRoot, integrationRef: "dev", classification: null,
      reviewCheckout: { pr_url: url, head: fixture.head },
    });
  };
  const errorOf = (facts) => facts.probe_errors.find((e) => e.probe === "review-pull-request")?.error;

  const noReader = reviewFacts({ readPullRequest: undefined });
  assert.equal(noReader.review.registered_pr, null);
  assert.match(errorOf(noReader), /registered pull request reader is not configured/);
  assert.equal(noReader.review.relations.pr_contains_registered, null);
  assert.equal(noReader.review.relations.head_on_pr, null);

  for (const raw of [null, { url: "https://github.com/o/r/pull/2", state: "OPEN" }]) {
    const unread = reviewFacts({ readPullRequest: () => raw });
    assert.equal(unread.review.registered_pr, null);
    assert.match(errorOf(unread), /could not be read back by URL/);
  }

  const asked = [];
  const merged = reviewFacts({ readPullRequest: (u) => { asked.push(u); return { url, state: "CLOSED", mergedAt: "2026-12-01T00:00:00Z", mergeCommit: { oid: "m".repeat(40) }, headRefOid: fixture.head }; } });
  assert.deepEqual(asked, [url]);
  assert.deepEqual(merged.review.registered_pr, { url, state: "merged", mergedAt: "2026-12-01T00:00:00Z", mergeCommit: "m".repeat(40), head_oid: fixture.head });
  assert.equal(merged.review.now_ms, 4242);
  assert.equal(merged.review.relations.checkout_contains_registered, true);
  assert.equal(merged.review.relations.pr_contains_registered, true);
  assert.equal(merged.review.relations.head_on_pr, true);
  assert.deepEqual(merged.review.identity && Object.keys(merged.review.identity).sort(), ["birthtime_ms", "git_dir", "ino"]);

  const bare = reviewFacts({ readPullRequest: () => ({ url, state: "OPEN", mergeCommit: "plain-sha" }) });
  assert.deepEqual(bare.review.registered_pr, { url, state: "open", mergedAt: null, mergeCommit: "plain-sha", head_oid: null });
  const stateless = reviewFacts({ readPullRequest: () => ({ url }) });
  assert.deepEqual(stateless.review.registered_pr, { url, state: null, mergedAt: null, mergeCommit: null, head_oid: null });
});

test("COORD-1080: a review checkout without a registration or a git directory answer is unknown, never inferred", (t) => {
  const { checkoutIdentity } = require("./workspace-release-probes.js");
  const asked = [];
  assert.throws(() => checkoutIdentity("/w/pr-1", {
    gitTry: () => ({ status: 0 }),
    fileSystem: { statSync: (dir) => { asked.push(dir); throw new Error("ENOENT: no such file"); } },
  }), /ENOENT/);
  assert.deepEqual(asked, [""], "an empty answer is never turned into a path");

  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED", reviewCheckout: true });
  const read = [];
  const facts = createWorkspaceReleaseProbes({
    listPullRequests: () => [fixture.pr], listAllWorktrees: () => [{ path: fixture.review.path }], readLease: () => null,
    newestTrackedFileMtime: () => 0, listGateProcesses: () => [],
    readPullRequest: (url) => { read.push(url); return null; },
  }).inspectReviewCheckout({
    ticketId: "REVIEW-B-pr-1", repoCode: "B", worktreePath: fixture.review.path, branch: fixture.review.branch,
    repoRoot: fixture.backendRoot, integrationRef: "dev", classification: null,
  });
  assert.deepEqual(read, [undefined]);
  assert.equal(facts.review.registered_pr, null);
  assert.equal(facts.review.relations.checkout_contains_registered, null, "no registered head means no containment claim");
});

test("COORD-1079 the removal-time proof is the decision's proof recomputed: patches, a proven PR head, and under strict the checkout's own git state", (t) => {
  const f = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const origin = gitFixture(f.backendRoot, ["remote", "get-url", "origin"]);
  const wt = f.worktreePath;
  const probes = (extra = {}) => createWorkspaceReleaseProbes({ listAllWorktrees: () => [], readLease: () => null, newestTrackedFileMtime: () => 0, probeProcesses: quiet, ...extra });
  const candidate = { ticketId: f.ticketId, repoCode: "B", worktreePath: wt, repoRoot: f.backendRoot, branch: f.branch, integrationRef: "dev" };
  const prShape = { state: "merged", url: "https://github.com/fixture/product/pull/1", headRefOid: null };
  const verify = (facts, extra) => probes(extra).reverifyUnpushed(candidate, facts);
  assert.deepEqual(verify({ keep_policy: "reclaim", pr: prShape }), [], "pushed and clean: nothing unproven");
  // A second commit, squash-merged: its changes are on no remote branch by id or by patch.
  const base = gitFixture(wt, ["rev-parse", "HEAD~1"]);
  fs.writeFileSync(path.join(wt, "second.txt"), "2\n"); gitFixture(wt, ["add", "-A"]); gitFixture(wt, ["commit", "-q", "-m", "second"]);
  const head = gitFixture(wt, ["rev-parse", "HEAD"]);
  const squash = gitFixture(f.backendRoot, ["commit-tree", `${head}^{tree}`, "-p", base, "-m", "squash"]);
  gitFixture(f.backendRoot, ["push", "-q", "--force", "origin", `${squash}:refs/heads/dev`]);
  gitFixture(origin, ["update-ref", "-d", `refs/heads/${f.branch}`]);
  gitFixture(f.backendRoot, ["update-ref", "-d", `refs/remotes/origin/${f.branch}`]);
  const facts = { keep_policy: "reclaim", pr: { ...prShape, headRefOid: head } };
  assert.ok(verify(facts).length >= 1, "no proof on the remote yet: the removal refuses");
  gitFixture(f.backendRoot, ["push", "-q", "--force", "origin", `${head}:refs/pull/1/head`]);
  assert.deepEqual(verify(facts), [], "the remote proves the PR head now");
  assert.ok(verify({ ...facts, pr: { ...facts.pr, state: "open" } }).length >= 1, "an open PR proves nothing");
  gitFixture(f.backendRoot, ["push", "-q", "--force", "origin", `${squash}:refs/pull/1/head`]);
  assert.ok(verify(facts).length >= 1, "the ref moved since the decision: the removal refuses");
  gitFixture(f.backendRoot, ["push", "-q", "--force", "origin", `${head}:refs/pull/1/head`]);
  // A commit made after the decision is caught.
  fs.writeFileSync(path.join(wt, "late.txt"), "late\n"); gitFixture(wt, ["add", "-A"]); gitFixture(wt, ["commit", "-q", "-m", "late"]);
  assert.ok(verify(facts).length >= 1);
  gitFixture(wt, ["reset", "-q", "--hard", head]);
  // Strict repeats the by-id rule on the checkout's own git state; reclaim does not.
  assert.deepEqual(verify(facts), [], "reclaim: the late commit is only in the reflog");
  const strict = verify({ ...facts, keep_policy: "strict" });
  assert.equal(strict.length, 1);
  assert.match(strict[0], /held only by the checkout's own git state/);
  // A remote that cannot be asked is an error, never "proven".
  gitFixture(f.backendRoot, ["remote", "set-url", "origin", path.join(path.dirname(origin), "no-such-remote")]);
  assert.throws(() => verify(facts));
});

test("COORD-1079 the remote timeout defaults to 30 seconds and is the one given when there is one", () => {
  const seen = [];
  const spy = (root, args, options = {}) => { if (args[0] === "ls-remote") seen.push(options.timeout); return { status: 0, stdout: "", stderr: "" }; };
  const run = (extra) => {
    seen.length = 0;
    try {
      createWorkspaceReleaseProbes({ gitTry: spy, listAllWorktrees: () => [], readLease: () => null, newestTrackedFileMtime: () => 0, probeProcesses: quiet,
        listPullRequests: () => [], ...extra }).reverifyUnpushed({ repoRoot: "/r", worktreePath: "/r/w", branch: "b", integrationRef: "dev" }, { keep_policy: "reclaim", pr: {} });
    } catch { /* the fake repository has no commits to compare; only the remote calls matter here */ }
    return [...seen];
  };
  assert.deepEqual(run({}), [30000]);
  assert.deepEqual(run({ remoteTimeoutMs: 1234 }), [1234]);
  assert.deepEqual(run({ remoteTimeoutMs: "soon" }), [30000], "a value that is not a number falls back to the default");
});

test("COORD-1079 at most 40 remote branches are compared by patch, the integration branch and the checkout's own first", (t) => {
  const f = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const wt = f.worktreePath;
  const probes = createWorkspaceReleaseProbes({ listAllWorktrees: () => [], readLease: () => null, newestTrackedFileMtime: () => 0, probeProcesses: quiet });
  const candidate = { ticketId: f.ticketId, repoCode: "B", worktreePath: wt, repoRoot: f.backendRoot, branch: f.branch, integrationRef: "dev" };
  // The branch's work lands on a remote branch by cherry-pick (another id, the same patch).
  fs.writeFileSync(path.join(wt, "patch.txt"), "p\n"); gitFixture(wt, ["add", "-A"]); gitFixture(wt, ["commit", "-q", "-m", "patch"]);
  const patch = gitFixture(wt, ["rev-parse", "HEAD"]);
  const side = path.join(path.dirname(wt), "cherry-side");
  gitFixture(f.backendRoot, ["worktree", "add", "--detach", side, `${patch}~1`]);
  fs.writeFileSync(path.join(side, "moved.txt"), "m\n"); gitFixture(side, ["add", "-A"]); gitFixture(side, ["commit", "-q", "-m", "moved"]);
  gitFixture(side, ["cherry-pick", patch]);
  const landed = gitFixture(side, ["rev-parse", "HEAD"]);
  // Remote branches 00..44 (alphabetical order is the listing order), then the one that holds the patch.
  const spec = [...Array.from({ length: 45 }, (_, index) => `${gitFixture(f.backendRoot, ["rev-parse", "dev"])}:refs/heads/filler-${String(index).padStart(2, "0")}`)];
  gitFixture(f.backendRoot, ["push", "-q", "origin", ...spec]);
  const holds = (name) => gitFixture(side, ["push", "-q", "--force", "origin", `HEAD:refs/heads/${name}`]);
  gitFixture(f.backendRoot, ["push", "-q", "--force", "origin", `${gitFixture(f.backendRoot, ["rev-parse", "dev"])}:refs/heads/dev`]);
  gitFixture(gitFixture(f.backendRoot, ["remote", "get-url", "origin"]), ["update-ref", "-d", `refs/heads/${f.branch}`]);
  gitFixture(f.backendRoot, ["update-ref", "-d", `refs/remotes/origin/${f.branch}`]);
  // Last in the listing: 46th by name, after 45 fillers and dev; only the first 40 (dev, then the rest in order) are compared.
  holds("zzz-holds-the-patch");
  assert.deepEqual(probes.reverifyUnpushed(candidate, { keep_policy: "reclaim", pr: {} }), [patch], "the branch holding the patch is past the 40th: unproven, kept");
  // Early in the listing: inside the 40.
  gitFixture(gitFixture(f.backendRoot, ["remote", "get-url", "origin"]), ["update-ref", "-d", "refs/heads/zzz-holds-the-patch"]);
  holds("aaa-holds-the-patch");
  assert.deepEqual(probes.reverifyUnpushed(candidate, { keep_policy: "reclaim", pr: {} }), [], "within the first 40 branches the patch is found");
  assert.ok(landed);
});

test("COORD-1117: an unreadable process table without a stated reason is reported as checked-false with a null error", (t) => {
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  assert.deepEqual(inspectFor(fixture, { probeProcesses: () => ({ ok: false, inside: [], unknown: [] }) }).process_cwd,
    { checked: false, inside: [], unreadable: 0, error: null });
});

test("COORD-1117: a checkout with no reflog and no other own-state tips holds nothing, and a pseudo ref that vanishes mid-scan is skipped", (t) => {
  const f = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const gitDirOf = (wt) => gitFixture(wt, ["rev-parse", "--absolute-git-dir"]);
  const bare = ownState(f, (wt) => {
    // On a branch HEAD is a symbolic ref, so no pseudo ref names a commit; the HEAD and branch reflogs are the only other source.
    fs.rmSync(path.join(gitDirOf(wt), "logs", "HEAD"), { force: true });
    fs.rmSync(path.join(gitFixture(wt, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), "logs", "refs", "heads", ...f.branch.split("/")), { force: true });
    fs.rmSync(path.join(gitDirOf(wt), "ORIG_HEAD"), { force: true });
  });
  assert.deepEqual(bare.worktree.own_state, { in_progress: [], uncontained_count: 0, reflog_only_commits: 0, reflog_only_commit_ids: [] },
    "with no tip to count, nothing is counted and nothing is given up");
  assert.deepEqual(bare.probe_errors.filter((entry) => entry.probe === "worktree-own-state"), []);

  // A file git wrote and removed between the directory listing and the read is not an error; any other failure is one.
  const vanishing = (code) => ({ fs: { ...fs, readFileSync: (file, ...rest) => {
    if (path.basename(String(file)) === "MY_VANISHING_REF") throw Object.assign(new Error(`${code}: gone`), { code });
    return fs.readFileSync(file, ...rest);
  } } });
  const withVanishing = (code) => ownState(f, (wt) => fs.writeFileSync(path.join(gitDirOf(wt), "MY_VANISHING_REF"), `${f.head}\n`), vanishing(code));
  const gone = withVanishing("ENOENT");
  assert.deepEqual(gone.probe_errors.filter((entry) => entry.probe === "worktree-own-state"), []);
  assert.deepEqual(gone.worktree.own_state.in_progress, []);
  const denied = withVanishing("EACCES");
  assert.deepEqual(denied.probe_errors.filter((entry) => entry.probe === "worktree-own-state").map((entry) => entry.error), ["EACCES: gone"]);
  assert.equal(denied.worktree.own_state, null, "an own state that could not be read is unknown, never zero");
});

test("COORD-1117: a count of commits the checkout alone holds that git does not answer with a number is a probe error, not zero", (t) => {
  const f = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const miscount = (root, args, options) => (args[0] === "rev-list" && args.includes("--count")
    ? { status: 0, stdout: "many\n", stderr: "" } : gitTry(root, args, options));
  const facts = ownState(f, (wt) => {
    gitFixture(wt, ["commit", "--allow-empty", "-m", "held only by the reflog"]);
    gitFixture(wt, ["reset", "-q", "--hard", "HEAD~1"]);
  }, { gitTry: miscount });
  assert.deepEqual(facts.probe_errors.filter((entry) => entry.probe === "worktree-own-state").map((entry) => entry.error),
    ["could not count the commits only this checkout holds"]);
  assert.equal(facts.worktree.own_state, null);
});
