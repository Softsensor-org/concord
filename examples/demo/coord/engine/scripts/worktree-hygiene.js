"use strict";

// COORD-1079: worktree hygiene policy. The thresholds are project policy read from
// coord/project.config.js `worktreeHygiene`; the engine defaults below are all off. This module owns
// only the policy shape, the threshold arithmetic and the wording of messages and reports. Which
// worktrees are releasable is decided by the release core (workspace-release.js), never here.
// Nothing here removes anything or schedules anything: removal happens only when a named session runs
// `gov workspaces hygiene` or `gov cleanup-helpers`.

const DEFAULT_WORKTREE_HYGIENE_POLICY = Object.freeze({
  warnReleasable: null,
  refuseReleasable: null,
  warnFreeDiskMb: null,
  refuseFreeDiskMb: null,
  doctorReport: false,
});

// COORD-1079: which keep rules a cleanup applies, chosen once per project (project.config.js worktreeCleanup.keep).
//   reclaim (default): keeps uncommitted changes (including assume-unchanged and skip-worktree edits), commits on the
//     current branch or HEAD whose changes are on no remote branch, a live process, lease or gate, an operation in
//     progress, and anything the remote cannot answer about. Commits held only by reflogs and ignored files are given up.
//   strict: everything reclaim keeps, plus commits held only by the reflog or other per-worktree git state, and ignored
//     files other than a top-level node_modules.
// The release core decides; this is the one definition of the choices.
const CLEANUP_KEEP_CHOICES = Object.freeze(["reclaim", "strict"]);
const DEFAULT_CLEANUP_KEEP = "reclaim";

function resolveWorktreeCleanupKeep(override) {
  if (override === undefined || override === null) return DEFAULT_CLEANUP_KEEP;
  if (typeof override !== "object" || Array.isArray(override)) throw new Error("project.config.js: worktreeCleanup must be an object");
  for (const key of Object.keys(override)) {
    if (key !== "keep") throw new Error(`project.config.js: worktreeCleanup.${key} is not a known key`);
  }
  if (override.keep === undefined) return DEFAULT_CLEANUP_KEEP;
  if (!CLEANUP_KEEP_CHOICES.includes(override.keep)) {
    throw new Error(`project.config.js: worktreeCleanup.keep must be one of ${CLEANUP_KEEP_CHOICES.join(", ")}`);
  }
  return override.keep;
}

const LIMIT_KEYS = ["warnReleasable", "refuseReleasable", "warnFreeDiskMb", "refuseFreeDiskMb"];

function resolveWorktreeHygienePolicy(override) {
  if (override === undefined || override === null) return DEFAULT_WORKTREE_HYGIENE_POLICY;
  if (typeof override !== "object" || Array.isArray(override)) throw new Error("project.config.js: worktreeHygiene must be an object");
  for (const key of Object.keys(override)) {
    if (!LIMIT_KEYS.includes(key) && key !== "doctorReport") {
      throw new Error(`project.config.js: worktreeHygiene.${key} is not a known policy key`);
    }
  }
  const policy = { ...DEFAULT_WORKTREE_HYGIENE_POLICY };
  for (const key of LIMIT_KEYS) {
    if (override[key] === undefined || override[key] === null) continue;
    if (!Number.isInteger(override[key]) || override[key] < 0) throw new Error(`project.config.js: worktreeHygiene.${key} must be a non-negative integer or null`);
    policy[key] = override[key];
  }
  // A hard limit that lies on the wrong side of its warning limit would refuse before it warned.
  if (policy.warnReleasable !== null && policy.refuseReleasable !== null && policy.refuseReleasable < policy.warnReleasable) {
    throw new Error("project.config.js: worktreeHygiene.refuseReleasable must not be below warnReleasable");
  }
  if (policy.warnFreeDiskMb !== null && policy.refuseFreeDiskMb !== null && policy.refuseFreeDiskMb > policy.warnFreeDiskMb) {
    throw new Error("project.config.js: worktreeHygiene.refuseFreeDiskMb must not be above warnFreeDiskMb");
  }
  if (override.doctorReport !== undefined) {
    if (typeof override.doctorReport !== "boolean") throw new Error("project.config.js: worktreeHygiene.doctorReport must be a boolean");
    policy.doctorReport = override.doctorReport;
  }
  return Object.freeze(policy);
}

function thresholdsConfigured(policy) {
  return LIMIT_KEYS.some((key) => policy[key] !== null);
}

// The whole threshold arithmetic. A limit is crossed only when the count is strictly above (or the free
// space strictly below) it. A reading that could not be taken never refuses: it is reported, not guessed.
function evaluateThresholds({ policy, releasable = null, freeDiskMb = null }) {
  const findings = [];
  let level = "ok";
  const raise = (next) => { if (next === "refuse" || level === "ok") level = next; };
  if (Number.isInteger(releasable)) {
    if (policy.refuseReleasable !== null && releasable > policy.refuseReleasable) {
      findings.push({ kind: "releasable", level: "refuse", value: releasable, limit: policy.refuseReleasable });
      raise("refuse");
    } else if (policy.warnReleasable !== null && releasable > policy.warnReleasable) {
      findings.push({ kind: "releasable", level: "warn", value: releasable, limit: policy.warnReleasable });
      raise("warn");
    }
  }
  if (Number.isFinite(freeDiskMb)) {
    if (policy.refuseFreeDiskMb !== null && freeDiskMb < policy.refuseFreeDiskMb) {
      findings.push({ kind: "free_disk", level: "refuse", value: freeDiskMb, limit: policy.refuseFreeDiskMb });
      raise("refuse");
    } else if (policy.warnFreeDiskMb !== null && freeDiskMb < policy.warnFreeDiskMb) {
      findings.push({ kind: "free_disk", level: "warn", value: freeDiskMb, limit: policy.warnFreeDiskMb });
      raise("warn");
    }
  }
  return { level, findings };
}

const FIX_COMMANDS = Object.freeze([
  "coord/scripts/gov workspaces hygiene --dry-run",
  "coord/scripts/gov workspaces hygiene",
]);

function describeFinding(finding) {
  return finding.kind === "releasable"
    ? `${finding.value} releasable worktrees (limit ${finding.limit})`
    : `${finding.value} MB free on the worktree filesystem (limit ${finding.limit} MB)`;
}

function formatHygieneMessage({ verb, handle, evaluation }) {
  const lines = evaluation.findings.map((finding) => `- ${describeFinding(finding)}`);
  return `Worktree hygiene for ${handle || "this handle"} at gov ${verb}: ${evaluation.level === "refuse" ? "refused" : "warning"}.\n` +
    `${lines.join("\n")}\nRelease what is safe to release, then retry:\n${FIX_COMMANDS.map((command) => `  ${command}`).join("\n")}`;
}

// The doctor report: releasable and retained counts by reason, and the commands that act on them.
function summarizeWorkspaceDecisions(decisions) {
  const releasable = {};
  const retained = {};
  for (const decision of decisions) {
    const bucket = decision.eligible === true ? releasable : retained;
    bucket[decision.reason] = (bucket[decision.reason] || 0) + 1;
  }
  const total = (bucket) => Object.values(bucket).reduce((sum, count) => sum + count, 0);
  return { releasable: { total: total(releasable), by_reason: releasable }, retained: { total: total(retained), by_reason: retained } };
}

function formatWorkspaceHygieneReport(report) {
  const part = (bucket) => Object.entries(bucket.by_reason).sort(([a], [b]) => a.localeCompare(b)).map(([reason, count]) => `${reason}=${count}`).join(", ") || "none";
  const lines = [
    `Worktree hygiene: releasable=${report.releasable.total} (${part(report.releasable)}); retained=${report.retained.total} (${part(report.retained)}).`,
  ];
  if (report.releasable.total > 0) lines.push(`  Release them: ${FIX_COMMANDS.join("  |  ")}`);
  return lines;
}

// The seam tests use to replace the host process table in-process. It lives here, not on the lifecycle test
// facade (which has a fixed key budget) and not in the shared probe module. It returns the restore function.
let processCwdReader = null;
function setProcessCwdReader(reader) {
  const previous = processCwdReader;
  processCwdReader = reader;
  return () => { processCwdReader = previous; };
}

// What the release runtime asks: the shared probe, or the injected table filtered to the checkout.
function probeProcesses({ worktree }) {
  if (!processCwdReader) return require("./worktree-process-probe.js").probeWorktreeProcesses({ worktree });
  const { cwds, unreadable } = processCwdReader();
  const inside = cwds.filter((entry) => entry.cwd === worktree || entry.cwd.startsWith(`${worktree}/`));
  return { ok: true, inside, unknown: Array.from({ length: unreadable }, () => ({ reason: "injected" })), excluded: {} };
}

module.exports = {
  CLEANUP_KEEP_CHOICES,
  DEFAULT_CLEANUP_KEEP,
  DEFAULT_WORKTREE_HYGIENE_POLICY,
  FIX_COMMANDS,
  evaluateThresholds,
  formatHygieneMessage,
  formatWorkspaceHygieneReport,
  probeProcesses,
  resolveWorktreeCleanupKeep,
  resolveWorktreeHygienePolicy,
  setProcessCwdReader,
  summarizeWorkspaceDecisions,
  thresholdsConfigured,
};
