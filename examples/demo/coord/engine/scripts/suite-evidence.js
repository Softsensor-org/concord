"use strict";

const fs = require("node:fs");
const path = require("node:path");
const runManifest = require("./run-manifest.js");

// COORD-1064: bridge a resolved test-policy plan to native node:test outcomes.
// This is descriptive evidence: callers must still verify the bound run
// manifest and may credit a behavioral claim only when its assertion refs pass.

function cleanStrings(values) {
  return [...new Set((Array.isArray(values) ? values : []).filter((x) => typeof x === "string" && x.trim()))].sort();
}

function manifestArtifact(manifest, file) {
  if (typeof file !== "string" || !file || !Array.isArray(manifest?.artifacts)) return null;
  const name = path.basename(file);
  const matches = manifest.artifacts.filter((item) => item && typeof item.path === "string" && item.path &&
    (path.resolve(item.path) === path.resolve(file) || path.basename(item.path) === name));
  return matches.length === 1 ? matches[0] : null;
}

function importNativeReport(report, { runId, retry = false, manifest = null, reportPath = null, manifestPath = null } = {}) {
  const manifestErrors = manifest ? runManifest.validateManifest(manifest) : ["runner manifest missing"];
  const artifact = manifestArtifact(manifest, reportPath);
  const artifactBytes = artifact ? (() => { try { return fs.readFileSync(reportPath); } catch { return null; } })() : null;
  const artifactValid = Boolean(artifactBytes && runManifest.sha256(artifactBytes) === artifact.sha256);
  let artifactReportMatches = false;
  if (artifactBytes) {
    try {
      artifactReportMatches = runManifest.canonicalJson(JSON.parse(artifactBytes.toString("utf8"))) === runManifest.canonicalJson(report);
    } catch { /* invalid artifact content fails closed below */ }
  }
  const source = manifest?.inputs?.source || null;
  const resultsValid = Array.isArray(report?.results) && report.results.every((module) => module && typeof module.module === "string" &&
    Array.isArray(module.files) && module.files.every((file) => typeof file === "string") &&
    (module.test_outcomes === undefined || (Array.isArray(module.test_outcomes) && module.test_outcomes.every((item) => item &&
      typeof item.identity === "string" && item.identity.trim() && ["pass", "fail", "skip", "todo"].includes(item.outcome)))));
  const receipt = nativeArtifactReceipt(report, manifest, reportPath, manifestPath);
  if (!report || report.tool !== "coord/scripts/test-runner.js" || report.schema_version !== 1 ||
      report.ticket !== "COORD-480" || !["pass", "fail"].includes(report.result) || !["pass", "fail"].includes(report.suite_result) ||
      typeof report.layout !== "string" || !report.workspace_root || !report.content_root || !Array.isArray(report.execution_order) ||
      !Array.isArray(report.results) || !resultsValid || !Array.isArray(report.inventory) || !report.environment?.isolation_guard ||
      !report.run_manifest || report.run_manifest.schema_version !== 1 ||
      report.run_manifest.input_digest !== manifest?.input_digest || manifestErrors.length > 0 || !artifactValid || !artifactReportMatches ||
      manifest?.tool !== "coord/scripts/test-runner.js" || !source?.commit || !source?.tree || !receipt) {
    return { valid: false, run_id: runId || null, retry, reason: "missing, malformed, synthesized, skipped, provisional, or unreceipted native runner report", suites: [] };
  }
  const suites = [];
  const assertionGroups = [];
  for (const module of report.results) {
    const outcomes = module.test_outcomes || [];
    const assertions = outcomes.map((item) => ({ ref: `${module.module}#${item.identity}`, outcome: item.outcome }));
    const skipped = Array.isArray(module.skipped_tests) ? module.skipped_tests : [];
    const result = module.exit_code === 0 && !outcomes.some((item) => item.outcome === "fail") ? "pass" : "fail";
    const boundary = "module-level node:test case outcome; it does not identify a source file within a multi-file module, individual assert calls, or unlisted behavior";
    if (module.files.length === 1) {
      const direct = assertions.map(item => ({ ...item, suite_files: module.files, boundary }));
      suites.push({ id: module.files[0], module: module.module, result, assertions: direct, skipped_assertions: skipped });
    } else {
      assertionGroups.push({ module: module.module, suite_files: module.files, boundary, assertions, skipped_assertions: skipped });
      for (const id of module.files) suites.push({ id, module: module.module, result, assertions: [], skipped_assertions: [] });
    }
  }
  return { valid: suites.length > 0, run_id: runId || null, retry, result: report.result, suites, assertion_groups: assertionGroups, source,
    runner_artifacts: receipt };
}

function nativeArtifactReceipt(report, manifest, reportPath, manifestPath = null) {
  const sourceManifestPath = manifestPath || report?.run_manifest?.path;
  if (typeof reportPath !== "string" || !reportPath || typeof sourceManifestPath !== "string" || !sourceManifestPath || !manifest) return null;
  try {
    const reportBytes = fs.readFileSync(reportPath);
    const manifestBytes = fs.readFileSync(sourceManifestPath);
    if (!manifestPath && runManifest.canonicalJson(JSON.parse(manifestBytes.toString("utf8"))) !== runManifest.canonicalJson(manifest)) return null;
    return { report: path.basename(reportPath), report_sha256: runManifest.sha256(reportBytes),
      manifest: path.basename(sourceManifestPath), manifest_sha256: runManifest.sha256(manifestBytes) };
  } catch { return null; }
}

function buildSuiteEvidence({ expectedSuites = [], selectedSuites = [], mandatorySuites = [], omissions = [], reports = [], retries = [],
  stage, riskTier, policyDecision, source = null }) {
  const imported = reports.map((item, i) => importNativeReport(item.report, { runId: item.run_id || `run-${i + 1}`, manifest: item.manifest, reportPath: item.report_path }));
  const retried = retries.map((item, i) => importNativeReport(item.report, { runId: item.run_id || `retry-${i + 1}`, retry: true, manifest: item.manifest, reportPath: item.report_path }));
  const executed = cleanStrings(imported.flatMap((run) => run.valid ? run.suites.map((suite) => suite.id) : []));
  const selected = cleanStrings(selectedSuites);
  const expected = cleanStrings(expectedSuites);
  const mandatory = cleanStrings(mandatorySuites);
  const omissionMap = new Map((Array.isArray(omissions) ? omissions : []).filter((x) => x && typeof x.suite === "string" && typeof x.reason === "string" && x.reason.trim())
    .map((x) => [x.suite, x.reason.trim()]));
  const suites = expected.map((suite) => {
    const native = imported.flatMap((run) => run.suites.filter((item) => item.id === suite)
      .map((item) => ({ ...item, run_id: run.run_id })));
    const retryNative = retried.flatMap((run) => run.valid ? run.suites : []).filter((item) => item.id === suite);
    const omittedReason = omissionMap.get(suite) || null;
    return { id: suite, expected: true, selected: selected.includes(suite), mandatory: mandatory.includes(suite),
      executed: native.length > 0, legitimately_omitted: !selected.includes(suite) && Boolean(omittedReason), omission_reason: omittedReason,
      result: native.length ? (native.some((item) => item.result === "fail") ? "fail" : "pass") : "missing",
      retries: retryNative.length, assertions: native.flatMap((item) => item.assertions.map((a) => ({ ...a, run_id: item.run_id }))),
      retry_assertions: retryNative.flatMap((item) => item.assertions),
    };
  });
  const missingMandatory = mandatory.filter((suite) => !executed.includes(suite));
  return { schema_version: 2, kind: "coord-suite-evidence", source, stage: stage || null, risk_tier: riskTier || null,
    policy_decision: policyDecision || null, expected, selected, executed, skipped: suites.filter((x) => !x.executed).map((x) => x.id),
    retried: cleanStrings(retried.flatMap((run) => run.valid ? run.suites.map((suite) => suite.id) : [])), mandatory,
    missing_mandatory: missingMandatory, omissions: suites.filter((x) => x.legitimately_omitted).map((x) => ({ suite: x.id, reason: x.omission_reason })),
    native_reports_valid: imported.length > 0 && imported.every((run) => run.valid), reports: imported, retry_reports: retried, suites };
}

// A claim names the exact required assertion references. Evidence cannot
// establish a guarantee from syntax, a skip, an omitted suite, or stale source.
function verifyBehavioralClaim({ evidence, claim, currentSource, manifest, policyReportPath }) {
  const integrity = verifySuiteEvidenceIntegrity({ evidence, manifest, policyReportPath, currentSource });
  const reasons = [...integrity.reasons];
  if (integrity.structural) return { verified: false, reasons };
  if (!currentSource) reasons.push("evidence source is stale or unbound");
  if (!claim || !Array.isArray(claim.required_assertions) || claim.required_assertions.length === 0) reasons.push("claim has no required assertion references");
  const creditedFiles = new Set(evidence.suites.filter(suite => suite.executed).map(suite => suite.id));
  const groups = evidence.schema_version === 2 ? evidence.reports.flatMap(run => run.assertion_groups) : [];
  const credited = groups.filter(group => group.suite_files.length > 0 && group.suite_files.every(file => creditedFiles.has(file)));
  const assertions = new Map();
  for (const { ref, outcome } of [...evidence.suites, ...credited].flatMap(entry => entry.assertions)) {
    if (!assertions.has(ref) || outcome !== "pass") assertions.set(ref, outcome);
  }
  const requiredAssertions = Array.isArray(claim?.required_assertions) ? claim.required_assertions : [];
  for (const item of requiredAssertions) {
    if (!item || typeof item.ref !== "string" || item.kind !== "behavioral" || typeof item.behavior !== "string" || !item.behavior.trim() ||
        typeof item.boundary !== "string" || !item.boundary.trim()) {
      reasons.push("each claim reference must declare behavioral assertion, observed behavior, and boundary");
      continue;
    }
    if (assertions.get(item.ref) !== "pass") reasons.push(`required behavioral assertion did not pass: ${item.ref}`);
  }
  return { verified: reasons.length === 0, reasons };
}

function verifySuiteEvidenceIntegrity({ evidence, manifest, policyReportPath, currentSource, expectedPolicyReport, requirePassing = true } = {}) {
  const reasons = validateSuiteEvidence(evidence);
  if (reasons.length) return { verified: false, reasons, structural: true };
  const artifact = manifestArtifact(manifest, policyReportPath);
  let policyReport = null;
  let reportHashValid = false;
  try {
    const bytes = fs.readFileSync(policyReportPath);
    policyReport = JSON.parse(bytes.toString("utf8"));
    reportHashValid = Boolean(artifact && runManifest.sha256(bytes) === artifact.sha256);
  } catch { /* absence or malformed content fails closed below */ }
  const reportResultValid = requirePassing ? policyReport?.result === "pass" && manifest?.result === "pass" :
    ["pass", "fail"].includes(policyReport?.result) && policyReport?.result === manifest?.result;
  if (!manifest || runManifest.validateManifest(manifest).length || !reportHashValid || !reportResultValid ||
      runManifest.canonicalJson(policyReport?.suite_evidence) !== runManifest.canonicalJson(evidence)) {
    reasons.push("validated passing run manifest does not bind this suite evidence");
  }
  if (expectedPolicyReport && runManifest.canonicalJson(expectedPolicyReport) !== runManifest.canonicalJson(policyReport)) reasons.push("maturity input differs from the policy-manifest-bound report");
  if (!manifest?.inputs?.source || JSON.stringify(evidence.source) !== JSON.stringify(manifest.inputs.source) ||
      (currentSource && JSON.stringify(evidence.source) !== JSON.stringify(currentSource))) reasons.push("run manifest source differs from suite evidence");
  if (evidence.reports.some((run) => JSON.stringify(run.source) !== JSON.stringify(evidence.source))) reasons.push("native report source is stale or unbound");
  if (evidence.retry_reports.some((run) => !run.valid || JSON.stringify(run.source) !== JSON.stringify(evidence.source))) reasons.push("retry report source is stale or unbound");
  if (!evidence.reports.every((run) => validateRunAgainstBoundArtifacts(run, manifest, policyReportPath, evidence.schema_version))) reasons.push("native report outcomes do not match the policy-manifest-bound runner artifacts");
  if (!evidence.retry_reports.every((run) => validateRunAgainstBoundArtifacts(run, manifest, policyReportPath, evidence.schema_version))) reasons.push("retry report outcomes do not match the policy-manifest-bound runner artifacts");
  if (!suiteAssertionsMatchReports(evidence)) reasons.push("suite assertion credit differs from imported native report outcomes");
  return { verified: reasons.length === 0, reasons, policyReport };
}

function boundArtifactBytes(manifest, policyReportPath, name, expectedSha) {
  if (typeof name !== "string" || !name || name === "." || name === ".." || path.basename(name) !== name ||
      typeof expectedSha !== "string" || !Array.isArray(manifest?.artifacts) || typeof policyReportPath !== "string" || !policyReportPath) return null;
  const matches = manifest.artifacts.filter((item) => item && typeof item.path === "string" && item.path && path.basename(item.path) === name);
  if (matches.length !== 1 || matches[0].sha256 !== expectedSha) return null;
  try {
    const bytes = fs.readFileSync(path.join(path.dirname(policyReportPath), name));
    return runManifest.sha256(bytes) === expectedSha ? bytes : null;
  } catch { return null; }
}

function validateRunAgainstBoundArtifacts(run, policyManifest, policyReportPath, schemaVersion) {
  if (!run || typeof run !== "object" || !run.valid || !run.runner_artifacts || typeof run.runner_artifacts !== "object") return false;
  const receipt = run.runner_artifacts;
  const reportBytes = boundArtifactBytes(policyManifest, policyReportPath, receipt.report, receipt.report_sha256);
  const manifestBytes = boundArtifactBytes(policyManifest, policyReportPath, receipt.manifest, receipt.manifest_sha256);
  if (!reportBytes || !manifestBytes) return false;
  let rawReport;
  let rawManifest;
  try {
    rawReport = JSON.parse(reportBytes.toString("utf8"));
    rawManifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch { return false; }
  if (typeof rawReport?.run_manifest?.path !== "string" || path.basename(rawReport.run_manifest.path) !== receipt.manifest ||
      !Array.isArray(rawManifest?.artifacts) || runManifest.validateManifest(rawManifest).length) return false;
  const directory = path.dirname(path.join(path.dirname(policyReportPath), receipt.report));
  const artifactNames = new Set();
  const relocatedManifest = structuredClone(rawManifest);
  for (const artifact of relocatedManifest.artifacts) {
    const basename = path.basename(artifact.path);
    if (!basename || basename === "." || basename === ".." || artifactNames.has(basename)) return false;
    artifactNames.add(basename);
    artifact.path = path.join(directory, basename);
  }
  let normalized = importNativeReport(rawReport, { runId: run.run_id, retry: run.retry,
    manifest: relocatedManifest, reportPath: path.join(directory, receipt.report), manifestPath: path.join(directory, receipt.manifest) });
  if (schemaVersion === 1) {
    normalized = legacyEvidenceRun(normalized);
    if (Array.isArray(run.assertion_groups) && run.assertion_groups.length === 0) normalized.assertion_groups = [];
  }
  return normalized.valid && runManifest.canonicalJson(normalized) === runManifest.canonicalJson(run);
}

function legacyEvidenceRun(run) {
  const suites = run.suites.map((suite) => {
    const group = run.assertion_groups.find((item) => item.suite_files.includes(suite.id));
    return { id: suite.id, module: suite.module, result: suite.result,
      assertions: suite.assertions.length ? suite.assertions : (group?.assertions || []).map((item) => ({ ...item,
        suite_files: group.suite_files, boundary: group.boundary })),
      skipped_assertions: suite.skipped_assertions.length ? suite.skipped_assertions : group?.skipped_assertions || [] };
  });
  return { valid: run.valid, run_id: run.run_id, retry: run.retry, result: run.result, suites, source: run.source,
    runner_artifacts: run.runner_artifacts };
}

function suiteAssertionsMatchReports(evidence) {
  const reportRuns = evidence.reports;
  const retryRuns = evidence.retry_reports;
  const suites = evidence.suites;
  for (const suite of suites) {
    const expected = reportRuns.flatMap((run) => run.suites.filter((item) => item.id === suite.id)
      .flatMap((item) => item.assertions.map((assertion) => ({ ...assertion, run_id: run.run_id }))));
    if (runManifest.canonicalJson(expected) !== runManifest.canonicalJson(suite.assertions)) return false;
    const executions = reportRuns.flatMap((run) => run.suites.filter((item) => item.id === suite.id));
    const result = executions.length ? (executions.some((item) => item.result !== "pass") ? "fail" : "pass") : "missing";
    if (suite.executed !== Boolean(executions.length) || suite.result !== result) return false;
    const retries = retryRuns.flatMap((run) => run.suites.filter((item) => item.id === suite.id));
    const retryAssertions = retries.flatMap((item) => item.assertions);
    if (suite.retries !== retries.length || runManifest.canonicalJson(retryAssertions) !== runManifest.canonicalJson(suite.retry_assertions)) return false;
  }
  return true;
}

function validAssertions(items) {
  return Array.isArray(items) && items.every(item => item && typeof item.ref === "string" && ["pass", "fail", "skip", "todo"].includes(item.outcome));
}

function validImportedSuiteRecords(run) {
  if (!Array.isArray(run?.suites) || (run.valid === true && run.suites.length === 0)) return false;
  return run.suites.every(suite => suite && typeof suite === "object" && !Array.isArray(suite) &&
    typeof suite.id === "string" && suite.id.trim().length > 0 && ["pass", "fail"].includes(suite.result) &&
    validAssertions(suite.assertions));
}

function validateSuiteEvidence(evidence) {
  const errors = [];
  if (!evidence || evidence.kind !== "coord-suite-evidence" || ![1, 2].includes(evidence.schema_version)) return ["suite evidence is malformed"];
  for (const key of ["expected", "selected", "executed", "skipped", "retried", "mandatory", "missing_mandatory", "reports", "retry_reports", "suites"]) {
    if (!Array.isArray(evidence[key])) errors.push(`${key} must be an array`);
  }
  if (errors.length) return errors;
  if (!evidence.source || typeof evidence.source !== "object" || !evidence.source.commit || !evidence.source.tree) errors.push("source commit and tree are required");
  if (typeof evidence.stage !== "string" || !evidence.stage || typeof evidence.risk_tier !== "string" || !evidence.risk_tier ||
      typeof evidence.policy_decision !== "string" || !evidence.policy_decision) errors.push("stage, risk tier, and policy decision are required");
  if (evidence.native_reports_valid !== true || !evidence.reports.length ||
      evidence.reports.some((run) => !run || typeof run !== "object" || run.valid !== true)) {
    errors.push("only imported native runner reports are valid suite evidence");
  }
  if (evidence.suites.some((suite) => !suite || typeof suite !== "object" ||
      typeof suite.id !== "string" || typeof suite.result !== "string" || !validAssertions(suite.assertions))) {
    errors.push("suite assertion evidence is malformed");
  }
  for (const key of ["reports", "retry_reports"]) {
    if (evidence[key].some((run) => !run || typeof run !== "object" || typeof run.valid !== "boolean")) {
      errors.push(`${key} entries are malformed`);
    }
    if (evidence[key].some((run) => !validImportedSuiteRecords(run))) {
      errors.push(`${key} suite records are malformed`);
    }
  }
  if (evidence.schema_version === 2) {
    for (const run of [...evidence.reports, ...evidence.retry_reports]) {
      if (!run?.valid) continue;
      if (!Array.isArray(run.assertion_groups) || run.assertion_groups.some(group =>
        !group || typeof group.module !== "string" || !Array.isArray(group.suite_files) ||
        !group.suite_files.every(file => typeof file === "string") || !validAssertions(group.assertions))) {
        errors.push("module assertion group is malformed");
      }
      if (run?.valid && (!run.runner_artifacts || typeof run.runner_artifacts.report !== "string" ||
          typeof run.runner_artifacts.manifest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(run.runner_artifacts.report_sha256 || "") ||
          !/^sha256:[a-f0-9]{64}$/.test(run.runner_artifacts.manifest_sha256 || ""))) {
        errors.push("native runner report and manifest receipts are required");
      }
    }
  }
  if (evidence.missing_mandatory.length) errors.push("mandatory suites are missing");
  return errors;
}

module.exports = { importNativeReport, buildSuiteEvidence, verifyBehavioralClaim, verifySuiteEvidenceIntegrity, validateSuiteEvidence };
