"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { gitFixtureEnv, gitFixture, GIT_ISOLATION } = require("./test-git-fixture.js");

test("gitFixtureEnv removes host global and system git config", () => {
  const env = gitFixtureEnv();
  assert.equal(env.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(env.GIT_CONFIG_SYSTEM, "/dev/null");
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  assert.deepEqual(Object.keys(GIT_ISOLATION).sort(), ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_SYSTEM"]);
});

test("a fixture repo ignores a host global config that would break commits", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "coord952-gitcfg-"));
  const hostGlobal = path.join(home, "gitconfig");
  // A host global config that would make commits fail if it were honoured.
  fs.writeFileSync(hostGlobal, "[commit]\n\tgpgsign = true\n[user]\n\tuseConfigOnly = true\n");
  const previous = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = hostGlobal;
  try {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "coord952-repo-"));
    gitFixture(repo, ["init", "-b", "dev"]);
    gitFixture(repo, ["config", "user.email", "fixture@example.invalid"]);
    gitFixture(repo, ["config", "user.name", "Fixture"]);
    fs.writeFileSync(path.join(repo, "seed.txt"), "seed\n");
    gitFixture(repo, ["add", "seed.txt"]);
    gitFixture(repo, ["commit", "-m", "seed"]);
    assert.equal(gitFixture(repo, ["log", "--format=%s", "-1"]), "seed");
    fs.rmSync(repo, { recursive: true, force: true });
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("workspace release fixture can preserve an unpushed closed branch, gate owner and cache dependent", (t) => {
  const { createWorkspaceReleaseFixture } = require("./test-git-fixture.js");
  const f = createWorkspaceReleaseFixture(t, {
    prState: "CLOSED", remoteBranch: false, lease: true, gate: true, dependent: true,
  });
  assert.equal(gitFixture(f.backendRoot, ["ls-remote", "--heads", "origin", f.branch]), "");
  assert.ok(fs.existsSync(f.lockPath));
  const registryDir = path.join(f.coordRoot, ".runtime", "gate-procs");
  const [entry] = require("./gate-proc-registry.js").listEntries({ registryDir });
  assert.equal(entry.ticket, f.ticketId);
  assert.equal(entry.procs[0].pid, process.pid);
  const sibling = path.join(path.dirname(f.worktreePath), "MSRV-977", "node_modules");
  assert.equal(fs.realpathSync(sibling), path.join(f.worktreePath, "node_modules"));
});

test("workspace release fixture builds a reviewer pr checkout in the requested state", (t) => {
  const { createWorkspaceReleaseFixture } = require("./test-git-fixture.js");
  const clean = createWorkspaceReleaseFixture(t, { reviewCheckout: true });
  assert.equal(clean.review.branch, "pr-1");
  assert.equal(gitFixture(clean.review.path, ["status", "--porcelain"]), "");
  assert.equal(gitFixture(clean.review.path, ["rev-list", "--count", `${clean.branch}..HEAD`]), "0");

  const dirty = createWorkspaceReleaseFixture(t, { reviewCheckout: { dirty: true, unpushed: true } });
  assert.equal(fs.readFileSync(path.join(dirty.review.path, "reviewer-notes.txt"), "utf8"), "local reviewer edits");
  assert.equal(gitFixture(dirty.review.path, ["log", "--format=%s", "-1"]), "reviewer local-only work");

  const ignored = createWorkspaceReleaseFixture(t, { reviewCheckout: { ignored: true } });
  assert.equal(fs.readFileSync(path.join(ignored.review.path, "local-only.env"), "utf8"), "SECRET=reviewer");
  assert.equal(gitFixture(ignored.review.path, ["status", "--porcelain"]), "");
  assert.notEqual(gitFixture(ignored.backendRoot, ["ls-remote", "--heads", "origin", "pr-1"]), "");
});

test("COORD-1117: the workspace release fixture can place a process inside the checkout, and none by default", (t) => {
  const { createWorkspaceReleaseFixture } = require("./test-git-fixture.js");
  const hygiene = require("./worktree-hygiene.js");
  const occupied = createWorkspaceReleaseFixture(t, { prState: "MERGED", processInside: true });
  const found = hygiene.probeProcesses({ worktree: occupied.worktreePath });
  assert.equal(found.ok, true);
  assert.deepEqual(found.inside, [{ pid: process.pid, cwd: occupied.worktreePath }]);
  const empty = createWorkspaceReleaseFixture(t, { prState: "MERGED" });
  const none = hygiene.probeProcesses({ worktree: empty.worktreePath });
  assert.deepEqual(none.inside, []);
  assert.deepEqual(none.unknown, []);
});
