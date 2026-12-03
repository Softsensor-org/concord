"use strict";

// COORD-922: the read-only preview behind `gov claim <ticket> --transfer-to
// <handle> --human-admin-override "<reason>" --dry-run`.
//
// Before this, claimTicket never read --dry-run, so the "preview" performed the
// real transfer. The preview runs the same authorization checks as the real
// transfer (ticket state, context-pack acknowledgement, registered active
// target, the human-admin override, the missing-lock live-owner probe) and then
// reports what the transfer WOULD change. It opens no governed mutation, binds
// no session, takes no state lock and writes no file: board, journal, locks,
// sessions, plans and rendered views stay byte-identical.
const fs = require("node:fs");
const path = require("node:path");
const { assertStoredContextPackAckValid } = require(require("../../paths.js").resolveEngineModule(path.resolve(__dirname, "..", ".."), "scripts/context-pack-ack-contract.js"));
// COORD-920: the preview reads the same PR workspace evidence the real transfer checks.
const { assertReviewWorkspaceTransferable } = require("./review-workspace-evidence.js");
// ADR 0031 (COORD-1034): a preview never treats the override string as authorization.
const { approvalRequirement } = require("./approval-verifier.js");
const { approvalActor, buildClaimTransferApprovalState } = require("./claim-transfer-approval-state.js");
const { verifiedTicketContext } = require("./missing-ticket-lock.js");
const { gitTry: defaultGitTry } = require("./git-ops.js");

const NOT_PREVIEWED = Object.freeze([
  "the target session binding on this runtime thread (claim-agent session reuse or creation)",
  "the runtime provider match for the target agent",
]);

function previewClaimTransfer(ticketId, options, deps) {
  const { fail, state, STATUS, readBoard, getTicketRef, isDoingStatus, canonicalizeOwnerOrFail, readAgentsRegistry,
    resolveAgentIdentifier, findLockForTicket, detectActiveSameOwnerOtherThread, buildActiveSameOwnerOtherThreadMessage,
    currentRuntimeThreadId, resolveHumanAdminOverride, readAgentSessions, detectRuntimeProvider, identityV2, COORD_DIR,
    resolveTicketGitContext } = deps;
  if (!options.transferTo) {
    fail(`claim --dry-run previews an owner transfer only: pass --transfer-to <handle> --human-admin-override "<reason>". A plain claim has no read-only preview; use \`coord/scripts/gov ticket ${ticketId}\` to inspect it.`);
  }
  const board = readBoard();
  const ref = getTicketRef(board, ticketId);
  if (!ref) fail(`Unknown ticket "${ticketId}".`);
  assertStoredContextPackAckValid(ticketId, { state, fail, verb: "claim --transfer-to" });
  const status = ref.row.Status;
  if ([STATUS.TODO, STATUS.DEFERRED].includes(status) || !ref.row.Owner || ref.row.Owner === "unassigned") {
    fail(`Ticket ${ticketId} is ${status} under owner ${ref.row.Owner || "unassigned"}: there is no claimed ticket to transfer. Use \`coord/scripts/gov start ${ticketId}\` instead.`);
  }
  const previousOwner = canonicalizeOwnerOrFail(ref.row.Owner, { readOnly: true });
  const target = resolveAgentIdentifier(options.transferTo, readAgentsRegistry({ readOnly: true }));
  if (!target) fail(`Unknown registered agent "${options.transferTo}".`);
  if (target.agent.status !== "active") fail(`Agent ${target.agent.handle} (${target.agent.id}) is not active.`);
  const targetOwner = target.agent.handle;
  if (targetOwner === previousOwner) {
    fail(`Ticket ${ticketId} is already owned by ${previousOwner}: --transfer-to names the current owner, so there is no transfer to preview.`);
  }
  // The reason is required (same refusal as before) and is shown only as text. It authorizes nothing.
  const reasonText = resolveHumanAdminOverride("claim --transfer-to", options).reason;
  const lock = findLockForTicket(ticketId);
  // COORD-920: a review ticket holds no lock; its PR workspace is checked exactly as the real transfer checks it.
  const preserved = lock ? null : assertReviewWorkspaceTransferable({ isOwnerTransfer: true, ticketId, row: ref.row, currentOwner: previousOwner, prRefs: board.pr_index?.[ticketId], fail });
  const preservedWorkspace = preserved
    ? { worktree: preserved.worktree, branch: preserved.branch, pr_head: preserved.pr_head, pr_url: preserved.pr_url, workspace_owner: preserved.workspace_owner }
    : null;
  const recreateLock = !lock && isDoingStatus(status);
  // The same verified lookup the real rebuild runs; it reads and writes nothing, and refuses with the same error.
  let rebuilt = null;
  if (recreateLock) {
    const liveOwner = detectActiveSameOwnerOtherThread(
      ticketId,
      { owner: previousOwner, status: STATUS.DOING, session_id: null },
      { currentThreadId: currentRuntimeThreadId() }
    );
    if (liveOwner.present) fail(buildActiveSameOwnerOtherThreadMessage(ticketId, liveOwner, options));
    rebuilt = verifiedTicketContext({ ticketId, row: ref.row, resolveTicketGitContext });
  }
  const workspaceOwnerBefore = (lock && typeof lock.workspace_owner === "string" && lock.workspace_owner.trim()) || null;
  const namespaceOwner = workspaceOwnerBefore || (lock ? lock.owner : previousOwner);
  const priorProvenance = lock && Array.isArray(lock.transfer_provenance) ? lock.transfer_provenance.length : 0;
  const previousSessionId = lock?.session_id || null;
  const sessions = readAgentSessions({ readOnly: true });
  const currentThreadId = currentRuntimeThreadId();
  const currentThreadSession = sessions.find((session) => session.thread_id === currentThreadId &&
    session.board_path === state.BOARD_PATH && session.status === "active") || null;
  const targetActiveSession = sessions.find((session) => session.handle === targetOwner &&
    session.board_path === state.BOARD_PATH && session.status === "active") || null;
  const transferState = buildClaimTransferApprovalState({
    ticket: ticketId,
    row: ref.row,
    lock,
    previousOwner,
    targetAgent: target.agent,
    currentThreadId,
    currentThreadSession,
    targetActiveSession,
    force: options.force,
    handoff: options.handoff,
    allowSharedWorktree: options.allowSharedWorktree,
    preservedWorkspace,
    actor: approvalActor({ threadId: currentThreadId, provider: detectRuntimeProvider(),
      runtimeIdentity: identityV2.readEnvIdentity(), threadSession: currentThreadSession }),
  });
  const preview = {
    ticket: ticketId,
    dry_run: true,
    writes: "none",
    status,
    owner: { from: previousOwner, to: targetOwner },
    workspace: {
      lock: lock?.path ? path.relative(COORD_DIR, lock.path) : null,
      lock_recreated: recreateLock,
      worktree: lock?.worktree || preservedWorkspace?.worktree || null,
      branch: lock?.branch || preservedWorkspace?.branch || null,
      ...(preservedWorkspace ? { preserved_workspace: preservedWorkspace } : {}),
      kept: true,
      ...describeTransferWorkspace({ ticketId, row: ref.row, previousOwner, preservedWorkspace,
        lock: lock || (rebuilt ? { worktree: rebuilt.worktree, branch: rebuilt.branch, owner: previousOwner } : null) }),
      workspace_owner: { from: workspaceOwnerBefore, to: namespaceOwner },
    },
    approval: { ...approvalRequirement({ verb: "claim --transfer-to", ticket: ticketId, reason: reasonText, row: transferState }), authorized: false },
    provenance: {
      prior_entries: priorProvenance,
      appended: { from: previousOwner, to: targetOwner, workspace_owner: namespaceOwner, reason: reasonText, previous_session_id: previousSessionId },
      journal_event: "claim-ticket",
      journal_details: {
        previous_owner: previousOwner,
        previous_session_id: previousSessionId,
        transfer_to: targetOwner,
        override_reason: reasonText,
        legacy_force_alias: false,
        ...(recreateLock ? { recreated_lock: true } : {}),
        ...(preservedWorkspace ? { preserved_workspace: preservedWorkspace } : {}),
      },
    },
    not_previewed: NOT_PREVIEWED,
  };
  console.log(JSON.stringify(preview, null, 2));
  return preview;
}

// COORD-1077: a takeover never creates, moves or removes a checkout; the new owner
// continues in the previous owner's worktree (COORD-663/920/979/1098). The preview and
// the real transfer both print this one report of the workspace left in place.
// State comes from workspace-release-probes.js; no release eligibility is decided here.
// Live gate processes and ticket leases are not reported: they need the release
// command's configured readers, which a takeover does not carry.
const PROBE_CALL_MS = 5000;
const PROBE_BUDGET_MS = 15000;

function unknownIfNotArray(value) {
  return Array.isArray(value) ? value.length > 0 : "unknown";
}

function realpathOrNull(target) {
  try { return fs.realpathSync(target); } catch { return null; }
}

// Every git call has a timeout, is killed with SIGKILL (with the process group it leads) and
// runs without the GIT_* variables that relocate a repository and with LC_ALL=C, so the stderr
// label the not-a-repository check reads does not depend on the locale. The whole report shares one
// budget, so a hung repository reads as unknown instead of holding the claim. A result that
// carries an error or a signal is a failure, whatever its status says.
const LOCATION_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"];

function boundedGit(gitTry, budget, kill) {
  return (dir, args, options = {}) => {
    const left = budget.deadline - Date.now();
    if (left <= 0) {
      budget.timedOut = true;
      return { status: null, stdout: "", stderr: "workspace report time budget exhausted", error: Object.assign(new Error("budget exhausted"), { code: "ETIMEDOUT" }) };
    }
    const env = { ...(options.env || process.env) };
    for (const key of LOCATION_ENV) delete env[key];
    env.LC_ALL = "C";
    const result = gitTry(dir, args, { ...options, env, detached: true, killSignal: "SIGKILL", timeout: Math.min(PROBE_CALL_MS, left) });
    if (!result?.error && !result?.signal) return result;
    if (result.error?.code === "ETIMEDOUT") budget.timedOut = true;
    if (Number.isInteger(result.pid) && result.pid > 1) {
      try { kill(-result.pid, "SIGKILL"); } catch { /* the group is already gone */ }
    }
    return { status: null, stdout: "", stderr: String(result.error?.message || `git ${args[0]} ended by ${result.signal}`), error: result.error, signal: result.signal };
  };
}

// A path counts as a worktree only when git's own toplevel for it is the path itself and
// the repository lists it; a directory inside some other checkout would otherwise read
// that checkout's state.
function isWorktreeRoot(ctx, real) {
  const top = ctx.git(real, ["rev-parse", "--show-toplevel"]);
  if (top?.status !== 0) {
    // Only git's own "not a repository" says this is no worktree; a permission, ownership or
    // submodule failure says nothing about the path.
    if (/not a git repository/i.test(String(top?.stderr || ""))) return false;
    throw new Error(String(top?.stderr || "git rev-parse --show-toplevel failed").trim());
  }
  if (realpathOrNull(String(top.stdout || "").trim()) !== real) return false;
  const rows = ctx.probes.worktreeList(real);
  if (!Array.isArray(rows)) throw new Error("worktree list is not an array");
  return rows.some((row) => typeof row?.path === "string" && realpathOrNull(row.path) === real);
}

function workspaceState(ctx, worktree) {
  const unknown = (reason) => ({ uncommitted_changes: "unknown", unpushed_commits: "unknown", state_reason: reason });
  const failed = () => unknown(ctx.budget.timedOut ? "probe_timeout" : "probe_failed");
  const real = realpathOrNull(worktree);
  if (!real) return unknown("path_missing");
  try {
    if (!isWorktreeRoot(ctx, real)) return ctx.budget.timedOut ? failed() : unknown("not_a_worktree_root");
    const facts = ctx.probes.inspectCandidate({ ticketId: ctx.ticketId, repoCode: ctx.repoCode, worktreePath: real, repoRoot: real, branch: null });
    const info = facts?.worktree || {};
    const state = { uncommitted_changes: unknownIfNotArray(info.status_entries), unpushed_commits: unknownIfNotArray(info.unpushed_commits) };
    const known = state.uncommitted_changes !== "unknown" && state.unpushed_commits !== "unknown";
    return { ...state, state_reason: known ? null : failed().state_reason };
  } catch {
    return failed();
  }
}

// Returns undefined (so JSON omits the key) when the transfer carries no workspace. Never throws.
function describePreviousWorkspaceRetained({ ticketId, repoCode, worktree, branch, previousOwner, workspaceOwner, probes, gitTry, timeoutMs, kill } = {}) {
  if (typeof worktree !== "string" || !worktree) return undefined;
  const retained = path.resolve(worktree);
  const budget = { deadline: Date.now() + (Number.isFinite(timeoutMs) ? timeoutMs : PROBE_BUDGET_MS), timedOut: false };
  const git = boundedGit(gitTry || defaultGitTry, budget, kill || ((pid, signal) => process.kill(pid, signal)));
  let active = probes;
  try {
    if (!active) active = require("./workspace-release-probes.js").createWorkspaceReleaseProbes({ gitTry: git });
  } catch {
    const unavailable = () => { throw new Error("probes unavailable"); };
    active = { inspectCandidate: unavailable, worktreeList: unavailable };
  }
  const ctx = { probes: active, git, budget, ticketId, repoCode: repoCode || null };
  const report = {
    path: retained,
    branch: branch || null,
    reason: "new_owner_continues_in_it",
    previous_owner: previousOwner || null,
    workspace_owner: workspaceOwner || null,
    ...workspaceState(ctx, retained),
    other_worktrees: [],
  };
  try {
    const retainedReal = realpathOrNull(retained) || retained;
    const rows = active.worktreeList(retainedReal);
    if (!Array.isArray(rows)) throw new Error("worktree list is not an array");
    for (const row of rows) {
      if (typeof row?.path !== "string" || path.basename(row.path) !== ticketId) continue;
      const other = path.resolve(row.path);
      if ((realpathOrNull(other) || other) === retainedReal) continue;
      report.other_worktrees.push({
        path: other,
        branch: row.branch || null,
        namespace: path.basename(path.dirname(other)),
        ...workspaceState(ctx, other),
      });
    }
    report.other_worktrees.sort((a, b) => a.path.localeCompare(b.path));
  } catch {
    report.other_worktrees = "unknown";
  }
  return report;
}

// The single adapter both the real transfer and its dry-run preview call, so the
// two cannot assemble different inputs for the same ticket.
function describeTransferWorkspace({ ticketId, row, previousOwner, lock, preservedWorkspace, probes } = {}) {
  const lockOwner = typeof lock?.workspace_owner === "string" && lock.workspace_owner.trim() ? lock.workspace_owner.trim() : null;
  const report = describePreviousWorkspaceRetained({
    ticketId, repoCode: row?.Repo, previousOwner, probes,
    worktree: lock?.worktree || preservedWorkspace?.worktree,
    branch: lock?.branch || preservedWorkspace?.branch,
    workspaceOwner: lockOwner || (lock ? lock.owner : null) || preservedWorkspace?.workspace_owner || previousOwner,
  });
  // A fragment to spread, so a transfer with no workspace carries no key at all.
  return report ? { previous_workspace_retained: report } : {};
}

module.exports = { previewClaimTransfer, describeTransferWorkspace, describePreviousWorkspaceRetained };
