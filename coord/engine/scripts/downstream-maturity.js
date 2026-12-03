"use strict";

// COORD-1070 descriptive downstream adoption and reassessment reporting.
// Repository snapshots, fixture exercises and external observations remain
// separate evidence classes; this report does not change enforcement.

const { buildSelectionMaturity } = require("./selection-maturity.js");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const runManifest = require("./run-manifest.js");
const { verifyBehavioralClaim } = require("./suite-evidence.js");

function mobileJourney(events = []) {
  const required = ["final-edit", "save", "build", "upload", "upload-confirmed"];
  const ordered = required.every((name, index) => events[index]?.event === name);
  const identities = events.slice(0, required.length).map((entry) => entry.artifact_sha256).filter(Boolean);
  const finalDigest = events.find((entry) => entry.event === "final-edit")?.artifact_sha256 || null;
  const uploadedDigest = events.find((entry) => entry.event === "upload-confirmed")?.artifact_sha256 || null;
  const sameArtifact = Boolean(finalDigest && uploadedDigest && identities.every((digest) => digest === finalDigest));
  const validDigests = identities.length === required.length && identities.every((digest) => /^[a-f0-9]{64}$/.test(digest));
  return {
    status: ordered && sameArtifact && validDigests ? "simulated-pass" : "unknown",
    evidence_class: "simulated-fixture",
    steps: events.slice(0, required.length).map((entry) => entry.event),
    expected_steps: required,
    final_edit_sha256: finalDigest,
    uploaded_sha256: uploadedDigest,
    same_artifact: sameArtifact && validDigests,
    reason: ordered && sameArtifact && validDigests ? null : "ordered final-edit-through-upload evidence with matching artifact digests is incomplete",
  };
}

function reminderKey(reminder) {
  if (!reminder?.repository || !reminder?.kind) return null;
  if (reminder.kind === "merged-pr" && Number.isInteger(reminder.pr_number)) return `${reminder.repository}:merged-pr:${reminder.pr_number}`;
  if (reminder.kind === "time" && reminder.window) return `${reminder.repository}:time:${reminder.window}`;
  if (reminder.kind === "workflow-change" && reminder.workflow && reminder.change_id) return `${reminder.repository}:workflow:${reminder.workflow}:${reminder.change_id}`;
  return null;
}

function deduplicateReminders(reminders = []) {
  const seen = new Set();
  const unique = [];
  const unknown = [];
  for (const reminder of reminders) {
    const key = reminderKey(reminder);
    if (!key) { unknown.push(reminder); continue; }
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ ...reminder, dedupe_key: key });
  }
  return { unique, duplicate_count: reminders.length - unique.length - unknown.length, unknown_count: unknown.length };
}

function evidenceIndex(records = []) {
  const byId = new Map();
  for (const record of records) {
    const id = typeof record?.id === "string" ? record.id.trim() : "";
    if (!id) continue;
    if (byId.has(id)) byId.set(id, null); // duplicate identifiers are ambiguous
    else byId.set(id, record);
  }
  return byId;
}

function regularFile(pathname) {
  if (typeof pathname !== "string" || !pathname) return null;
  try {
    if (!fs.lstatSync(pathname).isFile()) return null;
    return fs.readFileSync(pathname);
  } catch { return null; }
}

function verifyGapEvidence(gap, event, evidence, repositoryRoots = {}) {
  const expectedCommit = String(gap?.commit || "").toLowerCase();
  const expectedTree = String(gap?.tree || "").toLowerCase();
  const assertions = gap?.required_assertions;
  const suites = gap?.required_suites;
  if (!gap?.repository || event?.repository !== gap.repository || evidence?.repository !== gap.repository ||
      evidence?.gap_id !== gap.id || evidence?.commit !== expectedCommit || evidence?.tree !== expectedTree) {
    return { status: "mismatch", reason: "evidence repository, gap, commit, or tree differs from the expected gap scope" };
  }
  if (!/^[a-f0-9]{40}$/.test(expectedCommit) || !/^[a-f0-9]{40}$/.test(expectedTree) ||
      !Array.isArray(suites) || suites.length === 0 || !Array.isArray(assertions) || assertions.length === 0) {
    return { status: "unknown", reason: "gap lacks an expected commit, suite, or assertion" };
  }
  const repoRoot = repositoryRoots[gap.repository];
  if (typeof repoRoot !== "string" || !repoRoot) return { status: "unknown", reason: "repository root is not configured" };
  const commitTree = spawnSync("git", ["-C", repoRoot, "rev-parse", `${expectedCommit}^{tree}`], { encoding: "utf8" });
  if (commitTree.status !== 0 || commitTree.stdout.trim() !== expectedTree) {
    return { status: "mismatch", reason: "expected commit/tree is not present in the configured repository" };
  }
  const manifestBytes = regularFile(evidence.manifest_path);
  const reportBytes = regularFile(evidence.policy_report_path);
  if (!manifestBytes || !reportBytes || runManifest.sha256(manifestBytes) !== evidence.manifest_sha256 ||
      runManifest.sha256(reportBytes) !== evidence.policy_report_sha256) {
    return { status: "unverified", reason: "native policy report or manifest bytes are absent or do not match their digests" };
  }
  let manifest;
  let policyReport;
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8"));
    policyReport = JSON.parse(reportBytes.toString("utf8"));
  } catch { return { status: "unverified", reason: "native policy report or manifest is malformed" }; }
  const source = manifest?.inputs?.source;
  if (runManifest.validateManifest(manifest).length || manifest.tool !== "gov test-policy run" ||
      policyReport?.kind !== "coord-test-policy-report" || policyReport.schema_version !== 1 ||
      source?.commit !== expectedCommit || source?.tree !== expectedTree || source?.dirty !== false) {
    return { status: "unverified", reason: "native manifest is invalid or does not bind the expected clean source" };
  }
  const suiteEvidence = policyReport?.suite_evidence;
  if (!Array.isArray(suiteEvidence?.suites) || suites.some((suiteId) => {
    const suite = suiteEvidence.suites.find((item) => item?.id === suiteId);
    return !suite || suite.executed !== true || suite.result !== "pass";
  })) return { status: "unverified", reason: "one or more expected suites are absent or did not pass" };
  const claim = { required_assertions: assertions.map((item) => ({ ...item, kind: "behavioral" })) };
  const verified = verifyBehavioralClaim({ evidence: suiteEvidence, claim, currentSource: source, manifest,
    policyReportPath: evidence.policy_report_path, expectedPolicyReport: policyReport });
  return verified.verified ? { status: "verified", reason: null } : { status: "unverified", reason: verified.reasons.join("; ") };
}

function assessGaps(gaps = [], events = [], evidenceRecords = [], repositoryRoots = {}) {
  const byEvidenceId = evidenceIndex(evidenceRecords);
  return gaps.map((gap) => {
    let evidenceId = null;
    let verification = { status: "unknown", reason: "no explicitly qualifying reassessment event was supplied" };
    for (const event of events.filter((candidate) => candidate?.gap_id === gap.id && candidate.qualifying === true)) {
      if (event.repository !== gap.repository) {
        verification = { status: "mismatch", reason: "reassessment event repository differs from the expected gap repository" };
        continue;
      }
      const candidateId = typeof event.evidence_id === "string" ? event.evidence_id.trim() : "";
      const evidence = candidateId ? byEvidenceId.get(candidateId) : null;
      if (!candidateId || !evidence) {
        verification = { status: "unknown", reason: "no matching native evidence record was resolved" };
        continue;
      }
      const candidateVerification = verifyGapEvidence(gap, event, evidence, repositoryRoots);
      if (candidateVerification.status === "verified") {
        evidenceId = candidateId;
        verification = candidateVerification;
        break;
      }
      verification = candidateVerification;
    }
    const evidenceStatus = verification.status;
    const qualifying = evidenceStatus === "verified";
    return {
      ...gap,
      state: qualifying ? "closed-by-qualifying-evidence" : "open",
      evidence_status: evidenceStatus,
      evidence_reason: verification.reason,
      closing_evidence_id: qualifying ? evidenceId : null,
      unrelated_green_events: events.filter((event) => event?.result === "pass" && event.gap_id !== gap.id).length,
    };
  });
}

function buildDownstreamMaturity({ repositories = [], observations = [], serviceSelection = [], mobileJourneys = [],
  gaps = [], reassessmentEvents = [], evidenceRecords = [], repositoryRoots = {}, reminders = [], releaseStrength = [] } = {}) {
  const byRepo = new Map(repositories.map((repo) => [repo.code, { ...repo }]));
  const observedByRepo = new Map();
  for (const observation of observations) {
    if (observation.evidence_class !== "observed-source") continue;
    const rows = observedByRepo.get(observation.repository) || [];
    rows.push(observation);
    observedByRepo.set(observation.repository, rows);
  }
  const assessments = [...byRepo.values()].map((repo) => {
    const rows = observedByRepo.get(repo.code) || [];
    return { repository: repo.code, name: repo.name, status: rows.length ? "source-assessed" : "unknown",
      observed_source_items: rows.length, unknown: rows.length === 0 };
  });
  const selectionReports = serviceSelection.map((item) => ({
    repository: item.repository,
    evidence_class: item.evidence_class || "unknown",
    report: buildSelectionMaturity(item.evidence || {}),
  }));
  const mobileReports = mobileJourneys.map((item) => ({ repository: item.repository, workflow: item.workflow,
    result: mobileJourney(item.events), evidence_class: item.evidence_class || "simulated-fixture" }));
  const deduped = deduplicateReminders(reminders);
  const gapRows = assessGaps(gaps, reassessmentEvents, evidenceRecords, repositoryRoots);
  const releases = releaseStrength.map((report) => ({ release_unit: report.release_unit || null,
    same_build_credit: report.release_unit && ["verified", "not-verified"].includes(report.same_build_credit) ? report.same_build_credit : "unknown" }));
  const verifiedReleases = releases.filter((row) => row.same_build_credit === "verified").length;
  const knownReleases = releases.filter((row) => row.same_build_credit !== "unknown").length;
  const workflows = [
    ...selectionReports.map((row) => ({ repository: row.repository, kind: "service-suite-selection", status: row.evidence_class === "observed-run" ? (row.report.stages.some((stage) => stage.evidence_status === "verified") ? "verified" : "unverified") : (row.report.stages.length ? "fixture-exercised" : "unknown"), evidence_class: row.evidence_class })),
    ...mobileReports.map((row) => ({ repository: row.repository, kind: row.workflow, status: row.result.status, evidence_class: row.evidence_class })),
  ];
  const observedWorkflowCount = workflows.filter((row) => row.evidence_class === "observed-run" && row.status === "verified").length;
  return {
    schema: "concord.downstream-maturity/v1",
    descriptive_only: true,
    enforcement_changed: false,
    fleet: { repository_denominator: repositories.length, source_assessed: assessments.filter((row) => !row.unknown).length,
      unknown: assessments.filter((row) => row.unknown).length, assessments },
    evidence: {
      downstream_observations: [...observations.filter((item) => item.evidence_class === "observed-source" || item.evidence_class === "observed-run"),
        ...selectionReports.filter((row) => row.evidence_class === "observed-run")],
      fixture_results: [...selectionReports.filter((row) => row.evidence_class !== "observed-run"),
        ...mobileReports.map((row) => ({ repository: row.repository, evidence_class: row.result.evidence_class, result: row.result }))],
    },
    workflows: { denominator: workflows.length, verified_from_observed_runs: observedWorkflowCount,
      fixture_or_unknown: workflows.length - observedWorkflowCount, rows: workflows },
    gaps: gapRows,
    reminders: deduped,
    same_artifact_releases: { configured_evidence_rows: releases.length, denominator: releases.length || null, verified: verifiedReleases,
      assessed_non_unknown: knownReleases, unknown: releases.length ? releases.length - knownReleases : null,
      denominator_basis: releases.length ? "supplied release-strength rows" : "unknown; no release-strength evidence supplied", rows: releases },
    unknowns: [
      ...(assessments.some((row) => row.unknown) ? [`${assessments.filter((row) => row.unknown).length} of ${repositories.length} fleet repositories have no supplied source observation`] : []),
      ...(workflows.some((row) => row.evidence_class !== "observed-run" || row.status !== "verified") ? ["fixture outcomes do not establish downstream run adoption"] : []),
      ...(releases.some((row) => row.same_build_credit === "unknown") || releases.length === 0 ? ["same-artifact release evidence is incomplete"] : []),
    ],
  };
}

module.exports = { mobileJourney, reminderKey, deduplicateReminders, assessGaps, buildDownstreamMaturity };
