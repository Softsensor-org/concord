"use strict";

// COORD-952: shared git-fixture environment for test suites.
//
// A fixture repo must not inherit the host's global or system git configuration
// (commit signing, hooks path, autoDetach, aliases). Such settings change fixture
// commits and worktree behaviour, so a suite that passes on one workstation can fail
// on another. Every git invocation a test makes against a temp repo should use this
// environment. The suites listed in test-harness-guards.test.js must require it.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

// COORD-998: default commit identity for fixture repos, so a fixture commit does not depend on a
// host user.name/user.email (global config is isolated below). Callers may still override it through
// options.env; the host process.env identity wins over these defaults only when a caller passes it.
const GIT_TEST_IDENTITY = Object.freeze({
  GIT_AUTHOR_NAME: "coord-test",
  GIT_AUTHOR_EMAIL: "coord-test@example.invalid",
  GIT_COMMITTER_NAME: "coord-test",
  GIT_COMMITTER_EMAIL: "coord-test@example.invalid",
});

const GIT_ISOLATION = Object.freeze({
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
});

// Returns a copy of the process environment with host git config removed.
// `extra` is merged last so a caller can still pin author/committer identity.
function gitFixtureEnv(extra = {}) {
  return { ...GIT_TEST_IDENTITY, ...process.env, ...GIT_ISOLATION, ...extra };
}

// Runs git in `cwd` with the isolated environment and returns trimmed stdout.
// Throws with stderr on a non-zero exit, so a fixture setup failure is loud.
function gitFixture(cwd, args, options = {}) {
  return execFileSync("git", args, { cwd, encoding: "utf8", ...options, env: gitFixtureEnv(options.env) }).trim();
}

// Same as gitFixture but returns the spawn result instead of throwing.
function gitFixtureSpawn(cwd, args, options = {}) {
  return spawnSync("git", args, { cwd, encoding: "utf8", ...options, env: gitFixtureEnv(options.env) });
}

// COORD-1042: a bare remote for fixtures that push or fetch. The directory is created under
// os.tmpdir() (its parent is the temp root, so callers can place sibling files beside it) and is
// initialised through gitFixture, so the bare repo inherits no host git config either.
function gitBareRemote(prefix = "coord-bare-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  gitFixture(dir, ["init", "-q", "--bare", "."]);
  return dir;
}

// Provision the governed board, isolated bare origin and ticket checkout together.
// Lazy loading keeps ordinary git fixtures independent of the governance runtime.
function createWorkspaceReleaseFixture(t, {
  ticketId = "MSRV-976", owner = "claudea0000", prState = "MERGED",
  remoteBranch = true, dirty = false, unpushed = false, lease = false,
  gate = false, dependent = false, processInside = false, reviewCheckout = null,
  // COORD-1078: outcome states. `issueUrl` / `evidencePath` record the receipt that admits release;
  // `ignored` maps worktree paths to the gitignored files (reports, caches, secrets) to create.
  outcome = "pr", issueUrl = null, evidencePath = null, ignored = {},
  // COORD-1081: `status` is the board status (a live doing ticket keeps its lease); `workspaceMode`
  // records the plan's workspace mode through the production plan writer.
  status = "review", workspaceMode = null,
} = {}) {
  const { resolveEngineModule } = require("../../paths.js");
  const coordDir = path.resolve(__dirname, "../..");
  const { setupCoord003Workspace } = require(resolveEngineModule(coordDir, "scripts/governance-test-utils.js"));
  const ctx = setupCoord003Workspace("workspace-release-", ticketId, owner, {
    ticketStatus: status, withCommit: true, isolateBoardValidation: true,
  });
  t.after(ctx.restore);
  const git = (args) => gitFixture(ctx.backendRoot, args);
  const head = gitFixture(ctx.worktreePath, ["rev-parse", "HEAD"]);
  if (remoteBranch) git(["push", "origin", ctx.branch]);
  if (prState === "MERGED") {
    git(["merge", "--ff-only", ctx.branch]);
    git(["push", "origin", "dev"]);
  }
  if (!lease) fs.unlinkSync(ctx.lockPath);
  if (unpushed) gitFixture(ctx.worktreePath, ["commit", "--allow-empty", "-m", "local-only work"]);
  if (dirty) fs.writeFileSync(path.join(ctx.worktreePath, "draft.txt"), "local changes");
  if (gate) require("./gate-proc-registry.js").writeEntry({
    gateRunId: "fixture-gate", ticket: ticketId, repo: "B", pids: [process.pid],
  }, { registryDir: path.join(ctx.coordRoot, ".runtime", "gate-procs") });
  if (dependent) {
    const sibling = path.join(ctx.backendRoot, ".worktrees", owner, "MSRV-977");
    git(["worktree", "add", "-b", "agent/fixture-msrv-977", sibling, "dev"]);
    const modules = path.join(ctx.worktreePath, "node_modules");
    fs.mkdirSync(modules);
    fs.symlinkSync(modules, path.join(sibling, "node_modules"), "dir");
  }
  // COORD-1080: a reviewer's pr-<n> checkout made outside coord (not a ticket worktree).
  // `reviewCheckout: { dirty, unpushed, ignored }` selects its state; true means clean and pushed.
  let review = null;
  if (reviewCheckout) {
    const options = reviewCheckout === true ? {} : reviewCheckout;
    review = { path: path.join(ctx.backendRoot, ".worktrees", "reviewers", "pr-1"), branch: "pr-1" };
    git(["worktree", "add", "-b", review.branch, review.path, ctx.branch]);
    if (options.unpushed) gitFixture(review.path, ["commit", "--allow-empty", "-m", "reviewer local-only work"]);
    if (options.dirty) fs.writeFileSync(path.join(review.path, "reviewer-notes.txt"), "local reviewer edits");
    if (options.ignored) {
      fs.writeFileSync(path.join(review.path, ".gitignore"), "local-only.env\n");
      gitFixture(review.path, ["add", ".gitignore"]);
      gitFixture(review.path, ["commit", "-m", "ignore reviewer file"]);
      git(["push", "origin", `${review.branch}:${review.branch}`]);
      fs.writeFileSync(path.join(review.path, "local-only.env"), "SECRET=reviewer");
    }
  }
  if (outcome !== "pr") {
    const lifecycle = require("./lifecycle.js").__testing;
    lifecycle.updateCanonicalPlanState(ticketId, { expectedOutcome: outcome });
    const board = JSON.parse(fs.readFileSync(ctx.boardPath, "utf8"));
    const milestone = outcome === "issue" ? "issue_filed" : "analysis_archived";
    const receipt = outcome === "issue" ? (issueUrl && { milestone, url: issueUrl, id: "I_fixture" })
      : (evidencePath && { milestone, path: evidencePath, blob: "d".repeat(40) });
    if (receipt) {
      board.delivery_index = { ...board.delivery_index, [ticketId]: { repo: "B", policy: { delivery: milestone, closure: milestone }, delivery: receipt } };
      fs.writeFileSync(ctx.boardPath, `${JSON.stringify(board, null, 2)}\n`);
    }
  }
  if (workspaceMode) require("./lifecycle.js").__testing.setWorkspaceMode(ticketId, workspaceMode);
  // COORD-1079: the host process table is not the fixture's business; the reader reports what the case says.
  const restoreProcessReader = require("./worktree-hygiene.js").setProcessCwdReader(() => ({
    cwds: processInside ? [{ pid: process.pid, cwd: ctx.worktreePath }] : [], unreadable: 0,
  }));
  t.after(restoreProcessReader);
  const ignoredPaths = Object.keys(ignored);
  if (ignoredPaths.length > 0) {
    const exclude = gitFixture(ctx.worktreePath, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]);
    fs.appendFileSync(exclude, `${ignoredPaths.map((name) => `/${name.split("/")[0]}`).join("\n")}\n`);
    for (const [name, content] of Object.entries(ignored)) {
      fs.mkdirSync(path.dirname(path.join(ctx.worktreePath, name)), { recursive: true });
      fs.writeFileSync(path.join(ctx.worktreePath, name), content);
    }
  }
  const { STALLED_LOCK_MS } = require("./governance-constants.js");
  const idleTime = new Date(Date.now() - 2 * STALLED_LOCK_MS);
  for (const root of [ctx.worktreePath, review?.path].filter(Boolean)) {
    for (const tracked of gitFixture(root, ["ls-files", "-z"]).split("\0").filter(Boolean)) {
      fs.utimesSync(path.join(root, tracked), idleTime, idleTime);
    }
  }
  const mergeCommit = prState === "MERGED" ? { oid: head } : null;
  const pr = { number: 1, title: ticketId, body: "", headRefName: ctx.branch,
    state: prState, headRefOid: head, mergeCommit, baseRefName: "dev",
    mergedAt: mergeCommit ? "2026-01-01T00:00:00Z" : null,
    url: "https://github.com/fixture/product/pull/1" };
  require("./governance.js").__testing.advanceGovernanceProvenanceBaseline("workspace release fixture");
  return { ...ctx, ticketId, head, pr, review };
}

module.exports = { createWorkspaceReleaseFixture, GIT_ISOLATION, GIT_TEST_IDENTITY, gitFixtureEnv, gitFixture, gitFixtureSpawn, gitBareRemote };
