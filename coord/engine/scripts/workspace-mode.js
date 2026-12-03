"use strict";

// COORD-1081: the workspace mode of a ticket worktree. A lightweight workspace is the SAME full
// checkout (every file, lock, branch and worktree registration is identical) with no dependency
// install; it is for tickets whose recorded outcome is issue or analysis. The mode lives in the
// existing plan governance state (governance.workspace_mode); there is no second store.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { checkoutIdentity } = require("./workspace-release-probes.js");

const WORKSPACE_MODES = Object.freeze(["full", "lightweight"]);
const LIGHTWEIGHT_OUTCOMES = Object.freeze(["issue", "analysis"]);

function isWorkspaceMode(value) {
  return WORKSPACE_MODES.includes(value);
}

// project.config.js `workspaceModes`: the modes a project allows. Absent means ["full"] only, so a
// project that has not opted in sees no change. "full" is always required.
function allowedWorkspaceModes(configured) {
  if (configured === undefined || configured === null) return ["full"];
  if (!Array.isArray(configured) || !configured.includes("full") || !configured.every(isWorkspaceMode)) {
    throw new Error("project.config.js workspaceModes must be an array of " +
      `${WORKSPACE_MODES.join(" and ")} that includes "full".`);
  }
  return [...new Set(configured)];
}

// Chooses the mode start records. `requested` is --workspace-mode (null when absent) and `recorded`
// a mode already on the plan. A pr ticket is always full. Lightweight is offered, and used unless
// the caller asks for full, only for issue or analysis outcomes in a project that allows it.
function resolveWorkspaceMode({ outcome, requested = null, recorded = null, allowed = ["full"], fail }) {
  if (requested !== null && !isWorkspaceMode(requested)) {
    fail(`--workspace-mode must be one of ${WORKSPACE_MODES.join(" or ")}; received "${requested}".`);
  }
  const eligible = LIGHTWEIGHT_OUTCOMES.includes(outcome);
  if (requested === "lightweight") {
    if (!eligible) {
      fail("--workspace-mode lightweight needs an issue or analysis expected outcome; " +
        `this ticket's outcome is ${outcome}, so it gets a full workspace.`);
    }
    if (!allowed.includes("lightweight")) {
      fail("--workspace-mode lightweight is not allowed by this project (project.config.js workspaceModes).");
    }
  }
  const offered = eligible && allowed.includes("lightweight") && recorded !== "full";
  const mode = requested || (offered ? "lightweight" : "full");
  return { mode, record: requested !== null || mode === "lightweight" };
}

// The one dependency-provisioning decision, shared by start and the upgrade: a lightweight
// workspace installs nothing, a full one runs the project's install.
function provisionDependencies({ mode, target, install }) {
  if (mode === "lightweight") return { status: "skipped", reason: "lightweight workspace installs no dependencies" };
  return install(target);
}

// What a dependency install can change, and how the upgrade treats each kind (the rule):
//  1. Resolution files: the package manifests, lockfiles and package-manager configuration that decide what an
//     install resolves and runs (package.json, package-lock.json, npm-shrinkwrap.json, pnpm-lock.yaml,
//     pnpm-workspace.yaml, .pnpmfile.cjs, yarn.lock, .yarnrc, .yarnrc.yml, .yarn/releases and .yarn/plugins,
//     .npmrc, bunfig.toml, bun.lock, bun.lockb), anywhere in the worktree, tracked or not, outside node_modules.
//     Their content is compared from before the install to the end of it; a difference REFUSES the upgrade.
//  2. Everything else outside node_modules (tracked files, untracked files, index flags such as skip-worktree):
//     `git status` and `git ls-files -v` are compared the same way. A difference is only REPORTED, naming the
//     paths: an operator editing or committing during a long install is legitimate and never blocks, and the
//     upgrade never reverts anything. Limit: a file that was already modified before the install and is modified
//     again keeps the same status line, so a further change to it is not seen; ignored files are not reported at all.
//  3. HEAD is not compared for refusal. If it moved while the install ran (someone committed), the old and new
//     commit are reported in the output, the journal details and the result (`head_moved`).
// Orphan detection (an install that outlived a killed upgrade) rides on an environment variable the install
// inherits; the host dependency-cache builder runs with its own allowlisted environment, so an orphan of THAT
// path is not detected.
// Whether the checkout is still this ticket's is a separate check (the registered worktree of the lock's branch).
const INSTALL_FILES = new Set([
  "package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".pnpmfile.cjs",
  "yarn.lock", ".yarnrc", ".yarnrc.yml", ".npmrc", "bunfig.toml", "bun.lock", "bun.lockb",
]);
const YARN_CONFIG_DIR = /(^|\/)\.yarn\/(releases|plugins)\//;
const outsideNodeModules = (name) => !name.split("/").includes("node_modules");
const isInstallFile = (name) => outsideNodeModules(name) &&
  (INSTALL_FILES.has(path.basename(name)) || YARN_CONFIG_DIR.test(name));

function installFilesDigest(gitTry, worktree) {
  const listed = gitTry(worktree, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  if (!listed || listed.status !== 0) return null;
  const digests = {};
  for (const name of String(listed.stdout).split("\0")) {
    if (!name || !isInstallFile(name)) continue;
    try {
      digests[name] = crypto.createHash("sha256").update(fs.readFileSync(path.join(worktree, name))).digest("hex");
    } catch (error) {
      digests[name] = error.code === "ENOENT" ? "absent" : "unreadable";
    }
  }
  return JSON.stringify(Object.keys(digests).sort().map((name) => [name, digests[name]]));
}

function headOf(gitTry, worktree) {
  const head = gitTry(worktree, ["rev-parse", "HEAD"]);
  return head?.status === 0 ? String(head.stdout || "").trim() : null;
}

function workspaceSurface(gitTry, worktree) {
  const status = gitTry(worktree, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=no"]);
  const flags = gitTry(worktree, ["ls-files", "-v", "-z"]);
  if (!status || status.status !== 0 || !flags || flags.status !== 0) return null;
  const entries = String(status.stdout).split("\0").filter((entry) => entry && outsideNodeModules(entry.slice(3)));
  const tracked = String(flags.stdout).split("\0").filter((entry) => entry && outsideNodeModules(entry.slice(2)));
  return { entries: new Set(entries), flags: new Map(tracked.map((entry) => [entry.slice(2), entry[0]])) };
}

// The paths whose `git status` line or `ls-files -v` flag differ between two surfaces.
function surfaceChanges(before, after) {
  const paths = new Set();
  for (const entry of [...before.entries, ...after.entries]) {
    if (!before.entries.has(entry) || !after.entries.has(entry)) paths.add(entry.slice(3));
  }
  for (const name of new Set([...before.flags.keys(), ...after.flags.keys()])) {
    if (before.flags.get(name) !== after.flags.get(name)) paths.add(name);
  }
  return [...paths].sort();
}

function lstatOrNull(target) {
  try { return fs.lstatSync(target); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

// The in-progress record of an upgrade lives in the worktree's private git directory, so it never
// shows in `git status` and is never committed. It is written before the install starts and removed
// only after the plan says full (or when the failed install left nothing on disk). It is the only file
// the upgrade ever removes or overwrites.
const MARKER_NAME = "coord-workspace-upgrade.json";
const MARKER_VERSION = 3;

function createMarkerStore(gitTry, worktree) {
  const located = gitTry(worktree, ["rev-parse", "--path-format=absolute", "--git-path", MARKER_NAME]);
  const file = located?.status === 0 ? String(located.stdout || "").trim() : "";
  if (!file) return null;
  return {
    file,
    read() {
      try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (error) {
        return error.code === "ENOENT" ? null : { corrupt: true };
      }
    },
    write(record) {
      const temp = `${file}.${process.pid}.tmp`;
      const fd = fs.openSync(temp, "w");
      try { fs.writeSync(fd, `${JSON.stringify(record)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temp, file);
    },
    clear() { fs.rmSync(file, { force: true }); },
  };
}

// A lingering marker, for `gov workspaces status` and doctor: null when the worktree has none.
function readUpgradeMarker(gitTry, worktree) {
  const store = createMarkerStore(gitTry, worktree);
  const record = store?.read();
  return record ? { file: store.file, worktree, record } : null;
}

// A killed process that has not been reaped yet is a zombie: it exists, but nothing is running.
const NONCE_ENV = "COORD_WORKSPACE_UPGRADE";

// Processes still carrying an earlier upgrade's nonce in their environment: an install that outlived a killed
// upgrade. It is only ever reported; nothing is signalled.
function installProcesses(nonce, self = process.pid) {
  let names;
  try { names = fs.readdirSync("/proc"); } catch { return []; }
  const found = [];
  for (const name of names) {
    if (!/^\d+$/.test(name) || Number(name) === self) continue;
    try {
      const environment = fs.readFileSync(`/proc/${name}/environ`, "latin1");
      // A killed, unreaped process has no environment left to read, so a zombie never matches.
      if (environment.split("\0").includes(`${NONCE_ENV}=${nonce}`)) found.push(Number(name));
    } catch { /* not ours to read, or gone */ }
  }
  return found;
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return error.code === "EPERM";
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return true;
  }
}

// Upgrades a lightweight workspace to a full one. It only ever adds ignored dependency files to the
// existing checkout, and it NEVER deletes, unlinks or overwrites anything in the worktree: no
// node_modules, no tracked or untracked file. The one file it removes is its own marker. The install
// itself runs OUTSIDE the governance mutation (it can take minutes), between two short mutations:
//   claim:  checks every precondition, refuses on an unexplained earlier attempt, writes the marker;
//   finish: checks every precondition again, verifies the install files, records the plan, clears the marker.
// When anything fails after the install started, whatever is on disk stays, the marker stays, and the error
// names what is there and the manual step; a retry refuses until the operator has resolved it.
function createWorkspaceUpgrade(services) {
  const { fail } = services;
  const checkpoint = (name) => { if (typeof services.checkpoint === "function") services.checkpoint(name); };
  const lstat = (target) => (services.lstat ? services.lstat(target) : lstatOrNull(target));
  const alive = services.processAlive || processAlive;
  const sameDir = (left, right) => {
    if (path.resolve(left) === path.resolve(right)) return true;
    try { return fs.realpathSync(left) === fs.realpathSync(right); } catch { return false; }
  };

  // Every precondition, read fresh. Used by both mutations.
  function gather(ticketId, mutation) {
    const ref = services.getTicketRef(services.readBoard(), ticketId);
    if (!ref) fail(`Unknown ticket "${ticketId}".`);
    mutation.beforeStatus = ref.row.Status;
    if (ref.row.Status !== "doing") {
      fail(`Ticket ${ticketId} must be doing to upgrade its workspace; current status is "${ref.row.Status}".`);
    }
    const lock = services.findLockForTicket(ticketId);
    if (!lock) {
      fail(`Ticket ${ticketId} has no ticket lock; run gov resume ${ticketId} before upgrading its workspace.`);
    }
    mutation.identity = services.assertTicketMutationOwnership(ticketId, ref.row, lock);
    const governance = services.readPlanRecord(ticketId, { allowMissing: true })?.governance || {};
    const worktree = lock.worktree;
    const markers = typeof worktree === "string" && worktree ? createMarkerStore(services.gitTry, worktree) : null;
    const context = { ref, lock, governance, worktree, markers, repoCode: ref.row.Repo };
    if (governance.workspace_mode !== "lightweight") return { ...context, full: true };
    if ((governance.expected_outcome || "pr") !== "pr") {
      fail(`Ticket ${ticketId} expects outcome ${governance.expected_outcome}; record the new outcome first with ` +
        `coord/scripts/gov update-plan ${ticketId} --expected-outcome pr, then upgrade the workspace.`);
    }
    const repoRoot = context.repoCode === "X" ? services.coordRepoRoot() : services.getRepoRoot(context.repoCode);
    const registered = context.markers
      ? services.listGitWorktrees(repoRoot).find((entry) => sameDir(entry.path, worktree))
      : null;
    if (!registered || !lock.branch || registered.branch !== lock.branch) {
      fail(`Ticket ${ticketId} workspace ${worktree || "(none)"} is not the registered worktree of ` +
        `branch ${lock.branch || "(none)"}; run gov resume ${ticketId} before upgrading.`);
    }
    // The marker is bound to this ticket, this checkout (a new git directory means a new checkout) and this
    // start/lock cycle, so it can never be read as belonging to another workspace at the same path.
    const checkout = (services.checkoutIdentity || checkoutIdentity)(worktree, { gitTry: services.gitTry });
    const binding = {
      ticket: ticketId, worktree: fs.realpathSync(worktree), checkout, cycle: lock.started_at_utc || null,
    };
    return { ...context, repoRoot, binding, nodeModules: path.join(worktree, "node_modules") };
  }

  const SYMLINK_NOTE = (nodeModules) => `${nodeModules} is a symbolic link (a shared or cache link, not a partial ` +
    "install of this upgrade) and was neither followed nor changed";
  const boundTo = (record, binding) => record.ticket === binding.ticket && record.worktree === binding.worktree &&
    record.cycle === binding.cycle && JSON.stringify(record.checkout) === JSON.stringify(binding.checkout);

  function refuseInterrupted(context, why) {
    fail(`An earlier upgrade of ${context.binding.ticket} was interrupted and ${why}; ` +
      "nothing was changed or deleted. " +
      `Inspect ${context.nodeModules}; if it is not wanted, remove it yourself, then remove ${context.markers.file} ` +
      `and run gov workspaces upgrade --ticket ${context.binding.ticket} again.`);
  }

  // An existing marker protects whatever the interrupted install left. With nothing on disk there is nothing to
  // protect and the caller clears the marker; with a node_modules there, the upgrade refuses. It never deletes.
  function judgeMarker(context, prior) {
    const { binding, nodeModules } = context;
    if (prior.corrupt || prior.version !== MARKER_VERSION) {
      refuseInterrupted(context, "its marker is unreadable or of an unknown version");
    }
    if (!boundTo(prior, binding)) {
      refuseInterrupted(context, "its marker belongs to another ticket, checkout or start cycle");
    }
    if (prior.pid && prior.pid !== process.pid && alive(prior.pid)) {
      fail(`An upgrade of ${binding.ticket} is already running (process ${prior.pid}); wait for it to finish. ` +
        `If no such upgrade is running, remove ${context.markers.file} and run it again.`);
    }
    const orphans = prior.nonce ? (services.installProcesses || installProcesses)(prior.nonce) : [];
    if (orphans.length) {
      fail(`An earlier upgrade of ${binding.ticket} was interrupted and an install may still be running ` +
        `(pid ${orphans.join(", ")}); it was not touched. Wait for it to finish or stop it yourself before ` +
        `anything else: it may still be writing ${nodeModules}. Nothing was changed or deleted.`);
    }
    const present = lstat(nodeModules);
    if (present) {
      refuseInterrupted(context, present.isSymbolicLink() ? SYMLINK_NOTE(nodeModules)
        : "a node_modules is on disk that cannot be shown to be complete or yours");
    }
  }

  function upgradeWorkspace(options = {}) {
    const ticketId = options.ticket;
    if (!ticketId) fail("gov workspaces upgrade requires --ticket <ticket-id>.");
    // One key per attempt: a second start/lock cycle, or a retry after a failed attempt, is never mistaken for
    // an already committed upgrade of an earlier one.
    const nonce = crypto.randomUUID();
    const mutate = (phase, fn) => {
      const mutation = {
        command: "workspaces-upgrade",
        ticket: ticketId,
        beforeStatus: services.inferTicketStatus(ticketId),
        idempotencyKey: services.stableIdempotencyKey("workspaces-upgrade", ticketId, { phase, nonce }),
      };
      return services.withGovernanceMutation(mutation, () => fn(mutation));
    };

    const claim = mutate("claim", (mutation) => {
      const context = gather(ticketId, mutation);
      if (context.full) {
        // A kill between the plan write and the marker removal leaves a finished upgrade with its marker.
        const lingering = context.markers?.read();
        if (lingering?.ticket === ticketId) context.markers.clear();
        const result = { ticket: ticketId, upgraded: false, workspace_mode: "full" };
        let note = "";
        if (lingering && lingering.ticket !== ticketId) {
          // Not this ticket's finished marker (unreadable, or another ticket's): reported, never touched.
          result.marker = context.markers.file;
          note = ` A marker (${lingering.corrupt ? "unreadable" : `for ${lingering.ticket}`}) is still at ` +
            `${context.markers.file} and was not touched; inspect it and remove it yourself if it is stale.`;
        }
        console.log(`Workspace for ${ticketId} is already full; nothing to upgrade.${note}`);
        return { result };
      }
      const prior = context.markers.read();
      if (prior) judgeMarker(context, prior);
      const before = installFilesDigest(services.gitTry, context.worktree);
      const surface = workspaceSurface(services.gitTry, context.worktree);
      const head = headOf(services.gitTry, context.worktree);
      if (before === null || surface === null || head === null) {
        fail(`Cannot read the git state of ${context.worktree}; nothing was changed.`);
      }
      context.markers.clear();
      checkpoint("before-marker");
      const marker = {
        version: MARKER_VERSION, ...context.binding, nonce, pid: process.pid, started_at_ms: Date.now(),
      };
      context.markers.write(marker);
      checkpoint("marker-written");
      return { context, marker, before, surface, head };
    });
    if (claim.result) return claim.result;
    const { context, marker, before, surface, head } = claim;
    const { nodeModules, markers } = context;

    // Nothing is ever deleted from here on. A failure leaves what is on disk and the marker, and says so.
    const abandon = (headline) => {
      const left = lstat(nodeModules);
      if (left) {
        const what = left.isSymbolicLink()
          ? `${nodeModules} is a symbolic link and was left alone (neither followed nor changed)`
          : `${nodeModules} exists and was left in place (it may be partial)`;
        fail(`${headline} The lightweight workspace is otherwise unchanged, but ${what}; nothing was deleted. ` +
          "Inspect it; if it is not wanted, remove it yourself, " +
          `then remove ${markers.file} and run gov workspaces upgrade --ticket ${ticketId} again.`);
      }
      markers.clear();
      fail(`${headline} The lightweight workspace is unchanged.`);
    };

    // The install runs here, outside every governance mutation.
    let install = null;
    let installError = null;
    // The nonce rides in the install's environment so a later retry can tell an orphaned install from none.
    process.env[NONCE_ENV] = nonce;
    try {
      install = provisionDependencies({
        mode: "full",
        target: { ticketId, repoCode: context.repoCode, worktree: context.worktree,
          repoRoot: services.isRepoBackedCode(context.repoCode) ? context.repoRoot : null },
        install: services.installDependenciesForTicket,
      });
    } catch (error) {
      installError = error;
    } finally {
      delete process.env[NONCE_ENV];
    }
    checkpoint("installed");
    if (installError) abandon(`Workspace upgrade for ${ticketId} failed: ${installError.message}.`);
    if (install?.status === "failed") {
      abandon(`Workspace upgrade for ${ticketId} failed: ${install.reason || "unknown failure"}.`);
    }

    return mutate("finish", (mutation) => {
      let problem = null;
      let changedOutside = [];
      let headMoved = null;
      try {
        const current = markers.read();
        if (!current || current.nonce !== marker.nonce) {
          fail(`The upgrade of ${ticketId} lost its marker while installing; the plan stays lightweight.`);
        }
        const again = gather(ticketId, mutation);
        if (again.full || again.worktree !== context.worktree || !boundTo(current, again.binding)) {
          fail(`Ticket ${ticketId} changed while its workspace was installing; the plan stays lightweight.`);
        }
        if (installFilesDigest(services.gitTry, context.worktree) !== before) {
          fail(`The install of ${ticketId} changed a package manifest or lockfile (or package-manager ` +
            "configuration, or one changed while it ran); the plan stays lightweight. " +
            "Edits an install overwrites cannot be restored.");
        }
        // Reported, never a failure and never reverted: the operator may have changed these too.
        const after = workspaceSurface(services.gitTry, context.worktree);
        changedOutside = after ? surfaceChanges(surface, after) : [];
        const headNow = headOf(services.gitTry, context.worktree);
        if (headNow && headNow !== head) headMoved = { from: head, to: headNow };
      } catch (error) {
        problem = error;
      }
      if (problem) {
        // Another upgrade's marker is not ours to touch or report on.
        if (markers.read()?.nonce !== marker.nonce) throw problem;
        abandon(`${problem.message}`);
      }
      try {
        services.setWorkspaceMode(ticketId, "full");
      } catch (error) {
        abandon(`Recording the full workspace for ${ticketId} failed: ${error.message}.`);
      }
      checkpoint("plan-flipped");
      markers.clear();
      const status = install?.status || "unchanged";
      mutation.details = { workspace_mode: "full", install_status: status };
      if (headMoved) {
        mutation.details.head_moved = headMoved;
        console.log(`[gov workspaces upgrade] warning: HEAD moved while the install ran, ${headMoved.from} -> ` +
          `${headMoved.to} (someone committed; nothing was reverted or blocked)`);
      }
      if (changedOutside.length) {
        mutation.details.changed_during_install = changedOutside;
        console.log(`[gov workspaces upgrade] warning: ${changedOutside.length} path(s) outside node_modules changed ` +
          `while the install ran (the install or you may have changed them; nothing was reverted or blocked): ` +
          changedOutside.join(", "));
      }
      if (status === "unchanged") {
        console.log(`Upgraded ${ticketId} workspace to full, but no dependencies were installed: this repository's ` +
          `dependency strategy does not install at start. worktree=${context.worktree}`);
      } else {
        console.log(`Upgraded ${ticketId} workspace to full: install=${status} worktree=${context.worktree}`);
      }
      return {
        ticket: ticketId, upgraded: true, workspace_mode: "full", install_status: status,
        installed: status !== "unchanged", ...(changedOutside.length ? { changed_during_install: changedOutside } : {}),
        ...(headMoved ? { head_moved: headMoved } : {}),
      };
    });
  }

  return { upgradeWorkspace };
}

module.exports = {
  WORKSPACE_MODES, LIGHTWEIGHT_OUTCOMES, allowedWorkspaceModes, resolveWorkspaceMode,
  provisionDependencies, createWorkspaceUpgrade, readUpgradeMarker, processAlive,
  installProcesses, NONCE_ENV,
};
