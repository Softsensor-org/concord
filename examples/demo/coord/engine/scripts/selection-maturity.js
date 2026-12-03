"use strict";

// COORD-1067: descriptive maturity projection over existing policy/comparison
// reports and the temporal observation series. This module never resolves a
// policy decision and never changes an execution result.

function sameSource(a, b) {
  const left = a?.suite_evidence?.source || a?.run_manifest?.inputs?.source || a?.source;
  const right = b?.suite_evidence?.source || b?.run_manifest?.inputs?.source || b?.source;
  return Boolean(left?.commit && left?.tree && left?.base && right?.commit && right?.tree && right?.base &&
    left.commit === right.commit && left.tree === right.tree && left.base === right.base);
}

function comparisonRow({ fullReport, selectedReport, comparison }) {
  const comparable = selectedReport ? sameSource(fullReport, selectedReport) : false;
  const failures = Array.isArray(comparison?.failures) ? comparison.failures : [];
  return {
    state: comparison?.state || "unknown",
    full_run: fullReport?.run_id || fullReport?.manifest?.input_digest || null,
    selected_run: selectedReport?.run_id || selectedReport?.manifest?.input_digest || null,
    matched_selected_full: comparable ? 1 : 0,
    match_basis: comparable ? "same source commit, tree and base" : "unknown; both reports must bind the same commit, tree and base",
    confirmed_misses: comparable ? failures.filter((f) => f.kind === "detection-miss").length : null,
    infrastructure_failures: failures.filter((f) => f.kind === "environmental").length,
    full_failures: failures.length,
    skipped_work: comparison?.skipped_work?.suites ?? null,
    window: comparison?.window || null,
  };
}

function reliabilityFromSeries(series, { from = null, to = null } = {}) {
  if (!series || series.schema !== "concord.quality-observation.series/v1" || !Array.isArray(series.suites)) {
    return { status: "unknown", window: { from, to }, runs: null, first_attempt_failures: null, retries: null, quarantines: null,
      reason: "no verified quality-observation series supplied" };
  }
  const runs = series.suites.flatMap((suite) => (suite.runs || []).map((run) => ({ ...run, suite: suite.suite, repository: suite.repository })));
  // V1 excludes wall-clock values from run identity and retains no ingestion
  // timestamp, so a dated window cannot be reconstructed from this series.
  const windowKnown = !from && !to;
  const tests = series.suites.flatMap((suite) => suite.tests || []);
  const quarantines = tests.flatMap((test) => {
    const q = test.quarantine;
    if (!q || !Array.isArray(q.quarantine_ids) || q.quarantine_ids.length === 0) return [];
    return q.quarantine_ids.map((id) => ({ id, test_id: test.id, state: q.state }));
  });
  return {
    status: windowKnown ? "observed" : "partial",
    ...(!windowKnown && { reason: "the series has no timestamps to restrict observations to the requested window" }),
    window: { from, to },
    runs: windowKnown ? runs.length : null,
    observed_runs_outside_window: windowKnown ? null : runs.length,
    completed_runs: windowKnown ? runs.filter((run) => run.run_status === "completed").length : null,
    first_attempt_failures: windowKnown ? runs.filter((run) => run.attempt === 1).reduce((sum, run) => sum + (run.counts?.failed || 0), 0) : null,
    retries: windowKnown ? runs.filter((run) => run.attempt > 1).length : null,
    quarantines: quarantines.map((entry) => ({ ...entry, owner: null, age_days: null, reason: "series links quarantine identity only; join the governed quarantine record for owner and age" })),
    quarantine_records: series.quarantine_count ?? null,
  };
}

function quarantineDetails(series, records, now = new Date().toISOString()) {
  const suites = Array.isArray(series?.suites) ? series.suites : [];
  const ids = new Set(suites.flatMap((suite) => (suite.tests || []).flatMap((test) => test.quarantine?.quarantine_ids || [])));
  const quality = require("./quality-observation.js");
  const rows = (Array.isArray(records) ? records : []).filter((record) => ids.has(record.quarantine_id)).map((record) => quality.verifyQuarantine(record)).map((record) => ({
    repository: record.repository, suite: record.suite, test_id: record.test_id, owner: record.owner, reason: record.reason,
    quarantine_id: record.quarantine_id, state: Date.parse(record.expires_at) > Date.parse(now) ? "active" : "expired",
    age_days: Math.max(0, Math.floor((Date.parse(now) - Date.parse(record.created_at)) / 86400000)),
    max_age_days: record.max_age_days, created_at: record.created_at, expires_at: record.expires_at,
  }));
  return rows;
}

function countFirstAttemptFailures(evidence) {
  const failedSuites = new Set(evidence.suites
    .filter((suite) => suite.assertions.some((assertion) => assertion.outcome === "fail"))
    .map((suite) => suite.id));
  const groups = evidence.schema_version === 2 ? evidence.reports.flatMap((run) => run.assertion_groups) : [];
  const failedGroups = new Set(groups.filter((group) => group.assertions.some((assertion) => assertion.outcome === "fail"))
    .map((group) => group.module));
  return { suites: failedSuites.size, unassignedModules: failedGroups.size };
}

function validatedPlanChecks(plan) {
  const checks = plan?.checks;
  if (!Array.isArray(checks)) return null;
  return checks.every((item) => typeof item?.id === "string" && item.id.trim().length > 0) ? checks : null;
}

function triggerAssessment(report, manifest, nativeFresh, checkItems) {
  const plan = report?.plan;
  const record = manifest?.inputs?.gate_config?.test_policy;
  if (!nativeFresh || !plan || !record) return { mode: "unknown", triggers: [], reason: "no authentic manifest-bound policy decision" };

  const planChecks = checkItems?.map((item) => item.id) || null;
  const recordMatches = planChecks && record.stage === plan.stage && record.base_stage === plan.base_stage &&
    record.decision === plan.decision && record.policy_version === plan.policy?.policy_version &&
    record.policy_digest === plan.policy?.digest && Array.isArray(record.checks) &&
    JSON.stringify(record.checks) === JSON.stringify(planChecks);
  if (!recordMatches) return { mode: "unknown", triggers: [], reason: "manifest-bound policy decision contradicts the report plan" };

  const rows = [];
  const reported = plan.full_suite_triggers;
  if (reported === undefined) return { mode: "unknown", triggers: [], reason: "advisory trigger evidence is absent" };
  {
    if (!reported || reported.enforced !== false || !Array.isArray(reported.fired) ||
        reported.fired.some((name) => typeof name !== "string" || !name) ||
        !Array.isArray(reported.reasons) || reported.reasons.some((reason) => typeof reason !== "string" || !reason) ||
        (reported.fired.length !== reported.reasons.length)) {
      return { mode: "unknown", triggers: [], reason: "advisory trigger evidence is incomplete or contradictory" };
    }
    for (const name of reported.fired) rows.push({ id: name, mode: "advisory" });
  }

  const reasons = Array.isArray(plan.reasons) ? plan.reasons : null;
  if (!reasons || reasons.some((reason) => typeof reason !== "string" || !reason)) return { mode: "unknown", triggers: [], reason: "policy trigger reasons are malformed" };
  const fullRequired = planChecks.includes("full-suite");
  const fullResults = (Array.isArray(report.results) ? report.results : []).filter((item) => item.id === "full-suite");
  const fullResult = fullResults.length === 1 ? fullResults[0] : null;
  if ((reasons.length || fullRequired) && (!fullRequired || !fullResult || !["pass", "fail"].includes(fullResult.result))) {
    return { mode: "unknown", triggers: [], reason: "enforced full-suite decision lacks matching execution evidence" };
  }
  for (const reason of reasons) rows.push({ id: reason, mode: "enforced" });
  if (!reasons.length && fullRequired) rows.push({ id: `${plan.stage}:full-suite`, mode: "enforced" });
  const modes = new Set(rows.map((row) => row.mode));
  return { mode: modes.size > 1 ? "mixed" : (modes.size ? [...modes][0] : "none"), triggers: rows, reason: null };
}

function buildSelectionMaturity({ policyReports = [], comparisons = [], observationSeries = null, quarantineRecords = [], window = {}, now } = {}) {
  const stageRuns = (Array.isArray(policyReports) ? policyReports : []).map((input) => {
    const report = input?.report || input;
    const plan = report?.plan || {};
    const checkItems = validatedPlanChecks(plan);
    const selection = plan.selection || {};
    const evidenceCheck = report?.suite_evidence ? require("./suite-evidence.js").verifySuiteEvidenceIntegrity({
      evidence: report.suite_evidence, manifest: input?.manifest, policyReportPath: input?.policyReportPath,
      currentSource: input?.manifest?.inputs?.source, expectedPolicyReport: report, requirePassing: false,
    }) : { verified: false, reasons: ["suite evidence missing"] };
    const nativeFresh = evidenceCheck.verified;
    const triggerAssessmentResult = triggerAssessment(report, input?.manifest, nativeFresh, checkItems);
    const firstFailures = nativeFresh ? countFirstAttemptFailures(report.suite_evidence) : null;
    const retryReports = nativeFresh ? report.suite_evidence.retry_reports : [];
    const retryPasses = retryReports.reduce((sum, run) => sum + run.suites.filter((suite) => suite.result === "pass").length, 0);
    const selectionClass = plan.decision === "selected" && ["T0", "T1"].includes(selection.tier) && nativeFresh ? "fresh-selected" :
      (plan.decision === "full" && (selection.tier === "T2" || !selection.tier) ? "full-fallback-or-unknown" : "unknown");
    const source = report?.suite_evidence?.source || report?.manifest?.inputs?.source || input?.manifest?.inputs?.source || null;
    const exactPromotion = plan.base_stage === "promotion" && source?.commit && plan.head
      ? source.commit === plan.head && source.dirty === false && nativeFresh
      : null;
    return {
      stage: plan.stage || null,
      base_stage: plan.base_stage || null,
      risk_tier: selection.tier || report?.suite_evidence?.risk_tier || (plan.decision === "full" ? "T2" : null),
      decision: plan.decision || null,
      affected_scope: selection.selected_files || selection.changed_files || selection.would_suites || null,
      mandatory_guards: checkItems
        ? checkItems.filter((item) => item.mandatory || item.id === "always-required-suites").flatMap((item) => item.suites || [item.id]) : null,
      selection_reason: selection.fallback_details || selection.fallback_reasons || plan.reasons || [],
      trigger_mode: plan.execution === "policy" ? "policy execution" : (plan.execution || "unknown"),
      enforcement_mode: triggerAssessmentResult.mode,
      trigger_classifications: triggerAssessmentResult.triggers,
      enforcement_reason: triggerAssessmentResult.reason,
      triggers: plan.reasons || [],
      actual_execution: (Array.isArray(report?.results) ? report.results : []).map((result) => ({ id: result.id, result: result.result, classification: result.classification || null })),
      run_result: report?.result || "unknown",
      source,
      artifact_identity: input?.manifest?.input_digest || report?.manifest?.input_digest || (Array.isArray(report?.suite_evidence?.reports) ? report.suite_evidence.reports : []).map((run) => run?.run_id).filter(Boolean),
      artifact_result: input?.manifest?.result || report?.manifest?.result || report?.result || "unknown",
      exact_candidate_promotion: exactPromotion,
      selection_classification: selectionClass,
      evidence_status: nativeFresh ? "verified" : (require("./suite-evidence.js").validateSuiteEvidence(report?.suite_evidence).length
        ? "malformed-unverified" : (report?.suite_evidence?.schema_version === 1 ? "legacy-unverified" : "unverified")),
      evidence_reasons: nativeFresh ? [] : evidenceCheck.reasons,
      freshness: nativeFresh ? "policy report and native runner artifacts verified" : "unknown; no authentic bound native evidence",
      first_attempt_failures: nativeFresh ? firstFailures.suites : null,
      first_attempt_unassigned_module_failures: nativeFresh ? firstFailures.unassignedModules : null,
      retries: nativeFresh ? retryReports.length : null,
      retry_passes: nativeFresh ? retryPasses : null,
    };
  });
  const comparisonRows = comparisons.map((item) => comparisonRow(item));
  const reliability = reliabilityFromSeries(observationSeries, window);
  reliability.quarantines = quarantineDetails(observationSeries, quarantineRecords, now);
  if (reliability.status === "observed" && new Set(reliability.quarantines.map((record) => record.quarantine_id)).size < reliability.quarantine_records) {
    reliability.quarantine_owner_age_status = "unknown; some immutable quarantine records are missing";
  } else if (reliability.status === "observed") {
    reliability.quarantine_owner_age_status = "joined from supplied governed records";
  }
  return {
    schema: "concord.selection-maturity/v1",
    descriptive_only: true,
    enforcement_changed: false,
    window: { from: window.from || null, to: window.to || null },
    stages: stageRuns,
    comparison_summary: {
      matched_selected_full: comparisonRows.reduce((sum, row) => sum + row.matched_selected_full, 0),
      confirmed_misses: comparisonRows.every((row) => row.confirmed_misses !== null) ? comparisonRows.reduce((sum, row) => sum + row.confirmed_misses, 0) : null,
      infrastructure_failures: comparisonRows.reduce((sum, row) => sum + row.infrastructure_failures, 0),
      comparable_full_runs: comparisonRows.filter((row) => row.matched_selected_full === 1).length,
      comparisons: comparisonRows,
    },
    reliability,
    distinctions: {
      fresh_t0_t1_selection: "only evidenced by a fresh selected-stage run with T0/T1 plan and validated native reports",
      t2_or_unknown: "must be reported as full fallback or unknown; never infer selection efficacy",
      exact_candidate_promotion: "requires promotion-stage report and source-bound evidence; absent binding remains unknown",
    },
    unknowns: [
      ...(comparisonRows.some((row) => row.matched_selected_full === 0) ? ["no comparable selected/full source-bound pair was supplied for one or more comparisons"] : []),
      ...(reliability.status !== "observed" ? [reliability.reason] : []),
      ...(!window.from || !window.to ? ["assessment window is incomplete"] : []),
    ],
  };
}

module.exports = { buildSelectionMaturity, reliabilityFromSeries, quarantineDetails };
