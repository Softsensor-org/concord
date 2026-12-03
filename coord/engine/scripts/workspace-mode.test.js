"use strict";

process.env.COORD_PROJECT_CONFIG = require("node:path").resolve(__dirname, "fixtures", "hermetic-project.config.js");
require("../../scripts/governance-test-utils.js").sandboxProcessRuntimeLocks();

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { gitFixture, gitFixtureSpawn, createWorkspaceReleaseFixture } = require("./test-git-fixture.js");
const {
  allowedWorkspaceModes, resolveWorkspaceMode, provisionDependencies, createWorkspaceUpgrade, readUpgradeMarker, processAlive,
  installProcesses, NONCE_ENV,
} = require("./workspace-mode.js");

const fail = (message) => { throw new Error(message); };

test("COORD-1081: project config allows only full unless it opts in, and always requires full", () => {
  assert.deepEqual(allowedWorkspaceModes(undefined), ["full"]);
  assert.deepEqual(allowedWorkspaceModes(["full", "lightweight", "full"]), ["full", "lightweight"]);
  for (const bad of [[], ["lightweight"], ["full", "sparse"], "full", {}]) {
    assert.throws(() => allowedWorkspaceModes(bad), /workspaceModes must be an array of full and lightweight that includes "full"/, JSON.stringify(bad));
  }
});

test("COORD-1081: the mode is chosen from the recorded outcome and what the project allows", () => {
  const both = ["full", "lightweight"];
  const table = [
    // outcome, requested, recorded, allowed, expected mode, expected record
    ["pr", null, null, both, "full", false],
    ["issue", null, null, both, "lightweight", true],
    ["analysis", null, null, both, "lightweight", true],
    ["issue", null, null, ["full"], "full", false],
    ["issue", null, "full", both, "full", false],
    ["issue", "full", null, both, "full", true],
    ["pr", "full", null, both, "full", true],
    ["issue", "lightweight", null, both, "lightweight", true],
  ];
  for (const [outcome, requested, recorded, allowed, mode, record] of table) {
    assert.deepEqual(resolveWorkspaceMode({ outcome, requested, recorded, allowed, fail }), { mode, record }, JSON.stringify([outcome, requested, recorded, allowed]));
  }
  assert.throws(() => resolveWorkspaceMode({ outcome: "pr", requested: "lightweight", allowed: both, fail }), /needs an issue or analysis expected outcome/);
  assert.throws(() => resolveWorkspaceMode({ outcome: "issue", requested: "lightweight", allowed: ["full"], fail }), /not allowed by this project/);
  assert.throws(() => resolveWorkspaceMode({ outcome: "issue", requested: "tiny", allowed: both, fail }), /must be one of full or lightweight/);
});

test("COORD-1081: a lightweight workspace runs no install and a full one runs the project install", () => {
  const calls = [];
  const install = (target) => { calls.push(target); return { status: "built" }; };
  assert.deepEqual(provisionDependencies({ mode: "lightweight", target: { ticketId: "T" }, install }), { status: "skipped", reason: "lightweight workspace installs no dependencies" });
  assert.deepEqual(calls, []);
  assert.deepEqual(provisionDependencies({ mode: "full", target: { ticketId: "T" }, install }), { status: "built" });
  assert.deepEqual(calls, [{ ticketId: "T" }]);
});

// A real repository and linked worktree with a local-only commit, a tracked edit and an untracked file.
// `withGovernanceMutation` is a fake with the real contract that matters here: one holder at a time, and a
// key that already committed replays as a no-op.
function upgradeFixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coord1081-upgrade-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  gitFixture(repo, ["init", "-q", "-b", "dev"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
  gitFixture(repo, ["add", "."]);
  gitFixture(repo, ["commit", "-q", "-m", "base"]);
  const worktree = path.join(root, "wt");
  gitFixture(repo, ["worktree", "add", "-q", "-b", "agent/x-t1", worktree]);
  fs.writeFileSync(path.join(worktree, "local.txt"), "committed locally\n");
  gitFixture(worktree, ["add", "."]);
  gitFixture(worktree, ["commit", "-q", "-m", "local work"]);
  fs.writeFileSync(path.join(worktree, "a.txt"), "edited\n");
  fs.writeFileSync(path.join(worktree, "untracked.txt"), "scratch\n");
  const row = { ID: "T-1", Repo: "B", Status: "doing", Owner: "claudea1" };
  const state = {
    plan: { governance: { workspace_mode: "lightweight", expected_outcome: "pr" } },
    cycle: "2026-12-01T00:00:00.000Z", written: [], installs: [], events: [], keys: [], logs: [], mutations: [],
    held: false, installedWhileHeld: [], committed: new Set(),
  };
  const services = {
    fail,
    inferTicketStatus: () => row.Status,
    stableIdempotencyKey: (...parts) => `${parts[0]}:${parts[1]}:${JSON.stringify(parts[2])}`,
    withGovernanceMutation: (mutation, fn) => {
      if (state.held) throw new Error("governance lock is already held");
      if (state.committed.has(mutation.idempotencyKey)) return undefined;
      state.held = true;
      try {
        state.events.push(mutation.command);
        state.mutations.push(mutation);
        state.keys.push(mutation.idempotencyKey);
        const result = fn();
        state.committed.add(mutation.idempotencyKey);
        return result;
      } finally { state.held = false; }
    },
    readBoard: () => ({}),
    getTicketRef: () => ({ row }),
    findLockForTicket: () => ({ worktree, branch: "agent/x-t1", started_at_utc: state.cycle }),
    assertTicketMutationOwnership: () => ({ agent: { handle: "claudea1" } }),
    readPlanRecord: () => state.plan,
    listGitWorktrees: (cwd) => {
      const out = gitFixture(cwd, ["worktree", "list", "--porcelain"]);
      return out.split(/\n\n/).map((block) => ({
        path: /^worktree (.+)$/m.exec(block)[1], branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] || null,
      }));
    },
    getRepoRoot: () => repo,
    coordRepoRoot: () => repo,
    gitTry: (cwd, args) => gitFixtureSpawn(cwd, args),
    isRepoBackedCode: () => true,
    installDependenciesForTicket: (target) => {
      state.installs.push(target);
      state.installedWhileHeld.push(state.held);
      fs.mkdirSync(path.join(target.worktree, "node_modules", "pkg"), { recursive: true });
      fs.writeFileSync(path.join(target.worktree, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
      return { status: "private", reason: "fixture" };
    },
    setWorkspaceMode: (ticket, mode) => {
      state.written.push([ticket, mode]);
      state.plan = { governance: { ...state.plan.governance, workspace_mode: mode } };
    },
    ...overrides,
  };
  t.mock.method(console, "log", (message) => { state.logs.push(String(message)); });
  const markerFile = gitFixture(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "coord-workspace-upgrade.json"]);
  return {
    ...createWorkspaceUpgrade(services), repo, worktree, row, state, services, markerFile,
    nodeModules: path.join(worktree, "node_modules"),
  };
}

function worktreeFacts(worktree) {
  return {
    head: gitFixture(worktree, ["rev-parse", "HEAD"]),
    status: gitFixture(worktree, ["status", "--porcelain=v1", "--untracked-files=all"]),
    a: fs.readFileSync(path.join(worktree, "a.txt"), "utf8"),
    untracked: fs.readFileSync(path.join(worktree, "untracked.txt"), "utf8"),
    log: gitFixture(worktree, ["log", "--format=%H %s"]),
  };
}

test("COORD-1081: upgrading a lightweight workspace installs dependencies and keeps every local change and commit", (t) => {
  const f = upgradeFixture(t);
  const before = worktreeFacts(f.worktree);
  const result = f.upgradeWorkspace({ ticket: "T-1" });
  assert.deepEqual(result, {
    ticket: "T-1", upgraded: true, workspace_mode: "full", install_status: "private", installed: true,
  });
  assert.deepEqual(worktreeFacts(f.worktree), before, "HEAD, the history, the tracked edit and the untracked file are unchanged");
  assert.match(before.log, /local work/);
  assert.ok(fs.existsSync(path.join(f.worktree, "node_modules", "pkg", "index.js")), "dependencies are installed");
  assert.deepEqual(f.state.written, [["T-1", "full"]]);
  assert.equal(f.state.installs.length, 1);
  assert.equal(fs.existsSync(f.markerFile), false, "the marker is gone once the plan says full");
});

test("COORD-1081: the install runs outside the governance mutation, which is released and retaken around it", (t) => {
  // The fake lock is held only inside a mutation; a second governance command runs while the install is in progress.
  let during = null;
  const f = upgradeFixture(t, {
    installDependenciesForTicket: (target) => {
      during = f.services.withGovernanceMutation({ command: "another-gov-command", idempotencyKey: "k" }, () => "ran");
      fs.mkdirSync(path.join(target.worktree, "node_modules"));
      return { status: "private" };
    },
  });
  f.upgradeWorkspace({ ticket: "T-1" });
  assert.equal(during, "ran", "another governance command could take the lock while the install ran");
  assert.deepEqual(f.state.events, ["workspaces-upgrade", "another-gov-command", "workspaces-upgrade"], "claim, install, finish");
  assert.equal(f.state.written.length, 1);
});

test("COORD-1081: the finish mutation re-checks every precondition and leaves what was installed in place when one changed", (t) => {
  const changes = [
    ["the ticket left doing", (f) => { f.row.Status = "review"; }, /must be doing/],
    ["the lock is gone", (f) => { f.services.findLockForTicket = () => null; }, /has no ticket lock/],
    [
      "another owner took the ticket",
      (f) => { f.services.assertTicketMutationOwnership = () => { throw new Error("owned by someone else"); }; },
      /owned by someone else/,
    ],
    [
      "the plan was made full by someone else",
      (f) => { f.state.plan = { governance: { workspace_mode: "full", expected_outcome: "pr" } }; },
      /changed while its workspace was installing/,
    ],
    [
      "the outcome moved off pr",
      (f) => { f.state.plan = { governance: { workspace_mode: "lightweight", expected_outcome: "issue" } }; },
      /expects outcome issue/,
    ],
    ["a new start cycle began", (f) => { f.state.cycle = "2026-12-02T00:00:00.000Z"; }, /changed while its workspace was installing/],
    [
      "a lockfile changed",
      (f) => { fs.writeFileSync(path.join(f.worktree, "package-lock.json"), "{}\n"); },
      /changed a package manifest or lockfile/,
    ],
  ];
  for (const [name, change, expected] of changes) {
    let ref = null;
    const f = upgradeFixture(t, {
      installDependenciesForTicket: (target) => {
        fs.mkdirSync(path.join(target.worktree, "node_modules", "pkg"), { recursive: true });
        change(ref);
        return { status: "private" };
      },
    });
    ref = f;
    assert.throws(() => f.upgradeWorkspace({ ticket: "T-1" }), expected, name);
    // A plan someone else made full is a finished upgrade: the retry is the harmless no-op that clears the marker.
    if (!/made full/.test(name)) assert.throws(() => f.upgradeWorkspace({ ticket: "T-1" }), /./, `${name}: a retry refuses too`);
    assert.deepEqual(f.state.written, [], `${name}: the plan was not written`);
    assert.ok(fs.existsSync(path.join(f.nodeModules, "pkg")), `${name}: node_modules is left in place`);
    assert.ok(fs.existsSync(f.markerFile), `${name}: and the marker stays`);
  }
});

test("COORD-1081: the failure names what was left on disk and the manual step, and deletes nothing", (t) => {
  const f = upgradeFixture(t, {
    installDependenciesForTicket: (target) => {
      fs.mkdirSync(path.join(target.worktree, "node_modules", "pkg"), { recursive: true });
      return { status: "failed", reason: "offline" };
    },
  });
  assert.throws(() => f.upgradeWorkspace({ ticket: "T-1" }), (error) => {
    assert.match(error.message, /failed: offline\./);
    assert.ok(error.message.includes(f.nodeModules), "names the node_modules it left");
    assert.match(error.message, /nothing was deleted/);
    assert.ok(error.message.includes(f.markerFile), "names the marker to remove");
    assert.match(error.message, /gov workspaces upgrade --ticket T-1 again/);
    return true;
  });
  assert.ok(fs.existsSync(path.join(f.nodeModules, "pkg")));
  assert.deepEqual(f.state.written, []);
});

test("COORD-1081: what an install can touch decides the upgrade, not what the operator does meanwhile", (t) => {
  const operatorWork = [
    ["edits a tracked source file", (f) => { fs.writeFileSync(path.join(f.worktree, "a.txt"), "operator edit\n"); }],
    ["adds an untracked file", (f) => { fs.writeFileSync(path.join(f.worktree, "notes-during.txt"), "n\n"); }],
    ["commits another file", (f) => {
      fs.writeFileSync(path.join(f.worktree, "committed-during.txt"), "c\n");
      gitFixture(f.worktree, ["add", "committed-during.txt"]);
      gitFixture(f.worktree, ["-c", "user.email=a@b.c", "-c", "user.name=T", "commit", "-q", "-m", "during"]);
    }],
  ];
  for (const [name, work] of operatorWork) {
    let ref = null;
    const f = upgradeFixture(t, {
      installDependenciesForTicket: (target) => {
        fs.mkdirSync(path.join(target.worktree, "node_modules"));
        work(ref);
        return { status: "private" };
      },
    });
    ref = f;
    assert.equal(f.upgradeWorkspace({ ticket: "T-1" }).upgraded, true, `the operator ${name} during the install`);
    assert.deepEqual(f.state.written, [["T-1", "full"]], name);
  }
  // An install that rewrites a manifest or lockfile anywhere in the tree is refused, tracked or not.
  const resolutionFiles = [
    "package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".pnpmfile.cjs",
    "yarn.lock", ".yarnrc", ".yarnrc.yml", ".npmrc", "bunfig.toml", "bun.lock", "bun.lockb",
    ".yarn/releases/yarn-4.cjs", ".yarn/plugins/plugin.cjs", "sub/yarn.lock", "packages/a/.npmrc",
  ];
  for (const rewritten of resolutionFiles) {
    let ref = null;
    const f = upgradeFixture(t, {
      installDependenciesForTicket: (target) => {
        fs.mkdirSync(path.join(target.worktree, "node_modules"));
        fs.mkdirSync(path.dirname(path.join(target.worktree, rewritten)), { recursive: true });
        fs.writeFileSync(path.join(target.worktree, rewritten), `rewritten ${ref.state.installs.length}\n`);
        return { status: "private" };
      },
    });
    ref = f;
    assert.throws(() => f.upgradeWorkspace({ ticket: "T-1" }), /changed a package manifest or lockfile/, rewritten);
    assert.deepEqual(f.state.written, [], rewritten);
  }
});

test("COORD-1081: other files that change during the install are reported by path, never blocked and never reverted", (t) => {
  const run = (install, setup = () => {}) => {
    let ref = null;
    const f = upgradeFixture(t, {
      installDependenciesForTicket: (target) => {
        fs.mkdirSync(path.join(target.worktree, "node_modules", "pkg"), { recursive: true });
        install(ref, target);
        return { status: "private" };
      },
    });
    ref = f;
    setup(f);
    return f;
  };
  // The install (or the operator) rewrites a tracked source file, adds an untracked file, flips an index flag,
  // changes a yarn cache file that is not configuration, and writes inside node_modules.
  const f = run((ref, target) => {
    fs.appendFileSync(path.join(target.worktree, ".gitignore"), "extra-ignore\n");
    fs.writeFileSync(path.join(target.worktree, "a.txt"), "changed by the install\n");
    fs.writeFileSync(path.join(target.worktree, "generated.txt"), "g\n");
    gitFixture(target.worktree, ["update-index", "--assume-unchanged", "local.txt"]);
    fs.mkdirSync(path.join(target.worktree, ".yarn", "cache"), { recursive: true });
    fs.writeFileSync(path.join(target.worktree, ".yarn", "cache", "x.zip"), "z");
    fs.writeFileSync(path.join(target.worktree, "node_modules", "pkg", "index.js"), "1");
  });
  const result = f.upgradeWorkspace({ ticket: "T-1" });
  assert.equal(result.upgraded, true, "reported, not blocked");
  // The stated limit: a.txt was already modified, so changing it again keeps its status line and is not seen.
  assert.deepEqual(result.changed_during_install, [".gitignore", ".yarn/cache/x.zip", "generated.txt", "local.txt"]);
  assert.equal(fs.readFileSync(path.join(f.worktree, "a.txt"), "utf8"), "changed by the install\n", "never reverted");
  assert.match(fs.readFileSync(path.join(f.worktree, ".gitignore"), "utf8"), /extra-ignore/, "never reverted");
  const finish = f.state.mutations.at(-1);
  assert.deepEqual(finish.details.changed_during_install, result.changed_during_install, "and journaled with the mutation");
  const said = /warning: 4 path\(s\) outside node_modules changed.*nothing was reverted or blocked.*\.gitignore/;
  assert.ok(f.state.logs.some((line) => said.test(line)), f.state.logs.join("|"));
  // Nothing changed: no warning and no field.
  const quiet = run(() => {});
  const plain = quiet.upgradeWorkspace({ ticket: "T-1" });
  assert.equal(plain.changed_during_install, undefined);
  assert.equal(quiet.state.logs.some((line) => /warning/.test(line)), false);
  // A change an operator made before the install and left alone is not a change during it.
  const before = run(() => {}, (g) => { fs.writeFileSync(path.join(g.worktree, "untracked.txt"), "operator before\n"); });
  assert.equal(before.upgradeWorkspace({ ticket: "T-1" }).changed_during_install, undefined);
});

test("COORD-1081: the manifests an install lays down inside node_modules are not the install's own changes", (t) => {
  // A project that does not ignore node_modules would otherwise see every dependency's package.json as new.
  const f = upgradeFixture(t, {
    installDependenciesForTicket: (target) => {
      fs.mkdirSync(path.join(target.worktree, "node_modules", "dep"), { recursive: true });
      fs.writeFileSync(path.join(target.worktree, "node_modules", "dep", "package.json"), "{}\n");
      fs.writeFileSync(path.join(target.worktree, "node_modules", "package-lock.json"), "{}\n");
      return { status: "private" };
    },
  });
  fs.writeFileSync(path.join(f.worktree, ".gitignore"), "");
  const result = f.upgradeWorkspace({ ticket: "T-1" });
  assert.equal(result.upgraded, true);
  assert.equal(result.changed_during_install, undefined, "nor are they reported as changes outside node_modules");
});

test("COORD-1081: a HEAD that moved during the install is reported with both commits and does not block", (t) => {
  let ref = null;
  const f = upgradeFixture(t, {
    installDependenciesForTicket: (target) => {
      fs.mkdirSync(path.join(target.worktree, "node_modules"));
      fs.writeFileSync(path.join(target.worktree, "during.txt"), "d\n");
      gitFixture(target.worktree, ["add", "during.txt"]);
      gitFixture(target.worktree, ["-c", "user.email=a@b.c", "-c", "user.name=T", "commit", "-q", "-m", "during"]);
      ref.after = gitFixture(target.worktree, ["rev-parse", "HEAD"]);
      return { status: "private" };
    },
  });
  ref = f;
  const before = gitFixture(f.worktree, ["rev-parse", "HEAD"]);
  const result = f.upgradeWorkspace({ ticket: "T-1" });
  assert.equal(result.upgraded, true);
  assert.deepEqual(result.head_moved, { from: before, to: f.after });
  assert.notEqual(before, f.after);
  assert.deepEqual(f.state.mutations.at(-1).details.head_moved, { from: before, to: f.after });
  assert.ok(f.state.logs.some((line) => line.includes(`warning: HEAD moved while the install ran, ${before} -> ${f.after}`)));
  // No move, no report.
  const still = upgradeFixture(t);
  const plain = still.upgradeWorkspace({ ticket: "T-1" });
  assert.equal(plain.head_moved, undefined);
  assert.equal(still.state.mutations.at(-1).details.head_moved, undefined);
  assert.equal(still.state.logs.some((line) => /HEAD moved/.test(line)), false);
});

test("COORD-1081: the nonce is in the install's environment while it runs and in nobody's environment afterwards", (t) => {
  const seenDuring = [];
  let ref = null;
  const make = (install) => upgradeFixture(t, {
    installDependenciesForTicket: (target) => {
      seenDuring.push([process.env[NONCE_ENV], JSON.parse(fs.readFileSync(ref.markerFile, "utf8")).nonce]);
      return install(target);
    },
  });
  for (const [name, install] of [
    ["success", (target) => { fs.mkdirSync(path.join(target.worktree, "node_modules")); return { status: "private" }; }],
    ["reported failure", () => ({ status: "failed", reason: "x" })],
    ["throw", () => { throw new Error("x"); }],
  ]) {
    assert.equal(process.env[NONCE_ENV], undefined, `${name}: nothing before`);
    const f = make(install);
    ref = f;
    try { f.upgradeWorkspace({ ticket: "T-1" }); } catch { /* the failing rows throw */ }
    const [inEnv, inMarker] = seenDuring.at(-1);
    assert.ok(inEnv && inEnv === inMarker, `${name}: the install sees the marker's nonce`);
    assert.equal(process.env[NONCE_ENV], undefined, `${name}: removed afterwards`);
  }
});

test("COORD-1081: every attempt and every start cycle gets its own key, so a later upgrade is never a silent replay", (t) => {
  const f = upgradeFixture(t);
  f.upgradeWorkspace({ ticket: "T-1" });
  assert.equal(f.state.keys.length, 2);
  assert.notEqual(f.state.keys[0], f.state.keys[1], "claim and finish are distinct mutations");
  // A second start/lock cycle of the same ticket: the plan is lightweight again.
  fs.rmSync(f.nodeModules, { recursive: true });
  f.state.plan = { governance: { workspace_mode: "lightweight", expected_outcome: "pr" } };
  f.state.cycle = "2026-12-03T00:00:00.000Z";
  const second = f.upgradeWorkspace({ ticket: "T-1" });
  assert.equal(second.upgraded, true, "the second cycle really upgrades");
  assert.equal(f.state.installs.length, 2);
  assert.deepEqual(f.state.written, [["T-1", "full"], ["T-1", "full"]]);
  assert.equal(new Set(f.state.keys).size, 4, "four mutations, four different keys");
});

test("COORD-1081: a no-op upgrade says so", (t) => {
  const f = upgradeFixture(t);
  f.state.plan = { governance: { workspace_mode: "full", expected_outcome: "pr" } };
  assert.equal(f.upgradeWorkspace({ ticket: "T-1" }).upgraded, false);
  assert.ok(f.state.logs.some((line) => /already full; nothing to upgrade/.test(line)));
});

test("COORD-1081: a no-op upgrade clears only this ticket's marker, left by a finished upgrade", (t) => {
  for (const [name, marker, cleared] of [
    ["this ticket's marker", { ticket: "T-1" }, true],
    ["another ticket's marker", { ticket: "T-2" }, false],
  ]) {
    const f = upgradeFixture(t);
    f.state.plan = { governance: { workspace_mode: "full", expected_outcome: "pr" } };
    fs.writeFileSync(f.markerFile, JSON.stringify({ version: 3, ...marker }));
    assert.equal(f.upgradeWorkspace({ ticket: "T-1" }).upgraded, false, name);
    assert.equal(fs.existsSync(f.markerFile), !cleared, name);
  }
});

test("COORD-1081: an upgrade whose marker was taken over while it installed stops and touches nothing of the other", (t) => {
  let ref = null;
  const f = upgradeFixture(t, {
    installDependenciesForTicket: (target) => {
      fs.mkdirSync(path.join(target.worktree, "node_modules"));
      const mine = JSON.parse(fs.readFileSync(ref.markerFile, "utf8"));
      fs.writeFileSync(ref.markerFile, JSON.stringify({ ...mine, nonce: "another-upgrade" }));
      return { status: "private" };
    },
  });
  ref = f;
  assert.throws(() => f.upgradeWorkspace({ ticket: "T-1" }), (error) => {
    assert.match(error.message, /lost its marker while installing/);
    assert.doesNotMatch(error.message, /left in place|remove the marker|run gov workspaces upgrade/, "no advice about another upgrade's files");
    return true;
  });
  assert.deepEqual(f.state.written, []);
  assert.equal(JSON.parse(fs.readFileSync(f.markerFile, "utf8")).nonce, "another-upgrade", "the other marker is kept");
  assert.ok(fs.existsSync(f.nodeModules), "and so is what it may be installing");
});

test("COORD-1081: an install that installs nothing is reported as that, not as installed dependencies", (t) => {
  const f = upgradeFixture(t, { installDependenciesForTicket: () => ({ status: "unchanged" }) });
  const result = f.upgradeWorkspace({ ticket: "T-1" });
  assert.deepEqual([result.upgraded, result.installed, result.install_status], [true, false, "unchanged"]);
  const said = /no dependencies were installed.*dependency strategy does not install/;
  assert.ok(f.state.logs.some((line) => said.test(line)), f.state.logs.join("|"));
});

test("COORD-1081: a failed upgrade leaves node_modules and the marker if anything is there, and clears the marker if not", (t) => {
  const partial = (target) => fs.mkdirSync(path.join(target.worktree, "node_modules", "pkg"), { recursive: true });
  const rows = [
    ["the install reports failure", (target) => { partial(target); return { status: "failed", reason: "npm ci failed" }; }, /npm ci failed/, true],
    ["the install throws", (target) => { partial(target); throw new Error("installer crashed"); }, /installer crashed/, true],
    ["the install fails before creating anything", () => ({ status: "failed", reason: "no network" }), /no network/, false],
    ["the install throws before creating anything", () => { throw new Error("spawn failed"); }, /spawn failed/, false],
    [
      "the install leaves a node_modules link and fails",
      (target) => {
        fs.mkdirSync(path.join(target.worktree, "..", "cache-target"), { recursive: true });
        fs.symlinkSync(path.join(target.worktree, "..", "cache-target"), path.join(target.worktree, "node_modules"), "dir");
        return { status: "failed", reason: "link half-made" };
      },
      /link half-made/,
      true,
    ],
  ];
  for (const [name, installDependenciesForTicket, expected, leftBehind] of rows) {
    const f = upgradeFixture(t, { installDependenciesForTicket });
    const { status: _ignored, ...before } = worktreeFacts(f.worktree);
    assert.throws(() => f.upgradeWorkspace({ ticket: "T-1" }), expected, name);
    assert.deepEqual(f.state.written, [], `${name}: the plan still says lightweight`);
    assert.equal(fs.lstatSync(f.nodeModules, { throwIfNoEntry: false }) !== undefined, leftBehind, `${name}: node_modules`);
    assert.equal(fs.existsSync(f.markerFile), leftBehind, `${name}: marker`);
    const { status: _after, ...after } = worktreeFacts(f.worktree);
    assert.deepEqual(after, before, `${name}: local work is untouched`);
  }
});

test("COORD-1081: a node_modules that existed before, or appeared while the upgrade ran, is never removed", (t) => {
  let ref = null;
  const rows = [
    ["existed before, failed install", () => ({ status: "failed", reason: "offline" }), null, /offline/],
    ["existed before, install throws", () => { throw new Error("offline"); }, null, /offline/],
    ["existed before, manifest rewritten", (target) => {
      fs.writeFileSync(path.join(target.worktree, "package.json"), "{}\n");
      return { status: "private" };
    }, null, /changed a package manifest or lockfile/],
    ["appeared between claim and install", () => ({ status: "failed", reason: "offline" }), (name) => {
      if (name !== "marker-written") return;
      fs.mkdirSync(ref.nodeModules);
      fs.writeFileSync(path.join(ref.nodeModules, "keep.js"), "1\n");
    }, /offline/],
  ];
  for (const [name, install, checkpoint, expected] of rows) {
    const f = upgradeFixture(t, { installDependenciesForTicket: install, ...(checkpoint ? { checkpoint } : {}) });
    ref = f;
    if (!checkpoint) {
      fs.mkdirSync(f.nodeModules);
      fs.writeFileSync(path.join(f.nodeModules, "keep.js"), "1\n");
    }
    assert.throws(() => f.upgradeWorkspace({ ticket: "T-1" }), expected, name);
    assert.equal(fs.readFileSync(path.join(f.nodeModules, "keep.js"), "utf8"), "1\n", `${name}: the operator's files survive`);
    assert.ok(fs.existsSync(f.markerFile), `${name}: the marker stays until the operator resolves it`);
  }
});

test("COORD-1081: the only file the upgrade ever removes or overwrites is its own marker", (t) => {
  // Static: every filesystem call that can remove, overwrite or create sits in the marker store.
  const source = fs.readFileSync(path.join(__dirname, "workspace-mode.js"), "utf8");
  const store = source.slice(source.indexOf("function createMarkerStore"), source.indexOf("// A lingering marker"));
  const outside = source.replace(store, "");
  const mutators = /fs\.(rm|rmSync|rmdir|rmdirSync|unlink|unlinkSync|rename|renameSync|writeFile|writeFileSync|appendFile|appendFileSync|truncate|truncateSync|copyFile|copyFileSync|cp|cpSync|symlink|symlinkSync|link|linkSync|mkdir|mkdirSync|open|openSync|chmod|chmodSync|chown|chownSync|utimes|utimesSync)\b/;
  assert.equal(mutators.test(outside), false, "no mutating filesystem call outside the marker store");
  // No other way to reach the filesystem or a process: the module's imports are exactly these four, filesystem
  // access is one plain `fs` binding (no destructured imports, no fs.promises), and nothing executes a command.
  const requires = [...source.matchAll(/require\((["'])([^"']+)\1\)/g)].map((match) => match[2]).sort();
  assert.deepEqual(requires, ["./workspace-release-probes.js", "node:crypto", "node:fs", "node:path"]);
  assert.equal([...source.matchAll(/const fs = require\("node:fs"\);/g)].length, 1);
  assert.doesNotMatch(source, /\{[^}]*\}\s*=\s*require\((["'])(node:)?fs(\/promises)?\1\)/, "no destructured fs import");
  for (const forbidden of [/child_process/, /\bfs\.promises\b/, /fs\/promises/, /\bexec(Sync|File|FileSync)?\s*\(/,
    /\bspawn(Sync)?\s*\(/, /\bfork\s*\(/, /\bimport\s*\(/, /\beval\s*\(/, /new Function/, /process\.binding/, /\brm\s+-/]) {
    assert.doesNotMatch(source, forbidden, String(forbidden));
  }
  // Every use of the `fs` identifier is a call to one of these functions: no alias, no passing it around.
  const fsUses = source.replace(/const fs = require\("node:fs"\);/, "").match(/\bfs\b(?:\.\w+|\W)/g) || [];
  const allowedFs = ["readFileSync", "lstatSync", "realpathSync", "readdirSync", "openSync", "writeSync", "fsyncSync",
    "closeSync", "renameSync", "rmSync"].map((name) => `fs.${name}`);
  assert.deepEqual([...new Set(fsUses)].filter((use) => !allowedFs.includes(use)), [], "fs used only through the allowlist");
  // The only signal the module sends is 0, which probes a process and cannot affect it.
  assert.deepEqual(source.match(/\bkill\s*\([^)]*\)/g) || [], ["kill(pid, 0)"]);
  assert.equal((source.match(/process\.kill\(/g) || []).length, 1);
  assert.doesNotMatch(source, /process\[/);
  // Git is only ever asked to read.
  const gitCommands = [...source.matchAll(/gitTry\([^,]+,\s*\[\s*"([a-z-]+)"/g)].map((match) => match[1]);
  assert.ok(gitCommands.length >= 4);
  assert.deepEqual([...new Set(gitCommands)].sort(), ["ls-files", "rev-parse", "status"]);
  assert.deepEqual([...store.matchAll(/fs\.(\w+)/g)].map((match) => match[1]).sort(),
    ["closeSync", "fsyncSync", "openSync", "readFileSync", "renameSync", "rmSync", "writeSync"]);
  // Dynamic: across success, failure and refusal, every call is on the marker or its temporary file.
  const names = ["rmSync", "rmdirSync", "unlinkSync", "renameSync", "writeFileSync", "appendFileSync", "truncateSync",
    "copyFileSync", "symlinkSync", "linkSync", "cpSync", "chmodSync", "utimesSync"];
  const defaultInstall = (target) => {
    fs.mkdirSync(path.join(target.worktree, "node_modules", "pkg"), { recursive: true });
    return { status: "private" };
  };
  const seen = [];
  let watching = false;
  for (const name of names) {
    const original = fs[name];
    t.mock.method(fs, name, (...args) => { if (watching) seen.push([name, String(args[0]), typeof args[1] === "string" ? args[1] : ""]);
      return original(...args);
    });
  }
  const scenarios = [
    ["success", {}],
    ["failed install", { installDependenciesForTicket: (target) => { fs.mkdirSync(path.join(target.worktree, "node_modules")); return { status: "failed", reason: "x" }; } }],
    ["changed manifest", { installDependenciesForTicket: (target) => { fs.mkdirSync(path.join(target.worktree, "node_modules")); fs.writeFileSync(path.join(target.worktree, "package.json"), "{}"); return { status: "private" }; } }],
  ];
  for (const [name, overrides] of scenarios) {
    const inner = overrides.installDependenciesForTicket;
    const wrapped = {
      ...overrides,
      installDependenciesForTicket: (target) => {
        watching = false;
        try { return inner ? inner(target) : defaultInstall(target); } finally { watching = true; }
      },
    };
    const f = upgradeFixture(t, wrapped);
    watching = true;
    try { f.upgradeWorkspace({ ticket: "T-1" }); } catch { /* the failing scenarios throw */ }
    watching = false;
    for (const [call, first, second] of seen.splice(0)) {
      const touchesMarker = (value) => value === f.markerFile || value.startsWith(`${f.markerFile}.`);
      assert.ok(touchesMarker(first) && (second === "" || touchesMarker(second)), `${name}: ${call} ${first} ${second}`);
    }
  }
});

// COORD-1081: an interrupted upgrade must never be accepted as a finished one. A child process runs the
// real upgrade and SIGKILLs itself at a named point; the parent then retries against the same worktree.
const KILL_CHILD = `
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const cfg = JSON.parse(process.argv[1]);
const { createWorkspaceUpgrade } = require(cfg.module);
const die = (name) => { if (name === cfg.killAt) process.kill(process.pid, "SIGKILL"); };
const nm = path.join(cfg.worktree, "node_modules");
createWorkspaceUpgrade({
  fail: (m) => { throw new Error(m); },
  inferTicketStatus: () => "doing",
  stableIdempotencyKey: (...p) => p.join(":") + JSON.stringify(p[2]),
  withGovernanceMutation: (_m, fn) => fn(),
  readBoard: () => ({}),
  getTicketRef: () => ({ row: { ID: "T-1", Repo: "B", Status: "doing" } }),
  findLockForTicket: () => ({ worktree: cfg.worktree, branch: "agent/x-t1", started_at_utc: cfg.cycle }),
  assertTicketMutationOwnership: () => ({}),
  readPlanRecord: () => ({ governance: { workspace_mode: "lightweight", expected_outcome: "pr" } }),
  listGitWorktrees: () => [{ path: cfg.worktree, branch: "agent/x-t1" }],
  getRepoRoot: () => cfg.repo,
  coordRepoRoot: () => cfg.repo,
  gitTry: (cwd, args) => spawnSync("git", args, { cwd, encoding: "utf8" }),
  isRepoBackedCode: () => true,
  installDependenciesForTicket: () => {
    // An install that outlives its upgrade: a grandchild carrying the environment the upgrade set.
    if (cfg.orphan) fs.writeFileSync(cfg.pidFile, String(spawn("sleep", ["60"], { stdio: "ignore" }).pid));
    if (fs.existsSync(nm)) { die("during-install"); return { status: "private", reason: "preserving" }; }
    fs.mkdirSync(path.join(nm, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(nm, "pkg", "partial.js"), "1");
    die("during-install");
    fs.writeFileSync(path.join(nm, "pkg", "done.js"), "1");
    return { status: "private" };
  },
  setWorkspaceMode: () => { fs.writeFileSync(cfg.modeFile, "full"); },
  checkpoint: die,
}).upgradeWorkspace({ ticket: "T-1" });
`;

function killedUpgrade(t, killAt, { operatorNodeModules = false, orphan = false } = {}) {
  const f = upgradeFixture(t, {
    installDependenciesForTicket: (target) => {
      f.state.installs.push(target);
      const pkg = path.join(target.worktree, "node_modules", "pkg");
      fs.mkdirSync(pkg, { recursive: true });
      fs.writeFileSync(path.join(pkg, "done.js"), "1");
      return { status: "private" };
    },
  });
  const nm = f.nodeModules;
  if (operatorNodeModules) { fs.mkdirSync(nm); fs.writeFileSync(path.join(nm, "operator.js"), "mine\n"); }
  const modeFile = path.join(path.dirname(f.worktree), "mode.out");
  const pidFile = path.join(path.dirname(f.worktree), "orphan.pid");
  const status = () => gitFixture(f.worktree, ["status", "--porcelain=v1", "--untracked-files=all", "--ignored=no"]);
  const statusBefore = status();
  const { spawnSync } = require("node:child_process");
  const child = spawnSync(process.execPath, ["-e", KILL_CHILD, JSON.stringify({
    module: path.join(__dirname, "workspace-mode.js"), worktree: f.worktree, repo: f.repo, killAt, modeFile,
    cycle: f.state.cycle, orphan, pidFile,
  })], { encoding: "utf8" });
  if (orphan) t.after(() => { try { process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* gone */ } });
  assert.equal(child.signal, "SIGKILL", `the child must die at ${killAt}: ${child.stderr}`);
  if (fs.existsSync(modeFile)) f.state.plan = { governance: { workspace_mode: "full", expected_outcome: "pr" } };
  return { f, nm, markerFile: f.markerFile, status, statusBefore, pidFile };
}

test("COORD-1081: after a SIGKILL at each point the retry redoes, refuses or reports a no-op, and deletes nothing", (t) => {
  // killAt, marker left, node_modules left, how the retry ends
  const table = [
    ["before-marker", false, false, "redo"],
    ["marker-written", true, false, "redo"],
    ["during-install", true, true, "refuse"],
    ["installed", true, true, "refuse"],
    ["plan-flipped", true, true, "noop"],
  ];
  for (const [killAt, marker, hasNodeModules, outcome] of table) {
    const k = killedUpgrade(t, killAt);
    assert.equal(fs.existsSync(k.markerFile), marker, `${killAt}: marker after the kill`);
    assert.equal(fs.existsSync(k.nm), hasNodeModules, `${killAt}: node_modules after the kill`);
    assert.equal(k.status(), k.statusBefore, `${killAt}: the marker never shows in the working tree status`);
    if (outcome === "refuse") {
      const left = fs.readdirSync(path.join(k.nm, "pkg")).sort();
      assert.throws(() => k.f.upgradeWorkspace({ ticket: "T-1" }), /interrupted.*nothing was changed or deleted/s, killAt);
      assert.deepEqual(fs.readdirSync(path.join(k.nm, "pkg")).sort(), left, `${killAt}: nothing was deleted`);
      assert.ok(fs.existsSync(k.markerFile), `${killAt}: the marker stays for the operator`);
      assert.deepEqual([k.f.state.installs.length, k.f.state.written.length], [0, 0], killAt);
      // The manual step the message names: remove node_modules and the marker, then run it again.
      fs.rmSync(k.nm, { recursive: true });
      fs.rmSync(k.markerFile);
    }
    const result = k.f.upgradeWorkspace({ ticket: "T-1" });
    assert.equal(k.f.state.installs.length, outcome === "noop" ? 0 : 1, `${killAt}: installs`);
    assert.equal(result.workspace_mode, "full", killAt);
    assert.equal(result.upgraded, outcome !== "noop", killAt);
    assert.equal(fs.existsSync(k.markerFile), false, `${killAt}: the marker is cleared only after the retry finished`);
    if (outcome !== "noop") assert.ok(fs.existsSync(path.join(k.nm, "pkg", "done.js")), `${killAt}: dependencies are complete`);
    assert.equal(fs.existsSync(path.join(k.nm, "pkg", "partial.js")), outcome === "noop", killAt);
    assert.equal(k.status(), k.statusBefore, `${killAt}: local work is untouched`);
    assert.deepEqual(k.f.state.written, outcome === "noop" ? [] : [["T-1", "full"]], `${killAt}: plan written once`);
  }
});

test("COORD-1081: an install that outlived a killed upgrade is reported by pid and never signalled", (t) => {
  if (!fs.existsSync("/proc/self/environ")) return t.skip("needs /proc");
  const k = killedUpgrade(t, "during-install", { orphan: true });
  const orphan = Number(fs.readFileSync(k.pidFile, "utf8"));
  assert.equal(processAlive(orphan), true, "the orphaned install is still running");
  assert.throws(() => k.f.upgradeWorkspace({ ticket: "T-1" }), (error) => {
    assert.match(error.message, new RegExp(`an install may still be running \\(pid ${orphan}\\)`));
    assert.match(error.message, /it was not touched.*Nothing was changed or deleted/s);
    return true;
  });
  assert.equal(processAlive(orphan), true, "reporting never signals it");
  assert.ok(fs.existsSync(path.join(k.nm, "pkg", "partial.js")), "and deletes nothing");
  assert.deepEqual([k.f.state.installs.length, k.f.state.written.length], [0, 0]);
  // Once it is gone the ordinary refusal applies; the report is about processes, not about the marker.
  process.kill(orphan, "SIGKILL");
  const nap = new Int32Array(new SharedArrayBuffer(4));
  for (let waited = 0; processAlive(orphan) && waited < 3000; waited += 20) Atomics.wait(nap, 0, 0, 20);
  assert.throws(() => k.f.upgradeWorkspace({ ticket: "T-1" }), /interrupted.*nothing was changed or deleted/s);
});

test("COORD-1081: only a live process carrying the nonce counts as a running install", (t) => {
  if (!fs.existsSync("/proc/self/environ")) return t.skip("needs /proc");
  const { spawn } = require("node:child_process");
  const nonce = `nonce-${process.pid}-${Date.now()}`;
  const carrier = (value) => spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    stdio: "ignore", env: { ...process.env, [NONCE_ENV]: value },
  });
  const mine = carrier(nonce);
  const other = carrier("another");
  t.after(() => { for (const child of [mine, other]) { try { child.kill("SIGKILL"); } catch { /* gone */ } } });
  const nap = new Int32Array(new SharedArrayBuffer(4));
  const state = (pid) => {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat[stat.lastIndexOf(")") + 2];
  };
  for (let waited = 0; waited < 2000; waited += 20) {
    try { if (installProcesses(nonce).includes(mine.pid)) break; } catch { /* retry */ }
    Atomics.wait(nap, 0, 0, 20);
  }
  assert.deepEqual(installProcesses(nonce), [mine.pid], "the live carrier is found, the other nonce is not");
  assert.deepEqual(installProcesses(nonce, mine.pid), [], "the caller itself is never reported");
  mine.kill("SIGKILL");
  for (let waited = 0; state(mine.pid) !== "Z" && waited < 2000; waited += 10) Atomics.wait(nap, 0, 0, 10);
  assert.equal(state(mine.pid), "Z");
  assert.deepEqual(installProcesses(nonce), [], "a killed, unreaped carrier is a zombie, not a running install");
});

test("COORD-1081: the nonce match is exact, not a prefix of the value or of the variable name", (t) => {
  if (!fs.existsSync("/proc/self/environ")) return t.skip("needs /proc");
  const { spawn } = require("node:child_process");
  const carriers = [];
  const carry = (env) => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", env: { ...process.env, ...env } });
    carriers.push(child);
    return child;
  };
  t.after(() => { for (const child of carriers) { try { child.kill("SIGKILL"); } catch { /* gone */ } } });
  const longer = carry({ [NONCE_ENV]: "abcdef" });
  const renamed = carry({ [`X${NONCE_ENV}`]: "abc" });
  const exact = carry({ [NONCE_ENV]: "abc" });
  const nap = new Int32Array(new SharedArrayBuffer(4));
  for (let waited = 0; waited < 3000 && installProcesses("abc").length < 1; waited += 20) Atomics.wait(nap, 0, 0, 20);
  assert.deepEqual(installProcesses("abc"), [exact.pid], "only the exact value under the exact name");
  assert.ok(!installProcesses("abc").includes(longer.pid) && !installProcesses("abc").includes(renamed.pid));
  assert.deepEqual(installProcesses("abcdef"), [longer.pid]);
});

test("COORD-1081: a plan that is already full reports a marker it cannot clear and the manual step", (t) => {
  for (const [name, content, mentions] of [
    ["an unreadable marker", "{not json", /unreadable/],
    ["another ticket's marker", JSON.stringify({ version: 3, ticket: "T-2" }), /for T-2/],
  ]) {
    const f = upgradeFixture(t);
    f.state.plan = { governance: { workspace_mode: "full", expected_outcome: "pr" } };
    fs.writeFileSync(f.markerFile, content);
    const result = f.upgradeWorkspace({ ticket: "T-1" });
    assert.equal(result.upgraded, false, name);
    assert.equal(result.marker, f.markerFile, `${name}: the result names the marker`);
    const said = f.state.logs.find((line) => /already full/.test(line));
    assert.match(said, mentions, name);
    assert.ok(said.includes(f.markerFile), `${name}: names the file`);
    assert.match(said, /not touched; inspect it and remove it yourself/, name);
    assert.equal(fs.readFileSync(f.markerFile, "utf8"), content, `${name}: left alone`);
  }
});

test("COORD-1081: a symbolic link at node_modules is called what it is, never a partial install", (t) => {
  const k = killedUpgrade(t, "marker-written");
  const shared = path.join(path.dirname(k.f.worktree), "shared-link-target");
  fs.mkdirSync(shared);
  fs.symlinkSync(shared, k.nm, "dir");
  assert.throws(() => k.f.upgradeWorkspace({ ticket: "T-1" }), (error) => {
    assert.match(error.message, /is a symbolic link .*neither followed nor changed/);
    assert.doesNotMatch(error.message, /may be a partial|shown to be complete or yours/);
    return true;
  });
  // A failed install that leaves a link says the same.
  const f = upgradeFixture(t, {
    installDependenciesForTicket: (target) => {
      fs.symlinkSync(shared, path.join(target.worktree, "node_modules"), "dir");
      return { status: "failed", reason: "boom" };
    },
  });
  assert.throws(() => f.upgradeWorkspace({ ticket: "T-1" }), (error) => {
    assert.match(error.message, /is a symbolic link and was left alone \(neither followed nor changed\)/);
    assert.doesNotMatch(error.message, /may be partial/);
    return true;
  });
  assert.ok(fs.lstatSync(f.nodeModules).isSymbolicLink());
});

test("COORD-1081: an operator's own node_modules, from before or after an interrupted upgrade, is never deleted or taken over", (t) => {
  for (const [name, make] of [
    ["a directory made later", (nm) => {
      fs.mkdirSync(path.join(nm, "operator-pkg"), { recursive: true });
      fs.writeFileSync(path.join(nm, "operator-pkg", "x.js"), "mine\n");
    }],
    ["a link to a shared directory made later", (nm, shared) => { fs.symlinkSync(shared, nm, "dir"); }],
  ]) {
    const k = killedUpgrade(t, "marker-written");
    const shared = path.join(path.dirname(k.f.worktree), "shared-nm");
    fs.mkdirSync(path.join(shared, "p"), { recursive: true });
    fs.writeFileSync(path.join(shared, "p", "f.js"), "shared\n");
    make(k.nm, shared);
    assert.throws(() => k.f.upgradeWorkspace({ ticket: "T-1" }), /interrupted.*nothing was changed or deleted/s, name);
    assert.ok(fs.existsSync(k.markerFile), `${name}: marker kept`);
    assert.deepEqual([k.f.state.installs.length, k.f.state.written.length], [0, 0], name);
    if (name.startsWith("a directory")) assert.equal(fs.readFileSync(path.join(k.nm, "operator-pkg", "x.js"), "utf8"), "mine\n");
    else {
      assert.ok(fs.lstatSync(k.nm).isSymbolicLink(), "the link is still there");
      assert.equal(fs.readFileSync(path.join(shared, "p", "f.js"), "utf8"), "shared\n");
    }
  }
  // One the operator had before the upgrade: the retry refuses until the operator clears the marker, then keeps it.
  const before = killedUpgrade(t, "during-install", { operatorNodeModules: true });
  assert.throws(() => before.f.upgradeWorkspace({ ticket: "T-1" }), /interrupted/);
  assert.equal(fs.readFileSync(path.join(before.nm, "operator.js"), "utf8"), "mine\n");
  fs.rmSync(before.markerFile);
  before.f.upgradeWorkspace({ ticket: "T-1" });
  assert.equal(fs.readFileSync(path.join(before.nm, "operator.js"), "utf8"), "mine\n");
});

test("COORD-1081: a marker that is not provably this ticket, checkout and cycle refuses", (t) => {
  const rows = [
    ["another ticket", (m) => { m.ticket = "T-2"; }],
    ["another worktree path", (m) => { m.worktree = "/elsewhere/wt"; }],
    ["another checkout of the same path", (m) => { m.checkout = { ...m.checkout, ino: "1" }; }],
    ["another start cycle", (m) => { m.cycle = "2020-01-01T00:00:00.000Z"; }],
    ["an old marker version", (m) => { m.version = 2; }],
    ["an unknown marker version", (m) => { m.version = 99; }],
    ["a running upgrade", (m) => { m.pid = process.ppid; }, /already running.*remove .* and run it again/s],
    ["an unreadable marker", () => "{not json"],
  ];
  for (const [name, change, expected = /interrupted.*nothing was changed or deleted/s] of rows) {
    // Killed before the install: no node_modules exists, so only the marker itself can cause the refusal.
    const k = killedUpgrade(t, "marker-written");
    assert.equal(fs.existsSync(k.nm), false);
    const marker = JSON.parse(fs.readFileSync(k.markerFile, "utf8"));
    const edited = change(marker);
    fs.writeFileSync(k.markerFile, typeof edited === "string" ? edited : JSON.stringify(marker));
    assert.throws(() => k.f.upgradeWorkspace({ ticket: "T-1" }), expected, name);
    assert.ok(fs.existsSync(k.markerFile), `${name}: marker kept`);
    assert.deepEqual([k.f.state.installs.length, k.f.state.written.length], [0, 0], name);
  }
});

test("COORD-1081: a process that was killed and not yet reaped does not count as a running upgrade", (t) => {
  if (!fs.existsSync("/proc/self/stat")) return t.skip("needs /proc");
  const { spawn } = require("node:child_process");
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  t.after(() => { try { child.kill("SIGKILL"); } catch { /* already gone */ } });
  assert.equal(processAlive(child.pid), true, "a live process counts");
  child.kill("SIGKILL");
  // This thread does not return to the event loop, so the child stays a zombie until the loop reaps it.
  const state = () => {
    const stat = fs.readFileSync(`/proc/${child.pid}/stat`, "utf8");
    return stat[stat.lastIndexOf(")") + 2];
  };
  const nap = new Int32Array(new SharedArrayBuffer(4));
  for (let waited = 0; state() !== "Z" && waited < 2000; waited += 10) Atomics.wait(nap, 0, 0, 10);
  assert.equal(state(), "Z");
  assert.equal(processAlive(child.pid), false, "a zombie is not running");
  assert.equal(processAlive(2 ** 22 + 12345), false, "a missing process is not running");
});

test("COORD-1081: a lingering marker is readable for status and doctor, and none is reported for a clean worktree", (t) => {
  const f = upgradeFixture(t);
  assert.equal(readUpgradeMarker(f.services.gitTry, f.worktree), null);
  const k = killedUpgrade(t, "during-install");
  const found = readUpgradeMarker(k.f.services.gitTry, k.f.worktree);
  assert.equal(found.record.version, 3);
  assert.equal(found.file, k.markerFile);
  assert.equal(readUpgradeMarker(k.f.services.gitTry, path.join(os.tmpdir(), "no-such-worktree-1081")), null);
});

test("COORD-1081: the upgrade refuses unless the ticket, lock, outcome and worktree all line up", (t) => {
  const refusals = [
    ["no ticket flag", () => {}, /requires --ticket/, {}],
    ["ticket is not doing", (f) => { f.row.Status = "review"; }, /must be doing to upgrade/],
    ["no lock", (f) => { f.services.findLockForTicket = () => null; }, /has no ticket lock/],
    [
      "another owner",
      (f) => { f.services.assertTicketMutationOwnership = () => { throw new Error("owned by someone else"); }; },
      /owned by someone else/,
    ],
    [
      "outcome is still issue",
      (f) => { f.state.plan = { governance: { workspace_mode: "lightweight", expected_outcome: "issue" } }; },
      /update-plan T-1 --expected-outcome pr/,
    ],
    [
      "lock names another branch",
      (f) => { f.services.findLockForTicket = () => ({ worktree: f.worktree, branch: "agent/other" }); },
      /not the registered worktree of branch agent\/other/,
    ],
    [
      "lock names an unregistered path",
      (f) => { f.services.findLockForTicket = () => ({ worktree: "/nonexistent/wt", branch: "agent/x-t1" }); },
      /not the registered worktree/,
    ],
  ];
  for (const [name, arrange, expected, options = { ticket: "T-1" }] of refusals) {
    const f = upgradeFixture(t);
    arrange(f);
    assert.throws(() => f.upgradeWorkspace(options), expected, name);
    assert.deepEqual([f.state.installs.length, f.state.written.length], [0, 0], `${name}: nothing was installed or recorded`);
  }
});

test("COORD-1081: upgrading a workspace that is already full is a recorded no-op", (t) => {
  const f = upgradeFixture(t);
  f.state.plan = { governance: { expected_outcome: "pr" } };
  assert.deepEqual(f.upgradeWorkspace({ ticket: "T-1" }), { ticket: "T-1", upgraded: false, workspace_mode: "full" });
  assert.deepEqual([f.state.installs.length, f.state.written.length], [0, 0]);
});

test("COORD-1081: the public command upgrades a live lightweight ticket without losing local work", (t) => {
  const { executeCommand, __testing } = require("./governance.js");
  // A doing issue ticket recorded lightweight, holding a local-only commit and an uncommitted edit.
  const f = createWorkspaceReleaseFixture(t, {
    ticketId: "MSRV-1081", status: "doing", lease: true, prState: "NONE", remoteBranch: false,
    outcome: "issue", workspaceMode: "lightweight", dirty: true, unpushed: true,
  });
  // The fixture's session is bound to the ticket owner by its thread id.
  const env = { ...process.env, CLAUDE_SESSION_ID: "coord003-thread" };
  for (const key of Object.keys(env)) if (/_(?:SESSION|THREAD|INSTANCE)_ID$/.test(key) && key !== "CLAUDE_SESSION_ID") delete env[key];
  const run = (args) => executeCommand(args, { env });
  const facts = () => ({
    head: gitFixture(f.worktreePath, ["rev-parse", "HEAD"]),
    status: gitFixture(f.worktreePath, ["status", "--porcelain=v1", "--untracked-files=all"]),
    draft: fs.readFileSync(path.join(f.worktreePath, "draft.txt"), "utf8"),
    log: gitFixture(f.worktreePath, ["log", "--format=%H %s"]),
  });
  const before = facts();
  assert.match(before.log, /local-only work/);
  const planFile = path.join(f.coordRoot, ".runtime", "plans", "MSRV-1081.json");
  const mode = () => JSON.parse(fs.readFileSync(planFile, "utf8")).governance.workspace_mode;
  assert.equal(mode(), "lightweight");

  const early = run(["workspaces", "upgrade", "--ticket", "MSRV-1081"]);
  assert.equal(early.ok, false);
  assert.match(early.error || early.stderr, /--expected-outcome pr/, "the outcome must be recorded as pr first");
  assert.equal(mode(), "lightweight");
  assert.deepEqual(facts(), before);

  const outcome = run(["update-plan", "MSRV-1081", "--expected-outcome", "pr"]);
  assert.equal(outcome.ok, true, outcome.error || outcome.stderr);
  const upgraded = run(["workspaces", "upgrade", "--ticket", "MSRV-1081"]);
  assert.equal(upgraded.ok, true, upgraded.error || upgraded.stderr);
  assert.equal(mode(), "full");
  assert.deepEqual(facts(), before, "every commit, edit and file survives the upgrade");
  const again = run(["workspaces", "upgrade", "--ticket", "MSRV-1081"]);
  assert.equal(again.ok, true, "repeating a completed upgrade is a harmless replay");
  assert.equal(mode(), "full");
  assert.match(again.stdout, /already full; nothing to upgrade/, "and it says so");
  const journal = __testing.readGovernanceEventLog()
    .filter((event) => event.command === "workspaces-upgrade" && event.result === "succeeded");
  assert.ok(journal.length >= 2, "the claim and the finish of the upgrade are each journaled");
  assert.equal(new Set(journal.map((event) => event.details?.idempotency_key)).size, journal.length);
  const refused = run(["update-plan", "MSRV-1081", "--workspace-mode", "full"]);
  assert.equal(refused.ok, false, "update-plan cannot rewrite the mode");
  assert.match(refused.error || refused.stderr, /update-plan does not accept --workspace-mode/);
});

// The whole production path in a disposable governed workspace: real start, plan record, worktree, upgrade.
test("COORD-1081: gov start offers and records the lightweight workspace, pr tickets are unchanged, and the upgrade completes it", (t) => {
  const { spawnSync } = require("node:child_process");
  const { createIsolatedGovernanceWorkspace } = require("./fixtures/isolated-governance-workspace.js");
  const ws = createIsolatedGovernanceWorkspace({ prefix: "coord1081-start-" });
  t.after(() => ws.cleanup());
  fs.writeFileSync(path.join(ws.coord, "project.config.js"),
    'module.exports={workspaceModes:["full","lightweight"],repos:{B:{path:"backend",integrationBranch:"dev"}}};\n');
  const rootGit = (...args) => gitFixture(ws.root, args);
  rootGit("add", ".");
  rootGit("commit", "-q", "-m", "enable lightweight workspaces");
  const thread = "thread-coord1081";
  const gov = (args) => {
    const env = { ...process.env, CODEX_THREAD_ID: thread };
    delete env.COORD_SESSION_ID;
    delete env.COORD_PROJECT_CONFIG; // this workspace's own project.config.js must apply
    const result = spawnSync(process.execPath, [path.join(ws.coord, "scripts/governance.js"), ...args], { cwd: ws.root, env, encoding: "utf8" });
    return { status: result.status, out: `${result.stdout || ""}${result.stderr || ""}` };
  };
  const ok = (args) => {
    const result = gov(args);
    assert.equal(result.status, 0, `gov ${args.join(" ")} failed: ${result.out}`);
    return result.out;
  };
  ok(["agentid", "--assign"]);
  const fileTicket = (id) => {
    ok(["file-ticket", id, "--repo", "X", "--type", "chore", "--pri", "P2", "--description", `COORD-1081 fixture ${id}`, "--with-prompt"]);
    const body = path.join(ws.root, `${id}-body.md`);
    fs.writeFileSync(body, `# ${id}: fixture\n\n## Acceptance Criteria\n\n- ${id} completes its fixture lane.\n`);
    ok(["register-prompt", id, "--body-file", body]);
  };
  const plan = (id) => JSON.parse(fs.readFileSync(path.join(ws.coord, ".runtime", "plans", `${id}.json`), "utf8")).governance;
  const lock = (id) => JSON.parse(fs.readFileSync(path.join(ws.coord, ".runtime", "locks", `${id}.lock`), "utf8"));

  fileTicket("DEBT-10811");
  const lightweight = ok(["start", "DEBT-10811", "--base", "dev", "--expected-outcome", "issue"]);
  assert.match(lightweight, /workspace mode: lightweight/);
  assert.match(lightweight, /workspaces upgrade --ticket DEBT-10811/);
  assert.deepEqual([plan("DEBT-10811").expected_outcome, plan("DEBT-10811").workspace_mode], ["issue", "lightweight"]);
  const worktree = lock("DEBT-10811").worktree;
  assert.ok(fs.existsSync(path.join(worktree, "coord", "GOVERNANCE.md")), "the lightweight workspace is a complete checkout");
  assert.equal(fs.existsSync(path.join(worktree, "node_modules")), false);
  assert.ok(gitFixture(ws.root, ["worktree", "list"]).includes(worktree), "it is a registered worktree");

  fileTicket("DEBT-10812");
  const pr = ok(["start", "DEBT-10812", "--base", "dev"]);
  assert.doesNotMatch(pr, /workspace mode/);
  assert.equal(plan("DEBT-10812").workspace_mode, undefined, "a pr ticket records no workspace mode");
  fileTicket("DEBT-10813");
  const refused = gov(["start", "DEBT-10813", "--base", "dev", "--workspace-mode", "lightweight"]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.out, /needs an issue or analysis expected outcome/);

  // Work in the lightweight workspace, then the outcome becomes pr.
  fs.writeFileSync(path.join(worktree, "note.txt"), "analysis notes\n");
  gitFixture(worktree, ["add", "note.txt"]);
  gitFixture(worktree, ["commit", "-q", "-m", "note"]);
  fs.writeFileSync(path.join(worktree, "scratch.txt"), "uncommitted\n");
  const head = gitFixture(worktree, ["rev-parse", "HEAD"]);
  assert.match(gov(["workspaces", "upgrade", "--ticket", "DEBT-10811"]).out, /--expected-outcome pr/);
  ok(["update-plan", "DEBT-10811", "--expected-outcome", "pr"]);
  ok(["workspaces", "upgrade", "--ticket", "DEBT-10811"]);
  assert.equal(plan("DEBT-10811").workspace_mode, "full");
  assert.equal(gitFixture(worktree, ["rev-parse", "HEAD"]), head);
  assert.equal(fs.readFileSync(path.join(worktree, "scratch.txt"), "utf8"), "uncommitted\n");
  assert.equal(fs.readFileSync(path.join(worktree, "note.txt"), "utf8"), "analysis notes\n");
});

// COORD-1115: the paths of the workspace upgrade that only show when git, the lock, the plan or the
// platform misbehave. Each asserts what the operator sees or what stays on disk.
const failGit = (real, predicate, answer = { status: 1, stdout: "" }) => (cwd, args) => (predicate(args) ? answer : real(cwd, args));
const isLsFilesZ = (args) => args[0] === "ls-files" && args.includes("--cached");
const isHead = (args) => args[0] === "rev-parse" && args[1] === "HEAD";

test("COORD-1115: a git state that cannot be read refuses before anything is changed", (t) => {
  const cases = [
    ["the file listing fails", isLsFilesZ, { status: 1, stdout: "" }],
    ["the file listing is missing", isLsFilesZ, null],
    ["git status fails", (args) => args[0] === "status", { status: 1, stdout: "" }],
    ["the index flags fail", (args) => args[0] === "ls-files" && args[1] === "-v", { status: 1, stdout: "" }],
    ["HEAD cannot be resolved", isHead, null],
  ];
  for (const [name, predicate, answer] of cases) {
    const f = upgradeFixture(t);
    f.services.gitTry = failGit(f.services.gitTry, predicate, answer);
    assert.throws(() => f.upgradeWorkspace({ ticket: "T-1" }), /Cannot read the git state of .*nothing was changed/, name);
    assert.deepEqual([f.state.installs.length, f.state.written.length], [0, 0], `${name}: nothing was installed or recorded`);
    assert.equal(fs.existsSync(f.markerFile), false, `${name}: no marker was written`);
  }
});

test("COORD-1115: an install file that is missing, a dangling link or unreadable is part of the install digest", (t) => {
  // A lockfile that is a dangling link at the claim (listed, cannot be read) and a real file after the install.
  const f = upgradeFixture(t, {
    installDependenciesForTicket: (target) => {
      fs.mkdirSync(path.join(target.worktree, "node_modules"));
      fs.rmSync(path.join(target.worktree, "package-lock.json"));
      fs.writeFileSync(path.join(target.worktree, "package-lock.json"), "{}\n");
      return { status: "private" };
    },
  });
  fs.symlinkSync(path.join(f.worktree, "no-such-target"), path.join(f.worktree, "package-lock.json"));
  assert.throws(() => f.upgradeWorkspace({ ticket: "T-1" }), /changed a package manifest or lockfile/);
  assert.deepEqual(f.state.written, []);
  assert.ok(fs.existsSync(f.markerFile), "the marker stays");

  // A manifest the process cannot read at the claim that becomes readable during the install.
  if (process.getuid && process.getuid() === 0) return;
  const g = upgradeFixture(t, {
    installDependenciesForTicket: (target) => {
      fs.mkdirSync(path.join(target.worktree, "node_modules"));
      fs.chmodSync(path.join(target.worktree, "package.json"), 0o644);
      return { status: "private" };
    },
  });
  fs.writeFileSync(path.join(g.worktree, "package.json"), "{}\n");
  fs.chmodSync(path.join(g.worktree, "package.json"), 0o000);
  assert.throws(() => g.upgradeWorkspace({ ticket: "T-1" }), /changed a package manifest or lockfile/);
  assert.deepEqual(g.state.written, []);
});

test("COORD-1115: a missing head output is not a moved head", (t) => {
  const f = upgradeFixture(t);
  f.services.gitTry = failGit(f.services.gitTry, isHead, { status: 0, stdout: undefined });
  const result = f.upgradeWorkspace({ ticket: "T-1" });
  assert.equal(result.upgraded, true);
  assert.equal("head_moved" in result, false);
});

test("COORD-1115: a git status that stops working after the install only drops the report of other changes", (t) => {
  let installed = false;
  const f = upgradeFixture(t, {
    installDependenciesForTicket: (target) => {
      fs.mkdirSync(path.join(target.worktree, "node_modules"));
      fs.writeFileSync(path.join(target.worktree, "notes-during.txt"), "n\n");
      installed = true;
      return { status: "private" };
    },
  });
  f.services.gitTry = (cwd, args) => (installed && args[0] === "status" ? { status: 1, stdout: "" } : gitFixtureSpawn(cwd, args));
  const result = f.upgradeWorkspace({ ticket: "T-1" });
  assert.equal(result.upgraded, true);
  assert.equal("changed_during_install" in result, false, "nothing can be reported without a readable status");
  assert.deepEqual(f.state.written, [["T-1", "full"]]);
});

test("COORD-1115: a failing record of the full mode leaves the install and the marker and says what to do", (t) => {
  const f = upgradeFixture(t, {
    setWorkspaceMode: () => { throw new Error("plan is locked"); },
  });
  assert.throws(() => f.upgradeWorkspace({ ticket: "T-1" }), (error) => {
    assert.match(error.message, /Recording the full workspace for T-1 failed: plan is locked\./);
    assert.match(error.message, /nothing was deleted/);
    assert.ok(error.message.includes(f.markerFile), "names the marker to remove");
    return true;
  });
  assert.ok(fs.existsSync(path.join(f.nodeModules, "pkg", "index.js")), "the install stays");
  assert.ok(fs.existsSync(f.markerFile), "the marker stays");
  assert.equal(f.state.plan.governance.workspace_mode, "lightweight", "the plan still says lightweight");
});

test("COORD-1115: a failed install without a reason is reported as an unknown failure", (t) => {
  const f = upgradeFixture(t, { installDependenciesForTicket: () => ({ status: "failed" }) });
  assert.throws(() => f.upgradeWorkspace({ ticket: "T-1" }), /failed: unknown failure\. The lightweight workspace is unchanged\./);
  assert.equal(fs.existsSync(f.markerFile), false, "nothing was left on disk, so the marker is cleared");
  assert.deepEqual(f.state.written, []);
});

test("COORD-1115: an install that reports nothing is recorded as unchanged", (t) => {
  const f = upgradeFixture(t, { installDependenciesForTicket: () => undefined });
  const result = f.upgradeWorkspace({ ticket: "T-1" });
  assert.equal(result.install_status, "unchanged");
  assert.equal(result.installed, false);
  assert.match(f.state.logs.join("\n"), /no dependencies were installed/);
});

test("COORD-1115: an injected lstat answers for node_modules and a repository that is not repo backed gets no root", (t) => {
  const targets = [];
  const f = upgradeFixture(t, {
    isRepoBackedCode: () => false,
    installDependenciesForTicket: (target) => { targets.push(target); return { status: "private" }; },
  });
  f.upgradeWorkspace({ ticket: "T-1" });
  assert.equal(targets[0].repoRoot, null, "a coord-only code gets no repository root");
  const seen = [];
  const g = upgradeFixture(t, {
    lstat: (target) => { seen.push(target); return { isSymbolicLink: () => false }; },
    installDependenciesForTicket: () => ({ status: "failed", reason: "x" }),
  });
  assert.throws(() => g.upgradeWorkspace({ ticket: "T-1" }), /node_modules exists and was left in place/);
  assert.deepEqual(seen, [g.nodeModules], "the injected lstat answered for node_modules");
});

test("COORD-1115: the coord repository root is used for a coord ticket and a vanished worktree entry is skipped", (t) => {
  const f = upgradeFixture(t);
  let coordAsked = 0;
  f.row.Repo = "X";
  const real = f.services.listGitWorktrees;
  f.services.getRepoRoot = () => { throw new Error("a coord ticket never asks for a product repo"); };
  f.services.coordRepoRoot = () => { coordAsked += 1; return f.repo; };
  f.services.listGitWorktrees = (cwd) => [{ path: "/nonexistent/gone-worktree", branch: null }, ...real(cwd)];
  const result = f.upgradeWorkspace({ ticket: "T-1" });
  assert.equal(result.upgraded, true, "the vanished entry did not stop the match of the real worktree");
  assert.ok(coordAsked > 0);
});

test("COORD-1115: a lock without a start cycle or a plan without an outcome still upgrades, and the marker records no cycle", (t) => {
  let marker = null;
  const f = upgradeFixture(t, {
    installDependenciesForTicket: (target) => {
      marker = JSON.parse(fs.readFileSync(f.markerFile, "utf8"));
      fs.mkdirSync(path.join(target.worktree, "node_modules"));
      return { status: "private" };
    },
  });
  f.services.findLockForTicket = () => ({ worktree: f.worktree, branch: "agent/x-t1" });
  f.state.plan = { governance: { workspace_mode: "lightweight" } };
  const result = f.upgradeWorkspace({ ticket: "T-1" });
  assert.equal(result.upgraded, true);
  assert.equal(marker.cycle, null);
  assert.equal(marker.ticket, "T-1");
});

test("COORD-1115: an unknown ticket, a lock without a worktree or a branch, and a missing plan are each handled", (t) => {
  const f = upgradeFixture(t);
  f.services.getTicketRef = () => null;
  assert.throws(() => f.upgradeWorkspace({ ticket: "T-9" }), /Unknown ticket "T-9"/);

  const noBranch = upgradeFixture(t);
  noBranch.services.findLockForTicket = () => ({ worktree: noBranch.worktree });
  assert.throws(() => noBranch.upgradeWorkspace({ ticket: "T-1" }), /not the registered worktree of branch \(none\)/);

  const noWorktree = upgradeFixture(t);
  noWorktree.services.findLockForTicket = () => ({ branch: "agent/x-t1" });
  assert.throws(() => noWorktree.upgradeWorkspace({ ticket: "T-1" }), /workspace \(none\) is not the registered worktree of branch agent\/x-t1/);

  // No plan record at all reads as a full workspace, and a lock without a worktree has no marker to report.
  const noPlan = upgradeFixture(t);
  noPlan.services.readPlanRecord = () => undefined;
  noPlan.services.findLockForTicket = () => ({ branch: "agent/x-t1" });
  assert.deepEqual(noPlan.upgradeWorkspace({ ticket: "T-1" }), { ticket: "T-1", upgraded: false, workspace_mode: "full" });
  assert.deepEqual([noPlan.state.installs.length, noPlan.state.written.length], [0, 0]);
});

test("COORD-1115: a marker without a nonce has no orphan to look for and the retry proceeds", (t) => {
  const k = killedUpgrade(t, "marker-written");
  const marker = JSON.parse(fs.readFileSync(k.markerFile, "utf8"));
  delete marker.nonce;
  fs.writeFileSync(k.markerFile, JSON.stringify(marker));
  let looked = false;
  k.f.services.installProcesses = () => { looked = true; return [1]; };
  const result = k.f.upgradeWorkspace({ ticket: "T-1" });
  assert.equal(looked, false, "no nonce, no search of other processes");
  assert.equal(result.upgraded, true);
  assert.equal(fs.existsSync(k.markerFile), false);
});

test("COORD-1115: a marker location git cannot answer reports no lingering marker", (t) => {
  const f = upgradeFixture(t);
  assert.equal(readUpgradeMarker(() => null, f.worktree), null);
  assert.equal(readUpgradeMarker(() => ({ status: 1, stdout: "" }), f.worktree), null);
  assert.equal(readUpgradeMarker(() => ({ status: 0, stdout: undefined }), f.worktree), null);
});

test("COORD-1115: a worktree that cannot be inspected raises the filesystem error and leaves the marker", (t) => {
  if (process.getuid && process.getuid() === 0) return t.skip("root can inspect any directory");
  const f = upgradeFixture(t, {
    installDependenciesForTicket: (target) => {
      fs.chmodSync(target.worktree, 0o600);
      return { status: "failed", reason: "boom" };
    },
  });
  t.after(() => { try { fs.chmodSync(f.worktree, 0o755); } catch { /* gone */ } });
  assert.throws(() => f.upgradeWorkspace({ ticket: "T-1" }), (error) => error.code === "EACCES");
  fs.chmodSync(f.worktree, 0o755);
  assert.ok(fs.existsSync(f.markerFile), "the marker stays for the operator");
});

test("COORD-1115: a /proc that cannot be listed finds no install, and an unreadable stat counts as alive", (t) => {
  const realList = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (target, ...rest) => {
    if (target === "/proc") throw Object.assign(new Error("no /proc"), { code: "ENOENT" });
    return realList(target, ...rest);
  });
  assert.deepEqual(installProcesses("any-nonce"), []);
  const realRead = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (target, ...rest) => {
    if (target === `/proc/${process.pid}/stat`) throw Object.assign(new Error("hidden"), { code: "EACCES" });
    return realRead(target, ...rest);
  });
  assert.equal(processAlive(process.pid), true, "a running process whose state cannot be read still counts as running");
});
