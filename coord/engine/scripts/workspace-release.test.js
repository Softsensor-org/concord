"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  INTENT_EVENT,
  RELEASED_EVENT,
  decideHelperCleanup,
  decideWorkspaceRelease,
  executeHelperCleanup,
  executeWorkspaceRelease,
  isWorkspaceReleased,
  latestPendingWorkspaceReleaseIntent,
  projectReleasedWorkspaces,
  projectReviewCheckouts,
  reviewCheckoutKey,
  REVIEW_REGISTER_COMMAND,
  REVIEW_REGISTERED_EVENT,
} = require("./workspace-release");

const HEAD = "a".repeat(40);
const MERGE = "b".repeat(40);
const candidate = {
  ticketId: "COORD-1076",
  repoCode: "X",
  worktreePath: "/tmp/coord-release/COORD-1076",
  branch: "refs/heads/agent/coord-1076",
  matchingTicketIds: ["COORD-1076"],
};

function mergedFacts(overrides = {}) {
  return {
    ticket_id: candidate.ticketId,
    repo_code: candidate.repoCode,
    matching_ticket_ids: [candidate.ticketId],
    worktree: {
      path: candidate.worktreePath,
      registered: true,
      locked: false,
      head: HEAD,
      clean: true,
      status_entries: [],
      unpushed_commits: [],
      hidden_changes: [],
      own_state: { in_progress: [], uncontained_count: 0, reflog_only_commits: 0, reflog_only_commit_ids: [] },
    },
    ignored_entries: [],
    classification: "merged_without_closeout",
    ancestry_status: "confirmed",
    integration_fresh: true,
    integration_contains_worktree_head: false,
    open_pr_exists: false,
    pr: {
      state: "MERGED",
      mergedAt: "2026-11-28T12:00:00.000Z",
      url: "https://github.com/Softsensor-org/coord-template/pull/1076",
      headRefName: "agent/coord-1076",
      headSha: HEAD,
      mergeCommit: MERGE,
    },
    remote_branch: { exists: false, contains_head: false, fresh: true },
    lease: { live: false, source: "test", reason: null },
    gate_processes: { present: false, entries: [] },
    node_modules_dependents: [],
    process_cwd: { checked: true, inside: [], unreadable: 0 },
    probe_errors: [],
    ...overrides,
  };
}

// COORD-1080: a registered review checkout (pr-<n> made outside coord) and its facts.
const REVIEW_PATH = "/tmp/coord-release/reviewers/pr-7";
const reviewRegistration = {
  repo_code: "B", worktree_path: REVIEW_PATH, branch: "pr-7", head: HEAD,
  pr_url: "https://github.com/o/r/pull/7", expires_at: null,
  identity: { git_dir: "/tmp/coord-release/.git/worktrees/pr-7", ino: "1234", birthtime_ms: 1790000000000 },
};
const reviewCandidate = {
  ticketId: reviewCheckoutKey("B", REVIEW_PATH), repoCode: "B", worktreePath: REVIEW_PATH, branch: "pr-7",
  reviewCheckout: reviewRegistration,
};
const goodRelations = { checkout_contains_registered: true, pr_contains_registered: true, head_on_pr: true };
function reviewFacts(overrides = {}, { prState = "MERGED", nowMs = Date.parse("2026-12-01T00:00:00Z"), ignored = [], identity = reviewRegistration.identity, relations = {}, headOid = HEAD } = {}) {
  return mergedFacts({
    ticket_id: reviewCandidate.ticketId, repo_code: "B", classification: null,
    worktree: { ...mergedFacts().worktree, path: REVIEW_PATH },
    ignored_entries: ignored,
    review: { now_ms: nowMs, identity, relations: { ...goodRelations, ...relations }, registered_pr: {
      url: reviewRegistration.pr_url, state: prState.toLowerCase(), mergedAt: prState === "MERGED" ? "2026-11-28T12:00:00.000Z" : null, mergeCommit: MERGE, head_oid: headOid } },
    ...overrides,
  });
}
const withRegistration = (extra) => ({ ...reviewCandidate, reviewCheckout: { ...reviewRegistration, ...extra } });
const releaseReview = (outcome) => ({ eligible: true, action: "release", reason: "review_checkout", outcome });

// COORD-1078: facts for the issue and analysis outcomes. No PR exists for these tickets.
const ISSUE_URL = "https://github.com/Softsensor-org/coord-template/issues/1078";
function scanFacts(overrides = {}) {
  return { files: [{ path: "reports/a.md", size: 3, mtime_ms: 1 }], unclassified: [], secrets: [], unsafe: [], errors: [], file_count: 1, total_bytes: 3, digest: "f".repeat(64), ...overrides };
}
function outcomeFacts(kind, outcome = {}, overrides = {}) {
  const base = kind === "issue"
    ? { kind, status: "review", issue: { url: ISSUE_URL, source: "receipt" }, evidence: null, archive_scan: scanFacts({ files: [], file_count: 0, total_bytes: 0 }) }
    : { kind, status: "review", issue: null, evidence: { path: `coord/evidence/${candidate.ticketId}/a.md`, source: "receipt" }, archive_scan: scanFacts() };
  return mergedFacts({ open_pr_exists: false, pr: { state: null, url: null }, outcome: { ...base, ...outcome }, ...overrides });
}
const withWorktree = (extra) => ({ worktree: { ...mergedFacts().worktree, ...extra } });

// COORD-1079: the keep rules that release and helper cleanup share, as one table. Each row is a name, a
// change to a passing set of facts, and the reason both deciders must give. Both tests below read it.
function patched(facts, patch) {
  const copy = JSON.parse(JSON.stringify(facts));
  patch(copy);
  return copy;
}
const SHARED_KEEP_ROWS = [
  ["dirty worktree", (f) => { f.worktree.clean = false; }, "worktree_dirty"],
  ["worktree status contains changes", (f) => { f.worktree.status_entries = ["?? file"]; }, "worktree_dirty"],
  ["cleanliness unknown", (f) => { f.worktree.clean = null; }, "worktree_cleanliness_unknown"],
  ["worktree status unavailable", (f) => { f.worktree.status_entries = null; }, "worktree_status_unknown"],
  ["unpushed commits", (f) => { f.worktree.unpushed_commits = ["c".repeat(40)]; }, "worktree_has_unpushed_commits"],
  ["unpushed state unavailable", (f) => { f.worktree.unpushed_commits = null; }, "unpushed_commits_unknown"],
  ["missing worktree head", (f) => { f.worktree.head = null; }, "worktree_head_unknown"],
  ["worktree registration unknown", (f) => { f.worktree.registered = null; }, "worktree_not_registered_or_mismatched"],
  ["worktree path differs", (f) => { f.worktree.path = "/tmp/other"; }, "worktree_not_registered_or_mismatched"],
  ["live lease", (f) => { f.lease = { live: true }; }, "ticket_lease_or_heartbeat_live_or_unknown"],
  ["recent tracked-file change", (f) => { f.lease = { live: true, source: "tracked-file", reason: "tracked file activity is recent" }; }, "ticket_lease_or_heartbeat_live_or_unknown"],
  ["unknown lease", (f) => { f.lease = { live: null }; }, "ticket_lease_or_heartbeat_live_or_unknown"],
  ["missing lease facts", (f) => { delete f.lease; }, "ticket_lease_or_heartbeat_live_or_unknown"],
  ["registered gate process", (f) => { f.gate_processes = { present: true, entries: ["gate-1"] }; }, "gate_process_live_or_unknown"],
  ["missing gate process facts", (f) => { delete f.gate_processes; }, "gate_process_live_or_unknown"],
  ["dependent node_modules symlink", (f) => { f.node_modules_dependents = ["/tmp/other/node_modules"]; }, "worktree_has_node_modules_dependents"],
  ["dependent scan unknown", (f) => { delete f.node_modules_dependents; }, "node_modules_dependents_unknown"],
  // What status and rev-list --not --remotes cannot show.
  ["assume-unchanged or skip-worktree file", (f) => { f.worktree.hidden_changes = ["README.md"]; }, "worktree_has_hidden_changes"],
  ["hidden changes unknown", (f) => { f.worktree.hidden_changes = null; }, "worktree_hidden_changes_unknown"],
  ["hidden changes not probed", (f) => { delete f.worktree.hidden_changes; }, "worktree_hidden_changes_unknown"],
  ["commits only the checkout's own git state holds", (f) => { f.worktree.own_state.uncontained_count = 3; }, "worktree_git_state_holds_unpushed_commits"],
  ["a rebase, merge, bisect or cherry-pick in progress", (f) => { f.worktree.own_state.in_progress = ["rebase-merge"]; }, "worktree_operation_in_progress"],
  ["own git state unknown", (f) => { f.worktree.own_state = null; }, "worktree_own_git_state_unknown"],
  ["own git state not probed", (f) => { delete f.worktree.own_state; }, "worktree_own_git_state_unknown"],
  ["own git state count missing", (f) => { delete f.worktree.own_state.uncontained_count; }, "worktree_own_git_state_unknown"],
  ["git-locked worktree", (f) => { f.worktree.locked = true; }, "worktree_locked_or_lock_state_unknown"],
  ["git lock state unknown", (f) => { f.worktree.locked = null; }, "worktree_locked_or_lock_state_unknown"],
  ["git lock state missing", (f) => { delete f.worktree.locked; }, "worktree_locked_or_lock_state_unknown"],
  ["process working inside the checkout", (f) => { f.process_cwd = { checked: true, inside: [4242], unreadable: 0 }; }, "process_cwd_inside_worktree"],
  ["unreadable process information", (f) => { f.process_cwd = { checked: true, inside: [], unreadable: 2 }; }, "process_cwd_unreadable"],
  ["process table not read", (f) => { f.process_cwd = { checked: false, inside: [], unreadable: 0 }; }, "process_cwd_unknown"],
  ["process facts missing", (f) => { delete f.process_cwd; }, "process_cwd_unknown"],
];

test("workspace release eligibility is one table-driven fail-closed policy", () => {
  const eligible = { eligible: true, action: "release", reason: "merged_outside_coord" };
  const cases = [
    ["missing candidate", null, { reason: "missing_candidate_or_facts" }],
    ["confirmed merged PR with clean pushed worktree", mergedFacts(), eligible],
    ...SHARED_KEEP_ROWS.map(([name, patch, reason]) => [name, patched(mergedFacts(), patch), { reason }]),
    ["closed unmerged PR whose remote branch contains the local head", mergedFacts({
      classification: "closed_unmerged", ancestry_status: "not_ancestor", integration_contains_head: false,
      pr: { ...mergedFacts().pr, state: "CLOSED", mergedAt: null, mergeCommit: null },
      remote_branch: { exists: true, contains_head: true, fresh: true },
    }), { eligible: true, action: "release", reason: "closed_unmerged_pushed" }],
    ["open PR", mergedFacts({ open_pr_exists: true }), { reason: "open_pr_or_open_pr_state_unknown" }],
    ["probe failure", mergedFacts({ probe_errors: [{ probe: "lease", message: "unreadable" }] }), { reason: "probe_failed" }],
    ["missing probe-error list", (() => { const facts = mergedFacts(); delete facts.probe_errors; return facts; })(), { reason: "probe_failed" }],
    ["candidate identity mismatch", mergedFacts({ ticket_id: "COORD-2" }), { reason: "candidate_mismatch" }],
    ["unclassified PR", mergedFacts({ classification: "unknown" }), { reason: "pull_request_not_releasable" }],
    ["missing PR classification", mergedFacts({ classification: null, ancestry_status: null }), { reason: "pull_request_not_releasable" }],
    ["merged classification without confirmed ancestry", mergedFacts({ ancestry_status: "unknown" }), { reason: "pull_request_not_releasable" }],
    ["stale integration tracking", mergedFacts({ integration_fresh: false }), { reason: "integration_remote_evidence_stale_or_unknown" }],
    ["merge commit not on integration branch", mergedFacts({ ancestry_status: "not_ancestor" }), { reason: "pull_request_not_releasable" }],
    ["merge commit missing", mergedFacts({ pr: { ...mergedFacts().pr, mergeCommit: null } }), { reason: "merge_commit_unknown" }],
    ["local head not preserved remotely", mergedFacts({ pr: { ...mergedFacts().pr, headSha: "c".repeat(40) } }), { reason: "worktree_head_not_preserved_remotely" }],
    ["stale source remote", mergedFacts({ remote_branch: { exists: false, contains_head: false, fresh: false } }), { reason: "remote_branch_evidence_stale_or_unknown" }],
    ["closed unmerged branch is absent", mergedFacts({
      classification: "closed_unmerged", ancestry_status: "not_ancestor",
      pr: { ...mergedFacts().pr, state: "closed", mergedAt: null, mergeCommit: null },
      remote_branch: { exists: false, contains_head: false, fresh: true },
    }), { reason: "closed_unmerged_branch_not_preserved_remotely" }],
    ["closed unmerged branch lacks local head", mergedFacts({
      classification: "closed_unmerged", ancestry_status: "not_ancestor",
      pr: { ...mergedFacts().pr, state: "closed", mergedAt: null, mergeCommit: null },
      remote_branch: { exists: true, contains_head: false, fresh: true },
    }), { reason: "closed_unmerged_branch_not_preserved_remotely" }],
    ["closed unmerged with no ancestry record", mergedFacts({
      classification: "closed_unmerged", ancestry_status: null,
      pr: { ...mergedFacts().pr, state: "closed", mergedAt: null, mergeCommit: null },
      remote_branch: { exists: true, contains_head: true, fresh: true },
    }), { eligible: true, action: "release", reason: "closed_unmerged_pushed" }],
    ["ticket identity is ambiguous", mergedFacts({ matching_ticket_ids: [candidate.ticketId, "COORD-1"] }), { reason: "ticket_match_not_unique" }],
    ["PR branch differs", mergedFacts({ pr: { ...mergedFacts().pr, headRefName: "other" } }), { reason: "pull_request_branch_mismatch" }],
    ["candidate branch missing", mergedFacts({ pr: { ...mergedFacts().pr, headRefName: null } }), { reason: "pull_request_branch_mismatch" }],
    ["PR state unknown", mergedFacts({ pr: { ...mergedFacts().pr, state: null } }), { reason: "pull_request_state_unknown" }],
    ["remote source state unknown", mergedFacts({ remote_branch: null }), { reason: "remote_branch_evidence_stale_or_unknown" }],
    // COORD-1079: a ticket worktree also loses its ignored files; only a top-level node_modules is regenerable.
    ["ticket worktree with an ignored secret", mergedFacts({ ignored_entries: [".env"] }), { reason: "ticket_worktree_has_ignored_files" }],
    ["ticket worktree with an ignored report directory", mergedFacts({ ignored_entries: ["reports/", "node_modules/"] }), { reason: "ticket_worktree_has_ignored_files" }],
    ["ticket worktree with a nested node_modules", mergedFacts({ ignored_entries: ["backend/node_modules/"] }), { reason: "ticket_worktree_has_ignored_files" }],
    ["ticket worktree with ignored files unknown", mergedFacts({ ignored_entries: null }), { reason: "ticket_worktree_ignored_files_unknown" }],
    ["ticket worktree with ignored files not probed", mergedFacts({ ignored_entries: undefined }), { reason: "ticket_worktree_ignored_files_unknown" }],
    ["ticket worktree with only a top-level node_modules", mergedFacts({ ignored_entries: ["node_modules/"] }), eligible],
    // The cleanup policy. Facts that name no policy read as strict (the rows above). Under reclaim, ignored files and
    // commits held only by the reflog are given up, and the event says so.
    ["reclaim: ignored secret and reflog-only commits are given up", mergedFacts({ keep_policy: "reclaim", ignored_entries: [".env", "backend/node_modules/"],
      worktree: { ...mergedFacts().worktree, own_state: { in_progress: [], uncontained_count: 4, reflog_only_commits: 3 } } }), eligible],
    ["reclaim: ignored files unknown are still released", mergedFacts({ keep_policy: "reclaim", ignored_entries: null }), eligible],
    ["strict: the same facts keep for the reflog", mergedFacts({ keep_policy: "strict", worktree: { ...mergedFacts().worktree, own_state: { in_progress: [], uncontained_count: 4, reflog_only_commits: 3 } } }), { reason: "worktree_git_state_holds_unpushed_commits" }],
    ["strict: ignored secret keeps", mergedFacts({ keep_policy: "strict", ignored_entries: [".env"] }), { reason: "ticket_worktree_has_ignored_files" }],
    ["reclaim: an operation in progress still keeps", mergedFacts({ keep_policy: "reclaim", worktree: { ...mergedFacts().worktree, own_state: { in_progress: ["rebase-merge"], uncontained_count: 0, reflog_only_commits: 0 } } }), { reason: "worktree_operation_in_progress" }],
    ["reclaim: a hidden edit still keeps", mergedFacts({ keep_policy: "reclaim", worktree: { ...mergedFacts().worktree, hidden_changes: ["README.md"] } }), { reason: "worktree_has_hidden_changes" }],
    ["reclaim: commits whose changes are on no remote branch still keep", mergedFacts({ keep_policy: "reclaim", worktree: { ...mergedFacts().worktree, unpushed_commits: ["c".repeat(40)] } }), { reason: "worktree_has_unpushed_commits" }],
    ["merged PR in closed unmerged state", mergedFacts({ pr: { ...mergedFacts().pr, state: "closed" } }), { reason: "pull_request_not_releasable" }],
    // COORD-1080: review checkouts share the worktree and activity rules, and add review_checkout.
    ["review: registered clean checkout whose PR merged", reviewFacts(), releaseReview("merged"), reviewCandidate],
    ["review: registered clean checkout whose PR closed", reviewFacts({}, { prState: "CLOSED" }), releaseReview("closed"), reviewCandidate],
    ["review: open PR past its expiry", reviewFacts({ open_pr_exists: true }, { prState: "OPEN", nowMs: Date.parse("2026-12-31T00:00:00Z") }),
      releaseReview("expired"), withRegistration({ expires_at: "2026-12-30T00:00:00.000Z" })],
    ["review: open PR before its expiry", reviewFacts({}, { prState: "OPEN" }), { reason: "review_checkout_not_yet_releasable" },
      withRegistration({ expires_at: "2026-12-30T00:00:00.000Z" })],
    ["review: open PR with no expiry", reviewFacts({}, { prState: "OPEN", nowMs: Date.parse("2099-01-01T00:00:00Z") }), { reason: "review_checkout_not_yet_releasable" }, reviewCandidate],
    ["review: merged PR but another open PR on the branch", reviewFacts({ open_pr_exists: true }), { reason: "open_pr_or_open_pr_state_unknown" }, reviewCandidate],
    ["review: registered with local-only commits", reviewFacts({ worktree: { ...mergedFacts().worktree, path: REVIEW_PATH, unpushed_commits: ["c".repeat(40)] } }), { reason: "worktree_has_unpushed_commits" }, reviewCandidate],
    ["review: expired but with local-only commits", reviewFacts({ open_pr_exists: true, worktree: { ...mergedFacts().worktree, path: REVIEW_PATH, unpushed_commits: ["c".repeat(40)] } }, { prState: "OPEN", nowMs: Date.parse("2026-12-31T00:00:00Z") }),
      { reason: "worktree_has_unpushed_commits" }, withRegistration({ expires_at: "2026-12-30T00:00:00.000Z" })],
    ["review: dirty checkout", reviewFacts({ worktree: { ...mergedFacts().worktree, path: REVIEW_PATH, clean: false } }), { reason: "worktree_dirty" }, reviewCandidate],
    ["review: ignored local file", reviewFacts({}, { ignored: ["local-only.env"] }), { reason: "review_checkout_has_ignored_files" }, reviewCandidate],
    ["review: only node_modules is ignored", reviewFacts({}, { ignored: ["node_modules/"] }), releaseReview("merged"), reviewCandidate],
    ["review: ignored files unknown", reviewFacts({}, { ignored: null }), { reason: "review_checkout_ignored_files_unknown" }, reviewCandidate],
    ["review: branch changed since registration", reviewFacts(), { reason: "review_checkout_branch_changed" }, { ...reviewCandidate, branch: "other" }],
    ["review: registered PR not read back", reviewFacts({ review: { now_ms: 1, ignored_entries: [], identity: reviewRegistration.identity, relations: goodRelations, registered_pr: null } }), { reason: "pull_request_state_unknown" }, reviewCandidate],
    ["review: registered PR url differs", reviewFacts({ review: { now_ms: 1, ignored_entries: [], identity: reviewRegistration.identity, relations: goodRelations, registered_pr: { url: "https://github.com/o/r/pull/8", state: "merged" } } }), { reason: "pull_request_state_unknown" }, reviewCandidate],
    ["review: probe failure", reviewFacts({ probe_errors: [{ probe: "x", error: "y" }] }), { reason: "probe_failed" }, reviewCandidate],
    ["review: live activity", reviewFacts({ lease: { live: true } }), { reason: "ticket_lease_or_heartbeat_live_or_unknown" }, reviewCandidate],
    ["review: registered gate process", reviewFacts({ gate_processes: { present: true, entries: ["gate-1"] } }), { reason: "gate_process_live_or_unknown" }, reviewCandidate],
    ["review: PR head unrelated to the registered commit (force-pushed)", reviewFacts({}, { relations: { pr_contains_registered: false } }), { reason: "registered_pull_request_not_for_checkout" }, reviewCandidate],
    ["review: PR head unknown locally", reviewFacts({}, { relations: { pr_contains_registered: null } }), { reason: "registered_pull_request_head_unknown" }, reviewCandidate],
    ["review: PR head not reported", reviewFacts({}, { headOid: null }), { reason: "registered_pull_request_head_unknown" }, reviewCandidate],
    ["review: PR head relation missing", reviewFacts({}, { relations: { pr_contains_registered: undefined } }), { reason: "registered_pull_request_head_unknown" }, reviewCandidate],
    ["review: checkout no longer contains the registered head", reviewFacts({}, { relations: { checkout_contains_registered: false } }), { reason: "review_checkout_head_changed" }, reviewCandidate],
    ["review: checkout head relation unknown", reviewFacts({}, { relations: { checkout_contains_registered: null } }), { reason: "review_checkout_head_changed" }, reviewCandidate],
    ["review: checkout recreated (git directory differs)", reviewFacts({}, { identity: { ...reviewRegistration.identity, git_dir: "/tmp/other/.git/worktrees/pr-7" } }), { reason: "review_checkout_identity_changed" }, reviewCandidate],
    ["review: checkout recreated (inode differs)", reviewFacts({}, { identity: { ...reviewRegistration.identity, ino: "999" } }), { reason: "review_checkout_identity_changed" }, reviewCandidate],
    ["review: checkout recreated (birth time differs)", reviewFacts({}, { identity: { ...reviewRegistration.identity, birthtime_ms: 1 } }), { reason: "review_checkout_identity_changed" }, reviewCandidate],
    ["review: checkout identity unreadable", reviewFacts({}, { identity: null }), { reason: "review_checkout_identity_changed" }, reviewCandidate],
    ["review: head neither on the PR nor on a fresh remote branch", reviewFacts({}, { relations: { head_on_pr: false } }), { reason: "review_checkout_head_not_on_remote" }, reviewCandidate],
    ["review: head not on the PR but on the fresh remote branch", reviewFacts({ remote_branch: { exists: true, contains_head: true, fresh: true } }, { relations: { head_on_pr: false } }), releaseReview("merged"), reviewCandidate],
    ["review: head not on the PR and the remote branch answer is stale", reviewFacts({ remote_branch: { exists: true, contains_head: true, fresh: false } }, { relations: { head_on_pr: false } }), { reason: "review_checkout_head_not_on_remote" }, reviewCandidate],
    ["review: head relation to the PR unknown", reviewFacts({}, { relations: { head_on_pr: null } }), { reason: "review_checkout_head_not_on_remote" }, reviewCandidate],
    ["review: malformed registration is unregistered", reviewFacts(), { reason: "review_checkout_unregistered" }, withRegistration({ pr_url: "not a url" })],
    ["review: registration with an unreadable expiry is unregistered", reviewFacts(), { reason: "review_checkout_unregistered" }, withRegistration({ expires_at: "soon" })],
    ["review: candidate key differs from its registration", reviewFacts(), { reason: "invalid_candidate" }, { ...reviewCandidate, ticketId: "REVIEW-1" }],
    ["issue outcome with a recorded receipt", outcomeFacts("issue"), { eligible: true, action: "release", reason: "issue_recorded" }],
    ["issue outcome recorded in the landing index", outcomeFacts("issue", { issue: { url: ISSUE_URL, source: "landing_index" } }), { eligible: true, action: "release", reason: "issue_recorded" }],
    ["issue outcome released when done", outcomeFacts("issue", { status: "done" }), { eligible: true, action: "release", reason: "issue_recorded" }],
    ["issue outcome with no recorded URL", outcomeFacts("issue", { issue: null }), { reason: "issue_url_missing_or_invalid" }],
    ["issue outcome with a forged-looking URL", outcomeFacts("issue", { issue: { url: "https://github.com/o/r/issues/1/../../pull/2", source: "receipt" } }), { reason: "issue_url_missing_or_invalid" }],
    ["issue outcome with a look-alike host", outcomeFacts("issue", { issue: { url: "https://github.com.evil.test/o/r/issues/1", source: "receipt" } }), { reason: "issue_url_missing_or_invalid" }],
    ["issue outcome with an unrecorded source", outcomeFacts("issue", { issue: { url: ISSUE_URL, source: "claim" } }), { reason: "issue_url_missing_or_invalid" }],
    ["issue outcome with an ignored report that would be deleted", outcomeFacts("issue", { archive_scan: scanFacts() }), { reason: "ignored_reports_present" }],
    ["issue outcome with a secret-looking ignored file", outcomeFacts("issue", { archive_scan: scanFacts({ files: [], file_count: 0, total_bytes: 0, secrets: [".env"] }) }), { reason: "secret_like_files_present" }],
    ["issue outcome with an unclassifiable ignored file", outcomeFacts("issue", { archive_scan: scanFacts({ files: [], file_count: 0, total_bytes: 0, unclassified: ["scratch.bin"] }) }), { reason: "unclassified_ignored_files_present" }],
    ["issue outcome with a symlink among ignored files", outcomeFacts("issue", { archive_scan: scanFacts({ files: [], file_count: 0, total_bytes: 0, unsafe: [{ path: "l", reason: "symlink" }] }) }), { reason: "unarchivable_entries_present" }],
    ["issue outcome whose ignored files were not scanned", outcomeFacts("issue", { archive_scan: undefined }), { reason: "archive_scan_unavailable" }],
    ["issue outcome whose ignored-file scan failed", outcomeFacts("issue", { archive_scan: scanFacts({ files: [], file_count: 0, total_bytes: 0, errors: ["git failed"] }) }), { reason: "archive_scan_unavailable" }],
    ["issue outcome still doing", outcomeFacts("issue", { status: "doing" }), { reason: "ticket_not_at_review_or_done" }],
    ["issue outcome with local-only commits", outcomeFacts("issue", {}, withWorktree({ unpushed_commits: ["c".repeat(40)] })), { reason: "worktree_has_unpushed_commits" }],
    ["issue outcome with a dirty worktree", outcomeFacts("issue", {}, withWorktree({ clean: false })), { reason: "worktree_dirty" }],
    ["issue outcome with a live lease", outcomeFacts("issue", {}, { lease: { live: true } }), { reason: "ticket_lease_or_heartbeat_live_or_unknown" }],
    ["issue outcome with an open PR", outcomeFacts("issue", {}, { open_pr_exists: true }), { reason: "open_pr_or_open_pr_state_unknown" }],
    ["unrecognised outcome kind", mergedFacts({ outcome: { kind: "pull" } }), { reason: "expected_outcome_unknown" }],
    ["unknown outcome kind", mergedFacts({ outcome: { kind: null } }), { reason: "expected_outcome_unknown" }],
    ["analysis outcome with archivable reports", outcomeFacts("analysis"), { eligible: true, action: "release", reason: "analysis_archived" }],
    ["analysis outcome released when done", outcomeFacts("analysis", { status: "done" }), { eligible: true, action: "release", reason: "analysis_archived" }],
    ["analysis outcome without a recorded evidence path", outcomeFacts("analysis", { evidence: null }), { reason: "analysis_evidence_path_missing_or_invalid" }],
    ["analysis outcome with evidence for another ticket", outcomeFacts("analysis", { evidence: { path: "coord/evidence/COORD-1/a.md", source: "receipt" } }), { reason: "analysis_evidence_path_missing_or_invalid" }],
    ["analysis outcome with an escaping evidence path", outcomeFacts("analysis", { evidence: { path: `coord/evidence/${candidate.ticketId}/../x.md`, source: "receipt" } }), { reason: "analysis_evidence_path_missing_or_invalid" }],
    ["analysis outcome with no scan", outcomeFacts("analysis", { archive_scan: null }), { reason: "archive_scan_unavailable" }],
    ["analysis outcome with a scan error", outcomeFacts("analysis", { archive_scan: scanFacts({ errors: ["git failed"] }) }), { reason: "archive_scan_unavailable" }],
    ["analysis outcome with an unclassifiable ignored file", outcomeFacts("analysis", { archive_scan: scanFacts({ unclassified: ["scratch.bin"] }) }), { reason: "unclassified_ignored_files_present" }],
    ["analysis outcome with a secret-looking file", outcomeFacts("analysis", { archive_scan: scanFacts({ secrets: [".env"] }), evidence_folder_committable: true }), { reason: "secret_like_files_present" }],
    ["analysis outcome with a secret-looking file in an ignored folder", outcomeFacts("analysis", { archive_scan: scanFacts({ secrets: [".env"] }), evidence_folder_committable: false }), { reason: "secret_like_files_present" }],
    ["analysis outcome with a symlink or escaping entry", outcomeFacts("analysis", { archive_scan: scanFacts({ unsafe: [{ path: "link", reason: "symlink" }] }) }), { reason: "unarchivable_entries_present" }],
    ["analysis outcome with a scan whose count disagrees", outcomeFacts("analysis", { archive_scan: scanFacts({ file_count: 2 }) }), { reason: "archive_scan_unavailable" }],
    ["analysis outcome still doing", outcomeFacts("analysis", { status: "doing" }), { reason: "ticket_not_at_review_or_done" }],
    ["analysis outcome with local-only commits", outcomeFacts("analysis", {}, withWorktree({ unpushed_commits: ["c".repeat(40)] })), { reason: "worktree_has_unpushed_commits" }],
    ["analysis outcome with a dependent node_modules link", outcomeFacts("analysis", {}, { node_modules_dependents: ["/tmp/other"] }), { reason: "worktree_has_node_modules_dependents" }],
  ];

  for (const [name, facts, expected, rowCandidate] of cases) {
    const result = name === "missing candidate"
      ? decideWorkspaceRelease({ candidate: null, facts: mergedFacts() })
      : decideWorkspaceRelease({ candidate: rowCandidate || candidate, facts });
    if (expected.outcome) assert.equal(result.event?.outcome, expected.outcome, name);
    assert.equal(result.eligible, expected.eligible === true, name);
    assert.equal(result.action, expected.action || "keep", name);
    if (expected.reason) assert.equal(result.reason, expected.reason, name);
  }
  assert.equal(decideWorkspaceRelease({ candidate: { ...candidate, ticketId: "bad" }, facts: mergedFacts() }).reason, "invalid_candidate");
  assert.equal(decideWorkspaceRelease({ candidate, facts: null }).reason, "missing_candidate_or_facts");
  const candidateFallback = mergedFacts();
  delete candidateFallback.matching_ticket_ids;
  assert.equal(decideWorkspaceRelease({ candidate, facts: candidateFallback }).eligible, true);
  delete candidateFallback.probe_errors;
  assert.equal(decideWorkspaceRelease({ candidate, facts: candidateFallback }).reason, "probe_failed");
  const noTicketMatches = mergedFacts();
  delete noTicketMatches.matching_ticket_ids;
  assert.equal(decideWorkspaceRelease({ candidate: { ...candidate, matchingTicketIds: undefined }, facts: noTicketMatches }).reason, "ticket_match_not_unique");
});

// COORD-1079: helper and detached checkouts use the same shared keep table, plus attribution and ticket state.
const helperCandidate = { repoCode: "B", worktreePath: "/tmp/coord-889-path-decisions", branch: null, helper: true, matchingTicketIds: ["COORD-889"] };
function helperFacts(overrides = {}) {
  const { worktree } = mergedFacts();
  return {
    ...mergedFacts(), ticket_id: "COORD-889", repo_code: "B", matching_ticket_ids: ["COORD-889"], ticket_status: "done",
    worktree: { ...worktree, path: helperCandidate.worktreePath },
    remote_branch: { exists: true, contains_head: true, checkedAt: "2026-12-01T00:00:00.000Z", fresh: true }, ignored_entries: [], ...overrides,
  };
}

test("COORD-1079: helper cleanup applies every shared keep rule and removes only an attributed, closed, clean, pushed checkout", () => {
  for (const [name, patch, reason] of SHARED_KEEP_ROWS) {
    const result = decideHelperCleanup({ candidate: helperCandidate, facts: patched(helperFacts(), patch) });
    assert.equal(result.eligible, false, name);
    assert.equal(result.reason, reason, name);
  }
  const rows = [
    ["clean pushed checkout of a done ticket", {}, { eligible: true, action: "remove", reason: "helper_of_closed_ticket" }],
    ["checkout of a superseded ticket", { ticket_status: "superseded" }, { eligible: true, action: "remove", reason: "helper_of_closed_ticket" }],
    ["open evidence checkout of a ticket still in review", { ticket_status: "review" }, { reason: "helper_ticket_not_done_or_superseded" }],
    ["checkout of a ticket still doing", { ticket_status: "doing" }, { reason: "helper_ticket_not_done_or_superseded" }],
    ["ticket state unknown", { ticket_status: undefined }, { reason: "helper_ticket_not_done_or_superseded" }],
    ["no ticket attributable", { matching_ticket_ids: [] }, { reason: "helper_ticket_not_attributable" }],
    ["attribution missing", { matching_ticket_ids: undefined }, { reason: "helper_ticket_not_attributable" }],
    ["ambiguous ticket match", { matching_ticket_ids: ["COORD-889", "COORD-890"] }, { reason: "helper_ticket_match_ambiguous" }],
    ["probe failure", { probe_errors: [{ probe: "process-cwd", error: "unreadable" }] }, { reason: "probe_failed" }],
    ["probe list missing", { probe_errors: undefined }, { reason: "probe_failed" }],
    // Ignored files are destroyed by a removal and invisible to git status.
    ["an ignored secret", { ignored_entries: [".env"] }, { reason: "helper_checkout_has_ignored_files" }],
    ["an ignored directory of reports", { ignored_entries: ["reports/", "node_modules/"] }, { reason: "helper_checkout_has_ignored_files" }],
    ["ignored files unknown", { ignored_entries: null }, { reason: "helper_checkout_ignored_files_unknown" }],
    ["ignored files not probed", { ignored_entries: undefined }, { reason: "helper_checkout_ignored_files_unknown" }],
    ["only node_modules is ignored", { ignored_entries: ["node_modules/"] }, { eligible: true, action: "remove", reason: "helper_of_closed_ticket" }],
  ];
  for (const [name, patch, expected] of rows) {
    const result = decideHelperCleanup({ candidate: helperCandidate, facts: helperFacts(patch) });
    assert.equal(result.eligible, expected.eligible === true, name);
    assert.equal(result.action, expected.action || "keep", name);
    assert.equal(result.reason, expected.reason, name);
  }
  assert.equal(decideHelperCleanup({}).reason, "missing_candidate_or_facts");
  assert.equal(decideHelperCleanup({ candidate: helperCandidate, facts: null }).reason, "missing_candidate_or_facts");
});

test("COORD-1079: helper removal is journaled, re-decided under the mutation lock, and refused when the checkout changed", () => {
  const journal = [];
  let present = true;
  let removals = 0;
  const base = {
    candidate: helperCandidate,
    withGovernanceMutation: (mutation, work) => { journal.push(mutation); work(); },
    worktreeState: () => ({ pathExists: present, registered: present }),
    removeWorktree: () => { removals += 1; present = false; return true; },
  };
  const ok = executeHelperCleanup({ ...base, initialFacts: helperFacts(), inspectCandidate: () => helperFacts() });
  assert.equal(ok.removed, true);
  assert.equal(removals, 1);
  assert.equal(journal[0].command, "workspaces-helper-cleanup");
  assert.equal(journal[0].ticket, "COORD-889");
  assert.equal(journal[0].details.event_type, "workspace_helper_removed");

  present = true;
  const changed = executeHelperCleanup({ ...base, initialFacts: helperFacts(), inspectCandidate: () => helperFacts({ worktree: { ...helperFacts().worktree, clean: false } }) });
  assert.deepEqual([changed.removed, changed.reason, removals], [false, "helper_recheck_refused", 1]);
  const moved = executeHelperCleanup({ ...base, initialFacts: helperFacts(), inspectCandidate: () => helperFacts({ worktree: { ...helperFacts().worktree, head: "d".repeat(40) } }) });
  assert.equal(moved.reason, "helper_recheck_refused");
  const refused = executeHelperCleanup({ ...base, removeWorktree: () => false, initialFacts: helperFacts(), inspectCandidate: () => helperFacts() });
  assert.equal(refused.reason, "helper_recheck_refused");
  present = false;
  assert.equal(executeHelperCleanup({ ...base, initialFacts: helperFacts(), inspectCandidate: () => helperFacts() }).reason, "helper_recheck_refused");
  present = true;
  assert.equal(executeHelperCleanup({ ...base, initialFacts: helperFacts(), inspectCandidate: () => ({ then() {} }) }).reason, "helper_recheck_refused");
  assert.equal(executeHelperCleanup({ ...base, initialFacts: helperFacts({ ticket_status: "review" }), inspectCandidate: () => helperFacts() }).reason, "helper_ticket_not_done_or_superseded");
  assert.equal(executeHelperCleanup({ candidate: helperCandidate }).reason, "helper_cleanup_dependencies_missing");
  assert.throws(() => executeHelperCleanup({ ...base, withGovernanceMutation: () => { throw new Error("journal failed"); }, initialFacts: helperFacts(), inspectCandidate: () => helperFacts() }), /journal failed/);
});

test("COORD-1080: registrations are derived from the journal and fail closed", () => {
  const key = reviewCheckoutKey("B", REVIEW_PATH);
  const register = (details = {}, extra = {}) => ({
    ts: "t1", command: REVIEW_REGISTER_COMMAND, ticket: key, result: "succeeded",
    details: { event_type: REVIEW_REGISTERED_EVENT, ...reviewRegistration, ...details }, ...extra,
  });
  const release = { ts: "t2", command: "workspaces-release", ticket: key, result: "succeeded",
    details: { event_type: RELEASED_EVENT, ticket_id: key, repo_code: "B", worktree_path: REVIEW_PATH, reason: "review_checkout" } };
  const registered = (events) => [...projectReviewCheckouts(events).values()].map((entry) => entry.ticket_id);
  assert.deepEqual(registered([register()]), [key]);
  assert.deepEqual(registered([]), [], "no journal rows, no registrations");
  assert.deepEqual(registered(null), [], "an unreadable journal registers nothing");
  assert.deepEqual(registered([register({ pr_url: "https://example.com/pull/1" })]), []);
  assert.deepEqual(registered([register({ head: "short" })]), []);
  assert.deepEqual(registered([register({ worktree_path: "relative/pr-7" })]), []);
  assert.deepEqual(registered([register({}, { ticket: "REVIEW-1" })]), [], "a registration under another key is ignored");
  assert.deepEqual(registered([register({}, { result: "failed" })]), []);
  assert.deepEqual(registered([register(), release]), [], "a released checkout is no longer registered");
  assert.deepEqual(registered([register(), release, register({}, { ts: "t3" })]), [key], "registering again starts a new cycle");
  assert.deepEqual(registered([register({ identity: undefined })]), [], "a registration without a checkout identity is unregistered");
  assert.deepEqual(registered([register({ identity: { git_dir: "relative", ino: "1", birthtime_ms: 1 } })]), []);
  assert.deepEqual(registered([register({ identity: { ...reviewRegistration.identity, ino: 7 } })]), [], "a numeric inode is not a well-formed identity");
  assert.deepEqual(registered([register({ identity: { ...reviewRegistration.identity, ino: "" } })]), []);
  assert.deepEqual(registered([register({ identity: { ...reviewRegistration.identity, birthtime_ms: "now" } })]), []);
  assert.equal(projectReviewCheckouts([register({ expires_at: "2026-12-30T00:00:00.000Z" })]).get(REVIEW_PATH).expires_at, "2026-12-30T00:00:00.000Z");
  // A review release never counts as completed for a later registration of the same checkout.
  assert.equal(isWorkspaceReleased([register(), release, register({}, { ts: "t3" })], key, "B"), false);
});

test("release executor journals intent, re-probes under mutation, and records completion", () => {
  const facts = mergedFacts();
  const events = [
    { command: "start", ticket: candidate.ticketId, result: "succeeded", after_status: "doing", ts: "cycle-1" },
    { command: "comment", ticket: candidate.ticketId, result: "succeeded" },
    { command: "comment", ticket: "OTHER-1", result: "succeeded" },
  ];
  let present = true;
  let inspections = 0;
  const result = executeWorkspaceRelease({
    candidate,
    inspectCandidate: () => { inspections += 1; return facts; },
    readGovernanceEventLog: () => events,
    worktreeState: () => ({ pathExists: present, registered: present }),
    removeWorktree: () => { present = false; return true; },
    withGovernanceMutation: (metadata, action) => {
      const value = action();
      events.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details, ts: "2026-11-28T12:00:00.000Z" });
      return value;
    },
    now: () => "2026-11-28T11:59:00.000Z",
  });

  assert.equal(result.released, true);
  assert.equal(present, false);
  assert.equal(inspections, 2, "facts are re-probed inside the serialized mutation");
  assert.deepEqual(events.slice(3).map((event) => event.details.event_type), [INTENT_EVENT, RELEASED_EVENT]);
  assert.equal(events[4].details.reason, "merged_outside_coord");
  assert.equal(events[4].details.pr_url, facts.pr.url);
  assert.equal(events[4].details.merge_commit, MERGE);
  assert.equal(events[3].details.workspace_release.ticket_cycle_ts, "cycle-1");
  const eventCount = events.length;
  const retry = executeWorkspaceRelease({
    candidate,
    inspectCandidate: () => assert.fail("completed release must be recognized before probing"),
    readGovernanceEventLog: () => events,
    worktreeState: () => ({ pathExists: false, registered: false }),
    removeWorktree: () => assert.fail("completed release must not remove twice"),
    withGovernanceMutation: () => assert.fail("completed release must not journal twice"),
  });
  assert.equal(retry.released, true);
  assert.equal(events.length, eventCount);
});

test("COORD-1078: the analysis archive is verified before removal and a failed or unverified archive keeps the worktree", () => {
  function run(archiveWorkspace) {
    const facts = outcomeFacts("analysis");
    const events = [{ command: "start", ticket: candidate.ticketId, result: "succeeded", after_status: "doing" }];
    const order = [];
    let present = true;
    const result = executeWorkspaceRelease({
      candidate,
      inspectCandidate: () => facts,
      readGovernanceEventLog: () => events,
      worktreeState: () => ({ pathExists: present, registered: present }),
      removeWorktree: () => { order.push("remove"); present = false; return true; },
      archiveWorkspace: (args) => { order.push("archive"); return archiveWorkspace(args); },
      withGovernanceMutation: (metadata, action) => {
        const value = action();
        events.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details });
        return value;
      },
    });
    return { result, order, present, events };
  }
  const good = run(({ event }) => ({ file_count: event.archive_plan.file_count, total_bytes: event.archive_plan.total_bytes, manifest_sha256: "e".repeat(64) }));
  assert.equal(good.result.released, true);
  assert.deepEqual(good.order, ["archive", "remove"]);
  assert.equal(good.result.event.archive.path, `coord/evidence/${candidate.ticketId}/worktree-archive-${HEAD.slice(0, 12)}`);

  for (const [name, archive] of [
    ["throws", () => { throw new Error("disk full"); }],
    ["returns nothing", () => undefined],
    ["reports a short copy", () => ({ file_count: 0, total_bytes: 0, manifest_sha256: "e".repeat(64) })],
    ["reports one file too many", ({ event }) => ({ file_count: event.archive_plan.file_count + 1, total_bytes: event.archive_plan.total_bytes, manifest_sha256: "e".repeat(64) })],
    ["reports one file too few", ({ event }) => ({ file_count: event.archive_plan.file_count - 1, total_bytes: event.archive_plan.total_bytes, manifest_sha256: "e".repeat(64) })],
    ["reports more bytes than planned", ({ event }) => ({ file_count: event.archive_plan.file_count, total_bytes: event.archive_plan.total_bytes + 1, manifest_sha256: "e".repeat(64) })],
    ["reports fewer bytes than planned", ({ event }) => ({ file_count: event.archive_plan.file_count, total_bytes: event.archive_plan.total_bytes - 1, manifest_sha256: "e".repeat(64) })],
    ["has no manifest digest", ({ event }) => ({ file_count: event.archive_plan.file_count, total_bytes: event.archive_plan.total_bytes })],
  ]) {
    const bad = run(archive);
    assert.equal(bad.result.released, false, name);
    assert.equal(bad.present, true, name);
    assert.deepEqual(bad.order, ["archive"], `${name}: the worktree is never removed`);
    assert.ok(!bad.events.some((event) => event.details?.event_type === RELEASED_EVENT), name);
  }
  const missingService = executeWorkspaceRelease({
    candidate, inspectCandidate: () => outcomeFacts("analysis"),
    readGovernanceEventLog: () => [{ command: "start", ticket: candidate.ticketId, result: "succeeded" }],
    worktreeState: () => ({ pathExists: true, registered: true }),
    removeWorktree: () => assert.fail("must not remove without an archive service"),
    withGovernanceMutation: (metadata, action) => action(),
  });
  assert.equal(missingService.released, false);
});

test("release executor supports a pushed closed-unmerged PR without a merge commit", () => {
  const facts = mergedFacts({
    classification: "closed_unmerged",
    ancestry_status: null,
    pr: { ...mergedFacts().pr, state: "closed", mergedAt: null, mergeCommit: null },
    remote_branch: { exists: true, contains_head: true, fresh: true },
  });
  const events = [{ command: "start", ticket: candidate.ticketId, result: "succeeded", after_status: "doing" }];
  let present = true;
  const result = executeWorkspaceRelease({
    candidate,
    initialFacts: facts,
    inspectCandidate: () => facts,
    readGovernanceEventLog: () => events,
    worktreeState: () => ({ pathExists: present, registered: present }),
    removeWorktree: () => { present = false; return true; },
    withGovernanceMutation: (metadata, action) => {
      const value = action();
      events.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details });
      return value;
    },
  });
  assert.equal(result.released, true);
  assert.equal(result.event.reason, "closed_unmerged_pushed");
  assert.equal(result.event.merge_commit, null);
  assert.equal(result.event.ticket_cycle_ts, null);
});

test("release executor recovers only a matching durable intent when path and registration are absent", () => {
  const facts = mergedFacts();
  const release = decideWorkspaceRelease({ candidate, facts }).event;
  const events = [{
    command: "workspaces-release-intent",
    ticket: candidate.ticketId,
    result: "succeeded",
    details: { event_type: INTENT_EVENT, workspace_release: { ...release, intent_created_at: "2026-11-28T11:59:00.000Z" } },
  }];
  let inspections = 0;
  const result = executeWorkspaceRelease({
    candidate,
    inspectCandidate: () => { inspections += 1; throw new Error("must not probe an absent worktree"); },
    readGovernanceEventLog: () => events,
    worktreeState: () => ({ pathExists: false, registered: false }),
    removeWorktree: () => assert.fail("recovery must not remove twice"),
    withGovernanceMutation: (metadata, action) => {
      action();
      events.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details, ts: "2026-11-28T12:00:00.000Z" });
    },
  });
  assert.equal(result.released, true);
  assert.equal(result.recovered, true);
  assert.equal(inspections, 0);
  assert.equal(events.at(-1).details.event_type, RELEASED_EVENT);
});

test("release executor keeps work if the fresh serialized decision changes", () => {
  const events = [];
  let present = true;
  let inspections = 0;
  const result = executeWorkspaceRelease({
    candidate,
    inspectCandidate: () => {
      inspections += 1;
      return inspections === 1 ? mergedFacts() : mergedFacts({ lease: { live: true } });
    },
    readGovernanceEventLog: () => events,
    worktreeState: () => ({ pathExists: present, registered: present }),
    removeWorktree: () => { present = false; return true; },
    withGovernanceMutation: (metadata, action) => {
      try {
        const value = action();
        events.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details });
        return value;
      } catch (error) {
        if (error.name !== "ReleaseRefused") throw error;
      }
    },
  });
  assert.equal(result.released, false);
  assert.equal(result.reason, "release_recheck_refused");
  assert.equal(present, true);
  assert.equal(events.some((event) => event.details.event_type === RELEASED_EVENT), false);
  assert.equal(events.at(-1).details.event_type, "workspace_release_intent_abandoned");
  assert.equal(events.some((event) => event.details.event_type === INTENT_EVENT), true);
  assert.equal(events.some((event) => event.details.event_type === RELEASED_EVENT), false);
});

test("release executor propagates unexpected removal errors and supplies a fallback refusal reason", () => {
  const genericEvents = [];
  assert.throws(() => executeWorkspaceRelease({
    candidate,
    initialFacts: mergedFacts(),
    inspectCandidate: () => mergedFacts(),
    readGovernanceEventLog: () => genericEvents,
    worktreeState: () => ({ pathExists: true, registered: true }),
    removeWorktree: () => { throw new Error("unexpected filesystem failure"); },
    withGovernanceMutation: (metadata, action) => {
      const value = action();
      if (metadata.command === "workspaces-release-intent") {
        genericEvents.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details });
      }
      return value;
    },
  }), /unexpected filesystem failure/);

  const events = [];
  let decisions = 0;
  const result = executeWorkspaceRelease({
    candidate,
    initialFacts: mergedFacts(),
    inspectCandidate: () => mergedFacts(),
    decide: (input) => {
      decisions += 1;
      return decisions === 1
        ? decideWorkspaceRelease(input)
        : { eligible: false, reason: "", action: "keep", event: null };
    },
    readGovernanceEventLog: () => events,
    worktreeState: () => ({ pathExists: true, registered: true }),
    removeWorktree: () => assert.fail("ineligible fresh evidence must stop removal"),
    withGovernanceMutation: (metadata, action) => {
      const value = action();
      events.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details });
      return value;
    },
  });
  assert.equal(result.reason, "release_recheck_refused");
  assert.equal(result.detail, "release evidence changed");
});

test("release executor does not recover an intent invalidated by a new ticket lifecycle", () => {
  const release = decideWorkspaceRelease({ candidate, facts: mergedFacts() }).event;
  const events = [
    { command: "workspaces-release-intent", ticket: candidate.ticketId, result: "succeeded",
      details: { event_type: INTENT_EVENT, workspace_release: { ...release, intent_created_at: "t1" } } },
    { command: "start", ticket: candidate.ticketId, result: "succeeded", after_status: "doing", ts: "t2" },
  ];
  let inspections = 0;
  const result = executeWorkspaceRelease({
    candidate,
    inspectCandidate: () => { inspections += 1; throw new Error("absent worktree must not be newly probed"); },
    readGovernanceEventLog: () => events,
    worktreeState: () => ({ pathExists: false, registered: false }),
    removeWorktree: () => assert.fail("must not remove an absent worktree"),
    withGovernanceMutation: () => assert.fail("stale intent must not complete"),
  });
  assert.equal(result.released, false);
  assert.equal(result.reason, "worktree_absent_or_unregistered_without_recovery_intent");
  assert.equal(inspections, 0);
});

test("release executor requires Git deregistration as well as missing path for recovery", () => {
  const release = decideWorkspaceRelease({ candidate, facts: mergedFacts() }).event;
  const events = [{
    command: "workspaces-release-intent", ticket: candidate.ticketId, result: "succeeded", ts: "t1",
    details: { event_type: INTENT_EVENT, workspace_release: { ...release, intent_created_at: "t1" } },
  }];
  const result = executeWorkspaceRelease({
    candidate,
    inspectCandidate: () => assert.fail("registered missing path is ambiguous and must be kept"),
    readGovernanceEventLog: () => events,
    worktreeState: () => ({ pathExists: false, registered: true }),
    removeWorktree: () => assert.fail("must not remove a missing registered worktree"),
    withGovernanceMutation: () => assert.fail("must not record completion while registration remains"),
  });
  assert.equal(result.released, false);
  assert.equal(result.reason, "worktree_absent_or_unregistered_without_recovery_intent");
});

test("release executor does not create an intent for an ineligible candidate or non-durable intent", () => {
  const makeInput = (facts, events, append = true) => ({
    candidate,
    inspectCandidate: () => facts,
    readGovernanceEventLog: () => events,
    worktreeState: () => ({ pathExists: true, registered: true }),
    removeWorktree: () => assert.fail("ineligible or unjournaled candidates cannot be removed"),
    withGovernanceMutation: (metadata, action) => {
      action();
      if (append) events.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details });
    },
  });
  const ineligibleEvents = [];
  const ineligible = executeWorkspaceRelease(makeInput(mergedFacts({ lease: { live: true } }), ineligibleEvents));
  assert.equal(ineligible.released, false);
  assert.equal(ineligible.reason, "ticket_lease_or_heartbeat_live_or_unknown");
  assert.equal(ineligibleEvents.length, 0);
  const noDurableEvents = [];
  const noDurable = executeWorkspaceRelease(makeInput(mergedFacts(), noDurableEvents, false));
  assert.equal(noDurable.released, false);
  assert.equal(noDurable.reason, "release_intent_not_durable");
});

test("release executor abandons a failed removal intent and does not later recover it", () => {
  const events = [];
  const result = executeWorkspaceRelease({
    candidate,
    inspectCandidate: () => mergedFacts(),
    readGovernanceEventLog: () => events,
    worktreeState: () => ({ pathExists: true, registered: true }),
    removeWorktree: () => false,
    withGovernanceMutation: (metadata, action) => {
      const value = action();
      events.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details });
      return value;
    },
  });
  assert.equal(result.released, false);
  assert.equal(result.reason, "release_recheck_refused");
  assert.deepEqual(events.map((event) => event.details.event_type), [INTENT_EVENT, "workspace_release_intent_abandoned"]);
  const retry = executeWorkspaceRelease({
    candidate,
    inspectCandidate: () => assert.fail("abandoned intent cannot authorize recovery"),
    readGovernanceEventLog: () => events,
    worktreeState: () => ({ pathExists: false, registered: false }),
    removeWorktree: () => assert.fail("abandoned intent cannot remove"),
    withGovernanceMutation: () => assert.fail("abandoned intent cannot complete"),
  });
  assert.equal(retry.released, false);
  assert.equal(retry.reason, "worktree_absent_or_unregistered_without_recovery_intent");
});

test("an abandoned intent cannot deduplicate a later retry for the same PR, head, and ticket cycle", () => {
  const events = [];
  const idempotencyKeys = new Set();
  let present = true;
  let attempt = 0;
  const run = (shouldRemove) => executeWorkspaceRelease({
    candidate,
    initialFacts: mergedFacts(),
    inspectCandidate: () => mergedFacts(),
    readGovernanceEventLog: () => events,
    worktreeState: () => ({ pathExists: present, registered: present }),
    removeWorktree: () => {
      if (!shouldRemove) return false;
      present = false;
      return true;
    },
    now: () => ++attempt === 1 ? "intent-1" : "intent-2",
    withGovernanceMutation: (metadata, action) => {
      const value = action();
      if (!idempotencyKeys.has(metadata.idempotencyKey)) {
        idempotencyKeys.add(metadata.idempotencyKey);
        events.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded",
          details: metadata.details, ts: metadata.idempotencyKey });
      }
      return value;
    },
  });
  const failed = run(false);
  assert.equal(failed.released, false);
  assert.equal(events.at(-1).details.event_type, "workspace_release_intent_abandoned");
  const retried = run(true);
  assert.equal(retried.released, true);
  assert.deepEqual(events.filter((event) => event.details.event_type === INTENT_EVENT)
    .map((event) => event.details.workspace_release.intent_created_at), ["intent-1", "intent-2"]);
});

test("release executor reports when intent abandonment cannot be journaled", () => {
  for (const mode of ["missing", "throws"]) {
    const events = [];
    const result = executeWorkspaceRelease({
      candidate,
      inspectCandidate: () => mergedFacts(),
      readGovernanceEventLog: () => events,
      worktreeState: () => ({ pathExists: true, registered: true }),
      removeWorktree: () => false,
      withGovernanceMutation: (metadata, action) => {
        if (metadata.command === "workspaces-release-intent-abandoned") {
          if (mode === "throws") throw new Error("journal unavailable");
          action();
          return;
        }
        const value = action();
        events.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details });
        return value;
      },
    });
    assert.equal(result.released, false);
    assert.equal(result.reason, mode === "throws" ? "release_intent_abandonment_failed" : "release_intent_abandonment_not_durable");
  }
});

test("release executor uses an explicit unknown timestamp when an intent has no durable timestamp", () => {
  const events = [];
  const result = executeWorkspaceRelease({
    candidate,
    initialFacts: mergedFacts(),
    inspectCandidate: () => mergedFacts(),
    readGovernanceEventLog: () => events,
    worktreeState: () => ({ pathExists: true, registered: true }),
    removeWorktree: () => false,
    now: () => null,
    withGovernanceMutation: (metadata, action) => {
      const value = action();
      events.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details });
      return value;
    },
  });
  assert.equal(result.released, false);
  assert.equal(events.at(-1).details.workspace_release.abandoned_intent_ts, "unknown");
});

test("release executor reports recovery and completion callbacks that fail to persist receipts", () => {
  const release = decideWorkspaceRelease({ candidate, facts: mergedFacts() }).event;
  const intent = { command: "workspaces-release-intent", ticket: candidate.ticketId, result: "succeeded",
    details: { event_type: INTENT_EVENT, workspace_release: { ...release, intent_created_at: "created" } } };
  const recovery = executeWorkspaceRelease({
    candidate,
    readGovernanceEventLog: () => [intent],
    worktreeState: () => ({ pathExists: false, registered: false }),
    inspectCandidate: () => assert.fail("recovery does not probe"),
    removeWorktree: () => assert.fail("recovery does not remove"),
    withGovernanceMutation: (_metadata, action) => action(),
  });
  assert.equal(recovery.reason, "release_recovery_not_completed");

  const events = [];
  let present = true;
  const completion = executeWorkspaceRelease({
    candidate,
    initialFacts: mergedFacts(),
    inspectCandidate: () => mergedFacts(),
    readGovernanceEventLog: () => events,
    worktreeState: () => ({ pathExists: present, registered: present }),
    removeWorktree: () => { present = false; return true; },
    withGovernanceMutation: (metadata, action) => {
      const value = action();
      if (metadata.command === "workspaces-release-intent") {
        events.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details });
      }
      return value;
    },
  });
  assert.equal(completion.reason, "release_completion_not_durable");
});

test("release executor leaves the checkout when its matching intent, registration, or fresh evidence changes under lock", () => {
  const run = (mode) => {
    const events = [];
    let present = true;
    let removed = false;
    let stateReads = 0;
    let probeReads = 0;
    const result = executeWorkspaceRelease({
      candidate,
      initialFacts: mergedFacts(),
      inspectCandidate: () => {
        probeReads += 1;
        if (mode === "async_probe" && probeReads > 0) return Promise.resolve(mergedFacts());
        if (mode === "changed_head" && probeReads > 0) {
          const changed = "c".repeat(40);
          return mergedFacts({ worktree: { ...mergedFacts().worktree, head: changed }, pr: { ...mergedFacts().pr, headSha: changed } });
        }
        return mergedFacts();
      },
      readGovernanceEventLog: () => events,
      worktreeState: () => {
        stateReads += 1;
        if (mode === "missing_worktree" && stateReads >= 2) return { pathExists: false, registered: false };
        return { pathExists: present, registered: present };
      },
      removeWorktree: () => { removed = true; present = false; return true; },
      withGovernanceMutation: (metadata, action) => {
        if (metadata.command === "workspaces-release" && mode === "missing_intent") {
          events.splice(0, events.length);
        }
        const value = action();
        events.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details });
        return value;
      },
    });
    assert.equal(result.released, false, mode);
    assert.equal(removed, false, mode);
    return { result, events };
  };
  for (const mode of ["missing_intent", "missing_worktree", "async_probe", "changed_head"]) {
    const { result } = run(mode);
    assert.equal(result.reason, "release_recheck_refused", mode);
  }
});

test("release executor rechecks a recovery intent inside the mutation lock", () => {
  const release = decideWorkspaceRelease({ candidate, facts: mergedFacts() }).event;
  const events = [{
    command: "workspaces-release-intent", ticket: candidate.ticketId, result: "succeeded", ts: "t1",
    details: { event_type: INTENT_EVENT, workspace_release: { ...release, intent_created_at: "t1" } },
  }];
  const result = executeWorkspaceRelease({
    candidate,
    inspectCandidate: () => assert.fail("valid intent recovery does not need a probe"),
    readGovernanceEventLog: () => events,
    worktreeState: () => ({ pathExists: false, registered: false }),
    removeWorktree: () => assert.fail("recovery never removes twice"),
    withGovernanceMutation: (metadata, action) => {
      events.push({ command: "start", ticket: candidate.ticketId, result: "succeeded", after_status: "doing" });
      action();
    },
  });
  assert.equal(result.released, false);
  assert.equal(result.reason, "release_recovery_refused");
  assert.equal(events.some((event) => event.details?.event_type === RELEASED_EVENT), false);
});

test("release executor rejects a mismatched old intent and accepts a concurrent durable completion once", () => {
  const facts = mergedFacts();
  const release = decideWorkspaceRelease({ candidate, facts }).event;
  const oldIntent = { ...release, head: "c".repeat(40), intent_created_at: "old" };
  const events = [{ command: "workspaces-release-intent", ticket: candidate.ticketId, result: "succeeded",
    details: { event_type: INTENT_EVENT, workspace_release: oldIntent } }];
  let present = true;
  let removed = 0;
  const result = executeWorkspaceRelease({
    candidate,
    inspectCandidate: () => facts,
    readGovernanceEventLog: () => events,
    worktreeState: () => ({ pathExists: present, registered: present }),
    removeWorktree: () => { removed += 1; present = false; return true; },
    withGovernanceMutation: (metadata, action) => {
      if (metadata.command === "workspaces-release") {
        events.push({ command: metadata.command, ticket: candidate.ticketId, result: "succeeded", details: metadata.details });
        try { action(); } catch (error) { if (error.name !== "ReleaseRefused") throw error; }
        return;
      }
      const value = action();
      events.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details });
      return value;
    },
  });
  assert.equal(result.released, true);
  assert.equal(removed, 0, "a matching durable completion observed under lock prevents duplicate removal");
  assert.equal(events.filter((event) => event.details?.event_type === RELEASED_EVENT).length, 1);
});

test("release executor binds a recovered intent to the exact ticket lifecycle timestamp", () => {
  const event = { ...decideWorkspaceRelease({ candidate, facts: mergedFacts() }).event, ticket_cycle_ts: "cycle-1" };
  const events = [{ command: "workspaces-release-intent", ticket: candidate.ticketId, result: "succeeded", ts: "intent-ts",
    details: { event_type: INTENT_EVENT, workspace_release: { ...event, intent_created_at: "created" } } }];
  let present = true;
  const result = executeWorkspaceRelease({
    candidate,
    decide: () => ({ eligible: true, event, reason: event.reason, action: "release" }),
    initialFacts: mergedFacts(),
    inspectCandidate: () => mergedFacts(),
    readGovernanceEventLog: () => events,
    worktreeState: () => ({ pathExists: present, registered: present }),
    removeWorktree: () => { present = false; return true; },
    withGovernanceMutation: (metadata, action) => {
      const value = action();
      events.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details });
      return value;
    },
  });
  assert.equal(result.released, true);
  assert.equal(result.event.ticket_cycle_ts, "cycle-1");
});

test("release executor refuses missing services, malformed candidates, and asynchronous probe results", () => {
  assert.equal(executeWorkspaceRelease({ candidate }).reason, "release_executor_dependencies_missing");
  const invalid = executeWorkspaceRelease({
    candidate: { ...candidate, worktreePath: undefined },
    inspectCandidate: () => assert.fail("invalid candidate must stop before probing"),
    withGovernanceMutation: () => assert.fail("invalid candidate must not mutate"),
    removeWorktree: () => assert.fail("invalid candidate must not remove"),
    readGovernanceEventLog: () => [],
    worktreeState: () => ({ pathExists: true, registered: true }),
  });
  assert.equal(invalid.reason, "invalid_candidate");
  const emptyPath = executeWorkspaceRelease({
    candidate: { ...candidate, worktreePath: "" },
    inspectCandidate: () => assert.fail("invalid candidate must stop before probing"),
    withGovernanceMutation: () => assert.fail("invalid candidate must not mutate"),
    removeWorktree: () => assert.fail("invalid candidate must not remove"),
    readGovernanceEventLog: () => [],
    worktreeState: () => ({ pathExists: true, registered: true }),
  });
  assert.equal(emptyPath.reason, "invalid_candidate");
  const asyncProbe = executeWorkspaceRelease({
    candidate,
    inspectCandidate: () => Promise.resolve(mergedFacts()),
    withGovernanceMutation: () => assert.fail("async probes must stop before mutation"),
    removeWorktree: () => assert.fail("async probes must stop before removal"),
    readGovernanceEventLog: () => [],
    worktreeState: () => ({ pathExists: true, registered: true }),
  });
  assert.equal(asyncProbe.reason, "async_probes_not_supported");
});

test("release executor fails closed when the initial journal is unavailable", () => {
  const events = [];
  let reads = 0;
  let present = true;
  const result = executeWorkspaceRelease({
    candidate,
    initialFacts: mergedFacts(),
    inspectCandidate: () => mergedFacts(),
    readGovernanceEventLog: () => (++reads === 1 ? null : events),
    worktreeState: () => ({ pathExists: present, registered: present }),
    removeWorktree: () => { present = false; return true; },
    withGovernanceMutation: (metadata, action) => {
      const value = action();
      events.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details });
      return value;
    },
  });
  assert.equal(result.released, false);
  assert.equal(result.reason, "release_event_log_unavailable");
  assert.equal(present, true);
  assert.equal(events.length, 0);
});

test("release executor fails closed when a journal read becomes unavailable before or after intent", () => {
  for (const failedRead of [2, 3, 4]) {
    const events = [];
    let reads = 0;
    let removed = false;
    const result = executeWorkspaceRelease({
      candidate,
      initialFacts: mergedFacts(),
      inspectCandidate: () => mergedFacts(),
      readGovernanceEventLog: () => (++reads === failedRead ? null : events),
      worktreeState: () => ({ pathExists: true, registered: true }),
      removeWorktree: () => { removed = true; return false; },
      withGovernanceMutation: (metadata, action) => {
        const value = action();
        events.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details });
        return value;
      },
    });
    assert.equal(result.released, false);
    assert.equal(result.reason, failedRead === 4 ? "release_recheck_refused" : "release_event_log_unavailable");
    assert.equal(removed, false);
  }
});

test("release recovery refuses to complete when its serialized journal read is unavailable", () => {
  const release = decideWorkspaceRelease({ candidate, facts: mergedFacts() }).event;
  const events = [{ command: "workspaces-release-intent", ticket: candidate.ticketId, result: "succeeded",
    details: { event_type: INTENT_EVENT, workspace_release: { ...release, intent_created_at: "created" } } }];
  let reads = 0;
  const result = executeWorkspaceRelease({
    candidate,
    readGovernanceEventLog: () => (++reads === 2 ? null : events),
    worktreeState: () => ({ pathExists: false, registered: false }),
    inspectCandidate: () => assert.fail("recovery must not probe"),
    removeWorktree: () => assert.fail("recovery must not remove"),
    withGovernanceMutation: (_metadata, action) => action(),
  });
  assert.equal(result.released, false);
  assert.equal(result.reason, "release_recovery_refused");
});

test("release executor recognizes a completion committed during preview without starting a second removal", () => {
  const completion = { command: "workspaces-release", ticket: candidate.ticketId, result: "succeeded", details: {
    ...decideWorkspaceRelease({ candidate, facts: mergedFacts() }).event,
    event_type: RELEASED_EVENT,
  } };
  const events = [];
  let reads = 0;
  const result = executeWorkspaceRelease({
    candidate,
    initialFacts: mergedFacts(),
    inspectCandidate: () => mergedFacts(),
    readGovernanceEventLog: () => (++reads === 1 ? events : [completion]),
    worktreeState: () => ({ pathExists: true, registered: true }),
    removeWorktree: () => assert.fail("a concurrent durable completion must prevent removal"),
    withGovernanceMutation: () => assert.fail("a concurrent durable completion must prevent another intent"),
  });
  assert.equal(result.released, true);
  assert.equal(result.event.head, HEAD);
});

test("release executor does not treat a prior release of another worktree path as this checkout's release", () => {
  const oldRelease = decideWorkspaceRelease({ candidate, facts: mergedFacts() }).event;
  const events = [
    { command: "workspaces-release", ticket: candidate.ticketId, result: "succeeded",
      details: { ...oldRelease, worktree_path: `${candidate.worktreePath}-old`, event_type: RELEASED_EVENT } },
    { command: "workspaces-release-intent", ticket: candidate.ticketId, result: "succeeded",
      details: { event_type: INTENT_EVENT, workspace_release: { ...oldRelease, intent_created_at: "recreated" } } },
  ];
  let present = true;
  const result = executeWorkspaceRelease({
    candidate,
    initialFacts: mergedFacts(),
    inspectCandidate: () => mergedFacts(),
    readGovernanceEventLog: () => events,
    worktreeState: () => ({ pathExists: present, registered: present }),
    removeWorktree: () => { present = false; return true; },
    withGovernanceMutation: (metadata, action) => {
      const value = action();
      events.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details });
      return value;
    },
  });
  assert.equal(result.released, true);
  assert.equal(result.event.worktree_path, candidate.worktreePath);
});

test("release executor recovers a concurrent completion and refuses a mutation that fails before recovery", () => {
  const intentEvent = { ...decideWorkspaceRelease({ candidate, facts: mergedFacts() }).event, intent_created_at: "intent" };
  const intent = { command: "workspaces-release-intent", ticket: candidate.ticketId, result: "succeeded", ts: "intent-ts",
    details: { event_type: INTENT_EVENT, workspace_release: intentEvent } };
  const completion = { command: "workspaces-release", ticket: candidate.ticketId, result: "succeeded",
    details: { ...intentEvent, event_type: RELEASED_EVENT } };
  const events = [intent];
  const concurrentlyCompleted = executeWorkspaceRelease({
    candidate,
    readGovernanceEventLog: () => events,
    worktreeState: () => ({ pathExists: false, registered: false }),
    inspectCandidate: () => assert.fail("recovery must not probe"),
    removeWorktree: () => assert.fail("recovery must not remove twice"),
    withGovernanceMutation: (metadata, action) => { events.push(completion); action(); },
  });
  assert.equal(concurrentlyCompleted.released, true);
  assert.equal(concurrentlyCompleted.recovered, false);

  assert.throws(() => executeWorkspaceRelease({
    candidate,
    readGovernanceEventLog: () => [intent],
    worktreeState: () => ({ pathExists: false, registered: false }),
    inspectCandidate: () => assert.fail("recovery must not probe"),
    removeWorktree: () => assert.fail("recovery must not remove"),
    withGovernanceMutation: () => { throw new Error("journal write failed"); },
  }), /journal write failed/);
});

test("doctor projection uses the latest release and ignores active or restarted tickets", () => {
  const release = { command: "workspaces-release", ticket: candidate.ticketId, result: "succeeded", details: {
    event_type: RELEASED_EVENT, ticket_id: candidate.ticketId, repo_code: "X", worktree_path: candidate.worktreePath,
  } };
  const events = [release];
  assert.equal(isWorkspaceReleased(events, candidate.ticketId, "X"), true);
  assert.equal(isWorkspaceReleased(events, candidate.ticketId, "X", { activeLock: true }), false);
  assert.equal(isWorkspaceReleased(events, candidate.ticketId, "Y"), false);
  assert.equal(isWorkspaceReleased(null, candidate.ticketId, "X"), false);
  assert.equal(projectReleasedWorkspaces([{ result: "succeeded" }]).size, 0);
  assert.equal(projectReleasedWorkspaces(events, { activeTicketIds: [candidate.ticketId] }).has(candidate.ticketId), false);
  assert.equal(projectReleasedWorkspaces(null, { activeTicketIds: null }).size, 0);
  events.push({ command: "start", ticket: candidate.ticketId, result: "succeeded", after_status: "doing" });
  assert.equal(projectReleasedWorkspaces(events).has(candidate.ticketId), false);
});

test("workspace release projection ignores unrelated events that merely carry after_status doing", () => {
  const release = { command: "workspaces-release", ticket: candidate.ticketId, result: "succeeded", details: {
    event_type: RELEASED_EVENT, ticket_id: candidate.ticketId, repo_code: "X", worktree_path: candidate.worktreePath,
  } };
  const events = [release,
    { command: "comment", ticket: candidate.ticketId, result: "succeeded", after_status: "doing" },
    { command: "start", ticket: candidate.ticketId, result: "failed", after_status: "doing" },
  ];
  assert.equal(projectReleasedWorkspaces(events).get(candidate.ticketId).repo_code, "X");
  events.push({ command: "return-doing", ticket: candidate.ticketId, result: "succeeded", after_status: "doing" });
  assert.equal(projectReleasedWorkspaces(events).has(candidate.ticketId), false);
});

test("pending release intent projection respects completion, abandonment, lifecycle, repo, and path", () => {
  const intent = { command: "workspaces-release-intent", ticket: candidate.ticketId, result: "succeeded",
    details: { event_type: INTENT_EVENT, workspace_release: { ticket_id: candidate.ticketId, repo_code: "X", worktree_path: candidate.worktreePath } } };
  const newer = { ...intent, ts: "newer" };
  assert.equal(latestPendingWorkspaceReleaseIntent(null, candidate.ticketId, "X", candidate.worktreePath), null);
  assert.equal(latestPendingWorkspaceReleaseIntent([
    { command: "comment", ticket: "OTHER-1", result: "succeeded" },
    { command: "comment", ticket: candidate.ticketId, result: "succeeded" },
  ], candidate.ticketId, "X", candidate.worktreePath), null);
  assert.equal(latestPendingWorkspaceReleaseIntent([intent], candidate.ticketId, "Y", candidate.worktreePath), null);
  assert.equal(latestPendingWorkspaceReleaseIntent([intent], candidate.ticketId, "X", `${candidate.worktreePath}-other`), null);
  assert.equal(latestPendingWorkspaceReleaseIntent([intent, newer], candidate.ticketId, "X", candidate.worktreePath), newer);
  for (const invalidator of [
    { command: "return-doing", ticket: candidate.ticketId, result: "succeeded" },
    { command: "workspaces-release", ticket: candidate.ticketId, result: "succeeded",
      details: { event_type: RELEASED_EVENT, ticket_id: candidate.ticketId, repo_code: "X", worktree_path: candidate.worktreePath } },
    { command: "workspaces-release-intent-abandoned", ticket: candidate.ticketId, result: "succeeded",
      details: { event_type: "workspace_release_intent_abandoned" } },
  ]) {
    assert.equal(latestPendingWorkspaceReleaseIntent([intent, invalidator], candidate.ticketId, "X", candidate.worktreePath), null);
  }
});

test("COORD-1080: an interrupted review release is completed once and a failed removal can be rerun", () => {
  const key = reviewCandidate.ticketId;
  const events = [{ command: REVIEW_REGISTER_COMMAND, ticket: key, result: "succeeded", details: { event_type: REVIEW_REGISTERED_EVENT, ...reviewRegistration } }];
  let present = true;
  let failRemoval = true;
  const run = () => executeWorkspaceRelease({
    candidate: reviewCandidate,
    inspectCandidate: () => reviewFacts(),
    readGovernanceEventLog: () => events,
    worktreeState: () => ({ pathExists: present, registered: present }),
    removeWorktree: () => { if (failRemoval) throw new Error("disk went away"); present = false; return true; },
    withGovernanceMutation: (metadata, action) => {
      const value = action();
      events.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details });
      return value;
    },
  });
  assert.throws(run, /disk went away/);
  assert.equal(present, true);
  assert.equal(events.filter((event) => event.details?.event_type === RELEASED_EVENT).length, 0);
  assert.equal(events.filter((event) => event.details?.event_type === INTENT_EVENT).length, 1, "the intent was journaled before removal");
  failRemoval = false;
  const rerun = run();
  assert.equal(rerun.released, true);
  const releases = events.filter((event) => event.details?.event_type === RELEASED_EVENT);
  assert.equal(releases.length, 1);
  assert.equal(releases[0].details.reason, "review_checkout");
  assert.equal(projectReviewCheckouts(events).size, 0, "the completed release unregisters the checkout");
  // A crash after removal but before completion: intent only, path gone. The rerun completes it without probing.
  const crashed = events.slice(0, 1);
  const release = decideWorkspaceRelease({ candidate: reviewCandidate, facts: reviewFacts() }).event;
  crashed.push({ command: "workspaces-release-intent", ticket: key, result: "succeeded",
    details: { event_type: INTENT_EVENT, workspace_release: { ...release, intent_created_at: "2026-11-28T11:59:00.000Z" } } });
  const recovered = executeWorkspaceRelease({
    candidate: { ...reviewCandidate, reviewCheckout: undefined, pendingIntent: true },
    inspectCandidate: () => assert.fail("recovery must not probe an absent checkout"),
    readGovernanceEventLog: () => crashed,
    worktreeState: () => ({ pathExists: false, registered: false }),
    removeWorktree: () => assert.fail("recovery must not remove twice"),
    withGovernanceMutation: (metadata, action) => {
      action();
      crashed.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details });
    },
  });
  assert.equal(recovered.released, true);
  assert.equal(recovered.recovered, true);
  assert.equal(crashed.filter((event) => event.details?.event_type === RELEASED_EVENT).length, 1);
  assert.equal(projectReviewCheckouts(crashed).size, 0);
});

test("COORD-1079: a release names the policy in force and what it gave up, in the journal event", () => {
  const event = (facts) => decideWorkspaceRelease({ candidate, facts }).event;
  const reclaim = event(mergedFacts({ keep_policy: "reclaim", ignored_entries: [".env", "dist/"],
    worktree: { ...mergedFacts().worktree, own_state: { in_progress: [], uncontained_count: 2, reflog_only_commits: 2, reflog_only_commit_ids: ["a".repeat(40), "b".repeat(40)] } } }));
  assert.equal(reclaim.keep_policy, "reclaim");
  assert.deepEqual(reclaim.given_up, { reflog_only_commits: 2, reflog_only_commit_ids: ["a".repeat(40), "b".repeat(40)], ignored_files: [".env", "dist/"], ignored_file_count: 2 });
  const strict = event(mergedFacts({ keep_policy: "strict" }));
  assert.equal(strict.keep_policy, "strict");
  assert.deepEqual(strict.given_up, { reflog_only_commits: 0, reflog_only_commit_ids: [], ignored_files: [], ignored_file_count: 0 });
  assert.equal(event(mergedFacts()).keep_policy, "strict", "facts that name no policy read as strict");
  // The path list is bounded and the count is not.
  const many = Array.from({ length: 250 }, (_, index) => `cache-${index}/`);
  const bounded = event(mergedFacts({ keep_policy: "reclaim", ignored_entries: many })).given_up;
  assert.deepEqual([bounded.ignored_files.length, bounded.ignored_file_count], [200, 250]);
  // The commits are named by id, bounded, with the exact count beside them.
  const ids = Array.from({ length: 30 }, (_, index) => index.toString(16).padStart(40, "0"));
  const named = event(mergedFacts({ keep_policy: "reclaim", worktree: { ...mergedFacts().worktree, own_state: { in_progress: [], uncontained_count: 30, reflog_only_commits: 30, reflog_only_commit_ids: ids } } })).given_up;
  assert.deepEqual([named.reflog_only_commits, named.reflog_only_commit_ids.length, named.reflog_only_commit_ids[0]], [30, 20, ids[0]]);
  // What the probe could not say is reported as unknown, not as zero.
  const unknown = event(mergedFacts({ keep_policy: "reclaim", ignored_entries: null, worktree: { ...mergedFacts().worktree, own_state: { in_progress: [] } } })).given_up;
  assert.deepEqual(unknown, { reflog_only_commits: null, reflog_only_commit_ids: null, ignored_files: null, ignored_file_count: null });
});

test("COORD-1080: review-checkout decisions keep on malformed, unlabelled or partial facts and say why", () => {
  const keptFor = (cand, facts) => decideWorkspaceRelease({ candidate: cand, facts });

  // A registration that is not an object is unregistered, whatever the facts say.
  for (const bad of ["registered", 7, true]) {
    assert.equal(keptFor({ ...reviewCandidate, reviewCheckout: bad }, reviewFacts()).reason, "review_checkout_unregistered", String(bad));
  }

  // Probe failure with no probe_errors list at all still names the failure, with no invented errors.
  const noList = reviewFacts();
  delete noList.probe_errors;
  const unknownErrors = keptFor(reviewCandidate, noList);
  assert.equal(unknownErrors.reason, "probe_failed");
  assert.deepEqual(unknownErrors.evidence, { probe_errors: null });
  const listed = keptFor(reviewCandidate, reviewFacts({ probe_errors: [{ probe: "review-pull-request", error: "boom" }] }));
  assert.deepEqual(listed.evidence, { probe_errors: [{ probe: "review-pull-request", error: "boom" }] });

  // Facts about another ticket or another repository are never applied to this checkout.
  assert.equal(keptFor(reviewCandidate, reviewFacts({ ticket_id: "REVIEW-1" })).reason, "candidate_mismatch");
  assert.equal(keptFor(reviewCandidate, reviewFacts({ repo_code: "F" })).reason, "candidate_mismatch");

  // A matching identity with no containment relations at all cannot prove the head is unchanged.
  const noRelations = reviewFacts();
  delete noRelations.review.relations;
  const headChanged = keptFor(reviewCandidate, noRelations);
  assert.equal(headChanged.reason, "review_checkout_head_changed");
  assert.deepEqual(headChanged.evidence, { registered_head: HEAD });

  // A merged PR that carries no merge commit releases with merge_commit null, not undefined.
  const merged = keptFor(reviewCandidate, reviewFacts({}, { prState: "MERGED" }));
  assert.equal(merged.event.merge_commit, MERGE);
  const noMergeCommit = reviewFacts();
  delete noMergeCommit.review.registered_pr.mergeCommit;
  const released = keptFor(reviewCandidate, noMergeCommit);
  assert.equal(released.eligible, true);
  assert.equal(released.event.outcome, "merged");
  assert.equal(released.event.merge_commit, null);
});

test("COORD-1080: the journal projection ignores rows that carry no registration details", () => {
  const key = reviewCheckoutKey("B", REVIEW_PATH);
  const row = (extra) => ({ ts: "t1", command: REVIEW_REGISTER_COMMAND, ticket: key, result: "succeeded", ...extra });
  assert.equal(projectReviewCheckouts([row({})]).size, 0, "no details at all");
  assert.equal(projectReviewCheckouts([row({ details: null })]).size, 0);
  assert.equal(projectReviewCheckouts([row({ details: { event_type: "something_else", ...reviewRegistration } })]).size, 0, "another event type");
  assert.equal(projectReviewCheckouts([row({ details: { event_type: REVIEW_REGISTERED_EVENT, ...reviewRegistration } })]).size, 1);
});

test("COORD-1078: a ticket with no recorded status is kept as not at review or done, with a null status", () => {
  const facts = outcomeFacts("issue", { status: undefined });
  const decision = decideWorkspaceRelease({ candidate, facts });
  assert.equal(decision.eligible, false);
  assert.equal(decision.reason, "ticket_not_at_review_or_done");
  assert.deepEqual(decision.evidence, { status: null });
  const doing = decideWorkspaceRelease({ candidate, facts: outcomeFacts("issue", { status: "doing" }) });
  assert.deepEqual(doing.evidence, { status: "doing" });
});

test("COORD-1078: an analysis release without an archive service, or whose archiver throws a non-Error, keeps the worktree", () => {
  const run = ({ archiveWorkspace }) => {
    const events = [{ command: "start", ticket: candidate.ticketId, result: "succeeded", after_status: "doing" }];
    const removed = [];
    const result = executeWorkspaceRelease({
      candidate,
      inspectCandidate: () => outcomeFacts("analysis"),
      readGovernanceEventLog: () => events,
      worktreeState: () => ({ pathExists: true, registered: true }),
      removeWorktree: () => { removed.push(true); return true; },
      ...(archiveWorkspace ? { archiveWorkspace } : {}),
      withGovernanceMutation: (metadata, action) => {
        const value = action();
        events.push({ command: metadata.command, ticket: metadata.ticket, result: "succeeded", details: metadata.details });
        return value;
      },
    });
    return { result, removed, events };
  };
  const missing = run({});
  assert.equal(missing.result.released, false);
  assert.equal(missing.result.reason, "release_recheck_refused");
  assert.equal(missing.result.detail, "analysis archive service is unavailable");
  assert.deepEqual(missing.removed, []);
  assert.ok(!missing.events.some((event) => event.details?.event_type === RELEASED_EVENT));

  for (const [thrown, text] of [["disk full", "disk full"], [{ code: 28 }, "[object Object]"], [new Error(""), "Error"]]) {
    const failed = run({ archiveWorkspace: () => { throw thrown; } });
    assert.equal(failed.result.released, false, String(text));
    assert.equal(failed.result.reason, "release_recheck_refused");
    assert.equal(failed.result.detail, `analysis archive failed: ${thrown instanceof Error ? thrown : text}`);
    assert.deepEqual(failed.removed, []);
  }
});

test("COORD-1117: a helper checkout with no repository code is removable, and the removal event records the repo as null", () => {
  const { repoCode, ...withoutRepo } = helperCandidate;
  assert.equal(repoCode, "B");
  const result = decideHelperCleanup({ candidate: withoutRepo, facts: helperFacts() });
  assert.equal(result.eligible, true);
  assert.equal(result.action, "remove");
  assert.equal(result.event.repo_code, null);
  assert.equal(result.event.ticket_id, "COORD-889");
  assert.equal(result.event.worktree_path, helperCandidate.worktreePath);
});
