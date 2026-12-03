"use strict";

// COORD-1076: the shared policy and journaled executor for releasing ticket
// worktrees. Adapters collect facts; this module makes the only eligibility
// decision and performs removal only while the governance mutation is held.

const crypto = require("node:crypto");
const path = require("node:path");

const RELEASED_EVENT = "workspace_released";
const INTENT_EVENT = "workspace_release_intent";
const REVIEW_REGISTER_COMMAND = "workspaces-register-review";
const REVIEW_REGISTERED_EVENT = "review_checkout_registered";
// Registering a review checkout opens a new release cycle for its journal key.
const INVALIDATING_COMMANDS = new Set(["start", "resume", "return-doing", REVIEW_REGISTER_COMMAND]);

function invalidatesWorkspaceRelease(event, ticketId) {
  return event?.ticket === ticketId && event.result === "succeeded" && INVALIDATING_COMMANDS.has(event.command);
}

function keep(reason, evidence = {}) {
  return { eligible: false, action: "keep", reason, event: null, evidence };
}

function hasProbeErrors(facts) {
  return !Array.isArray(facts.probe_errors) || facts.probe_errors.length > 0;
}

function validCommit(value) {
  return typeof value === "string" && /^[0-9a-f]{40,64}$/i.test(value);
}

function branchName(value) {
  return value.replace(/^refs\/heads\//, "");
}

// COORD-1080: the checks both ticket worktrees and registered review checkouts
// share. Each returns a keep decision, or null when the facts pass.
function worktreeFactsKeep(candidate, facts) {
  const worktree = facts.worktree;
  if (!worktree || worktree.registered !== true || !worktree.path || !candidate.worktreePath ||
      path.resolve(worktree.path) !== path.resolve(candidate.worktreePath)) {
    return keep("worktree_not_registered_or_mismatched");
  }
  if (typeof worktree.clean !== "boolean") return keep("worktree_cleanliness_unknown");
  if (!worktree.clean) return keep("worktree_dirty");
  if (!Array.isArray(worktree.status_entries)) return keep("worktree_status_unknown");
  if (worktree.status_entries.length > 0) return keep("worktree_dirty");
  if (!validCommit(worktree.head)) return keep("worktree_head_unknown");
  if (!Array.isArray(worktree.unpushed_commits)) return keep("unpushed_commits_unknown");
  if (worktree.unpushed_commits.length > 0) return keep("worktree_has_unpushed_commits", { count: worktree.unpushed_commits.length });
  // COORD-1079: edits `git status` cannot show (assume-unchanged, skip-worktree, sparse) and an operation in progress
  // keep under every policy. Unknown keeps. `unpushed_commits` above is judged by changes, not ids.
  if (!Array.isArray(worktree.hidden_changes)) return keep("worktree_hidden_changes_unknown");
  if (worktree.hidden_changes.length > 0) return keep("worktree_has_hidden_changes", { paths: worktree.hidden_changes.slice(0, 20) });
  const own = worktree.own_state;
  if (!own || !Array.isArray(own.in_progress)) return keep("worktree_own_git_state_unknown");
  if (own.in_progress.length > 0) return keep("worktree_operation_in_progress", { operations: own.in_progress });
  return strictOwnStateKeep(facts);
}

// The cleanup policy (project config worktreeCleanup.keep): "reclaim" keeps only what the rules above keep. "strict"
// adds the checks below on top, and nothing else differs. Facts that name no policy are read as strict.
const reclaims = (facts) => facts.keep_policy === "reclaim";

// strict: commits held only by the checkout's own git state (reflog, per-worktree refs, ORIG_HEAD and the like).
function strictOwnStateKeep(facts) {
  if (reclaims(facts)) return null;
  const count = facts.worktree.own_state.uncontained_count;
  if (!Number.isInteger(count)) return keep("worktree_own_git_state_unknown");
  return count > 0 ? keep("worktree_git_state_holds_unpushed_commits", { count }) : null;
}

// strict: ignored files (secrets, reports, caches) are invisible to `git status` and a removal destroys them. Only a
// top-level node_modules is regenerable. `prefix` names the kind of checkout in the reason.
function strictIgnoredKeep(facts, prefix) {
  if (reclaims(facts)) return null;
  const entries = facts.ignored_entries;
  if (!Array.isArray(entries)) return keep(`${prefix}_ignored_files_unknown`);
  if (entries.some((entry) => entry !== "node_modules/")) return keep(`${prefix}_has_ignored_files`, { entries: entries.slice(0, 20) });
  return null;
}

// What a removal gives up, named in the journal event and the output: commits only the reflog and the other
// per-worktree git state hold, and ignored files by path. null means the probe could not say.
const GIVEN_UP_PATHS = 200;
const GIVEN_UP_COMMITS = 20;
function releaseLoss(facts) {
  const own = facts.worktree?.own_state;
  const ignored = Array.isArray(facts.ignored_entries) ? facts.ignored_entries : null;
  return {
    keep_policy: facts.keep_policy === "reclaim" ? "reclaim" : "strict",
    given_up: {
      reflog_only_commits: Number.isInteger(own?.reflog_only_commits) ? own.reflog_only_commits : null,
      reflog_only_commit_ids: Array.isArray(own?.reflog_only_commit_ids) ? own.reflog_only_commit_ids.slice(0, GIVEN_UP_COMMITS) : null,
      ignored_files: ignored ? ignored.slice(0, GIVEN_UP_PATHS) : null,
      ignored_file_count: ignored ? ignored.length : null,
    },
  };
}

function activityFactsKeep(facts) {
  if (facts.lease?.live !== false) return keep("ticket_lease_or_heartbeat_live_or_unknown", { lease: facts.lease || null });
  if (facts.gate_processes?.present !== false) return keep("gate_process_live_or_unknown", { gate_processes: facts.gate_processes || null });
  if (!Array.isArray(facts.node_modules_dependents)) return keep("node_modules_dependents_unknown");
  if (facts.node_modules_dependents.length > 0) {
    return keep("worktree_has_node_modules_dependents", { dependents: facts.node_modules_dependents });
  }
  // COORD-1079: a git-locked checkout is live use.
  if (facts.worktree?.locked !== false) return keep("worktree_locked_or_lock_state_unknown", { locked: facts.worktree?.locked ?? null });
  return processCwdKeep(facts.process_cwd);
}

// COORD-1079: the one rule about running processes, kept apart so a project decision can replace it.
// Today an unreadable process keeps the checkout: it might be working inside. On a host where some
// processes cannot be read, nothing is removed. Replacing this function is the only change a different
// policy (for example, ignoring unreadable processes of other users) needs.
function processCwdKeep(cwd) {
  if (!cwd || cwd.checked !== true || !Array.isArray(cwd.inside) || !Number.isInteger(cwd.unreadable)) return keep("process_cwd_unknown", { process_cwd: cwd || null });
  if (cwd.unreadable > 0) return keep("process_cwd_unreadable", { unreadable: cwd.unreadable });
  if (cwd.inside.length > 0) return keep("process_cwd_inside_worktree", { pids: cwd.inside });
  return null;
}

// COORD-1078: the expected outcome of a ticket. Absent facts read as pr, which keeps
// the original rules; a present but unrecognised value is never guessed at.
const OUTCOME_KINDS = ["pr", "issue", "analysis"];
const OUTCOME_ADMITTING_STATUSES = ["review", "done"];
const ISSUE_URL = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})\/issues\/[1-9][0-9]{0,8}$/;

function outcomeKind(facts) {
  if (facts.outcome === undefined || facts.outcome === null) return "pr";
  return OUTCOME_KINDS.includes(facts.outcome.kind) ? facts.outcome.kind : null;
}

function validIssueUrl(url) {
  const match = typeof url === "string" ? ISSUE_URL.exec(url) : null;
  return Boolean(match) && match[2] !== "." && match[2] !== "..";
}

function validEvidencePath(value, ticketId) {
  const prefix = `coord/evidence/${ticketId}/`;
  return typeof value === "string" && value.startsWith(prefix) && path.posix.normalize(value) === value &&
    !value.endsWith("/") && !/[\\:\x00-\x1f]/.test(value);
}

function archiveName(head) {
  return `worktree-archive-${String(head).slice(0, 12).toLowerCase()}`;
}

// What the worktree's gitignored files allow. Only dependency caches and policy-disposable names may
// ever be dropped; anything else must be preserved or must keep the worktree.
function ignoredFilesKeep(outcome) {
  const scan = outcome.archive_scan;
  if (!scan || !Array.isArray(scan.errors) || scan.errors.length > 0 || !Array.isArray(scan.files) ||
      !Array.isArray(scan.unclassified) || !Array.isArray(scan.secrets) || !Array.isArray(scan.unsafe) ||
      typeof scan.digest !== "string" || !Number.isInteger(scan.file_count) || scan.file_count !== scan.files.length ||
      !Number.isInteger(scan.total_bytes)) {
    return keep("archive_scan_unavailable", { errors: scan?.errors || null });
  }
  // A secret-looking file is never copied into an evidence folder that may be committed, and
  // never dropped silently either: the worktree stays until a person deals with it.
  if (scan.secrets.length > 0) {
    return keep("secret_like_files_present", { files: scan.secrets, evidence_folder_committable: outcome.evidence_folder_committable ?? null });
  }
  if (scan.unsafe.length > 0) return keep("unarchivable_entries_present", { entries: scan.unsafe });
  if (scan.unclassified.length > 0) return keep("unclassified_ignored_files_present", { files: scan.unclassified });
  return null;
}

// The per-outcome rules for tickets whose result is not a pull request. Reached only after
// the shared safety checks (clean, nothing unpushed, no open PR, nothing live) have passed.
function decideOutcomeRelease({ candidate, facts, kind }) {
  const outcome = facts.outcome;
  if (!OUTCOME_ADMITTING_STATUSES.includes(outcome.status)) return keep("ticket_not_at_review_or_done", { status: outcome.status ?? null });
  const worktree = facts.worktree;
  const base = {
    event_type: RELEASED_EVENT,
    ticket_id: candidate.ticketId,
    repo_code: candidate.repoCode,
    worktree_path: path.resolve(worktree.path),
    branch: candidate.branch,
    head: worktree.head,
    pr_url: null,
    merge_commit: null,
    classification: kind,
    ancestry_status: null,
    outcome: kind,
    ...releaseLoss(facts),
  };
  let event;
  if (kind === "issue") {
    if (!validIssueUrl(outcome.issue?.url) || !["receipt", "landing_index"].includes(outcome.issue?.source)) {
      return keep("issue_url_missing_or_invalid");
    }
    // An issue ticket archives nothing, so ignored reports would be deleted with the worktree.
    const ignoredKeep = ignoredFilesKeep(outcome);
    if (ignoredKeep) return ignoredKeep;
    if (outcome.archive_scan.files.length > 0) return keep("ignored_reports_present", { files: outcome.archive_scan.files.map((file) => file.path) });
    event = { ...base, reason: "issue_recorded", issue_url: outcome.issue.url, issue_source: outcome.issue.source };
  } else {
    if (!validEvidencePath(outcome.evidence?.path, candidate.ticketId)) return keep("analysis_evidence_path_missing_or_invalid");
    const ignoredKeep = ignoredFilesKeep(outcome);
    if (ignoredKeep) return ignoredKeep;
    const scan = outcome.archive_scan;
    event = {
      ...base,
      reason: "analysis_archived",
      evidence_path: outcome.evidence.path,
      archive_path: `coord/evidence/${candidate.ticketId}/${archiveName(worktree.head)}`,
      archive_plan: { file_count: scan.file_count, total_bytes: scan.total_bytes, digest: scan.digest },
    };
  }
  return { eligible: true, action: "release", reason: event.reason, event, evidence: event };
}

function decideWorkspaceRelease({ candidate, facts } = {}) {
  if (candidate?.reviewCheckout) return decideReviewCheckoutRelease({ candidate, facts });
  if (!candidate || typeof candidate !== "object" || !facts || typeof facts !== "object") {
    return keep("missing_candidate_or_facts");
  }
  const ticketId = candidate.ticketId;
  const repoCode = candidate.repoCode;
  if (typeof ticketId !== "string" || !/^[A-Z][A-Z0-9_]*-\d+$/.test(ticketId) || typeof repoCode !== "string") {
    return keep("invalid_candidate");
  }
  if (hasProbeErrors(facts)) return keep("probe_failed", { probe_errors: facts.probe_errors || null });
  if (facts.ticket_id !== ticketId || facts.repo_code !== repoCode) return keep("candidate_mismatch");

  const matchingTicketIds = facts.matching_ticket_ids ?? candidate.matchingTicketIds;
  if (!Array.isArray(matchingTicketIds) || matchingTicketIds.length !== 1 || matchingTicketIds[0] !== ticketId) {
    return keep("ticket_match_not_unique", { matching_ticket_ids: matchingTicketIds ?? null });
  }
  const worktree = facts.worktree;
  const worktreeKeep = worktreeFactsKeep(candidate, facts);
  if (worktreeKeep) return worktreeKeep;

  if (facts.open_pr_exists !== false) return keep("open_pr_or_open_pr_state_unknown");
  const kind = outcomeKind(facts);
  if (kind === null) return keep("expected_outcome_unknown");
  if (kind !== "pr") {
    return activityFactsKeep(facts) || decideOutcomeRelease({ candidate, facts, kind });
  }
  // COORD-1079: under the strict policy a ticket worktree removed after its pull request settles keeps for ignored
  // files, as helper and review checkouts do; outcome tickets have their own archive rules above.
  const ticketIgnoredKeep = strictIgnoredKeep(facts, "ticket_worktree");
  if (ticketIgnoredKeep) return ticketIgnoredKeep;
  const pr = facts.pr;
  const prState = String(pr?.state || "").toLowerCase();
  if (!pr || !["merged", "closed"].includes(prState) || typeof pr.url !== "string" || !pr.url) {
    return keep("pull_request_state_unknown");
  }
  if (typeof candidate.branch !== "string" || !candidate.branch || typeof pr.headRefName !== "string" ||
      !pr.headRefName || branchName(candidate.branch) !== branchName(pr.headRefName)) {
    return keep("pull_request_branch_mismatch");
  }
  const activityKeep = activityFactsKeep(facts);
  if (activityKeep) return activityKeep;

  const ancestryStatus = facts.ancestry_status;
  const classification = facts.classification;
  const mergeCommit = pr.mergeCommit || facts.merge_commit || null;
  const remoteBranch = facts.remote_branch;
  if (!remoteBranch || remoteBranch.fresh !== true) return keep("remote_branch_evidence_stale_or_unknown");
  if (["merged_without_closeout", "recorded"].includes(classification) && facts.integration_fresh !== true) {
    return keep("integration_remote_evidence_stale_or_unknown");
  }
  let reason;
  if ((classification === "merged_without_closeout" || classification === "recorded") &&
      prState === "merged" && ancestryStatus === "confirmed") {
    if (!validCommit(mergeCommit)) return keep("merge_commit_unknown");
    const headPreserved = remoteBranch.contains_head === true ||
      facts.integration_contains_worktree_head === true ||
      (validCommit(pr.headSha) && worktree.head.toLowerCase() === pr.headSha.toLowerCase());
    if (!headPreserved) return keep("worktree_head_not_preserved_remotely");
    reason = "merged_outside_coord";
  } else if (classification === "closed_unmerged" && prState === "closed" && pr.mergedAt === null) {
    if (remoteBranch.exists !== true || remoteBranch.contains_head !== true) {
      return keep("closed_unmerged_branch_not_preserved_remotely");
    }
    reason = "closed_unmerged_pushed";
  } else {
    return keep("pull_request_not_releasable", { classification: classification || null, ancestry_status: ancestryStatus || null });
  }

  const event = {
    event_type: RELEASED_EVENT,
    ticket_id: ticketId,
    repo_code: repoCode,
    worktree_path: path.resolve(worktree.path),
    branch: candidate.branch,
    head: worktree.head,
    reason,
    pr_url: pr.url,
    merge_commit: reason === "merged_outside_coord" ? mergeCommit : null,
    classification,
    ancestry_status: ancestryStatus || null,
    ...releaseLoss(facts),
  };
  return { eligible: true, action: "release", reason, event, evidence: event };
}

// COORD-1080: review checkouts made outside coord. A registration is a journal
// event; the current set is derived from the journal, and anything that cannot
// be read back as a well-formed registration is unregistered and kept.
const GITHUB_PR_URL = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+$/;

function reviewCheckoutKey(repoCode, worktreePath) {
  const digest = crypto.createHash("sha256").update(`${repoCode}\0${path.resolve(worktreePath)}`).digest("hex");
  return `REVIEW-${BigInt(`0x${digest.slice(0, 12)}`).toString(10)}`;
}

function normalizeReviewRegistration(details) {
  if (!details || typeof details !== "object") return null;
  const { repo_code: repoCode, worktree_path: worktreePath, branch, head, pr_url: prUrl, expires_at: expiresAt } = details;
  if (typeof repoCode !== "string" || !repoCode || typeof worktreePath !== "string" || !path.isAbsolute(worktreePath) ||
      path.resolve(worktreePath) !== worktreePath || typeof branch !== "string" || !branch || !validCommit(head) ||
      typeof prUrl !== "string" || !GITHUB_PR_URL.test(prUrl)) return null;
  if (expiresAt !== null && (typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt)))) return null;
  const identity = details.identity;
  if (!identity || typeof identity !== "object" || typeof identity.git_dir !== "string" || !path.isAbsolute(identity.git_dir) ||
      typeof identity.ino !== "string" || !identity.ino || !Number.isFinite(identity.birthtime_ms)) return null;
  return { repo_code: repoCode, worktree_path: worktreePath, branch, head, pr_url: prUrl, expires_at: expiresAt,
    identity: { git_dir: identity.git_dir, ino: identity.ino, birthtime_ms: identity.birthtime_ms } };
}

function projectReviewCheckouts(events = []) {
  const registered = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.result !== "succeeded" || typeof event.ticket !== "string") continue;
    if (event.command === REVIEW_REGISTER_COMMAND) {
      const registration = event.details?.event_type === REVIEW_REGISTERED_EVENT ? normalizeReviewRegistration(event.details) : null;
      if (!registration || event.ticket !== reviewCheckoutKey(registration.repo_code, registration.worktree_path)) continue;
      registered.set(registration.worktree_path, { ...registration, ticket_id: event.ticket, registered_at: event.ts || null });
    } else if (isReleaseEvent(event) && event.details.reason === "review_checkout") {
      for (const [key, value] of registered) if (value.ticket_id === event.ticket) registered.delete(key);
    }
  }
  return registered;
}

function decideReviewCheckoutRelease({ candidate, facts } = {}) {
  const review = normalizeReviewRegistration(candidate?.reviewCheckout);
  if (!review || !facts || typeof facts !== "object") return keep("review_checkout_unregistered");
  if (candidate.repoCode !== review.repo_code || path.resolve(String(candidate.worktreePath)) !== review.worktree_path ||
      candidate.ticketId !== reviewCheckoutKey(review.repo_code, review.worktree_path)) return keep("invalid_candidate");
  if (hasProbeErrors(facts)) return keep("probe_failed", { probe_errors: facts.probe_errors || null });
  if (facts.ticket_id !== candidate.ticketId || facts.repo_code !== candidate.repoCode) return keep("candidate_mismatch");
  const worktreeKeep = worktreeFactsKeep(candidate, facts);
  if (worktreeKeep) return worktreeKeep;
  if (typeof candidate.branch !== "string" || branchName(candidate.branch) !== review.branch) return keep("review_checkout_branch_changed");
  // The registration belongs to one checkout: the same git directory, and a commit that still contains
  // the registered head. A checkout recreated at this path, reset elsewhere or rebased is not the one registered.
  const seen = facts.review?.identity;
  if (!seen || seen.git_dir !== review.identity.git_dir || seen.ino !== review.identity.ino || seen.birthtime_ms !== review.identity.birthtime_ms) {
    return keep("review_checkout_identity_changed");
  }
  const relations = facts.review?.relations || {};
  if (relations.checkout_contains_registered !== true) return keep("review_checkout_head_changed", { registered_head: review.head });
  const pr = facts.review?.registered_pr;
  const prState = String(pr?.state || "").toLowerCase();
  if (!pr || pr.url !== review.pr_url || !["merged", "closed", "open"].includes(prState)) return keep("pull_request_state_unknown");
  // The PR must be this checkout's PR: its head is the registered commit or a descendant of it. A head that is
  // unknown here, or a force-push to an unrelated commit, keeps the checkout until it is registered again.
  if (!validCommit(pr.head_oid) || relations.pr_contains_registered === null || relations.pr_contains_registered === undefined) {
    return keep("registered_pull_request_head_unknown");
  }
  if (relations.pr_contains_registered !== true) return keep("registered_pull_request_not_for_checkout");
  // Pushed is judged against fresh data, not the local remote-tracking refs: the PR head just read from the host,
  // or a live query of the remote branch.
  if (relations.head_on_pr !== true && !(facts.remote_branch?.fresh === true && facts.remote_branch?.contains_head === true)) {
    return keep("review_checkout_head_not_on_remote");
  }
  const expiresMs = review.expires_at === null ? null : Date.parse(review.expires_at);
  const nowMs = facts.review?.now_ms;
  let outcome = prState === "open" ? null : prState;
  if (!outcome && expiresMs !== null && Number.isFinite(nowMs) && nowMs >= expiresMs) outcome = "expired";
  if (!outcome) return keep("review_checkout_not_yet_releasable", { pr_state: prState, expires_at: review.expires_at });
  if (outcome !== "expired" && facts.open_pr_exists !== false) return keep("open_pr_or_open_pr_state_unknown");
  const ignoredKeep = strictIgnoredKeep(facts, "review_checkout");
  if (ignoredKeep) return ignoredKeep;
  const activityKeep = activityFactsKeep(facts);
  if (activityKeep) return activityKeep;
  const event = {
    event_type: RELEASED_EVENT,
    ticket_id: candidate.ticketId,
    repo_code: candidate.repoCode,
    worktree_path: review.worktree_path,
    branch: candidate.branch,
    head: facts.worktree.head,
    reason: "review_checkout",
    outcome,
    pr_url: review.pr_url,
    merge_commit: outcome === "merged" ? (pr.mergeCommit || null) : null,
    classification: "review_checkout",
    ancestry_status: null,
    ...releaseLoss(facts),
  };
  return { eligible: true, action: "release", reason: "review_checkout", event, evidence: event };
}

function isReleaseEvent(event) {
  return event?.result === "succeeded" && event.details?.event_type === RELEASED_EVENT &&
    typeof event.ticket === "string" && event.details.ticket_id === event.ticket &&
    typeof event.details.repo_code === "string" && typeof event.details.worktree_path === "string";
}

function projectReleasedWorkspaces(events = [], { activeTicketIds = [] } = {}) {
  const released = new Map();
  const active = new Set(Array.isArray(activeTicketIds) ? activeTicketIds : []);
  for (const event of Array.isArray(events) ? events : []) {
    const ticketId = event?.ticket;
    if (typeof ticketId !== "string") continue;
    if (invalidatesWorkspaceRelease(event, ticketId)) {
      released.delete(ticketId);
      continue;
    }
    if (isReleaseEvent(event)) {
      released.set(ticketId, { ...event.details, ticket_id: ticketId, ts: event.ts || null });
    }
  }
  for (const ticketId of active) released.delete(ticketId);
  return released;
}

function isWorkspaceReleased(events, ticketId, repoCode, options = {}) {
  if (options.activeLock === true) return false;
  const receipt = projectReleasedWorkspaces(events, options).get(ticketId);
  return Boolean(receipt && receipt.repo_code === repoCode);
}

function matchingIntent(events, candidate, expectedEvent = null) {
  const rows = events;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row?.ticket !== candidate.ticketId || row.result !== "succeeded") continue;
    if (invalidatesWorkspaceRelease(row, candidate.ticketId) ||
        row.details?.event_type === "workspace_release_intent_abandoned") return null;
    if (row.details?.event_type !== INTENT_EVENT) continue;
    const intent = row.details.workspace_release;
    if (intent?.ticket_id !== candidate.ticketId || intent?.repo_code !== candidate.repoCode ||
        intent?.worktree_path !== path.resolve(candidate.worktreePath) ||
        (expectedEvent && (intent?.head !== expectedEvent.head || intent?.reason !== expectedEvent.reason ||
          intent?.pr_url !== expectedEvent.pr_url || intent?.merge_commit !== expectedEvent.merge_commit ||
          (Object.prototype.hasOwnProperty.call(expectedEvent, "ticket_cycle_ts") &&
            intent?.ticket_cycle_ts !== expectedEvent.ticket_cycle_ts)))) return null;
    return row;
  }
  return null;
}

function latestReleaseForTicket(events, ticketId) {
  const rows = events;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row?.ticket !== ticketId || row.result !== "succeeded") continue;
    if (invalidatesWorkspaceRelease(row, ticketId)) return null;
    if (row.details?.event_type === INTENT_EVENT ||
        row.details?.event_type === "workspace_release_intent_abandoned") return null;
    if (isReleaseEvent(row)) return row;
  }
  return null;
}

function completedRelease(events, event) {
  const row = latestReleaseForTicket(events, event.ticket_id);
  return Boolean(row && row.details.repo_code === event.repo_code &&
    row.details.worktree_path === event.worktree_path && row.details.head === event.head);
}

function completedReleaseForCandidate(events, candidate) {
  const row = latestReleaseForTicket(events, candidate.ticketId);
  return row && row.details.repo_code === candidate.repoCode &&
    row.details.worktree_path === path.resolve(candidate.worktreePath) ? row : null;
}

function releaseIdempotencyKey(kind, event, intentTs = "") {
  return ["workspace-release", kind, event.ticket_id, event.repo_code, event.worktree_path,
    event.head, event.reason, event.pr_url, event.merge_commit || "none", event.ticket_cycle_ts || "initial",
    intentTs || "initial"].join(":");
}

function latestTicketCycleTs(events, ticketId) {
  const rows = events;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (invalidatesWorkspaceRelease(row, ticketId)) return row.ts || null;
  }
  return null;
}

function latestPendingWorkspaceReleaseIntent(events, ticketId, repoCode, worktreePath) {
  if (!Array.isArray(events) || typeof ticketId !== "string" || typeof repoCode !== "string" ||
      typeof worktreePath !== "string" || !worktreePath) return null;
  const targetPath = path.resolve(worktreePath);
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const row = events[index];
    if (row?.ticket !== ticketId || row.result !== "succeeded") continue;
    if (invalidatesWorkspaceRelease(row, ticketId) || isReleaseEvent(row) ||
        row.details?.event_type === "workspace_release_intent_abandoned") return null;
    if (row.details?.event_type !== INTENT_EVENT) continue;
    const intent = row.details.workspace_release;
    if (intent?.ticket_id === ticketId && intent?.repo_code === repoCode &&
        intent?.worktree_path === targetPath) return row;
  }
  return null;
}

function abandonIntent({ candidate, intent, withGovernanceMutation, readGovernanceEventLog }) {
  const event = intent.details.workspace_release;
  const intentTs = intent.ts || event.intent_created_at || "unknown";
  withGovernanceMutation({
    command: "workspaces-release-intent-abandoned",
    ticket: candidate.ticketId,
    forceLog: true,
    idempotencyKey: releaseIdempotencyKey("abandoned", event, intentTs),
    details: {
      event_type: "workspace_release_intent_abandoned",
      workspace_release: { ...event, abandoned_intent_ts: intentTs },
    },
  }, () => undefined);
  const events = readGovernanceEventLog();
  return Array.isArray(events) && events.some((row) => row?.result === "succeeded" &&
    row.ticket === candidate.ticketId && row.details?.event_type === "workspace_release_intent_abandoned" &&
    row.details?.workspace_release?.abandoned_intent_ts === intentTs);
}

class ReleaseRefused extends Error {}

function executeWorkspaceRelease({
  candidate,
  initialFacts = null,
  inspectCandidate,
  decide = decideWorkspaceRelease,
  withGovernanceMutation,
  removeWorktree,
  readGovernanceEventLog,
  worktreeState,
  archiveWorkspace,
  now = () => new Date().toISOString(),
} = {}) {
  if (typeof withGovernanceMutation !== "function" || typeof removeWorktree !== "function" ||
      typeof readGovernanceEventLog !== "function" || typeof worktreeState !== "function" ||
      typeof inspectCandidate !== "function") {
    return { released: false, action: "keep", reason: "release_executor_dependencies_missing" };
  }
  if (!candidate || typeof candidate.ticketId !== "string" || typeof candidate.repoCode !== "string" ||
      typeof candidate.worktreePath !== "string" || !candidate.worktreePath) {
    return { released: false, action: "keep", reason: "invalid_candidate" };
  }

  const readEvents = () => {
    const events = readGovernanceEventLog();
    return Array.isArray(events) ? events : null;
  };
  const eventsAtStart = readEvents();
  if (!eventsAtStart) return { released: false, action: "keep", reason: "release_event_log_unavailable" };
  const priorRelease = completedReleaseForCandidate(eventsAtStart, candidate);
  if (priorRelease) return { released: true, recovered: false, event: priorRelease.details };

  // The durable intent is the only authority for completing a crash-window
  // release. Absence is insufficient unless both the directory and Git
  // registration are gone, and the intent still matches the current ticket.
  const priorIntent = matchingIntent(eventsAtStart, candidate);
  const initialPresence = worktreeState(candidate.worktreePath);
  if (priorIntent && initialPresence?.pathExists === false && initialPresence?.registered === false) {
    const intentEvent = priorIntent.details.workspace_release;
    const completionDetails = { ...intentEvent, event_type: RELEASED_EVENT, recovered_from_intent_ts: priorIntent.ts || null };
    try {
      withGovernanceMutation({ command: "workspaces-release", ticket: candidate.ticketId, forceLog: true,
        idempotencyKey: releaseIdempotencyKey("completion", intentEvent, priorIntent.ts), details: completionDetails }, () => {
        const latest = readEvents();
        if (!latest) throw new ReleaseRefused("governance event log is unavailable");
        if (completedRelease(latest, intentEvent)) throw new ReleaseRefused("release was completed concurrently");
        const currentPresence = worktreeState(candidate.worktreePath);
        if (!matchingIntent(latest, candidate, intentEvent) || currentPresence?.pathExists !== false || currentPresence?.registered !== false) {
          throw new ReleaseRefused("release intent or absent-worktree state is no longer valid");
        }
      });
    } catch (error) {
      if (!(error instanceof ReleaseRefused)) throw error;
      const latest = readEvents();
      const existing = latest && completedReleaseForCandidate(latest, candidate);
      if (existing) return { released: true, recovered: false, event: existing.details };
      return { released: false, action: "keep", reason: "release_recovery_refused", detail: error.message };
    }
    const latest = readEvents();
    const completed = latest && completedReleaseForCandidate(latest, candidate);
    return completed
      ? { released: true, recovered: true, event: completed.details }
      : { released: false, action: "keep", reason: "release_recovery_not_completed" };
  }
  if (initialPresence?.pathExists !== true || initialPresence?.registered !== true) {
    return { released: false, action: "keep", reason: "worktree_absent_or_unregistered_without_recovery_intent" };
  }

  const previewFacts = initialFacts === null ? inspectCandidate(candidate) : initialFacts;
  if (previewFacts && typeof previewFacts.then === "function") {
    return { released: false, action: "keep", reason: "async_probes_not_supported" };
  }
  const initialDecision = decide({ candidate, facts: previewFacts });
  if (!initialDecision.eligible) return { released: false, ...initialDecision };
  const releaseEvent = initialDecision.event;
  const eventsBefore = readEvents();
  if (!eventsBefore) return { released: false, action: "keep", reason: "release_event_log_unavailable" };
  if (completedRelease(eventsBefore, releaseEvent)) return { released: true, recovered: false, event: releaseEvent };

  let intent = matchingIntent(eventsBefore, candidate, releaseEvent);
  if (!intent) {
    const intentPayload = { ...releaseEvent, ticket_cycle_ts: latestTicketCycleTs(eventsBefore, candidate.ticketId), intent_created_at: now() };
    withGovernanceMutation({
      command: "workspaces-release-intent",
      ticket: candidate.ticketId,
      forceLog: true,
      idempotencyKey: releaseIdempotencyKey("intent", intentPayload, intentPayload.intent_created_at || ""),
      details: { event_type: INTENT_EVENT, workspace_release: intentPayload },
    }, () => undefined);
    const eventsAfterIntent = readEvents();
    if (!eventsAfterIntent) return { released: false, action: "keep", reason: "release_event_log_unavailable" };
    intent = matchingIntent(eventsAfterIntent, candidate, releaseEvent);
    if (!intent) return { released: false, action: "keep", reason: "release_intent_not_durable" };
  }

  const intentEvent = intent.details.workspace_release;
  const completionDetails = { ...intentEvent, event_type: RELEASED_EVENT, release_intent_ts: intent.ts || null };
  try {
    withGovernanceMutation({ command: "workspaces-release", ticket: candidate.ticketId, forceLog: true,
      idempotencyKey: releaseIdempotencyKey("completion", intentEvent, intent.ts), details: completionDetails }, () => {
      const events = readEvents();
      if (!events) throw new ReleaseRefused("governance event log is unavailable");
      if (completedRelease(events, releaseEvent)) throw new ReleaseRefused("release was completed concurrently");
      if (!matchingIntent(events, candidate, intentEvent)) throw new ReleaseRefused("matching release intent is missing");
      const presence = worktreeState(candidate.worktreePath);
      if (presence?.pathExists !== true || presence?.registered !== true) throw new ReleaseRefused("worktree is absent, unregistered, or unknown");
      const freshFacts = inspectCandidate(candidate);
      if (freshFacts && typeof freshFacts.then === "function") throw new ReleaseRefused("async probes are unsupported");
      const freshDecision = decide({ candidate, facts: freshFacts });
      if (!freshDecision.eligible || JSON.stringify(freshDecision.event) !== JSON.stringify(releaseEvent)) {
        throw new ReleaseRefused(freshDecision.reason || "release evidence changed");
      }
      if (releaseEvent.outcome === "analysis") {
        // Archive, record and release are one mutation: the archive is verified complete before
        // the worktree is touched, and any failure here leaves the worktree in place.
        if (typeof archiveWorkspace !== "function") throw new ReleaseRefused("analysis archive service is unavailable");
        let archive;
        try {
          archive = archiveWorkspace({ candidate, event: releaseEvent, facts: freshFacts });
        } catch (error) {
          throw new ReleaseRefused(`analysis archive failed: ${error?.message || error}`);
        }
        const plan = releaseEvent.archive_plan;
        if (!archive || archive.file_count !== plan.file_count || archive.total_bytes !== plan.total_bytes ||
            typeof archive.manifest_sha256 !== "string" || !archive.manifest_sha256) {
          throw new ReleaseRefused("analysis archive was not verified complete");
        }
        completionDetails.archive = { path: releaseEvent.archive_path, file_count: archive.file_count, total_bytes: archive.total_bytes, manifest_sha256: archive.manifest_sha256 };
      }
      const removed = removeWorktree(candidate, freshFacts);
      const after = worktreeState(candidate.worktreePath);
      if (removed === false || after?.pathExists !== false || after?.registered !== false) {
        throw new ReleaseRefused("worktree removal refused");
      }
    });
    const latest = readEvents();
    const completed = latest && completedReleaseForCandidate(latest, candidate);
    return completed
      ? { released: true, recovered: false, event: completed.details }
      : { released: false, action: "keep", reason: "release_completion_not_durable" };
  } catch (error) {
    if (!(error instanceof ReleaseRefused)) throw error;
    const latest = readEvents();
    const existing = latest && completedReleaseForCandidate(latest, candidate);
    if (existing) return { released: true, recovered: false, event: existing.details };
    const presence = worktreeState(candidate.worktreePath);
    if (presence?.pathExists === true && presence?.registered === true) {
      try {
        if (!abandonIntent({ candidate, intent, withGovernanceMutation, readGovernanceEventLog })) {
          return { released: false, action: "keep", reason: "release_intent_abandonment_not_durable", detail: error.message };
        }
      } catch (abandonError) {
        return { released: false, action: "keep", reason: "release_intent_abandonment_failed", detail: abandonError.message };
      }
    }
    return { released: false, action: "keep", reason: "release_recheck_refused", detail: error.message };
  }
}

// COORD-1079: helper and detached checkouts (gate, review, merge and evidence runs) that are not a
// ticket's canonical worktree. They go through the same live-state and cleanliness rules as a
// release, and additionally need exactly one ticket attributed to them and that ticket closed.
const HELPER_REMOVED_EVENT = "workspace_helper_removed";
const REMOVAL_REFUSED_EVENT = "workspace_removal_refused";
const HELPER_ADMITTING_STATUSES = ["done", "superseded"];

function decideHelperCleanup({ candidate, facts } = {}) {
  if (!candidate || typeof candidate !== "object" || !facts || typeof facts !== "object" ||
      typeof candidate.worktreePath !== "string" || !candidate.worktreePath) {
    return keep("missing_candidate_or_facts");
  }
  if (hasProbeErrors(facts)) return keep("probe_failed", { probe_errors: facts.probe_errors || null });
  const ids = facts.matching_ticket_ids;
  if (!Array.isArray(ids) || ids.length === 0) return keep("helper_ticket_not_attributable");
  if (ids.length !== 1) return keep("helper_ticket_match_ambiguous", { matching_ticket_ids: ids });
  if (!HELPER_ADMITTING_STATUSES.includes(facts.ticket_status)) {
    return keep("helper_ticket_not_done_or_superseded", { ticket: ids[0], status: facts.ticket_status ?? null });
  }
  const stateKeep = worktreeFactsKeep(candidate, facts);
  if (stateKeep) return stateKeep;
  const ignoredKeep = strictIgnoredKeep(facts, "helper_checkout");
  if (ignoredKeep) return ignoredKeep;
  const liveKeep = activityFactsKeep(facts);
  if (liveKeep) return liveKeep;
  const event = {
    event_type: HELPER_REMOVED_EVENT,
    ticket_id: ids[0],
    repo_code: candidate.repoCode || null,
    worktree_path: path.resolve(candidate.worktreePath),
    branch: candidate.branch || null,
    head: facts.worktree.head,
    reason: "helper_of_closed_ticket",
    ...releaseLoss(facts),
  };
  return { eligible: true, action: "remove", reason: event.reason, event, evidence: event };
}

// One governed, journaled removal of a helper checkout. The decision is repeated under the mutation
// lock and the checkout is removed only if it is still eligible and unchanged.
function executeHelperCleanup({ candidate, initialFacts, inspectCandidate, withGovernanceMutation, removeWorktree, worktreeState } = {}) {
  if (typeof withGovernanceMutation !== "function" || typeof removeWorktree !== "function" ||
      typeof inspectCandidate !== "function" || typeof worktreeState !== "function") {
    return { removed: false, action: "keep", reason: "helper_cleanup_dependencies_missing" };
  }
  const first = decideHelperCleanup({ candidate, facts: initialFacts });
  if (!first.eligible) return { removed: false, ...first };
  try {
    withGovernanceMutation({
      command: "workspaces-helper-cleanup",
      ticket: first.event.ticket_id,
      forceLog: true,
      idempotencyKey: ["workspace-helper-cleanup", first.event.ticket_id, first.event.worktree_path, first.event.head].join(":"),
      details: first.event,
    }, () => {
      const presence = worktreeState(candidate.worktreePath);
      if (presence?.pathExists !== true || presence?.registered !== true) throw new ReleaseRefused("helper checkout is absent, unregistered, or unknown");
      const fresh = inspectCandidate(candidate);
      if (fresh && typeof fresh.then === "function") throw new ReleaseRefused("async probes are unsupported");
      const again = decideHelperCleanup({ candidate, facts: fresh });
      if (!again.eligible || JSON.stringify(again.event) !== JSON.stringify(first.event)) {
        throw new ReleaseRefused(again.reason);
      }
      const removed = removeWorktree(candidate, fresh);
      const after = worktreeState(candidate.worktreePath);
      if (removed === false || after?.pathExists !== false || after?.registered !== false) throw new ReleaseRefused("helper checkout removal refused");
    });
  } catch (error) {
    if (!(error instanceof ReleaseRefused)) throw error;
    return { removed: false, action: "keep", reason: "helper_recheck_refused", detail: error.message };
  }
  return { removed: true, event: first.event };
}

module.exports = {
  RELEASED_EVENT,
  INTENT_EVENT,
  OUTCOME_KINDS,
  archiveName,
  HELPER_REMOVED_EVENT,
  REMOVAL_REFUSED_EVENT,
  decideHelperCleanup,
  executeHelperCleanup,
  decideWorkspaceRelease,
  executeWorkspaceRelease,
  isWorkspaceReleased,
  projectReleasedWorkspaces,
  latestPendingWorkspaceReleaseIntent,
  REVIEW_REGISTER_COMMAND,
  REVIEW_REGISTERED_EVENT,
  GITHUB_PR_URL,
  reviewCheckoutKey,
  projectReviewCheckouts,
};
