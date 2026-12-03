"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createWorkspaceReleaseCommand, createWorkspaceReleaseRuntime, createWorkspaceReleaseMcpTools, isWorkspaceLeaseLive } = require("./workspace-release-command.js");
const authority = require("./integration-authority.js");
const mcp = require("./governance-mcp.js");

function fixture() {
  const calls = { inspect: [], decide: [], execute: [], output: [] };
  const candidates = [
    { ticketId: "COORD-1", repoCode: "X", worktreePath: "/repo/.worktrees/COORD-1", branch: "task/COORD-1" },
    { ticketId: "COORD-2", repoCode: "X", worktreePath: "/repo/.worktrees/COORD-2", branch: "task/COORD-2" },
  ];
  const command = createWorkspaceReleaseCommand({
    listCandidates: (options) => { calls.options = options; return candidates; },
    inspectCandidate: (candidate) => { calls.inspect.push(candidate.ticketId); return { ticket_id: candidate.ticketId }; },
    decideWorkspaceRelease: ({ candidate, facts }) => {
      calls.decide.push([candidate.ticketId, facts.ticket_id]);
      return candidate.ticketId === "COORD-1"
        ? { eligible: true, action: "release", reason: "proved", event: { reason: "merged_outside_coord" } }
        : { eligible: false, action: "keep", reason: "dirty" };
    },
    executeWorkspaceRelease: (input) => { calls.execute.push(input); return { action: "released" }; },
    mutationServices: { marker: true },
  });
  const originalLog = console.log;
  console.log = (line) => calls.output.push(line);
  return { command, calls, restore: () => { console.log = originalLog; } };
}

test("workspaces status is a shared read-only eligibility report", () => {
  const f = fixture();
  try {
    const result = f.command.run(["status", "--repo", "X"], (args) => ({ repo: args[1] }));
    assert.equal(result.read_only, true);
    assert.deepEqual(result.decisions.map(({ action }) => action), ["release", "keep"]);
    assert.deepEqual(f.calls.execute, []);
    assert.deepEqual(f.calls.options, { repo: "X" });
  } finally { f.restore(); }
});

test("workspaces release dry-run uses the same decisions and never executes", () => {
  const f = fixture();
  try {
    const result = f.command.run(["release", "--dry-run"], () => ({ dryRun: true }));
    assert.equal(result.read_only, true);
    assert.equal(result.dry_run, true);
    assert.deepEqual(result.decisions.map(({ action }) => action), ["release", "keep"]);
    assert.deepEqual(f.calls.execute, []);
  } finally { f.restore(); }
});

test("workspaces release executes only core-approved candidates", () => {
  const f = fixture();
  try {
    const result = f.command.run(["release"], () => ({}));
    assert.equal(result.read_only, false);
    assert.deepEqual(f.calls.execute.map(({ candidate, marker }) => [candidate.ticketId, marker]), [["COORD-1", true]]);
    assert.deepEqual(result.results.map(({ action }) => action), ["released", "keep"]);
  } finally { f.restore(); }
});

test("workspaces refuses unrelated options before discovery or release", () => {
  const f = fixture();
  try {
    assert.throws(() => f.command.run(["release", "--owner", "codexa"], () => ({ owner: "codexa" })), /does not accept --owner/);
    assert.deepEqual(f.calls.inspect, []);
    assert.deepEqual(f.calls.execute, []);
  } finally { f.restore(); }
});

test("workspace route and MCP preview use read authority while real CLI release is a write", () => {
  assert.equal(authority.classifyCommand("workspaces", ["status"]), "read");
  assert.equal(authority.classifyCommand("workspaces", ["release", "--dry-run"]), "read");
  assert.equal(authority.classifyCommand("workspaces", ["release"]), "write");
  assert.equal(mcp.isMutatingCall("gov_workspaces_release", { dry_run: true }), false);
  assert.equal(mcp.isMutatingCall("gov_workspaces_release", { dry_run: false }), true);
});

test("MCP workspace adapters forward status and preview to the same CLI command", () => {
  const calls = [];
  const tools = createWorkspaceReleaseMcpTools((args) => { calls.push(args); return { ok: true }; });
  tools.gov_workspaces_status.handler({ repo: "B", ticket: "MSRV-976" });
  tools.gov_workspaces_release.handler({ repo: "B", ticket: "MSRV-976", dry_run: true });
  assert.deepEqual(calls, [
    ["workspaces", "status", "--repo", "B", "--ticket", "MSRV-976"],
    ["workspaces", "release", "--dry-run", "--repo", "B", "--ticket", "MSRV-976"],
  ]);
});

test("workspace command adapter covers invalid dependencies, routes, candidates, and status flags", () => {
  const valid = {
    listCandidates: () => [],
    inspectCandidate: () => ({}),
    decideWorkspaceRelease: () => ({ action: "keep", eligible: false, reason: "fixture" }),
    executeWorkspaceRelease: () => ({}),
  };
  for (const name of Object.keys(valid)) {
    assert.throws(() => createWorkspaceReleaseCommand({ ...valid, [name]: undefined }),
      new RegExp(`workspace-release command requires ${name}`));
  }

  const invalidCandidates = createWorkspaceReleaseCommand({ ...valid, listCandidates: () => null });
  assert.throws(() => invalidCandidates.status(), /candidate discovery returned an invalid result/);

  const f = fixture();
  try {
    assert.throws(() => f.command.run(), /requires "status", "release" or "upgrade"/);
    assert.throws(() => f.command.run(["status", "--dry-run"], (args) => ({ dryRun: true })), /status does not accept --dry-run/);
    assert.deepEqual(f.command.run(["status"]).decisions.map(({ action }) => action), ["release", "keep"]);
    assert.deepEqual(f.calls.inspect, ["COORD-1", "COORD-2"]);
    assert.deepEqual(f.calls.execute, []);
  } finally { f.restore(); }
});

test("COORD-1081: workspaces upgrade takes exactly --ticket, and status and dry run list interrupted upgrades", () => {
  const valid = {
    listCandidates: () => [], inspectCandidate: () => ({}), executeWorkspaceRelease: () => ({}),
    decideWorkspaceRelease: () => ({ action: "keep", eligible: false, reason: "fixture" }),
  };
  const upgrades = [];
  const interrupted = [{ ticket_id: "COORD-9", worktree: "/repo/9", unreadable: false, marker: "/repo/.git/m.json", next: "x" }];
  const command = createWorkspaceReleaseCommand({
    ...valid, upgradeWorkspace: (options) => { upgrades.push(options); return { upgraded: true }; },
    listInterruptedUpgrades: () => interrupted,
  });
  const quiet = console.log;
  console.log = () => {};
  try {
    for (const extra of ["repo", "dryRun", "owner"]) {
      assert.throws(() => command.run(["upgrade", "--ticket", "COORD-9"], () => ({ ticket: "COORD-9", [extra]: "B" })),
        new RegExp(`workspaces upgrade does not accept --${extra === "dryRun" ? "dry-run" : extra}`), extra);
    }
    assert.deepEqual(upgrades, [], "a refused flag never reaches the upgrade");
    command.run(["upgrade"], () => ({ ticket: "COORD-9" }));
    assert.deepEqual(upgrades, [{ ticket: "COORD-9" }]);
    assert.deepEqual(command.status().interrupted_workspace_upgrades, interrupted);
    assert.deepEqual(command.release({ dryRun: true }).interrupted_workspace_upgrades, interrupted);
    assert.equal(createWorkspaceReleaseCommand(valid).status().interrupted_workspace_upgrades, undefined);
  } finally { console.log = quiet; }
  assert.throws(() => createWorkspaceReleaseCommand(valid).run(["upgrade"], () => ({ ticket: "X" })), /unavailable in this runtime/);
});

test("workspace command keeps probe failures visible and completes pending release intents", () => {
  const candidates = [
    { ticketId: "COORD-3", repoCode: "X", worktreePath: "/repo/3", pendingIntent: true },
    { ticketId: "COORD-4", repoCode: "X", worktreePath: "/repo/4" },
  ];
  const executed = [];
  const originalLog = console.log;
  console.log = () => {};
  try {
    const command = createWorkspaceReleaseCommand({
      listCandidates: () => candidates,
      inspectCandidate: (candidate) => { throw candidate.ticketId === "COORD-3" ? "unreadable lease" : new Error("probe failed"); },
      decideWorkspaceRelease: ({ candidate, facts }) => {
        assert.match(facts.probe_errors[0], /inspection failed/);
        return candidate.ticketId === "COORD-3"
          ? { action: "release", eligible: false, reason: candidate.ticketId }
          : { action: "keep", eligible: false, reason: candidate.ticketId };
      },
      executeWorkspaceRelease: (input) => { executed.push(input); return { action: "reconciled" }; },
    });
    const result = command.release();
    assert.deepEqual(result.results.map(({ action }) => action), ["reconciled", "keep"]);
    assert.equal(executed.length, 1);
    assert.equal(executed[0].candidate.ticketId, "COORD-3");
    assert.match(executed[0].facts.probe_errors[0], /unreadable lease/);
  } finally { console.log = originalLog; }
});

test("MCP workspace adapters validate preview-only release and support omitted filters", () => {
  assert.throws(() => createWorkspaceReleaseMcpTools(null), /requires runGov/);
  const calls = [];
  const tools = createWorkspaceReleaseMcpTools((args) => { calls.push(args); return args; });
  assert.deepEqual(tools.gov_workspaces_status.handler(), ["workspaces", "status"]);
  assert.deepEqual(tools.gov_workspaces_release.handler({ dry_run: false }), {
    error: "MCP release is preview-only under identity v2; pass dry_run=true.",
  });
  assert.deepEqual(tools.gov_workspaces_release.handler({ dry_run: true }), ["workspaces", "release", "--dry-run"]);
  assert.deepEqual(calls, [["workspaces", "status"], ["workspaces", "release", "--dry-run"]]);
});

test("workspace ticket leases use the governed stale threshold and read-only session activity", () => {
  const now = Date.parse("2026-11-28T12:00:00.000Z");
  const stale = { heartbeat_utc: "2026-11-26T12:00:00.000Z", owner: "codexa1", session_id: "session-1" };
  const calls = [];
  const options = {
    now,
    isStaleTicketLock: (_lock, instant) => instant - Date.parse(stale.heartbeat_utc) > 60_000,
    findActiveSessionForHandle: (handle, flags) => {
      calls.push([handle, flags]);
      return { session_id: "session-1", last_seen_at: "2026-11-28T11:59:00.000Z" };
    },
  };
  assert.equal(isWorkspaceLeaseLive(stale, options), true);
  assert.deepEqual(calls, [["codexa1", { readOnly: true }]]);
  assert.throws(() => isWorkspaceLeaseLive(stale), /staleness check is required/);
  assert.throws(() => isWorkspaceLeaseLive(null, options), /valid heartbeat/);
  assert.equal(isWorkspaceLeaseLive(stale, { ...options, now: NaN, isStaleTicketLock: () => false }), true);
  assert.equal(isWorkspaceLeaseLive({ ...stale, session_id: null }, options), false);
  assert.throws(() => isWorkspaceLeaseLive(stale, { ...options, findActiveSessionForHandle: null }), /lookup is unavailable/);
  assert.throws(() => isWorkspaceLeaseLive({ ...stale, owner: null }, options), /lookup is unavailable/);
  function legacySession(session) {
    return isWorkspaceLeaseLive(stale, { ...options, findActiveSessionForHandle: () => session });
  }
  assert.equal(legacySession(null), false);
  assert.equal(legacySession({ session_id: "different" }), false);
  assert.throws(() => legacySession({ session_id: "session-1" }), /valid last activity/);
  assert.equal(legacySession({ session_id: "session-1", last_seen_at: stale.heartbeat_utc }), false);
  assert.throws(() => isWorkspaceLeaseLive({ ...stale, heartbeat_utc: "bad" }, options), /valid heartbeat/);
});

function runtimeServices(overrides = {}) {
  const root = "/fixture/repo";
  return {
    fail(message) { throw new Error(message); },
    state: { LOCKS_DIR: null, LEGACY_LOCKS_DIR: null, RUNTIME_DIR: "/fixture/runtime" },
    REPO_ROOTS: { B: root },
    coordRepoRoot: () => null,
    getRepoRoot: () => root,
    coordIntegrationBranch: () => "dev",
    resolveRepoIntegrationBranch: () => "dev",
    gitTry: () => ({ status: 0, stdout: `${root}\n`, stderr: "" }),
    listGitWorktrees: () => [],
    readBoard: () => ({}),
    getRows: () => [],
    readGovernanceEventLog: () => [],
    inferTicketIdFromPath: () => null,
    defaultWorktreePath: () => "",
    ghPrListByBranch: () => [],
    isStaleTicketLock: () => true,
    findActiveSessionForHandle: () => null,
    probeProcesses: () => ({ ok: true, inside: [], unknown: [], excluded: {} }),
    isHelperWorktree: () => false,
    withGovernanceMutation: () => { throw new Error("unexpected mutation"); },
    removeGovernedReleaseWorktree: () => { throw new Error("unexpected removal"); },
    ...overrides,
  };
}

function runtimeCandidateServices({ repoCode = "B", repoRoots, roots = {}, inventoryEntries, boardRows } = {}) {
  const repoRoot = repoCode === "X" ? "/fixture/coord" : "/fixture/repo";
  const worktreePath = `${repoRoot}/.worktrees/agent/COORD-1`;
  const counts = new Map();
  const selectedRoots = repoRoots === undefined ? { [repoCode]: repoRoot } : repoRoots;
  const rootsByCode = { B: "/fixture/repo", F: "/fixture/frontend", ...roots };
  const resolvedRoot = (code) => {
    if (roots[code] === "throw") throw new Error(`cannot resolve ${code}`);
    if (roots[code] === "nested") return "/fixture/frontend-alias";
    if (roots[code] === "empty-stderr-error") return "/fixture/no-stderr";
    if (roots[code] === "empty-output") return "/fixture/no-output";
    if (roots[code] === "off-git") return code === "X" ? "/fixture/off-git" : `/fixture/${code.toLowerCase()}-off-git`;
    return roots[code] || rootsByCode[code];
  };
  return runtimeServices({
    REPO_ROOTS: selectedRoots,
    coordRepoRoot: () => roots.X === null ? null : (roots.X === undefined ? "/fixture/coord" : resolvedRoot("X")),
    getRepoRoot: (code) => resolvedRoot(code),
    coordIntegrationBranch: () => "coord-dev",
    resolveRepoIntegrationBranch: (code) => `${code.toLowerCase()}-dev`,
    gitTry: (root, args) => {
      if (args[0] !== "rev-parse" || args[1] !== "--show-toplevel") return { status: 0, stdout: "", stderr: "" };
      if (root === "/fixture/no-stderr") return { status: 1 };
      if (/off-git$/.test(root)) return { status: 1, stderr: "fatal: not a git repository" };
      if (root === "/fixture/no-output") return { status: 0, stdout: "", stderr: "" };
      return { status: 0, stdout: `${root === "/fixture/frontend-alias" ? "/fixture/repo" : root}\n`, stderr: "" };
    },
    listGitWorktrees: (root) => {
      const count = (counts.get(root) || 0) + 1;
      counts.set(root, count);
      if (root === repoRoot && count === 1) return [{ path: repoRoot }, { path: worktreePath, branch: "task/COORD-1" }];
      if (typeof inventoryEntries === "function") return inventoryEntries(root, count);
      return [{ path: repoRoot }, { path: worktreePath, branch: "task/COORD-1" }];
    },
    readBoard: () => ({ landing_index: {} }),
    getRows: () => boardRows || [{ ID: "COORD-1", Repo: repoCode, Owner: "agent" }],
    inferTicketIdFromPath: (value) => value === worktreePath ? "COORD-1" : null,
    defaultWorktreePath: () => worktreePath,
    ghPrListByBranch: () => [],
  });
}

test("workspace runtime root inventory handles constructor, off-Git, aliases, and bad listings", () => {
  assert.throws(() => createWorkspaceReleaseRuntime(), /requires lifecycle services/);
  const originalLog = console.log;
  console.log = () => {};
  try {
    const runStatus = (services) => createWorkspaceReleaseRuntime(services).status({ repo: services.REPO_ROOTS?.B ? "B" : "X" });

    const alias = runtimeCandidateServices({
      repoRoots: { B: "/fixture/repo", F: "/fixture/frontend-alias" },
      roots: { F: "nested", X: "/fixture/repo" },
      inventoryEntries: (root) => root === "/fixture/repo"
        ? [{ path: "/fixture/repo" }, { path: "/fixture/duplicate" }, { path: "/fixture/duplicate" }]
        : [],
    });
    const aliasResult = runStatus(alias);
    assert.equal(aliasResult.decisions.length, 1);
    assert.equal(aliasResult.decisions[0].evidence.probe_errors.some((entry) => entry.probe === "worktree-list-for-node-modules"), false);

    const offGit = runtimeCandidateServices({ roots: { X: "off-git" } });
    assert.equal(runStatus(offGit).decisions.length, 1, "the intentionally off-Git control plane is skipped");

    const missingControlPlane = runtimeCandidateServices({ roots: { X: null } });
    assert.equal(runStatus(missingControlPlane).decisions.length, 1, "a missing control-plane root is skipped");

    const controlPlaneOnly = runtimeCandidateServices({ repoCode: "X", repoRoots: null });
    assert.equal(runStatus(controlPlaneOnly).decisions.length, 1, "an X-only config still enumerates the control plane root");

    const unavailableProduct = runtimeCandidateServices({
      repoRoots: { B: "/fixture/repo", F: "/fixture/frontend" },
      roots: { F: "throw", X: "throw" },
    });
    const unavailableEvidence = runStatus(unavailableProduct).decisions[0].evidence.probe_errors;
    assert.match(JSON.stringify(unavailableEvidence), /cannot resolve F/);
    assert.doesNotMatch(JSON.stringify(unavailableEvidence), /cannot resolve X/);

    const emptyError = runtimeCandidateServices({
      repoRoots: { B: "/fixture/repo", F: "/fixture/no-stderr" },
      roots: { F: "empty-stderr-error", X: "throw" },
    });
    assert.match(JSON.stringify(runStatus(emptyError).decisions[0].evidence.probe_errors), /cannot verify repository root/);

    const emptyOutput = runtimeCandidateServices({
      repoRoots: { B: "/fixture/repo", F: "/fixture/no-output" },
      roots: { F: "empty-output", X: "throw" },
    });
    assert.equal(runStatus(emptyOutput).decisions.length, 1, "a successful root query with no output is not treated as independent");

    for (const entries of [null, [{}]]) {
      const malformed = runtimeCandidateServices({ inventoryEntries: (root, count) =>
        root === "/fixture/repo" && count > 1 ? entries : [{ path: "/fixture/repo" }, { path: "/fixture/repo/.worktrees/agent/COORD-1" }] });
      const evidence = runStatus(malformed).decisions[0].evidence.probe_errors;
      assert.match(JSON.stringify(evidence), entries === null ? /worktree registry .* unreadable/ : /contains a pathless entry/);
    }
  } finally { console.log = originalLog; }
});

test("workspace runtime resolves candidate paths and preserves path inspection errors", () => {
  const path = require("node:path");
  const originalLog = console.log;
  console.log = () => {};
  try {
    const root = "/fixture/repo";
    const ticket = "COORD-PATH";
    const intentFor = (worktreePath) => ({
      ticket, result: "succeeded", details: { event_type: "workspace_release_intent", workspace_release: {
        ticket_id: ticket, repo_code: "B", worktree_path: path.resolve(worktreePath), branch: "task/COORD-PATH",
        classification: "merged_without_closeout",
      } },
    });
    const servicesFor = (worktreePath) => runtimeServices({
      REPO_ROOTS: { B: root },
      getRepoRoot: () => root,
      coordRepoRoot: () => null,
      gitTry: () => ({ status: 0, stdout: `${root}\n`, stderr: "" }),
      listGitWorktrees: () => [],
      readBoard: () => ({ landing_index: {} }),
      getRows: () => [],
      readGovernanceEventLog: () => [intentFor(worktreePath)],
      inferTicketIdFromPath: () => null,
    });

    const missing = `/tmp/coord1076-path-missing-${process.pid}`;
    assert.equal(createWorkspaceReleaseRuntime(servicesFor(missing)).status({ repo: "B" }).decisions.length, 1,
      "ENOENT is treated as a released path that can be reconciled");
    assert.deepEqual(createWorkspaceReleaseRuntime(servicesFor("/dev/null")).status({ repo: "B" }).decisions, [],
      "an existing path is not re-added as a pending candidate");
    assert.throws(() => createWorkspaceReleaseRuntime(servicesFor("/dev/null/child")).status({ repo: "B" }), { code: "ENOTDIR" });
  } finally { console.log = originalLog; }
});

test("workspace runtime returns an empty stable report for a valid repository with no ticket worktrees", () => {
  const command = createWorkspaceReleaseRuntime(runtimeServices());
  const originalLog = console.log;
  let output;
  console.log = (line) => { output = line; };
  try {
    const result = command.run(["status", "--repo", "B"], (args) => ({ repo: args[1] }));
    assert.deepEqual(result, {
      read_only: true, decisions: [], unregistered_non_ticket_worktrees: [], interrupted_workspace_upgrades: [],
    });
    assert.deepEqual(JSON.parse(output), result);
  } finally { console.log = originalLog; }
});

test("workspace runtime fails closed on an unsupported repo or malformed worktree inventory", () => {
  const originalLog = console.log;
  console.log = () => {};
  try {
    const unsupported = createWorkspaceReleaseRuntime(runtimeServices());
    assert.throws(() => unsupported.run(["status", "--repo", "Z"], (args) => ({ repo: args[1] })), /Unsupported repo code/);
    const malformed = createWorkspaceReleaseRuntime(runtimeServices({ listGitWorktrees: () => null }));
    assert.throws(() => malformed.run(["status", "--repo", "B"], (args) => ({ repo: args[1] })), /worktree registry .* is unreadable/);
    const unavailable = createWorkspaceReleaseRuntime(runtimeServices({ getRepoRoot: () => { throw new Error("cannot resolve B"); } }));
    assert.throws(() => unavailable.status({ repo: "B" }), /cannot resolve B/);
  } finally { console.log = originalLog; }
});

test("workspace runtime skips parent Git roots and intentionally off-Git control planes", () => {
  const originalLog = console.log;
  console.log = () => {};
  try {
    const parentRoot = createWorkspaceReleaseRuntime(runtimeServices({
      getRepoRoot: () => "/fixture/repo/nested",
      gitTry: () => ({ status: 0, stdout: "/fixture/repo\n" }),
    }));
    assert.deepEqual(parentRoot.status({ repo: "B" }).decisions, []);
    const offGit = createWorkspaceReleaseRuntime(runtimeServices({
      REPO_ROOTS: {},
      coordRepoRoot: () => "/fixture/off-git",
      gitTry: () => ({ status: 1, stderr: "fatal: not a git repository (or any parent directory)" }),
    }));
    assert.deepEqual(offGit.status({ repo: "X" }).decisions, []);
    const unavailable = createWorkspaceReleaseRuntime(runtimeServices({
      REPO_ROOTS: {},
      coordRepoRoot: () => { throw new Error("no canonical repository configured"); },
    }));
    assert.deepEqual(unavailable.status({ repo: "X" }).decisions, []);
  } finally { console.log = originalLog; }
});

test("workspace inventory filters helper, unboarded, wrong-repo, and noncanonical checkouts", () => {
  const path = require("node:path");
  const root = "/fixture/repo";
  const canonical = `${root}/.worktrees/owner/COORD-1`;
  const rows = [
    { ID: "COORD-1", Repo: "B", Owner: "owner" },
    { ID: "COORD-2", Repo: "X", Owner: "owner" },
  ];
  const entries = [
    { path: root }, null,
    { path: `${root}/helpers/build`, branch: null },
    { path: `${root}/.worktrees/owner/COORD-3`, branch: "agent/COORD-3" },
    { path: `${root}/.worktrees/owner/COORD-2`, branch: "agent/COORD-2" },
    { path: `${root}/.worktrees/owner/other/COORD-1`, branch: "agent/duplicate" },
    { path: `${root}/.worktrees/other/COORD-1`, branch: "agent/noncanonical" },
    { path: canonical, branch: null },
  ];
  const entriesWithBranch = entries.map((entry) => entry?.path === canonical ? { ...entry, branch: "agent/COORD-1" } : entry);
  let calls = 0;
  const services = runtimeServices({
    listGitWorktrees: () => { calls += 1; return calls === 1 ? entries : calls === 3 ? entriesWithBranch : entries.filter((entry) => entry?.path); },
    readBoard: () => ({ landing_index: { "COORD-1": { pr: 12 } } }),
    getRows: () => rows,
    inferTicketIdFromPath: (worktree) => path.basename(worktree).match(/^[A-Z][A-Z0-9_]*-\d+$/)?.[0] || null,
    defaultWorktreePath: (_repo, _owner, ticketId) => `${root}/.worktrees/owner/${ticketId}`,
    ghPrListByBranch: () => Array.from({ length: 1000 }, () => ({})),
    gitTry: (_repo, args) => args.join(" ") === "rev-parse --show-toplevel"
      ? { status: 0, stdout: `${root}\n` }
      : { status: 1, stderr: "fixture git command unavailable" },
  });
  const originalLog = console.log;
  console.log = () => {};
  try {
    const result = createWorkspaceReleaseRuntime(services).status({ repo: "B", ticket: "COORD-1" });
    assert.equal(result.decisions.length, 1);
    assert.deepEqual({ ticket: result.decisions[0].ticket_id, repo: result.decisions[0].repo_code,
      worktree: result.decisions[0].worktree, branch: result.decisions[0].branch },
    { ticket: "COORD-1", repo: "B", worktree: canonical, branch: null });
    assert.equal(result.decisions[0].evidence.classification, "recorded");
    const allTickets = createWorkspaceReleaseRuntime(services).status({ repo: "B" });
    assert.deepEqual(allTickets.decisions.map(({ worktree }) => worktree), [canonical]);
    assert.equal(allTickets.decisions[0].branch, "agent/COORD-1");
    assert.ok(allTickets.decisions[0].evidence.probe_errors.some((error) => /1000-result limit/.test(error.error)));
    assert.equal(calls, 4);
  } finally { console.log = originalLog; }
});

test("workspace recovery discovery filters old ticket/repo events and skips unresolved roots", () => {
  const intent = (ticket, repo) => ({ result: "succeeded", ticket,
    details: { event_type: "workspace_release_intent", workspace_release: {
      ticket_id: ticket, repo_code: repo, worktree_path: "/fixture/missing", branch: "agent/old",
    } } });
  const events = [intent("COORD-2", "B"), intent("COORD-1", "C"), intent("COORD-1", "X")];
  const services = runtimeServices({
    readGovernanceEventLog: () => events,
    getRepoRoot: (repo) => { if (repo === "C") throw new Error("repo C is not configured"); return "/fixture/repo"; },
    gitTry: (root) => root === null
      ? { status: 1, stderr: "fatal: not a git repository" }
      : { status: 0, stdout: "/fixture/repo\n" },
  });
  const originalLog = console.log;
  console.log = () => {};
  try {
    assert.deepEqual(createWorkspaceReleaseRuntime(services).status({ repo: "B", ticket: "COORD-1" }).decisions, []);
    events.shift();
    assert.deepEqual(createWorkspaceReleaseRuntime(services).status({}).decisions, []);
  } finally { console.log = originalLog; }
});

test("workspace recovery does not synthesize a missing path that remains registered", () => {
  const path = require("node:path");
  const missingPath = path.join(require("node:os").tmpdir(), `coord1076-absent-${process.pid}-${Date.now()}`);
  const event = { result: "succeeded", ticket: "COORD-1",
    details: { event_type: "workspace_release_intent", workspace_release: {
      ticket_id: "COORD-1", repo_code: "B", worktree_path: missingPath, branch: "agent/COORD-1",
      classification: "merged_without_closeout",
    } } };
  let inventories = 0;
  const services = runtimeServices({
    readGovernanceEventLog: () => [event],
    listGitWorktrees: () => { inventories += 1; return inventories === 1 ? [] : [{ path: missingPath }]; },
  });
  const originalLog = console.log;
  console.log = () => {};
  try {
    assert.deepEqual(createWorkspaceReleaseRuntime(services).status({ repo: "B" }).decisions, []);
    assert.equal(inventories, 2);
  } finally { console.log = originalLog; }
});

test("workspace discovery keeps only the board row's exact canonical ticket worktree", (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { createWorkspaceReleaseFixture, gitFixture } = require("./test-git-fixture.js");
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const misplaced = path.join(fixture.backendRoot, ".worktrees", "helper", "extra", fixture.ticketId);
  fs.mkdirSync(path.dirname(misplaced), { recursive: true });
  gitFixture(fixture.backendRoot, ["worktree", "add", "-b", "agent/duplicate-ticket", misplaced, fixture.head]);
  const gh = require("./landing-gh.js");
  gh.setRunGhForTesting(() => JSON.stringify([fixture.pr]));
  t.after(gh.resetRunGhForTesting);
  const gov = require("./governance.js").__testing;
  const releaseCore = require("./workspace-release.js");
  const oldRelease = { event_type: releaseCore.RELEASED_EVENT, ticket_id: fixture.ticketId, repo_code: "B",
    worktree_path: path.resolve(fixture.worktreePath), branch: fixture.branch, head: fixture.head,
    reason: "merged_outside_coord", pr_url: fixture.pr.url, merge_commit: fixture.head,
    classification: "merged_without_closeout", ancestry_status: "confirmed" };
  gov.withGovernanceMutation({ command: "workspace-release-fixture", ticket: fixture.ticketId, forceLog: true, details: oldRelease }, () => {});
  gov.withGovernanceMutation({ command: "workspace-release-fixture-intent", ticket: fixture.ticketId, forceLog: true,
    details: { event_type: releaseCore.INTENT_EVENT, workspace_release: { ...oldRelease, intent_created_at: "newer-intent" } } }, () => {});
  const originalPendingIntent = releaseCore.latestPendingWorkspaceReleaseIntent;
  let observedCurrentIntent = false;
  releaseCore.latestPendingWorkspaceReleaseIntent = (...args) => {
    const pending = originalPendingIntent(...args);
    if (pending?.details?.workspace_release?.intent_created_at === "newer-intent") observedCurrentIntent = true;
    return pending;
  };
  t.after(() => { releaseCore.latestPendingWorkspaceReleaseIntent = originalPendingIntent; });
  const { workspacesCommand } = require("./lifecycle.js");
  const originalLog = console.log;
  let output;
  console.log = (line) => { output = line; };
  try {
    const result = workspacesCommand(["status"], () => ({ repo: "B", ticket: fixture.ticketId }));
    assert.equal(result.decisions.length, 1);
    assert.equal(result.decisions[0].worktree, fixture.worktreePath);
    assert.equal(result.decisions[0].evidence.worktree.registered, true, JSON.stringify(result.decisions[0]));
    assert.deepEqual(result.decisions[0].evidence.probe_errors, []);
    assert.equal(observedCurrentIntent, true, "discovery must consult the latest unresolved intent even after an older same-head release");
    assert.deepEqual(JSON.parse(output), result);
  } finally { console.log = originalLog; }
});

test("workspace discovery does not attach an old-branch pending intent to the current checkout", (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { createWorkspaceReleaseFixture } = require("./test-git-fixture.js");
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED", dirty: true });
  const gh = require("./landing-gh.js");
  gh.setRunGhForTesting(() => JSON.stringify([fixture.pr]));
  t.after(gh.resetRunGhForTesting);
  const gov = require("./governance.js").__testing;
  const event = { event_type: "workspace_release_intent", workspace_release: {
    ticket_id: fixture.ticketId, repo_code: "B", worktree_path: fixture.worktreePath,
    branch: "agent/old-branch", head: fixture.head, reason: "merged_outside_coord",
    pr_url: fixture.pr.url, merge_commit: fixture.head, classification: "merged_without_closeout",
    ancestry_status: "confirmed", intent_created_at: "old-branch-intent",
  } };
  gov.withGovernanceMutation({ command: "workspace-release-old-branch-fixture", ticket: fixture.ticketId,
    forceLog: true, details: event }, () => {});
  const journalPath = path.join(fixture.coordRoot, ".runtime", "governance-events.ndjson");
  const journalBefore = fs.readFileSync(journalPath);
  const { workspacesCommand } = require("./lifecycle.js");
  const result = workspacesCommand(["release"], () => ({ repo: "B", ticket: fixture.ticketId }));
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].reason, "worktree_dirty");
  assert.equal(Object.hasOwn(result.results[0], "released"), false);
  assert.equal(Object.hasOwn(result.results[0], "eligible"), false);
  assert.deepEqual(fs.readFileSync(journalPath), journalBefore);
});

test("workspace discovery reports an incomplete cross-repository dependency inventory and keeps the candidate", (t) => {
  const path = require("node:path");
  const { createWorkspaceReleaseFixture, gitFixture } = require("./test-git-fixture.js");
  const { gitTry } = require("./git-ops.js");
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const gh = require("./landing-gh.js");
  gh.setRunGhForTesting(() => JSON.stringify([fixture.pr]));
  t.after(gh.resetRunGhForTesting);
  let inventoryReads = 0;
  const services = runtimeServices({
    state: { LOCKS_DIR: null, LEGACY_LOCKS_DIR: null, RUNTIME_DIR: `${fixture.coordRoot}/.runtime` },
    REPO_ROOTS: { B: fixture.backendRoot },
    getRepoRoot: () => fixture.backendRoot,
    coordRepoRoot: () => null,
    gitTry,
    readBoard: () => ({ landing_index: {} }),
    getRows: () => [{ ID: fixture.ticketId, Repo: "B", Owner: "claudea0000" }],
    inferTicketIdFromPath: (worktree) => path.basename(worktree).match(/^[A-Z][A-Z0-9_]*-\d+$/)?.[0] || null,
    defaultWorktreePath: () => fixture.worktreePath,
    ghPrListByBranch: () => [fixture.pr],
    listGitWorktrees: (root) => {
      inventoryReads += 1;
      if (inventoryReads > 1) return null;
      const raw = gitFixture(root, ["worktree", "list", "--porcelain"]);
      return raw.trim().split(/\n\s*\n/).filter(Boolean).map((block) => ({
        path: block.split("\n").find((line) => line.startsWith("worktree "))?.slice(9),
        branch: block.split("\n").find((line) => line.startsWith("branch refs/heads/"))?.slice(18),
      }));
    },
  });
  const command = createWorkspaceReleaseRuntime(services);
  const result = command.status({ repo: "B", ticket: fixture.ticketId });
  assert.equal(result.decisions.length, 1);
  assert.equal(result.decisions[0].action, "keep");
  assert.ok(result.decisions[0].evidence.probe_errors.some((error) => error.probe === "worktree-list-for-node-modules"));
  assert.equal(result.decisions[0].evidence.node_modules_dependents, null);
});

test("workspace release refuses execution when the fresh worktree registration query is unknown", (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { createWorkspaceReleaseFixture, gitFixture } = require("./test-git-fixture.js");
  const { gitTry } = require("./git-ops.js");
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  let inventories = 0;
  const services = runtimeServices({
    state: { LOCKS_DIR: null, LEGACY_LOCKS_DIR: null, RUNTIME_DIR: path.join(fixture.coordRoot, ".runtime") },
    REPO_ROOTS: { B: fixture.backendRoot },
    getRepoRoot: () => fixture.backendRoot,
    coordRepoRoot: () => null,
    gitTry,
    listGitWorktrees: (root) => {
      inventories += 1;
      if (inventories === 3) return null;
      const raw = gitFixture(root, ["worktree", "list", "--porcelain"]);
      return raw.trim().split(/\n\s*\n/).filter(Boolean).map((block) => ({
        path: block.split("\n").find((line) => line.startsWith("worktree "))?.slice(9),
        branch: block.split("\n").find((line) => line.startsWith("branch refs/heads/"))?.slice(18),
      }));
    },
    readBoard: () => ({ landing_index: {} }),
    getRows: () => [{ ID: fixture.ticketId, Repo: "B", Owner: "claudea0000" }],
    inferTicketIdFromPath: (worktree) => worktree === fixture.worktreePath ? fixture.ticketId : null,
    defaultWorktreePath: () => fixture.worktreePath,
    ghPrListByBranch: () => [fixture.pr],
  });
  const journalPath = path.join(fixture.coordRoot, ".runtime", "governance-events.ndjson");
  const before = fs.readFileSync(journalPath);
  const originalLog = console.log;
  console.log = () => {};
  try {
    const result = createWorkspaceReleaseRuntime(services).release({ repo: "B", ticket: fixture.ticketId });
    assert.equal(result.results[0].reason, "worktree_absent_or_unregistered_without_recovery_intent");
    assert.equal(inventories, 3);
    assert.deepEqual(fs.readFileSync(journalPath), before);
  } finally { console.log = originalLog; }
});

test("workspace release checks the durable v2 lease when the ticket lock heartbeat is stale", (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { createWorkspaceReleaseFixture } = require("./test-git-fixture.js");
  const identity = require("./identity-v2.js");
  const { isWorkspaceLeaseLive } = require("./workspace-release-command.js");
  const f = createWorkspaceReleaseFixture(t, { lease: true });
  const runtimeDir = path.join(f.coordRoot, ".runtime");
  const now = Date.now();
  const options = { now, runtimeDir, isStaleTicketLock: () => true };
  const lock = { ...JSON.parse(fs.readFileSync(f.lockPath)), identity_model: "v2", session_id: null };
  const file = identity.registryPath(runtimeDir);
  assert.throws(() => isWorkspaceLeaseLive({ ...lock, owner: null }, options), /no owner/);
  assert.throws(() => isWorkspaceLeaseLive(lock, options), { code: "ENOENT" });
  const holder = { present: true, instanceId: "release-test", provider: "codex", providerSessionId: "test" };
  const { registry } = identity.registerAndAcquire(identity.emptyRegistry(), holder, lock.owner, {}, now);
  identity.writeRegistry(runtimeDir, registry);
  assert.equal(isWorkspaceLeaseLive(lock, options), true);
  assert.equal(isWorkspaceLeaseLive(lock, { ...options, now: now + identity.ttlMsFromEnv() + 1 }), false);
  fs.writeFileSync(file, "invalid");
  assert.throws(() => isWorkspaceLeaseLive(lock, options), /registry/);
});

test("workspace status refuses conflicting and unreadable ticket lock mirrors", (t) => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { createWorkspaceReleaseFixture } = require("./test-git-fixture.js");
  const f = createWorkspaceReleaseFixture(t, { lease: true });
  const gh = require("./landing-gh.js");
  gh.setRunGhForTesting(() => JSON.stringify([f.pr]));
  t.after(gh.resetRunGhForTesting);
  const { executeCommand } = require("./governance.js");
  function evidence() {
    const result = executeCommand(["workspaces", "status", "--ticket", f.ticketId, "--repo", "B"]);
    assert.equal(result.ok, true, result.error);
    return JSON.parse(result.stdout).decisions[0];
  }
  const lock = JSON.parse(fs.readFileSync(f.lockPath));
  const mirror = path.join(f.coordRoot, "locks", path.basename(f.lockPath));
  fs.mkdirSync(path.dirname(mirror), { recursive: true });
  fs.writeFileSync(mirror, JSON.stringify(Object.fromEntries(Object.entries(lock).reverse())));
  assert.equal(evidence().evidence.lease.live, true);
  for (const [value, expected] of [[{ ...lock, owner: "other" }, /mirrors conflict/],
    [null, /not an object/], [42, /not an object/], [[], /not an object/]]) {
    fs.writeFileSync(mirror, JSON.stringify(value));
    const decision = evidence();
    assert.equal(decision.action, "keep");
    assert.match(JSON.stringify(decision.evidence.probe_errors), expected);
  }
  fs.unlinkSync(mirror);
  fs.symlinkSync("missing-lock", mirror);
  assert.match(JSON.stringify(evidence().evidence.probe_errors), /ENOENT/);
});

// COORD-1079: the start/claim gate over one real releasable checkout (owner claudea0000).
test("COORD-1079: enforceHygiene warns above and refuses above the configured limits, never at them, and never on a reading it could not take", (t) => {
  const path = require("node:path");
  const { createWorkspaceReleaseFixture, gitFixture } = require("./test-git-fixture.js");
  const { gitTry } = require("./git-ops.js");
  const hygiene = require("./worktree-hygiene.js");
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  let boardReads = 0;
  const build = (policy, extra = {}) => createWorkspaceReleaseRuntime(runtimeServices({
    state: { LOCKS_DIR: null, LEGACY_LOCKS_DIR: null, RUNTIME_DIR: path.join(fixture.coordRoot, ".runtime") },
    REPO_ROOTS: { B: fixture.backendRoot }, getRepoRoot: () => fixture.backendRoot, coordRepoRoot: () => fixture.coordRoot, gitTry,
    listGitWorktrees: (root) => gitFixture(root, ["worktree", "list", "--porcelain"]).trim().split(/\n\s*\n/).filter(Boolean).map((block) => ({
      path: block.split("\n").find((line) => line.startsWith("worktree "))?.slice(9),
      branch: block.split("\n").find((line) => line.startsWith("branch refs/heads/"))?.slice(18),
    })),
    readBoard: () => { boardReads += 1; return { landing_index: {} }; },
    getRows: () => [{ ID: fixture.ticketId, Repo: "B", Owner: "claudea0000" }],
    inferTicketIdFromPath: (worktree) => worktree === fixture.worktreePath ? fixture.ticketId : null,
    defaultWorktreePath: () => fixture.worktreePath, ghPrListByBranch: () => [fixture.pr],
    worktreeHygienePolicy: () => hygiene.resolveWorktreeHygienePolicy(policy),
    statfsSync: () => ({ bavail: 100, bsize: 1024 * 1024 }),
    ...extra,
  }));
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (line) => warnings.push(String(line));
  t.after(() => { console.warn = originalWarn; });
  const enforce = (policy, request = {}, extra = {}) => build(policy, extra).enforceHygiene({ verb: "start", handle: "claudea0000", ...request });
  const level = (policy, request, extra) => { warnings.length = 0; return enforce(policy, request, extra).level; };

  assert.equal(level(undefined), "off");
  assert.equal(boardReads, 0, "with every limit off nothing is evaluated");

  // Start and claim read the count from the last complete report; they never evaluate (and so never ask the remote).
  // This report is that last one: one releasable worktree for claudea0000.
  const fs = require("node:fs");
  const countsPath = path.join(fixture.coordRoot, ".runtime", "worktree-hygiene-counts.json");
  assert.equal(fs.existsSync(countsPath), false);
  assert.equal(level({ refuseReleasable: 0 }), "ok", "no recorded count: the count is skipped, never fetched");
  assert.equal(boardReads, 0);
  build({}).hygieneReport({});
  assert.deepEqual(JSON.parse(fs.readFileSync(countsPath, "utf8")).by_owner, { claudea0000: 1 });
  boardReads = 0;

  // One releasable worktree: below, at and above the count limits.
  assert.equal(level({ warnReleasable: 2 }), "ok");
  assert.equal(level({ warnReleasable: 1 }), "ok", "at the limit is not above it");
  assert.equal(level({ warnReleasable: 0 }), "warn");
  assert.match(warnings.join("\n"), /1 releasable worktrees \(limit 0\)[\s\S]*gov workspaces hygiene --dry-run[\s\S]*gov workspaces hygiene$/);
  assert.equal(level({ warnReleasable: 0, refuseReleasable: 1 }), "warn", "above warn, at refuse");
  assert.throws(() => enforce({ refuseReleasable: 0 }), /refused[\s\S]*1 releasable worktrees \(limit 0\)[\s\S]*gov workspaces hygiene/);
  assert.equal(level({ refuseReleasable: 0 }, { warnOnly: true }), "refuse", "warn-only reports a refusal level without throwing");
  assert.match(warnings.join("\n"), /gov workspaces hygiene/);
  assert.equal(level({ refuseReleasable: 0 }, { handle: "someone-else" }), "ok", "only the claiming handle's worktrees count");

  // Free disk: 100 MB.
  assert.equal(level({ warnFreeDiskMb: 100 }), "ok", "at the limit is not below it");
  assert.equal(level({ warnFreeDiskMb: 101 }), "warn");
  assert.throws(() => enforce({ refuseFreeDiskMb: 101 }), /100 MB free on the worktree filesystem \(limit 101 MB\)/);
  assert.equal(level({ refuseFreeDiskMb: 100 }), "ok");

  // A reading that could not be taken is reported and never refuses.
  const brokenDisk = { statfsSync: () => { throw new Error("no statfs"); } };
  assert.equal(level({ refuseFreeDiskMb: 101, warnFreeDiskMb: 101 }, {}, brokenDisk), "ok");
  assert.match(warnings.join("\n"), /could not read free disk space: no statfs/);
  assert.equal(boardReads, 0, "no start or claim check evaluated anything");
  // A count older than a day, a damaged file, or one from the future is not used.
  for (const text of [JSON.stringify({ at: "2020-01-01T00:00:00.000Z", by_owner: { claudea0000: 9 } }), "{not json", JSON.stringify({ at: new Date(Date.now() + 3600e3).toISOString(), by_owner: { claudea0000: 9 } })]) {
    fs.writeFileSync(countsPath, text);
    assert.equal(level({ refuseReleasable: 0 }), "ok", text);
  }
  assert.throws(() => build({ refuseReleasable: 0 }, { worktreeHygienePolicy: () => { throw new Error("project.config.js: worktreeHygiene.nope is not a known policy key"); } }).enforceHygiene({ verb: "start", handle: "claudea0000" }), /not a known policy key/);

  // Doctor's report mode reads the same decisions, optionally for one owner.
  const runtime = build({});
  assert.deepEqual(runtime.hygieneReport({}).releasable, { total: 1, by_reason: { merged_outside_coord: 1 } });
  assert.equal(runtime.hygieneReport({ owner: "claudea0000" }).releasable.total, 1);
  assert.equal(runtime.hygieneReport({ owner: "someone-else" }).releasable.total, 0);
  assert.equal(runtime.hygieneReport().retained.total, 0);
});

test("COORD-1079: a helper removal that throws is reported as kept and the next helper is still considered", (t) => {
  const os = require("node:os");
  const fs = require("node:fs");
  const path = require("node:path");
  const { createWorkspaceReleaseFixture, gitFixture } = require("./test-git-fixture.js");
  const { gitTry } = require("./git-ops.js");
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), "hygiene-throw-"));
  t.after(() => fs.rmSync(holder, { recursive: true, force: true }));
  const idle = new Date(Date.now() - 2 * require("./governance-constants.js").STALLED_LOCK_MS);
  const dirs = ["merge-MSRV-889-a", "merge-MSRV-889-b"].map((name) => {
    const dir = path.join(holder, name);
    gitFixture(fixture.backendRoot, ["worktree", "add", "--detach", dir, "dev"]);
    for (const file of gitFixture(dir, ["ls-files", "-z"]).split("\0").filter(Boolean)) fs.utimesSync(path.join(dir, file), idle, idle);
    return dir;
  });
  const attempts = [];
  const mutations = [];
  const log = console.log;
  console.log = () => {};
  t.after(() => { console.log = log; });
  const services = runtimeServices({
    state: { LOCKS_DIR: null, LEGACY_LOCKS_DIR: null, RUNTIME_DIR: path.join(fixture.coordRoot, ".runtime") },
    REPO_ROOTS: { B: fixture.backendRoot }, getRepoRoot: () => fixture.backendRoot, coordRepoRoot: () => fixture.coordRoot, gitTry,
    listGitWorktrees: (root) => gitFixture(root, ["worktree", "list", "--porcelain"]).trim().split(/\n\s*\n/).filter(Boolean).map((block) => ({
      path: block.split("\n").find((line) => line.startsWith("worktree "))?.slice(9),
      branch: block.split("\n").find((line) => line.startsWith("branch refs/heads/"))?.slice(18),
    })),
    readBoard: () => ({ landing_index: {} }),
    getRows: () => [{ ID: "MSRV-889", Repo: "B", Owner: "claudea99", Status: "done" }],
    isHelperWorktree: (entry) => entry.path.startsWith(holder),
    withGovernanceMutation: (mutation, work) => { mutations.push([mutation.command, mutation.identity?.session?.session_id]); work(); },
    currentIdentity: () => ({ agent: { handle: "claudea0000" }, session: { session_id: "claudea0000-s1" } }),
    removeGovernedHelperWorktree: ({ worktree }) => { attempts.push(path.basename(worktree)); throw new Error("git refused the removal"); },
  });
  // No named session: refused before anything is attempted or journaled.
  const anonymous = createWorkspaceReleaseRuntime({ ...services, currentIdentity: () => { throw new Error("No active claimed agent session"); } });
  assert.throws(() => anonymous.cleanupHelpers("B", {}), /only for a named session.*No active claimed agent session/);
  assert.throws(() => createWorkspaceReleaseRuntime({ ...services, currentIdentity: undefined }).cleanupHelpers("B", {}), /cannot identify the session/);
  assert.throws(() => createWorkspaceReleaseRuntime({ ...services, currentIdentity: () => ({ agent: { handle: "x" } }) }).cleanupHelpers("B", {}), /only for a named session/);
  assert.throws(() => anonymous.hygiene({ repo: "B" }), /only for a named session/);
  assert.deepEqual([attempts, mutations], [[], []]);
  const results = createWorkspaceReleaseRuntime(services).cleanupHelpers("B", {});
  assert.deepEqual([...new Set(mutations.map(([command, session]) => session))], ["claudea0000-s1"], "each removal is journaled under the named session");
  // A refused removal is itself journaled, under the same session, so it is visible after the run.
  assert.deepEqual(mutations.map(([command]) => command), ["workspaces-helper-cleanup", "workspaces-removal-report", "workspaces-helper-cleanup", "workspaces-removal-report"]);
  assert.deepEqual(attempts, ["merge-MSRV-889-a", "merge-MSRV-889-b"], "a failure on the first does not stop the second");
  assert.deepEqual(results.map((entry) => [path.basename(entry.worktree), entry.removed, entry.reason, entry.detail]),
    dirs.map((dir) => [path.basename(dir), false, "helper_removal_failed", "git refused the removal"]));
  assert.ok(dirs.every((dir) => fs.existsSync(dir)));
});

// COORD-1080/COORD-1078 runtime wiring over injected services: the registration journal, register-review refusals,
// and the outcome facts a ticket carries. Real-Git end-to-end coverage lives in workspace-release-cli.test.js.
function quietly(fn) {
  const originalLog = console.log;
  console.log = () => {};
  try { return fn(); } finally { console.log = originalLog; }
}

function reviewRuntime({ eventsFor, listed }) {
  const { reviewCheckoutKey, REVIEW_REGISTER_COMMAND, REVIEW_REGISTERED_EVENT } = require("./workspace-release.js");
  const root = "/fixture/repo";
  const reviewers = `${root}/.worktrees/reviewers`;
  const entries = { named: { path: `${reviewers}/pr-1`, branch: "pr-1" }, detached: { path: `${reviewers}/pr-2` } };
  const registration = (entry) => ({
    ts: "2026-11-30T00:00:00.000Z", command: REVIEW_REGISTER_COMMAND, result: "succeeded", ticket: reviewCheckoutKey("B", entry.path),
    details: { event_type: REVIEW_REGISTERED_EVENT, repo_code: "B", worktree_path: entry.path, branch: entry.branch || "pr-2",
      head: "a".repeat(40), pr_url: "https://github.com/o/r/pull/1", expires_at: null,
      identity: { git_dir: "/fixture/repo/.git/worktrees/x", ino: "7", birthtime_ms: 1790000000000 } },
  });
  let reads = 0;
  const services = runtimeServices({
    REPO_ROOTS: { B: root },
    getRepoRoot: () => root,
    gitTry: (cwd, args) => (args.join(" ") === "rev-parse --show-toplevel" ? { status: 0, stdout: `${cwd}\n` } : { status: 1, stderr: "unavailable" }),
    listGitWorktrees: (dir) => (dir === root ? [{ path: root }, ...listed.map((key) => entries[key])] : []),
    ghPrView: () => { throw new Error("offline"); },
    readGovernanceEventLog: () => { reads += 1; return eventsFor(reads, listed.map((key) => registration(entries[key]))); },
  });
  return { services, entries, registration, reads: () => reads };
}

test("COORD-1080: an unreadable journal leaves every non-ticket worktree unregistered, named and kept", () => {
  const f = reviewRuntime({
    listed: ["named", "detached"],
    eventsFor: (call) => { if (call === 1) throw new Error("journal unreadable"); return []; },
  });
  const result = quietly(() => createWorkspaceReleaseRuntime(f.services).status({ repo: "B" }));
  assert.deepEqual(result.decisions, []);
  assert.deepEqual(result.unregistered_non_ticket_worktrees, [
    { repo_code: "B", worktree: f.entries.named.path, branch: "pr-1", action: "keep", eligible: false, reason: "unregistered_non_ticket_worktree" },
    { repo_code: "B", worktree: f.entries.detached.path, branch: null, action: "keep", eligible: false, reason: "unregistered_non_ticket_worktree" },
  ]);
});

test("COORD-1080: registered review checkouts become candidates, a detached one carrying a null branch, and are decided by the shared core", () => {
  const { reviewCheckoutKey } = require("./workspace-release.js");
  const f = reviewRuntime({ listed: ["named", "detached"], eventsFor: (_call, registrations) => registrations });
  const result = quietly(() => createWorkspaceReleaseRuntime(f.services).status({ repo: "B" }));
  assert.deepEqual(result.unregistered_non_ticket_worktrees, []);
  const byPath = new Map(result.decisions.map((decision) => [decision.worktree, decision]));
  assert.equal(byPath.get(f.entries.named.path).ticket_id, reviewCheckoutKey("B", f.entries.named.path));
  assert.equal(byPath.get(f.entries.named.path).branch, "pr-1");
  assert.equal(byPath.get(f.entries.detached.path).ticket_id, reviewCheckoutKey("B", f.entries.detached.path));
  assert.equal(byPath.get(f.entries.detached.path).branch, null);
  for (const decision of result.decisions) {
    assert.equal(decision.action, "keep");
    assert.equal(decision.eligible, false);
    assert.ok(decision.evidence.probe_errors.some((entry) => entry.probe === "review-pull-request" && /offline/.test(entry.error)),
      "the registered PR could not be read, so the checkout is kept with the reason");
  }
});

test("COORD-1080: register-review fails closed on every unreadable fact and journals nothing", (t) => {
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const target = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "coord-review-")));
  t.after(() => fs.rmSync(target, { recursive: true, force: true }));
  const sha = "c".repeat(40);
  const prUrl = "https://github.com/o/r/pull/9";
  const calls = { mutation: [], git: [] };
  const make = ({ head = { status: 0, stdout: `${sha}\n` }, pull = { url: prUrl, headRefOid: sha }, gitDir } = {}) => runtimeServices({
    REPO_ROOTS: undefined,
    coordRepoRoot: () => "/fixture/coord",
    coordIntegrationBranch: () => "dev",
    gitTry: (cwd, args) => {
      calls.git.push(args.join(" "));
      const joined = args.join(" ");
      if (joined === "rev-parse --show-toplevel") return { status: 0, stdout: `${cwd}\n` };
      if (joined === "rev-parse HEAD") return head;
      if (joined.startsWith("merge-base --is-ancestor")) return { status: args[3] === sha ? 0 : 1, stdout: "" };
      if (joined === "rev-parse --absolute-git-dir") { if (gitDir instanceof Function) return gitDir(); return { status: 0, stdout: `${gitDir || target}\n` }; }
      return { status: 1, stderr: "unexpected" };
    },
    listGitWorktrees: (dir) => (dir === "/fixture/coord" ? [{ path: "/fixture/coord" }, { path: target, branch: "pr-9" }] : []),
    ghPrView: () => { if (pull instanceof Function) return pull(); return pull; },
    withGovernanceMutation: (metadata, action) => { calls.mutation.push(metadata); return action(); },
  });
  const register = (services) => quietly(() => createWorkspaceReleaseRuntime(services).run(["register-review", target, "--pr", prUrl], (tokens) => ({ pr: tokens[1] })));
  const refused = (services, pattern, label) => {
    assert.throws(() => register(services), pattern, label);
    assert.deepEqual(calls.mutation, [], `${label}: nothing is journaled`);
  };

  // Only the control plane is configured (no product repositories): the worktree is still found there.
  refused(make({ head: { status: 0 } }), /Could not read HEAD of/, "HEAD query answers nothing");
  refused(make({ head: null }), /Could not read HEAD of/, "HEAD query unanswered");
  refused(make({ head: { status: 1, stdout: `${sha}\n` } }), /Could not read HEAD of/, "HEAD query failed");
  refused(make({ head: { status: 0, stdout: "HEAD\n" } }), /Could not read HEAD of/, "HEAD is not a commit id");
  refused(make({ pull: () => { throw new Error("rate limited"); } }), /pull request .* could not be read: rate limited/, "PR read failed");
  refused(make({ pull: () => { throw "plain failure"; } }), /could not be read: plain failure/, "PR read failed without an Error");
  refused(make({ pull: { url: prUrl, headRefOid: "d".repeat(40) } }), /does not correspond to .*pull\/9/, "PR head not related");
  refused(make({ gitDir: () => { throw "no git here"; } }), /Could not read the checkout identity of .*: no git here/, "identity read failed without an Error");
  refused(make({ gitDir: () => ({ status: 1 }) }), /Could not read the checkout identity of .*git directory/, "identity read failed");

  // The same wiring registers once every fact reads back.
  const registered = register(make());
  assert.equal(calls.mutation.length, 1);
  assert.equal(calls.mutation[0].command, require("./workspace-release.js").REVIEW_REGISTER_COMMAND);
  assert.equal(calls.mutation[0].ticket, registered.registered.ticket_id);
  assert.equal(calls.mutation[0].forceLog, true);
  assert.deepEqual({ repo: registered.registered.repo_code, path: registered.registered.worktree_path, branch: registered.registered.branch,
    head: registered.registered.head, pr: registered.registered.pr_url, expires: registered.registered.expires_at },
  { repo: "X", path: target, branch: "pr-9", head: sha, pr: prUrl, expires: null });
});

test("COORD-1078: an issue ticket's recorded landing evidence, and injected archive policy and evidence root, drive the outcome facts", () => {
  const archive = require("./workspace-archive.js");
  const issueUrl = "https://github.com/o/r/issues/12";
  const board = { landing_index: { "COORD-1": { evidence: ["https://github.com/o/r/pull/9", issueUrl, 5, null] } } };
  const row = { ID: "COORD-1", Repo: "B", Owner: "agent", Status: "review" };
  const base = runtimeCandidateServices({ boardRows: [row] });
  const git = [];
  const policyCalls = [];
  const services = {
    ...base,
    readBoard: () => board,
    readPlanRecord: (ticket, options) => { assert.equal(ticket, "COORD-1"); assert.deepEqual(options, { allowMissing: true }); return { governance: { expected_outcome: "issue" } }; },
    workspaceArchivePolicy: () => { policyCalls.push(true); return archive.DEFAULT_ARCHIVE_POLICY; },
    evidenceRoot: () => "/fixture/coord/custom-evidence",
    coordRepoRoot: () => "/fixture/coord",
    gitTry: (cwd, args) => {
      const joined = args.join(" ");
      if (joined.startsWith("ls-files --others --ignored")) return { status: 0, stdout: ".env\0" };
      if (joined.startsWith("check-ignore")) { git.push([cwd, args]); return { status: 1, stdout: "" }; }
      return base.gitTry(cwd, args);
    },
  };
  const result = quietly(() => createWorkspaceReleaseRuntime(services).status({ repo: "B" }));
  const outcome = result.decisions[0].evidence.outcome;
  assert.deepEqual(outcome.issue, { url: issueUrl, source: "landing_index" });
  assert.equal(outcome.kind, "issue");
  assert.equal(outcome.status, "review");
  assert.deepEqual(outcome.archive_scan.secrets, [".env"]);
  assert.ok(policyCalls.length >= 1, "the injected archive policy is the one used for the scan");
  assert.equal(outcome.evidence_folder_committable, true, "git reported the probe path as not ignored");
  assert.equal(git.length, 1);
  assert.equal(git[0][0], "/fixture/coord");
  assert.match(git[0][1][3], /^custom-evidence\/COORD-1\/.+\/\.env$/);
  assert.equal(result.decisions[0].reason, "probe_failed", "the fixture cannot answer the other Git probes, so the ticket is kept");
  assert.equal(result.decisions[0].eligible, false);
});

test("COORD-1080: register-review is refused when no registration service is wired, before anything is read", () => {
  const f = fixture();
  try {
    assert.throws(() => f.command.run(["register-review", "/w/pr-1", "--pr", "https://github.com/o/r/pull/1"], (args) => ({ pr: args[1] })),
      /gov workspaces register-review is unavailable\./);
    assert.deepEqual(f.calls.output, []);
    assert.deepEqual(f.calls.execute, []);
  } finally { f.restore(); }
});

test("COORD-1079: a candidate whose removal fails is reported and journaled, and the candidates after it are still processed", () => {
  const candidates = ["COORD-1", "COORD-2", "COORD-3"].map((ticketId) => ({ ticketId, repoCode: "X", worktreePath: `/repo/.worktrees/${ticketId}`, branch: `task/${ticketId}` }));
  const refusals = [];
  const executed = [];
  const build = (overrides = {}) => createWorkspaceReleaseCommand({
    listCandidates: () => candidates,
    inspectCandidate: (candidate) => ({ ticket_id: candidate.ticketId }),
    decideWorkspaceRelease: () => ({ eligible: true, action: "release", reason: "proved", event: {} }),
    executeWorkspaceRelease: ({ candidate }) => {
      executed.push(candidate.ticketId);
      if (candidate.ticketId === "COORD-1") throw new Error("Worktree for COORD-1 has commits whose changes are on no remote branch; refusing worktree removal.");
      return { released: true };
    },
    recordRefusal: (entry) => refusals.push([entry.candidate.ticketId, entry.detail, entry.identity]),
    helpers: { evaluate: () => [], execute: (evaluated, options) => { executed.push(`helpers:${options.identity.session.session_id}`); return []; }, project: () => ({}) },
    requireNamedSession: () => ({ agent: { handle: "h" }, session: { session_id: "s1" } }),
    ...overrides,
  });
  const originalLog = console.log;
  console.log = () => {};
  try {
    const release = build().run(["release"], () => ({}));
    assert.deepEqual(release.results.map((entry) => [entry.ticket_id, entry.released ?? entry.reason]), [["COORD-1", "removal_refused"], ["COORD-2", true], ["COORD-3", true]]);
    assert.match(release.results[0].detail, /refusing worktree removal/);
    assert.deepEqual(executed, ["COORD-1", "COORD-2", "COORD-3"], "nothing after the failed removal was skipped");
    assert.deepEqual(refusals.map(([ticket, detail]) => [ticket, /refusing worktree removal/.test(detail)]), [["COORD-1", true]], "the refusal is journaled once");
    executed.length = 0;
    const hygiene = build().run(["hygiene"], () => ({}));
    assert.equal(hygiene.release.results[0].reason, "removal_refused");
    assert.deepEqual(executed, ["COORD-1", "COORD-2", "COORD-3", "helpers:s1"], "the helper family still runs after a failed ticket removal");
    assert.deepEqual(refusals[1][2], { agent: { handle: "h" }, session: { session_id: "s1" } }, "a hygiene refusal is journaled under the session that ran it");
  } finally { console.log = originalLog; }
});

test("COORD-1115: status reports an interrupted upgrade by marker state and skips a worktree whose marker lookup throws", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord1115-wrc-"));
  const originalLog = console.log;
  console.log = () => {};
  try {
    const marker = path.join(dir, "marker.json");
    const withMarker = (lookup) => {
      const base = runtimeCandidateServices({ repoCode: "B" });
      return { ...base, gitTry: (cwd, args) => (args.includes("--git-path") ? lookup(cwd) : base.gitTry(cwd, args)) };
    };
    const statusOf = (services) => createWorkspaceReleaseRuntime(services).status({ repo: "B" });

    // A lookup that throws is not a reported upgrade and does not stop the report.
    const thrown = statusOf(withMarker(() => { throw new Error("git unavailable"); }));
    assert.equal(thrown.decisions.length, 1);
    assert.deepEqual(thrown.interrupted_workspace_upgrades, []);

    // A readable marker without a start time is reported with no time and as readable.
    fs.writeFileSync(marker, JSON.stringify({ version: 3, ticket: "COORD-1" }));
    const [readable] = statusOf(withMarker(() => ({ status: 0, stdout: marker }))).interrupted_workspace_upgrades;
    assert.equal(readable.ticket_id, "COORD-1");
    assert.equal(readable.unreadable, false);
    assert.equal(readable.started_at_ms, null);
    assert.equal(readable.marker, marker);
    assert.match(readable.next, /gov workspaces upgrade --ticket COORD-1 again/);

    // A marker that cannot be parsed is reported as unreadable.
    fs.writeFileSync(marker, "{not json");
    const [broken] = statusOf(withMarker(() => ({ status: 0, stdout: marker }))).interrupted_workspace_upgrades;
    assert.equal(broken.unreadable, true);
    assert.equal(broken.started_at_ms, null);
  } finally {
    console.log = originalLog;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("COORD-1115: interrupted upgrades belong to the latest scan of the same options, not to a scan made meanwhile", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord1115-wrc-"));
  const originalLog = console.log;
  console.log = () => {};
  try {
    const marker = path.join(dir, "marker.json");
    fs.writeFileSync(marker, JSON.stringify({ version: 3, ticket: "COORD-1", started_at_ms: 5 }));
    const base = runtimeCandidateServices({ repoCode: "B" });
    let runtime = null;
    let nested = false;
    const services = {
      ...base,
      gitTry: (cwd, args) => (args.includes("--git-path") ? { status: 0, stdout: marker } : base.gitTry(cwd, args)),
      // Another scan, for other options, runs while the outer one is inspecting its candidates.
      ghPrListByBranch: (...args) => {
        if (!nested) { nested = true; runtime.status({ repo: "B", ticket: "COORD-1" }); }
        return base.ghPrListByBranch(...args);
      },
    };
    runtime = createWorkspaceReleaseRuntime(services);
    const outer = runtime.status({ repo: "B" });
    assert.equal(nested, true, "the second scan ran");
    assert.deepEqual(outer.interrupted_workspace_upgrades, [], "the outer report does not borrow the other scan's list");
    const fresh = runtime.status({ repo: "B" });
    assert.equal(fresh.interrupted_workspace_upgrades.length, 1, "a scan with nothing in between reports its own");
    assert.equal(fresh.interrupted_workspace_upgrades[0].started_at_ms, 5);
  } finally {
    console.log = originalLog;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function adapterWith(overrides = {}) {
  const candidates = ["COORD-1", "COORD-2"].map((ticketId) => ({ ticketId, repoCode: "X", worktreePath: `/repo/.worktrees/${ticketId}`, branch: `task/${ticketId}` }));
  return createWorkspaceReleaseCommand({
    listCandidates: () => candidates,
    inspectCandidate: (candidate) => ({ ticket_id: candidate.ticketId }),
    decideWorkspaceRelease: () => ({ eligible: true, action: "release", reason: "proved", event: {} }),
    executeWorkspaceRelease: () => ({ released: true }),
    ...overrides,
  });
}

test("COORD-1117: a removal that throws a bare value is refused with that value as the detail", () => {
  const refusals = [];
  const command = adapterWith({
    executeWorkspaceRelease: () => { throw "disk on fire"; }, // eslint-disable-line no-throw-literal
    recordRefusal: (entry) => refusals.push(entry.detail),
  });
  const result = quietly(() => command.run(["release"], () => ({})));
  assert.deepEqual(result.results.map((entry) => [entry.ticket_id, entry.action, entry.reason, entry.detail]),
    [["COORD-1", "keep", "removal_refused", "disk on fire"], ["COORD-2", "keep", "removal_refused", "disk on fire"]]);
  assert.deepEqual(refusals, ["disk on fire", "disk on fire"]);
  // An error with an empty message is reported by its own text, not as an empty detail.
  const empty = adapterWith({ executeWorkspaceRelease: () => { throw new Error(""); } });
  assert.deepEqual(quietly(() => empty.run(["release"], () => ({}))).results.map((entry) => entry.detail), ["Error", "Error"]);
});

test("COORD-1117: hygiene refuses to run without helpers, and without a way to name the session unless it is a dry run", () => {
  const noHelpers = adapterWith({ requireNamedSession: () => ({}) });
  assert.throws(() => noHelpers.run(["hygiene"], () => ({})), /gov workspaces hygiene is not available in this runtime/);
  const helpers = { evaluate: () => [], execute: () => [], project: () => ({}) };
  const noSession = adapterWith({ helpers });
  assert.throws(() => noSession.run(["hygiene"], () => ({})), /cannot identify the session that runs it, so it removes nothing/);
  // A dry run removes nothing, so it needs no session and reports the keep policy.
  const preview = quietly(() => noSession.run(["hygiene", "--dry-run"], () => ({ dryRun: true })));
  assert.equal(preview.dry_run, true);
  assert.equal(preview.read_only, true);
  assert.equal(preview.keep_policy, null);
  assert.equal(preview.release.decisions.length, 2);
});

test("COORD-1117: a hygiene run remembers the view without the tickets it released, and none when it is limited to one repo", () => {
  const remembered = [];
  const helpers = { evaluate: () => [], execute: () => [], project: () => ({}) };
  const build = () => adapterWith({
    helpers,
    requireNamedSession: () => ({ agent: { handle: "h" }, session: { session_id: "s1" } }),
    executeWorkspaceRelease: ({ candidate }) => (candidate.ticketId === "COORD-1" ? { released: true } : { released: false, action: "keep", reason: "dirty" }),
    onEvaluated: (evaluated) => remembered.push(evaluated.map(({ candidate }) => candidate.ticketId)),
  });
  const result = quietly(() => build().run(["hygiene"], () => ({})));
  assert.deepEqual(result.release.results.map((entry) => [entry.ticket_id, entry.released]), [["COORD-1", true], ["COORD-2", false]]);
  // The complete view taken by evaluate, then the same view minus the released ticket.
  assert.deepEqual(remembered, [["COORD-1", "COORD-2"], ["COORD-2"]]);
  remembered.length = 0;
  quietly(() => build().run(["hygiene", "--repo", "X"], () => ({ repo: "X" })));
  assert.deepEqual(remembered, [], "a view limited to one repo is never remembered as the complete one");
});

test("COORD-1117: a ticket row with no owner yields an ownerless candidate, and a runtime without a process probe uses the shared one", () => {
  const services = runtimeCandidateServices({ repoCode: "B", boardRows: [{ ID: "COORD-1", Repo: "B" }] });
  services.probeProcesses = undefined;
  const [evaluated] = createWorkspaceReleaseRuntime(services).evaluate({ repo: "B" });
  assert.equal(evaluated.candidate.owner, null);
  assert.equal(evaluated.candidate.ticketId, "COORD-1");
  // The shared probe read the real process table: nothing is working in a path that does not exist.
  assert.deepEqual(evaluated.facts.process_cwd.inside, []);
  assert.equal(evaluated.facts.process_cwd.checked, require("node:fs").existsSync("/proc"));
});

test("COORD-1117: the cleanup keep policy comes from the injected service, and an unknown choice ends the verb with its own one-line message", () => {
  const build = (worktreeCleanupKeep) => createWorkspaceReleaseRuntime({
    ...runtimeCandidateServices({ repoCode: "B", boardRows: [] }), worktreeCleanupKeep,
  });
  const preview = quietly(() => build(() => "strict").run(["hygiene", "--dry-run"], () => ({ dryRun: true })));
  assert.equal(preview.keep_policy, "strict");
  assert.throws(() => build(() => { throw new Error("project.config.js: worktreeCleanup.keep must be one of reclaim, strict"); }).run(["status"], () => ({})),
    (error) => error.message === "project.config.js: worktreeCleanup.keep must be one of reclaim, strict" && !/\n\s+at /.test(error.message));
  // A choice that was thrown as a bare value is still reported as that value.
  assert.throws(() => build(() => { throw "worktreeCleanup.keep is unreadable"; }).run(["status"], () => ({})), /^Error: worktreeCleanup\.keep is unreadable$/);
});

test("COORD-1117: without injected policy services the runtime reads the cleanup choice and the hygiene limits from the project config", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord1117-config-"));
  const previous = process.env.COORD_PROJECT_CONFIG;
  try {
    const configPath = path.join(dir, "project.config.js");
    process.env.COORD_PROJECT_CONFIG = configPath;
    const build = () => createWorkspaceReleaseRuntime({
      ...runtimeCandidateServices({ repoCode: "B", boardRows: [] }),
      state: { LOCKS_DIR: null, LEGACY_LOCKS_DIR: null, RUNTIME_DIR: dir, PLAN_PATH: path.join(dir, "PLAN.md") },
    });
    fs.writeFileSync(configPath, "module.exports = { worktreeCleanup: { keep: \"strict\" }, worktreeHygiene: { warnReleasable: 3, refuseReleasable: 5 } };\n");
    const runtime = build();
    assert.deepEqual([runtime.hygienePolicy().warnReleasable, runtime.hygienePolicy().refuseReleasable], [3, 5]);
    assert.equal(quietly(() => runtime.run(["hygiene", "--dry-run"], () => ({ dryRun: true }))).keep_policy, "strict");
    // A malformed hygiene block is refused by the policy resolver, not defaulted.
    fs.writeFileSync(configPath, "module.exports = { worktreeHygiene: { nope: 1 } };\n");
    assert.throws(() => build().hygienePolicy(), /worktreeHygiene\.nope is not a known policy key/);
    // With no worktreeCleanup block the engine default applies.
    fs.writeFileSync(configPath, "module.exports = {};\n");
    assert.equal(quietly(() => build().run(["hygiene", "--dry-run"], () => ({ dryRun: true }))).keep_policy, "reclaim");
  } finally {
    if (previous === undefined) delete process.env.COORD_PROJECT_CONFIG; else process.env.COORD_PROJECT_CONFIG = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("COORD-1117: helper discovery lists each helper once, keeps one it cannot attribute, and reports an inspection that failed", () => {
  const keepCalls = [];
  const entries = [
    { path: "/fixture/coord" },
    { branch: "orphan" },
    { path: "/fixture/helpers/merge-COORD-7-a", branch: "merge/COORD-7" },
    { path: "/fixture/helpers/merge-COORD-7-a" },
    { path: "/fixture/helpers/merge-loose" },
  ];
  const services = runtimeServices({
    REPO_ROOTS: undefined,
    coordRepoRoot: () => "/fixture/coord",
    gitTry: (root) => ({ status: 0, stdout: `${root}\n`, stderr: "" }),
    listGitWorktrees: () => entries,
    getRows: () => [{ ID: "COORD-7", Repo: "X", Status: "done" }],
    isHelperWorktree: (entry) => entry.path.startsWith("/fixture/helpers/"),
    // The first probe of the run cannot read the keep policy; every later read succeeds.
    worktreeCleanupKeep: () => {
      keepCalls.push(true);
      if (keepCalls.length === 1) throw new Error("project.config.js: worktreeCleanup.keep must be one of reclaim, strict");
      return "reclaim";
    },
  });
  const report = quietly(() => createWorkspaceReleaseRuntime(services).hygiene({ dryRun: true }));
  assert.deepEqual(report.helpers.decisions.map((entry) => [entry.worktree, entry.branch, entry.ticket_id, entry.matching_ticket_ids, entry.action, entry.eligible]), [
    ["/fixture/helpers/merge-COORD-7-a", "merge/COORD-7", "COORD-7", ["COORD-7"], "keep", false],
    ["/fixture/helpers/merge-loose", null, null, [], "keep", false],
  ]);
  const [attributed, loose] = report.helpers.decisions;
  assert.match(attributed.evidence.probe_errors[0], /^helper inspection failed: project\.config\.js: worktreeCleanup\.keep must be one of/);
  assert.equal(attributed.reason, "probe_failed");
  assert.deepEqual([loose.evidence.matching_ticket_ids, loose.evidence.ticket_status], [[], null], "a checkout no ticket claims is not probed");
  assert.equal(report.keep_policy, "reclaim");
  // An error with no message at all is still named in the probe error.
  let first = true;
  const silent = quietly(() => createWorkspaceReleaseRuntime({ ...services, worktreeCleanupKeep: () => { if (first) { first = false; throw ""; } return "reclaim"; } }).hygiene({ dryRun: true }));
  assert.deepEqual(silent.helpers.decisions[0].evidence.probe_errors, ["helper inspection failed: Error"]);
});

test("COORD-1117: helper discovery honours the repo filter, an unavailable control plane, and an unreadable registry", () => {
  const listings = { "/fixture/repo": [{ path: "/fixture/repo" }, { path: "/fixture/helpers/merge-COORD-7-b" }],
    "/fixture/frontend": [{ path: "/fixture/frontend" }, { path: "/fixture/helpers/merge-COORD-8-f" }] };
  let calls = 0;
  const build = (extra = {}) => createWorkspaceReleaseRuntime(runtimeServices({
    REPO_ROOTS: { B: "/fixture/repo", F: "/fixture/frontend" },
    getRepoRoot: (code) => (code === "B" ? "/fixture/repo" : "/fixture/frontend"),
    coordRepoRoot: () => { throw new Error("the control plane has no checkout here"); },
    gitTry: (root) => ({ status: 0, stdout: `${root}\n`, stderr: "" }),
    listGitWorktrees: (root) => { calls += 1; return listings[root]; },
    getRows: () => [{ ID: "COORD-7", Repo: "B", Status: "done" }, { ID: "COORD-8", Repo: "F", Status: "review" }],
    isHelperWorktree: (entry) => entry.path.startsWith("/fixture/helpers/"),
    ...extra,
  }));
  const both = quietly(() => build().hygiene({ dryRun: true }));
  assert.deepEqual(both.helpers.decisions.map((entry) => [entry.worktree, entry.ticket_id]), [
    ["/fixture/helpers/merge-COORD-7-b", "COORD-7"], ["/fixture/helpers/merge-COORD-8-f", "COORD-8"],
  ], "without a repo filter each repository's helpers are listed, and the missing control plane is skipped");
  const onlyF = quietly(() => build().hygiene({ dryRun: true, repo: "F" }));
  assert.deepEqual(onlyF.helpers.decisions.map((entry) => entry.worktree), ["/fixture/helpers/merge-COORD-8-f"], "a helper of another repo is left out");
  assert.equal(onlyF.helpers.decisions[0].evidence.ticket_status, "review");
  // The helper scan reads a registry the release scan did not: an unreadable one is refused, not guessed at.
  calls = 0;
  assert.throws(() => quietly(() => build({ listGitWorktrees: (root) => { calls += 1; return calls <= 4 ? listings[root] : null; } }).hygiene({ dryRun: true, repo: "B" })),
    /worktree registry for \/fixture\/repo is unreadable/);
  // A control plane that cannot be resolved is the only repository allowed to be missing.
  // The release scan read every root; a root that stops resolving by the time the helper scan reaches it is refused.
  let resolutions = 0;
  assert.throws(() => build({ getRepoRoot: (code) => {
    if (code !== "F") return "/fixture/repo";
    resolutions += 1;
    if (resolutions >= 4) throw new Error("frontend checkout went missing");
    return "/fixture/frontend";
  } }).hygiene({ dryRun: true, repo: "B" }), /frontend checkout went missing/);
});

test("COORD-1117: cleanup-helpers refuses an unsupported repo, and names a session lookup that failed with a bare value", () => {
  const identity = { agent: { handle: "h" }, session: { session_id: "s1" } };
  const build = (currentIdentity) => createWorkspaceReleaseRuntime(runtimeServices({ currentIdentity }));
  assert.throws(() => build(() => identity).cleanupHelpers("Z", {}), /Unsupported repo code "Z"/);
  assert.throws(() => build(() => { throw "no claimed agent session"; }).cleanupHelpers("B", {}),
    /gov cleanup-helpers removes worktrees only for a named session, and none could be identified: no claimed agent session/);
});

test("COORD-1117: a helper whose removal throws a bare value is kept and reports that value", (t) => {
  const os = require("node:os");
  const fs = require("node:fs");
  const path = require("node:path");
  const { createWorkspaceReleaseFixture, gitFixture } = require("./test-git-fixture.js");
  const { gitTry } = require("./git-ops.js");
  const fixture = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), "hygiene-bare-"));
  t.after(() => fs.rmSync(holder, { recursive: true, force: true }));
  const idle = new Date(Date.now() - 2 * require("./governance-constants.js").STALLED_LOCK_MS);
  const dir = path.join(holder, "merge-MSRV-889-a");
  gitFixture(fixture.backendRoot, ["worktree", "add", "--detach", dir, "dev"]);
  for (const file of gitFixture(dir, ["ls-files", "-z"]).split("\0").filter(Boolean)) fs.utimesSync(path.join(dir, file), idle, idle);
  const journal = [];
  const log = console.log;
  console.log = () => {};
  t.after(() => { console.log = log; });
  const runtime = createWorkspaceReleaseRuntime(runtimeServices({
    state: { LOCKS_DIR: null, LEGACY_LOCKS_DIR: null, RUNTIME_DIR: path.join(fixture.coordRoot, ".runtime") },
    REPO_ROOTS: { B: fixture.backendRoot }, getRepoRoot: () => fixture.backendRoot, coordRepoRoot: () => fixture.coordRoot, gitTry,
    listGitWorktrees: (root) => gitFixture(root, ["worktree", "list", "--porcelain"]).trim().split(/\n\s*\n/).filter(Boolean).map((block) => ({
      path: block.split("\n").find((line) => line.startsWith("worktree "))?.slice(9),
      branch: block.split("\n").find((line) => line.startsWith("branch refs/heads/"))?.slice(18),
    })),
    readBoard: () => ({ landing_index: {} }),
    getRows: () => [{ ID: "MSRV-889", Repo: "B", Owner: "claudea99", Status: "done" }],
    isHelperWorktree: (entry) => entry.path.startsWith(holder),
    withGovernanceMutation: (mutation, work) => { journal.push(mutation); work(); },
    currentIdentity: () => ({ agent: { handle: "claudea0000" }, session: { session_id: "claudea0000-s1" } }),
    removeGovernedHelperWorktree: () => { throw "git said no"; }, // eslint-disable-line no-throw-literal
  }));
  const results = runtime.cleanupHelpers("B", {});
  assert.deepEqual(results.map((entry) => [entry.removed, entry.action, entry.reason, entry.detail]), [[false, "keep", "helper_removal_failed", "git said no"]]);
  const report = journal.find((entry) => entry.command === "workspaces-removal-report");
  assert.equal(report.details.detail, "git said no");
  assert.equal(report.details.ticket_id, "MSRV-889");
  assert.equal(report.identity.session.session_id, "claudea0000-s1");
  assert.ok(fs.existsSync(dir));
});

test("COORD-1117: with no injected statfs the free-disk limits read the real filesystem, and a failed reading that is a bare value is reported as that value", (t) => {
  const os = require("node:os");
  const path = require("node:path");
  const hygiene = require("./worktree-hygiene.js");
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (line) => warnings.push(String(line));
  t.after(() => { console.warn = originalWarn; });
  const enforce = (policy, extra = {}) => createWorkspaceReleaseRuntime(runtimeServices({
    worktreeHygienePolicy: () => hygiene.resolveWorktreeHygienePolicy(policy), ...extra,
  })).enforceHygiene({ verb: "start", handle: "h", worktreePath: path.join(os.tmpdir(), "coord1117-not-yet-created", "worktree") });
  // The nearest existing parent of the target is read, so a worktree that does not exist yet is measured.
  assert.equal(enforce({ refuseFreeDiskMb: 1 }).level, "ok", "a real filesystem has more than 1 MB free");
  const starved = enforce({ warnFreeDiskMb: Number.MAX_SAFE_INTEGER });
  assert.equal(starved.level, "warn", "no real filesystem has that much free");
  assert.match(warnings.join("\n"), /MB free on the worktree filesystem/);
  warnings.length = 0;
  assert.equal(enforce({ refuseFreeDiskMb: 1 }, { statfsSync: () => { throw "statfs is not permitted"; } }).level, "ok");
  assert.match(warnings.join("\n"), /could not read free disk space: statfs is not permitted/);
});

test("COORD-1117: a removal refused while completing a recorded release intent is reported, journaled under the named session, and never ends the run", () => {
  const releaseCore = require("./workspace-release.js");
  const worktree = "/fixture/gone/agent/COORD-1";
  const intent = { result: "succeeded", ticket: "COORD-1", command: "workspaces-release-intent",
    details: { event_type: releaseCore.INTENT_EVENT, workspace_release: {
      ticket_id: "COORD-1", repo_code: "B", worktree_path: worktree, branch: "agent/COORD-1", classification: "merged_without_closeout",
    } } };
  const journal = [];
  const build = (mutate) => createWorkspaceReleaseRuntime(runtimeServices({
    readGovernanceEventLog: () => [intent],
    coordRepoRoot: () => { throw new Error("no control plane here"); },
    listGitWorktrees: () => [],
    getRows: () => [{ ID: "COORD-1", Repo: "B", Owner: "agent" }],
    withGovernanceMutation: (mutation, work) => { journal.push(mutation); mutate(mutation); work(); },
    currentIdentity: () => ({ agent: { handle: "h" }, session: { session_id: "s1" } }),
  }));
  const failCompletion = (mutation) => { if (mutation.command === "workspaces-release") throw new Error("ledger unavailable"); };
  const refusal = (mutation) => ({ command: mutation.command, ticket: mutation.ticket, event_type: mutation.details.event_type,
    ticket_id: mutation.details.ticket_id, repo_code: mutation.details.repo_code, worktree: mutation.details.worktree_path,
    reason: mutation.details.reason, detail: mutation.details.detail, session: mutation.identity?.session?.session_id });
  const expectedEntry = (session) => ({ command: "workspaces-removal-report", ticket: "COORD-1", event_type: releaseCore.REMOVAL_REFUSED_EVENT,
    ticket_id: "COORD-1", repo_code: "B", worktree, reason: "removal_refused", detail: "ledger unavailable", session });

  const released = quietly(() => build(failCompletion).release({ repo: "B" }));
  assert.deepEqual(released.results.map((entry) => [entry.ticket_id, entry.action, entry.reason, entry.detail]),
    [["COORD-1", "keep", "removal_refused", "ledger unavailable"]]);
  assert.deepEqual(journal.filter((entry) => entry.command === "workspaces-removal-report").map(refusal), [expectedEntry(undefined)]);
  assert.equal(journal.find((entry) => entry.command === "workspaces-removal-report").forceLog, true);

  journal.length = 0;
  const hygiene = quietly(() => build(failCompletion).run(["hygiene"], () => ({ repo: "B" })));
  assert.equal(hygiene.release.results[0].reason, "removal_refused");
  assert.deepEqual(journal.filter((entry) => entry.command === "workspaces-removal-report").map(refusal), [expectedEntry("s1")],
    "a hygiene run journals the refusal under the session that ran it");

  // A refusal that cannot be journaled is still reported in the output.
  const unjournaled = quietly(() => build((mutation) => { throw new Error(`journal closed for ${mutation.command}`); }).release({ repo: "B" }));
  assert.deepEqual(unjournaled.results.map((entry) => [entry.reason, entry.detail]), [["removal_refused", "journal closed for workspaces-release"]]);
});
