"use strict";

// COORD-635 — governed workspace RECOVERY, and the isolation post-condition.
//
// THE HAZARD THIS REMOVES. A governed lock names a worktree path. When that
// worktree is gone — directory and registration both — the recovery verbs used
// to do one of two unsafe things:
//
//   `return-doing`  for Repo X ran `fs.mkdirSync(worktree)` and called it a
//                   worktree (ticket-transitions.js). A PLAIN DIRECTORY.
//   `resume`        ensured nothing at all and exited 0, leaving the lock
//                   pointing at a path that does not exist.
//
// Both end the same way. The governed worktree path lives INSIDE the canonical
// tree (coord/.worktrees/... and <repo>/.worktrees/...), so a plain directory
// there is not isolated from anything: `git -C <that dir> rev-parse
// --show-toplevel` walks UP and answers **canonical**. An agent told "your
// worktree is <path>" then edits, stages and commits against canonical `main`
// while believing it is isolated. That is the failure that corrupted three
// concurrent runs in one session.
//
// THE CONTRACT. Recovery has exactly two acceptable outcomes:
//
//   RECONSTRUCT  materialize a real git worktree through the same
//                ensureTicketWorkspace the start path uses, then PROVE
//                isolation before handing it back, or
//   FAIL CLOSED  refuse, naming the exact remediation.
//
// A third outcome — "carry on with something that is not a worktree" — is not
// available, and `assertGovernedWorktreeIsolated` is what makes that structural
// rather than a matter of care. It is called on EVERY recovery path, for
// product repos exactly as for the control plane: the hazard is a property of
// worktree paths nested inside their own repository, which both share.
//
// The isolation assertion is deliberately a POST-CONDITION on the real
// filesystem, not a check of what we intended to do. Reconstruction that
// silently no-ops, a stale `.git` file, a registration pointing elsewhere, a
// path that resolves to the canonical tree — all of them fail the same way,
// because what is asserted is the thing that actually matters: this directory
// is its own worktree, and git agrees.

const fs = require("fs");
const path = require("path");
const { canonicalCallerPath } = require("./canonical-path.js");
const { gitTry: defaultGitTry } = require("./git-ops.js");

// Does `worktree` resolve to ITSELF as a git worktree top level? This is the
// question that separates a real worktree from a plain directory nested in the
// canonical tree — the latter answers with the canonical root.
function recoveryFailure(fail) {
  return (message) => {
    if (typeof fail === "function") {
      fail(message);
    }
    throw new Error(message);
  };
}

function resolveWorktreeToplevel(worktree, gitTry = defaultGitTry) {
  if (!fs.existsSync(worktree)) {
    return null;
  }
  // Pinned with an explicit directory (git -C): a subprocess that inherits the
  // wrong cwd resolves the wrong repository (COORD-631).
  const probe = gitTry(worktree, ["rev-parse", "--show-toplevel"]);
  if (!probe || probe.status !== 0) {
    return null;
  }
  const top = String(probe.stdout || "").trim();
  return top ? path.resolve(top) : null;
}

// Name the type in refusals, so an operator is told what is actually there
// rather than just that it is "not a directory".
function describeFileType(stats) {
  if (stats.isFile()) return "a regular file";
  if (stats.isSymbolicLink()) return "a symbolic link";
  if (stats.isBlockDevice()) return "a block device";
  if (stats.isCharacterDevice()) return "a character device";
  if (stats.isFIFO()) return "a FIFO";
  if (stats.isSocket()) return "a socket";
  return "an unrecognized file type";
}

function isOwnWorktreeToplevel(worktree, gitTry = defaultGitTry) {
  // COORD-1015: git reports the canonical toplevel; compare canonical forms.
  return resolveWorktreeToplevel(worktree, gitTry) === canonicalCallerPath(worktree);
}

// The post-condition. Both halves matter and neither implies the other:
//   - show-toplevel === the worktree  proves the directory is not a plain
//     directory resolving upward to the canonical tree.
//   - registered in <repoRoot>        proves git owns it, so cleanup,
//     `worktree list`, doctor and prune can all see it.
// guard:workspace-recovery-safety
function assertGovernedWorktreeIsolated({
  ticketId,
  worktree,
  repoRoot,
  listGitWorktrees,
  gitTry = defaultGitTry,
  fail,
  stage = "recovery",
}) {
  const target = path.resolve(worktree);
  const raise = recoveryFailure(fail);

  if (!fs.existsSync(target)) {
    raise(
      `Ticket ${ticketId} governed worktree ${target} does not exist after ${stage}. ` +
      "Governance refuses to continue with a lock that points at a missing workspace."
    );
  }

  const toplevel = resolveWorktreeToplevel(target, gitTry);
  if (toplevel !== canonicalCallerPath(target)) {
    raise(
      `Ticket ${ticketId} governed worktree ${target} is NOT an isolated git worktree after ${stage}: ` +
      `git resolves it to ${toplevel || "no repository"}. ` +
      (toplevel && toplevel !== target
        ? `Working there would edit and stage ${toplevel} — the canonical tree — while appearing to be isolated. `
        : "") +
      `Remove the stray path and re-create the governed worktree: ` +
      `\`coord/scripts/gov cleanup-worktree ${repoRoot ? "<repo>" : "coord"} ${ticketId} --yes\` then ` +
      `\`coord/scripts/gov resume ${ticketId}\`.`
    );
  }

  if (typeof listGitWorktrees === "function" && repoRoot) {
    // COORD-1082: git lists canonical paths, so compare canonical forms. A worktree
    // reached through a symlinked ANCESTOR (a relocated checkout) is the same
    // registered worktree. A symlink AT the governed path is still refused earlier,
    // by ensureGovernedWorkspace, before git is consulted.
    const canonicalTarget = canonicalCallerPath(target);
    const registered = listGitWorktrees(repoRoot)
      .some((entry) => canonicalCallerPath(entry.path) === canonicalTarget);
    if (!registered) {
      raise(
        `Ticket ${ticketId} governed worktree ${target} is not registered in ${repoRoot} after ${stage}. ` +
        "An unregistered worktree is invisible to cleanup, doctor and `git worktree list`, and becomes orphaned residue. " +
        `Re-create it with \`coord/scripts/gov resume ${ticketId}\`.`
      );
    }
  }

  return { worktree: target, repoRoot: repoRoot || null, isolated: true };
}

// COORD-1082 — relocated checkouts. A lock records the worktree path it was
// started at. When the checkout later moves and its old location becomes a
// symlink (or disappears), the recorded path no longer equals the canonical
// path that `gov start` would compute and that board validation requires. This
// classifier decides, from evidence only, whether the recorded path may be
// rewritten to the expected one:
//
//   unchanged  the recorded path is already the expected path, or it names the
//              expected location but nothing is registered there yet (ordinary
//              recovery then rebuilds it at the expected path);
//   relocate   the recorded path and the expected path are provably the same
//              registered worktree on the ticket's branch: either the recorded
//              path resolves (through a symlinked ancestor) to the expected path,
//              or it no longer exists and exactly one registered worktree on the
//              ticket's branch sits at the expected path;
//   refuse     anything else: a worktree that really moved somewhere else, a
//              branch mismatch, no registered match, or more than one candidate.
//
// A refusal is `blocking` only where carrying on would be unsafe: the recorded
// path is gone (recovery would rebuild at a stale location), or an alias resolves
// to a registered worktree on a different branch (the canonical registration
// check would otherwise accept it). Every other mismatch is left to the existing
// guards exactly as before, so this classifier adds the ability to relocate and
// no new refusal of unrelated lock shapes.
//
// It never adopts a directory that git does not list, and it never chooses
// between candidates. The caller applies `relocate` inside its governed
// mutation and journals it.
function classifyRecordedWorktreePath({ recordedWorktree, expectedWorktree, branch, registeredWorktrees }) {
  if (!recordedWorktree || !expectedWorktree) {
    return { action: "unchanged", reason: "no_recorded_path", from: recordedWorktree || null, to: null };
  }
  const recorded = path.resolve(String(recordedWorktree));
  const expected = path.resolve(String(expectedWorktree));
  if (recorded === expected) {
    return { action: "unchanged", reason: "canonical", from: recorded, to: expected };
  }
  const canonicalExpected = canonicalCallerPath(expected);
  const registered = (Array.isArray(registeredWorktrees) ? registeredWorktrees : [])
    .filter((entry) => entry && entry.path)
    .map((entry) => ({ path: entry.path, canonical: canonicalCallerPath(entry.path), branch: entry.branch ?? null }));
  const atExpected = registered.filter((entry) => entry.canonical === canonicalExpected);
  const sameBranch = (entry) => !branch || entry.branch === branch;

  // guard:workspace-recovery-safety
  if (canonicalCallerPath(recorded) === canonicalExpected) {
    if (atExpected.length === 0) {
      return { action: "unchanged", reason: "alias_not_registered", from: recorded, to: expected };
    }
    if (!atExpected.every(sameBranch)) {
      return {
        action: "refuse",
        reason: "branch_mismatch",
        blocking: true,
        from: recorded,
        to: expected,
        candidates: atExpected.map((entry) => `${entry.path} (${entry.branch || "detached"})`),
      };
    }
    return { action: "relocate", reason: "symlink_alias", from: recorded, to: expected };
  }

  // guard:workspace-recovery-safety
  let recordedPresent = true;
  try {
    fs.lstatSync(recorded);
  } catch (error) {
    if (error.code !== "ENOENT") {
      return { action: "refuse", reason: "recorded_path_uninspectable", blocking: false, from: recorded, to: expected, detail: error.code };
    }
    recordedPresent = false;
  }
  if (recordedPresent) {
    return { action: "refuse", reason: "moved_elsewhere", blocking: false, from: recorded, to: expected };
  }
  if (!branch) {
    return { action: "refuse", reason: "no_branch_recorded", blocking: true, from: recorded, to: expected };
  }
  const onBranch = registered.filter((entry) => entry.branch === branch);
  if (onBranch.length === 0) {
    return { action: "refuse", reason: "no_registered_match", blocking: true, from: recorded, to: expected };
  }
  if (onBranch.length > 1) {
    return { action: "refuse", reason: "ambiguous", blocking: true, from: recorded, to: expected, candidates: onBranch.map((entry) => entry.path) };
  }
  if (onBranch[0].canonical !== canonicalExpected) {
    return { action: "refuse", reason: "moved_elsewhere", blocking: true, from: recorded, to: expected, candidates: [onBranch[0].path] };
  }
  return { action: "relocate", reason: "missing_recorded_path", from: recorded, to: expected };
}

const RELOCATION_REFUSAL_TEXT = {
  branch_mismatch: "the worktree registered at the expected path is on a different branch",
  recorded_path_uninspectable: "the recorded path could not be inspected",
  moved_elsewhere: "the recorded worktree is not the expected one; it was moved, not aliased",
  no_branch_recorded: "the lock records no branch to match a registered worktree against",
  no_registered_match: "no registered worktree is on the ticket's branch",
  ambiguous: "more than one registered worktree is on the ticket's branch",
};

// guard:workspace-recovery-safety
function formatRelocationRefusal(ticketId, plan) {
  const why = RELOCATION_REFUSAL_TEXT[plan.reason];
  const candidates = Array.isArray(plan.candidates) && plan.candidates.length > 0
    ? ` Candidates: ${plan.candidates.join(", ")}.`
    : "";
  return (
    `Ticket ${ticketId} lock records worktree ${plan.from}, but the expected governed path is ${plan.to}, ` +
    `and governance cannot prove they are the same registered worktree: ${why}.${candidates} ` +
    "Nothing was changed. Inspect `git worktree list` and repair the workspace deliberately " +
    `(\`coord/scripts/gov explain ${ticketId}\`).`
  );
}

// The single recovery entry point. Reconstructs when it safely can, fails
// closed when it cannot, and NEVER returns without the post-condition holding.
//
// `ensureTicketWorkspace` is the SAME function `gov start` uses, so a recovered
// worktree is identical to a freshly started one — recovery cannot drift into
// a second, weaker construction path.
function ensureGovernedWorkspace({
  ticketId,
  repoCode,
  worktree,
  branch,
  base,
  repoRoot,
  ensureTicketWorkspace,
  listGitWorktrees,
  gitTry = defaultGitTry,
  fail,
  stage = "recovery",
}) {
  const target = path.resolve(worktree);
  const raise = recoveryFailure(fail);

  if (typeof ensureTicketWorkspace !== "function") {
    raise(`Ticket ${ticketId} workspace recovery requires ensureTicketWorkspace (${stage}).`);
  }

  // A path that exists but is not its own worktree is the dangerous state: it
  // is what the old `fs.mkdirSync(worktree)` produced, and what a hand-made
  // directory produces. We never adopt it — and we never delete anything we
  // have not positively identified as an empty ordinary directory.
  //
  // The clearing step below is the ONLY destructive act in recovery, and it sits
  // directly under the guard whose entire purpose is "never delete something we
  // do not understand". So every question it asks fails CLOSED:
  //
  //   lstat, not stat/existsSync : stat FOLLOWS symlinks, so a symlink to an
  //                                empty directory would be reported as an
  //                                ordinary empty directory and unlinked.
  //                                existsSync answers a different question
  //                                entirely and also follows links.
  //   only Directory proceeds    : a regular file makes readdir throw ENOTDIR;
  //                                sockets, FIFOs, devices and unknown types are
  //                                not ours to remove either.
  //   errors NEVER mean "empty"  : EACCES / EPERM / EIO / a stale mount are
  //                                reasons we cannot inspect, not evidence that
  //                                there is nothing to lose.
  //   rmdir, not rm -r           : a NON-recursive rmdir refuses atomically if
  //                                content appears between our inspection and
  //                                the removal. That closes the check-then-act
  //                                race by construction rather than by making
  //                                the window smaller.
  //
  // Presence is decided ONCE, here, by lstat — and never re-asked with
  // existsSync. existsSync answers "does this path resolve to something", which
  // is FALSE for a DANGLING SYMLINK even though the link plainly exists. Asking
  // it skipped the whole guard below AND satisfied the reconstruction test at
  // the bottom, so recovery would have run `git worktree add` straight through
  // the link. A link pointing at the canonical tree is exactly the redirection
  // this function exists to prevent, arriving through the one question that
  // did not look. Only ENOENT means absent; every other error is a refusal.
  let stats = null;
  let present;
  try {
    stats = fs.lstatSync(target);
    present = true;
  } catch (error) {
    if (error.code === "ENOENT") {
      present = false;
    } else {
      raise(
        `Ticket ${ticketId} workspace path ${target} could not be inspected ` +
        `(${error.code || error.message}). Governance refuses to treat a path it cannot identify ` +
        `as absent, because the next step would create a worktree over it. ` +
        `Inspect it manually, then rerun \`coord/scripts/gov resume ${ticketId}\`.`
      );
    }
  }

  // Symlinks are refused BEFORE git is consulted, and regardless of what they
  // point at — dangling, live, or even resolving to a genuine worktree. The
  // lock names a path; if that path is a link then the recorded location and
  // the working location are not the same place, which is the ambiguity the
  // isolation post-condition exists to exclude.
  if (present && stats.isSymbolicLink()) {
    raise(
      `Ticket ${ticketId} workspace path ${target} is a SYMLINK, not a governed worktree. ` +
      "Governance refuses to remove it or to build over it: the link may point anywhere — " +
      "including at the canonical tree — and following it is never recovery. " +
      `Inspect and remove it deliberately, then rerun \`coord/scripts/gov resume ${ticketId}\`.`
    );
  }

  if (present && !isOwnWorktreeToplevel(target, gitTry)) {
    const describeStray = () =>
      `git resolves it to ${resolveWorktreeToplevel(target, gitTry) || "no repository"}, ` +
      "so working there would edit the canonical tree";

    if (!stats.isDirectory()) {
      raise(
        `Ticket ${ticketId} workspace path ${target} is not a directory (it is ` +
        `${describeFileType(stats)}), so it is not a governed worktree and not recovery's to delete. ` +
        `Move or remove it deliberately, then rerun \`coord/scripts/gov resume ${ticketId}\`.`
      );
    }

    let entries;
    try {
      entries = fs.readdirSync(target);
    } catch (error) {
      // Fail CLOSED. An unreadable directory is the case we know least about,
      // which makes it the last thing that should be deleted automatically.
      raise(
        `Ticket ${ticketId} workspace path ${target} is a directory whose contents could not be read ` +
        `(${error.code || error.message}). Governance refuses to remove a path it cannot verify is empty. ` +
        `Inspect it manually, then rerun \`coord/scripts/gov resume ${ticketId}\`.`
      );
    }

    if (entries.length > 0) {
      // Non-empty and not a worktree: there may be real content here. Refuse —
      // recovery must never delete something it does not understand.
      raise(
        `Ticket ${ticketId} workspace path ${target} exists but is NOT a git worktree, and is not empty ` +
        `(${entries.length} entr${entries.length === 1 ? "y" : "ies"}). ${describeStray()}. ` +
        "Governance refuses to delete it automatically. Inspect and move or remove it, then rerun " +
        `\`coord/scripts/gov resume ${ticketId}\`.`
      );
    }

    // Confirmed: an ordinary, readable, EMPTY directory. Non-recursive rmdir —
    // if anything appeared since the readdir above, this refuses rather than
    // deleting it.
    try {
      fs.rmdirSync(target);
    } catch (error) {
      raise(
        `Ticket ${ticketId} workspace path ${target} could not be removed (${error.code || error.message}). ` +
        (error.code === "ENOTEMPTY"
          ? "Content appeared while recovery was inspecting it, so removal was refused rather than " +
            "deleting work that arrived in the meantime. "
          : "") +
        `Inspect it manually, then rerun \`coord/scripts/gov resume ${ticketId}\`.`
      );
    }
    // Removed by US, deliberately, after positive identification. Recording it
    // as state rather than re-deriving it means reconstruction is driven by
    // what recovery actually did, not by a second filesystem question whose
    // answer could differ.
    present = false;
  }

  if (!present) {
    ensureTicketWorkspace({ repoCode, worktree: target, branch, base });
  }

  return assertGovernedWorktreeIsolated({
    ticketId,
    worktree: target,
    repoRoot,
    listGitWorktrees,
    gitTry,
    fail,
    stage,
  });
}

// Factory binding the recovery entry point to an engine's dependency set, so
// `return-doing` and `resume` share ONE implementation and cannot drift apart
// on what recovery means. Repo-root resolution is the only per-repo-kind
// difference: product repos resolve through the repo registry, the control
// plane through coordRepoRoot (ADR-0008).
function createGovernedWorkspaceRecovery(deps = {}) {
  const {
    ensureTicketWorkspace,
    listGitWorktrees,
    getRepoRoot,
    isRepoBackedCode,
    controlPlaneLayout,
    defaultWorktreePath,
    relocateTicketLock,
    gitTry = defaultGitTry,
    fail,
  } = deps;

  function repoRootForRow(row) {
    if (typeof isRepoBackedCode === "function" && isRepoBackedCode(row?.Repo)) {
      return getRepoRoot(row.Repo);
    }
    if (row?.Repo === "X") {
      const layout = typeof controlPlaneLayout === "function"
        ? controlPlaneLayout()
        : (controlPlaneLayout || require("./control-plane-paths.js").defaultControlPlaneLayout());
      return layout?.coordRepoRoot || null;
    }
    return null;
  }

  function ensureGovernedWorkspaceForTicket({ ticketId, row, worktree, branch, base, stage }) {
    return ensureGovernedWorkspace({
      ticketId,
      repoCode: row?.Repo,
      worktree,
      branch,
      base,
      repoRoot: repoRootForRow(row),
      ensureTicketWorkspace,
      listGitWorktrees,
      gitTry,
      fail,
      stage,
    });
  }

  // COORD-1082: classify a lock's recorded worktree against the path `gov start`
  // computes for it (the namespace owner's path, as board validation checks).
  // Read-only; the caller applies a `relocate` inside its governed mutation.
  function planGovernedLockRelocation({ ticketId, row, lock }) {
    if (!lock || !lock.worktree || typeof defaultWorktreePath !== "function") {
      return { action: "unchanged", reason: "no_recorded_path", from: lock?.worktree || null, to: null };
    }
    const repoRoot = repoRootForRow(row);
    return classifyRecordedWorktreePath({
      recordedWorktree: lock.worktree,
      expectedWorktree: defaultWorktreePath(row.Repo, lock.workspace_owner || lock.owner, ticketId),
      branch: lock.branch,
      registeredWorktrees: repoRoot ? listGitWorktrees(repoRoot) : [],
    });
  }

  // COORD-1082: plan AND apply in one call for a caller that holds an existing lock
  // file inside its governed mutation. Fails (through `fail`) on a blocking
  // refusal. A `relocate` is written with the injected lock writer
  // (session-lock-records relocateTicketLock) and recorded on the mutation as
  // workspace_relocated. Returns the lock to continue with: the relocated one, or
  // the original when nothing changed (a non-blocking refusal is left to the
  // existing guards).
  function applyGovernedLockRelocation({ ticketId, row, lock, mutation }) {
    // guard:workspace-recovery-safety
    const plan = planGovernedLockRelocation({ ticketId, row, lock });
    if (plan.action === "refuse" && plan.blocking) {
      const message = formatRelocationRefusal(ticketId, plan);
      if (typeof fail === "function") fail(message);
      throw new Error(message);
    }
    if (plan.action !== "relocate") return lock;
    relocateTicketLock(lock, plan.to);
    if (mutation) {
      mutation.details = { ...(mutation.details || {}), workspace_relocated: { from: plan.from, to: plan.to, reason: plan.reason } };
    }
    return { ...lock, worktree: plan.to };
  }

  return { ensureGovernedWorkspaceForTicket, repoRootForRow, planGovernedLockRelocation, applyGovernedLockRelocation };
}

module.exports = {
  createGovernedWorkspaceRecovery,
  describeFileType,
  resolveWorktreeToplevel,
  isOwnWorktreeToplevel,
  assertGovernedWorktreeIsolated,
  ensureGovernedWorkspace,
  classifyRecordedWorktreePath,
  formatRelocationRefusal,
};
