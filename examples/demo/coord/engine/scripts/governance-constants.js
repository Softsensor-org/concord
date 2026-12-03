"use strict";

// COORD-071: shared governance constants + tiny helpers.
//
// These values were previously re-typed in more than one engine module
// (lifecycle.js and governance-repair.js each defined their own copies of the
// stalled-lock / template-feedback windows and the trigger pattern). Defining
// them once here removes the silent-drift risk where one copy is tuned and the
// other is forgotten. Engine-managed; not a project config seam.

// 24h: a ticket lock whose heartbeat is older than this is considered stalled.
const STALLED_LOCK_MS = 24 * 60 * 60 * 1000;

// 4h: an active agent session whose last heartbeat is older than this is idle and no
// longer contends (COORD-222 co-located-writer guard, COORD-1100 upgrade guard).
const AGENT_SESSION_IDLE_MS = 4 * 60 * 60 * 1000;

// 7d: a template-feedback alert older than this window is treated as stale.
const TEMPLATE_FEEDBACK_STALE_MS = 7 * 24 * 60 * 60 * 1000;

// Matches free-text describing governance/template-engine surfaces, used to
// decide whether a done coord/X ticket should prompt for template feedback.
const TEMPLATE_FEEDBACK_TRIGGER_PATTERN =
  /\b(governance|coord-template|template feedback|template structure|skill|slash command|\/next|\/do|\/code-writer|agentid|whoami|review-round|base-ref|session|lock|worktree|orchestrator|doctor|orch|questions\.md|log-question)\b/i;

// COORD-074: canonical board-status string constants. These exact literal
// values are the ON-DISK status strings written to board/tasks.json and the
// ticket locks, and they must remain byte-identical to the schema enum and to
// every serialized status the engine has ever produced. Centralizing the
// literals here removes the ~150-site re-typing risk without changing any
// value. NB: blocking is NOT a standalone board status — a blocked ticket is
// stored as `doing (blocked: <reason>)`, i.e. a "doing"-prefixed value (see
// isDoingStatus / the `/^doing \(blocked: .+\)$/` predicate). STATUS.BLOCKED is
// provided for completeness/consumers that want the bare token, but it is not a
// member of ORDERED_STATUSES / LEGAL_STATUSES.
// COORD-285: `proposed` is a PRE-`todo`, QUARANTINED status — machine-proposed
// debt that a human must accept (`gov approve` -> todo) or decline (`gov reject`
// -> superseded) before it becomes real work. It is a LEGAL board status (board
// validate accepts it, the create transaction may file it) but it is NOT open /
// actionable work: it is excluded from open counts, the next/ready/gap
// computations, and downstream-open dependency counts, and `gov start` refuses it.
const STATUS = Object.freeze({
  PROPOSED: "proposed",
  TODO: "todo",
  DOING: "doing",
  REVIEW: "review",
  DONE: "done",
  DEFERRED: "deferred",
  SUPERSEDED: "superseded",
  BLOCKED: "blocked",
});

// The canonical ordered list of legal board statuses (the enum order used by
// board.js, cli.js and lifecycle.js). Order is preserved for parity with the
// previously-inline Sets. `proposed` leads the list as the pre-todo intake state.
const ORDERED_STATUSES = Object.freeze([
  STATUS.PROPOSED,
  STATUS.TODO,
  STATUS.DOING,
  STATUS.REVIEW,
  STATUS.DONE,
  STATUS.DEFERRED,
  STATUS.SUPERSEDED,
]);

// COORD-285: the statuses the single-writer create transaction (file-ticket /
// open-followup) may stamp on a brand-new row. `todo` is the normal backlog
// intake; `proposed` is the quarantined machine-proposed intake (COORD-286's
// generator files here). No other status may be born directly — every other
// status is reached only through a governed transition.
const CREATABLE_STATUSES = Object.freeze([STATUS.TODO, STATUS.PROPOSED]);

function creatableStatusSet() {
  return new Set(CREATABLE_STATUSES);
}

// COORD-285: quarantined (NOT open work) statuses — a row in one of these is on
// the board for human triage, not for scheduling. Used by the open/active/gap
// counts and downstream-open dependency analysis to exclude proposed debt.
const QUARANTINED_STATUSES = Object.freeze([STATUS.PROPOSED]);

// Factory (not a shared singleton) so callers that previously owned a private
// `new Set([...])` keep an independent, mutation-safe instance.
function legalStatusSet() {
  return new Set(ORDERED_STATUSES);
}

// Statuses a ticket can be re-opened / scheduled from.
const OPENABLE_STATUSES = Object.freeze([STATUS.TODO, STATUS.DEFERRED]);

// Terminal (closed) board statuses.
const TERMINAL_STATUSES = Object.freeze([STATUS.DONE, STATUS.SUPERSEDED]);

// Canonical finding-status constants + ordered list.
const FINDING_STATUS = Object.freeze({
  OPEN: "open",
  RESOLVED: "resolved",
  DEFERRED: "deferred",
  CONSOLIDATED: "consolidated",
});

const ORDERED_FINDING_STATUSES = Object.freeze([
  FINDING_STATUS.OPEN,
  FINDING_STATUS.RESOLVED,
  FINDING_STATUS.DEFERRED,
  FINDING_STATUS.CONSOLIDATED,
]);

function legalFindingStatusSet() {
  return new Set(ORDERED_FINDING_STATUSES);
}

// COORD-717: canonical finding-severity vocabulary — the single source of truth
// for the values accepted by `--severity` (add-finding / return-doing / repair),
// checked by the board validator, and printed by help. The list was previously
// re-declared in board.js and four help lines while the flag parser checked
// nothing, so an out-of-vocabulary value was only refused after the board write,
// by a schema message that never named the value it had received.
// board/tasks.schema.json cannot import this module; finding-severity-contract
// .test.js pins both schema copies and the role command docs to this list.
const ORDERED_FINDING_SEVERITIES = Object.freeze(["HIGH", "MED", "LOW"]);

function findingSeveritySet() {
  return new Set(ORDERED_FINDING_SEVERITIES);
}

// The `<HIGH|MED|LOW>` usage token help prints after `--severity`.
const FINDING_SEVERITY_USAGE = `<${ORDERED_FINDING_SEVERITIES.join("|")}>`;

// Printed by the flag parser. Uses the `must be one of:` rendering the COORD-572
// CLI-surface guard re-feeds through the parser, and names the received value so
// a refusal can never read as rejecting a value it lists.
function buildInvalidFindingSeverityMessage(value) {
  return (
    `--severity must be one of: ${ORDERED_FINDING_SEVERITIES.join(" | ")} ` +
    `(got ${JSON.stringify(String(value))}). Severities are case-sensitive.`
  );
}

// COORD-075 (QGATE-001): canonical gate-lane vocabulary — the single source of
// truth for the lane names accepted by `gov gate --lane`, implemented by the
// template repo runners (`scripts/gate.sh <lane>`), and exercised by CI.
//
// Historically coord validated `default | full | extended` while the repo
// gate.sh runners (and the BOOTSTRAP_CONTRACT they implement) accepted
// `default | full | ci`. That made `gov gate --lane ci` rejected by coord and
// `extended` an accepted-but-unimplemented phantom (no gate.sh case, no
// `gate:extended` npm script, not in BOOTSTRAP_CONTRACT). Converging on the
// runner contract eliminates both the implemented-but-rejected (`ci`) and the
// accepted-but-unimplemented (`extended`) drift. `extended` survives only as a
// *policy* concept in TESTING_AND_GATES.md (deeper/release-cut coverage that a
// project folds into its `ci`/`full` lanes); it is no longer an accepted
// `--lane` value. Defining the set here (not re-typed in gate-runtime.js /
// governance-mcp.js / docs-parity tests) is what prevents this contract from
// silently drifting again — see gate-vocab-contract.test.js.
const GATE_LANES = Object.freeze(["default", "full", "ci"]);

function gateLaneSet() {
  return new Set(GATE_LANES);
}

// COORD-079 (QGATE-005): canonical gate-invocation contract for deploy/CI
// workflows. Deploy pipelines historically hand-maintained a partial list of
// test/build commands and ended up WEAKER than the PR gate, so coord stopped
// being the single source of truth. The rule: any pipeline that gates a
// deploy (or runs CI for a repo) MUST invoke the repo's canonical gate runner
// — `bash <repo>/scripts/gate.sh <lane>` (or the governed `gov gate <repo>
// --lane <lane>`) — instead of re-listing the underlying commands. The
// deploy/pre-landing confidence lanes are `full` and `ci` (never the cheap
// `default` lane), so a deploy gate is never weaker than the PR gate.
//
// Single-sourcing the entrypoint + accepted-lanes here (not re-typed in the
// deploy workflow template, the drift-check test, and the docs) is what keeps
// the deploy gate, the PR gate, and the contract test from silently drifting.
// The drift-check (deploy-gate-contract.test.js) asserts the deploy workflow
// template matches CANONICAL_GATE_ENTRYPOINTS and uses a DEPLOY_GATE_LANE; a
// hand-rolled partial command list fails it.
const CANONICAL_GATE_ENTRYPOINTS = Object.freeze([
  // The per-repo bash gate runner (the BOOTSTRAP_CONTRACT entrypoint).
  /\bscripts\/gate\.sh\s+(default|full|ci)\b/,
  // The governed clean-checkout gate.
  /\bgov\s+gate\b[^\n]*--lane\s+(default|full|ci)\b/,
]);

// The lanes a deploy/CI gate is allowed to run. Excludes `default` (the cheap
// review-handoff lane): a deploy gate must be at least as strong as the
// pre-landing PR gate.
const DEPLOY_GATE_LANES = Object.freeze(["full", "ci"]);

function deployGateLaneSet() {
  return new Set(DEPLOY_GATE_LANES);
}

// COORD-572: an accepted-value enum must be PRINTED AT THE POINT OF USE. The
// `--status` parser rejected a bad value with `Invalid status "x".` and named
// none of the values it would have accepted, so the only way to learn the enum
// was to read the source — the same shape of gap that made the business-context
// gate advise `<owner/status>` for a closed enum (COORD-553/569). Both flag
// parsers (cli.js and lifecycle-flags.js) share this builder, so the printed
// list is derived from the live sets and can never drift from them.
//
// The `Accepted: a | b | c` rendering is also the machine contract: the
// coverage guard re-feeds every literal it finds after `Accepted:` back through
// the live parser and requires each one to be accepted, so an enum that is
// printed but wrong fails the build.
function buildInvalidStatusMessage(value, extraStatuses = []) {
  const accepted = [
    ...ORDERED_STATUSES,
    ...ORDERED_FINDING_STATUSES.filter((status) => !ORDERED_STATUSES.includes(status)),
    ...[...extraStatuses].filter(
      (status) => !ORDERED_STATUSES.includes(status) && !ORDERED_FINDING_STATUSES.includes(status)
    ),
  ];
  return (
    `Invalid status "${value}". ` +
    `Accepted: ${accepted.join(" | ")} ` +
    `(a blocked ticket is stored as the "doing (blocked: <reason>)" form of doing).`
  );
}

// Escape an arbitrary string for safe embedding in a RegExp source.
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// The one provider thread-id resolver (moved here from governance-session by COORD-1100): session
// binding and `coord upgrade` both use it, and the test runner reads this registry.
// Provider registry: add a row here to support a new agent provider.
// - envThread: env var that carries a stable session/thread id (preferred)
// - envThreadAliases: additional env var names for the same id across host
//   versions (e.g. Claude Code exports CLAUDE_CODE_SESSION_ID; the documented/
//   legacy name is CLAUDE_SESSION_ID). Honored after envThread.
// - envDetect: env var whose presence identifies the runtime (fallback detection)
// - handlePrefix: used when auto-registering agents for this provider
const PROVIDER_REGISTRY = [
  { name: "openai",    envThread: "CODEX_THREAD_ID",   envDetect: null,            handlePrefix: "codex" },
  { name: "anthropic", envThread: "CLAUDE_CODE_SESSION_ID", envThreadAliases: ["CLAUDE_SESSION_ID"], envDetect: "CLAUDECODE", handlePrefix: "claude" },
  { name: "google",    envThread: "GEMINI_THREAD_ID",  envDetect: "GEMINI_AGENT",  handlePrefix: "gemini" },
  { name: "xai",       envThread: "GROK_THREAD_ID",    envDetect: "GROK_AGENT",    handlePrefix: "grok" },
];

// A provider may expose its session/thread id under more than one env var name.
// Resolve the primary first, then any aliases. (COORD-013: Claude Code exports
// CLAUDE_CODE_SESSION_ID, not the previously-assumed CLAUDE_SESSION_ID.)
function providerThreadEnvNames(entry) {
  if (!entry) return [];
  return [entry.envThread, ...(entry.envThreadAliases || [])].filter(Boolean);
}

function providerThreadIdValue(entry, env = process.env) {
  for (const name of providerThreadEnvNames(entry)) {
    if (env[name]) {
      return env[name];
    }
  }
  return null;
}

function currentThreadId(env = process.env) {
  // COORD-015: an explicit orchestrator-injected COORD_SESSION_ID is the
  // authoritative effective thread id and overrides the harness-injected provider
  // thread id, mirroring the fingerprint override in runtimeSessionFingerprint.
  // This is the binding path: claim/resume/agentid resolve the current session via
  // resolveEffectiveThreadId -> currentRuntimeThreadId. Codex (CODEX_THREAD_ID) and
  // Gemini (GEMINI_THREAD_ID) carry a distinct per-agent id natively, so they
  // isolate without this; but Claude Code injects ONE CLAUDE_CODE_SESSION_ID into
  // every sub-agent of a conversation, collapsing concurrent sub-agents onto one
  // session. A distinct COORD_SESSION_ID per sub-agent restores isolation. Unset →
  // behavior is unchanged.
  if (env.COORD_SESSION_ID) {
    return env.COORD_SESSION_ID;
  }
  // Check provider-specific thread env vars, then the generic fallback
  for (const entry of PROVIDER_REGISTRY) {
    const value = providerThreadIdValue(entry, env);
    if (value) {
      return value;
    }
  }
  return env.AGENT_THREAD_ID || null;
}

// Epoch ms of a session's last heartbeat, or NaN when it has none that parses.
function sessionHeartbeatMs(session) {
  return Date.parse(session?.last_seen_at || session?.claimed_at || "");
}

function heartbeatAgeMsForSession(session, now = Date.now()) {
  const seen = sessionHeartbeatMs(session);
  return Number.isFinite(seen) ? Math.max(0, now - seen) : null;
}

// The one definition of a live session OTHER than the caller (COORD-222; reused by
// COORD-1100): active, bound to a thread that is not the caller's, and heartbeat-fresh
// inside the idle window. A record with no parseable heartbeat does not contend.
function isLiveForeignSession(session, { currentThreadId = null, now = Date.now(), idleMs = AGENT_SESSION_IDLE_MS } = {}) {
  if (!session || session.status !== "active") return false;
  if (typeof session.thread_id !== "string" || session.thread_id.trim() === "") return false;
  if (session.thread_id === currentThreadId) return false;
  const age = heartbeatAgeMsForSession(session, now);
  return age !== null && age < idleMs;
}

module.exports = {
  STALLED_LOCK_MS,
  AGENT_SESSION_IDLE_MS,
  sessionHeartbeatMs,
  PROVIDER_REGISTRY,
  providerThreadEnvNames,
  providerThreadIdValue,
  currentThreadId,
  heartbeatAgeMsForSession,
  isLiveForeignSession,
  TEMPLATE_FEEDBACK_STALE_MS,
  TEMPLATE_FEEDBACK_TRIGGER_PATTERN,
  STATUS,
  ORDERED_STATUSES,
  OPENABLE_STATUSES,
  TERMINAL_STATUSES,
  CREATABLE_STATUSES,
  creatableStatusSet,
  QUARANTINED_STATUSES,
  legalStatusSet,
  FINDING_STATUS,
  ORDERED_FINDING_STATUSES,
  legalFindingStatusSet,
  ORDERED_FINDING_SEVERITIES,
  findingSeveritySet,
  FINDING_SEVERITY_USAGE,
  buildInvalidFindingSeverityMessage,
  GATE_LANES,
  gateLaneSet,
  buildInvalidStatusMessage,
  CANONICAL_GATE_ENTRYPOINTS,
  DEPLOY_GATE_LANES,
  deployGateLaneSet,
  escapeRegExp,
};
