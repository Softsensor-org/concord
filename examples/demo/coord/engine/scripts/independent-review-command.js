"use strict";

// COORD-718: `gov record-independent-review <ticket>` — the governed writer for
// independent review evidence. The reviewer is the bound, registered session
// running the command; it never claims, locks, re-owns or edits the board row
// of the reviewed ticket. The record lands in the ticket's plan record through
// the canonical plan writer inside one governed mutation (runtime mutex,
// rollback, journal), so concurrent reviewers serialize and a refused write
// leaves no bytes behind.

const { readTicketForEvidence } = require("./governance-board-state.js");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { resolveEngineModule } = require("../../paths.js");
const { DEFAULT_PATHS, state } = require("./governance-context.js");
const { stableIdempotencyKey } = require("./idempotency.js");
const reviews = require(resolveEngineModule(path.resolve(__dirname, "..", ".."), "scripts/independent-reviews.js"));

// --finding is repeatable (array); --findings takes a comma list (string).
function toList(value) {
  return [value ?? []].flat().flatMap((item) => String(item).split(",")).map((item) => item.trim()).filter(Boolean);
}

// COORD-1104: one ticket's journal events. Only the last journal line may be torn (a crash mid-append, as in
// the journal reader); an unparsable line that names the ticket anywhere else, or a journal that cannot be
// read, cannot show who authored the ticket. A missing journal returns null: the caller decides whether the
// ticket could have had history.
function readTicketEvents(journalPath, ticketId) {
  let text;
  try {
    text = fs.readFileSync(journalPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`the journal cannot be read (${error.code || error.message})`);
  }
  const lines = text.split("\n");
  const last = lines.findLastIndex((line) => line.trim() !== "");
  const needle = `"${ticketId}"`;
  const events = [];
  for (const [index, line] of lines.entries()) {
    if (!line.includes(needle)) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      if (index !== last) throw new Error(`the journal line ${index + 1} names ${ticketId} and cannot be parsed`);
    }
  }
  return events;
}

// A missing journal is no history only for a genuinely fresh ticket: no owner, no lock, no plan record (which
// is where a review submission lives) and no status past todo. Anything else had a journal once.
function ticketHasHistory({ row, plan, lockExists }) {
  const started = Boolean(row.Status) && row.Status !== "todo";
  return Boolean(reviews.reviewOwnerOf(row.Owner)) || started || lockExists || Boolean(plan);
}

function createIndependentReviewCommand(deps = {}) {
  const {
    fail,
    readPlanState,
    updateCanonicalPlanState,
    withGovernanceMutation,
    inferTicketStatus,
    ensureCurrentAgentIdentity,
    context = DEFAULT_PATHS,
    controlPlaneLayout = () => require(resolveEngineModule(path.resolve(__dirname, "..", ".."), "scripts/control-plane-paths.js")).defaultControlPlaneLayout(),
    gitCommitExists = (root, commit) => spawnSync("git", ["-C", root, "cat-file", "-e", `${commit}^{commit}`], { stdio: "ignore" }).status === 0,
  } = deps;

  function repositoryRoot(repository) {
    if (repository === "coord") return controlPlaneLayout().coordRepoRoot;
    const code = Object.keys(context.repoRegistry).find((candidate) => context.repoRegistry[candidate] === repository);
    return code ? context.repoRoots[code] : null;
  }

  // guard:independent-review-record
  function assertReviewedCommitExists(repository, commit) {
    const root = repositoryRoot(repository);
    if (!root) fail(`record-independent-review cannot resolve repository "${repository}"; use coord or a configured repo name.`);
    if (!gitCommitExists(root, commit)) {
      fail(`record-independent-review: commit ${commit} does not exist in ${repository}; review an immutable commit that the repository contains.`);
    }
  }

  function readAuthorshipEvents(ticketId, row) {
    const unreadable = (reason) => fail(
      `record-independent-review: authorship of ${ticketId} cannot be read (${reason}); `
      + "an independent review needs a readable journal.",
    );
    let events;
    try {
      events = readTicketEvents(state.GOVERNANCE_EVENT_LOG_PATH, ticketId);
    } catch (error) {
      return unreadable(error.message);
    }
    if (events !== null) return events;
    const lockExists = fs.existsSync(path.join(state.LOCKS_DIR, `${ticketId}.lock`));
    if (ticketHasHistory({ row, plan: readPlanState(ticketId), lockExists })) return unreadable("the journal is missing");
    return [];
  }

  function bindReviewer(ticketId) {
    let identity;
    try {
      identity = ensureCurrentAgentIdentity({ allowAutoClaim: false, touchSession: false });
    } catch (error) {
      fail(`record-independent-review requires a bound reviewer session: ${error.message}`);
    }
    const agent = identity.agent;
    if (agent.status !== "active") fail(`record-independent-review: reviewer ${agent.handle} is not an active registered agent.`);
    const ref = readTicketForEvidence(deps, ticketId, "record-independent-review");
    const owner = reviews.reviewOwnerOf(ref.row.Owner);
    if (owner === agent.handle) {
      fail(`record-independent-review: ${agent.handle} owns ${ticketId}; an owner's review is self-review (use --review-cycle).`);
    }
    // COORD-1104: authorship is read from the journal, so it survives a transfer, submit (the lock is gone)
    // and a rebind of the author's thread to another handle.
    const events = readAuthorshipEvents(ticketId, ref.row);
    const { bar, gaps } = reviews.reviewerIndependence(events, {
      ticketId,
      handle: agent.handle,
      threadId: identity.session?.thread_id,
      owner,
    });
    if (bar) fail(`record-independent-review: ${bar}`);
    return { identity, row: ref.row, owner, gaps };
  }

  function buildReview(ticketId, bound, options) {
    const { identity, row, owner } = bound;
    try {
      return reviews.buildIndependentReview({
        ticketId,
        reviewer: {
          handle: identity.agent.handle,
          agent_id: identity.agent.id,
          session_id: identity.session.session_id,
          thread_id: identity.session.thread_id,
        },
        ownerAtReview: owner,
        repository: options.repository || reviews.repositoryForRepoCode(row.Repo, context.repoRegistry),
        commit: options.commit,
        method: options.method,
        findings: [...toList(options.finding), ...toList(options.findings)],
        verdict: options.verdict,
        summary: options.summary,
        reviewKey: options.reviewKey,
        supersedes: options.supersedes,
        corrects: options.corrects,
        reason: options.reason,
      });
    } catch (error) {
      return fail(`record-independent-review: ${error.message}`);
    }
  }

  function recordIndependentReviewCommand(ticketId, options = {}) {
    if (!ticketId) fail("record-independent-review requires <ticket-id>.");
    if (options.owner !== undefined || options.humanAdminOverride !== undefined) {
      fail("record-independent-review takes no --owner or --human-admin-override; the bound session is the reviewer.");
    }
    const plan = readPlanState(ticketId);
    if (!plan) fail(`record-independent-review requires an existing plan record for ${ticketId}.`);
    const review = buildReview(ticketId, bindReviewer(ticketId), options);
    assertReviewedCommitExists(review.repository, review.commit);
    // Identical retry is decided from the plan record before any mutation
    // opens, so it never journals; a conflicting id is refused below.
    if (reviews.isIdenticalIndependentReview(plan, review)) {
      console.log(JSON.stringify({ status: "unchanged", ticket: ticketId, review_id: review.id }, null, 2));
      return undefined;
    }
    const reviewer = review.reviewer;
    // The retry identity excludes time, session evidence and owner snapshot.
    const intent = { ...review, timestamp: undefined, owner_at_review: undefined, reviewer: reviewer.handle };
    const mutation = {
      command: "record-independent-review",
      ticket: ticketId,
      beforeStatus: inferTicketStatus(ticketId),
      idempotencyKey: stableIdempotencyKey("record-independent-review", ticketId, intent),
    };
    return withGovernanceMutation(mutation, () => {
      const bound = bindReviewer(ticketId);
      if (bound.identity.agent.handle !== reviewer.handle) fail("record-independent-review: reviewer identity changed during the write.");
      mutation.identity = bound.identity;
      let result;
      try {
        result = updateCanonicalPlanState(ticketId, {
          independentReview: { [reviews.INDEPENDENT_REVIEW_WRITE]: true, review: { ...review, owner_at_review: bound.owner } },
        });
      } catch (error) {
        fail(`record-independent-review: ${error.message}`);
      }
      const stored = result.record.independent_reviews?.find((entry) => entry.id === review.id);
      if (!stored) fail("record-independent-review: the canonical plan writer did not keep the review.");
      mutation.details = { review_id: stored.id, reviewer: stored.reviewer.handle, repository: stored.repository, commit: stored.commit, verdict: stored.verdict };
      const report = bound.gaps.length > 0 ? { authorship_gaps: bound.gaps } : {};
      Object.assign(mutation.details, report);
      console.log(JSON.stringify({ status: "recorded", ticket: ticketId, review: stored, ...report }, null, 2));
      return result;
    });
  }

  return { recordIndependentReviewCommand };
}

module.exports = Object.assign(createIndependentReviewCommand, { readTicketEvents, ticketHasHistory });
