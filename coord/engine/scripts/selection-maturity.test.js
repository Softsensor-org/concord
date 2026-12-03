"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const runManifest = require("./run-manifest.js");
const { gitFixture } = require("./test-git-fixture.js");
const suiteEvidence = require("./suite-evidence.js");
const maturity = require("./selection-maturity.js");
const quality = require("./quality-observation.js");

const SOURCE = { commit: "a".repeat(40), tree: "b".repeat(40), base: "c".repeat(40) };
const QUARANTINE = quality.validateQuarantine({ repository: "X", suite: "unit", testId: "retry case", owner: "maintainer",
  reason: "tracked flake", createdAt: "2026-01-01T00:00:00.000Z", expiresAt: "2026-02-01T00:00:00.000Z", maxAgeDays: 31 });

function authenticPolicyInput(t, { result = "pass", files = ["coord/a.test.js"], schemaVersion = 2, plan = null, retryResult = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coord1067-authentic-"));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "coord1067-report-"));
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(out, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(root, "coord"), { recursive: true });
  gitFixture(root, ["init", "-q"]);
  fs.writeFileSync(path.join(root, "source.js"), "module.exports = true;\n");
  gitFixture(root, ["add", "source.js"]); gitFixture(root, ["commit", "-qm", "maturity fixture"]);
  const { inputs, host } = runManifest.collectInputs({ root, env: {} });
  if (typeof plan === "function") plan = plan(inputs.source);
  function writeRunner(runId, result) {
    const runnerReportPath = path.join(out, runId + "-report.json");
    const runnerManifestPath = path.join(out, runId + ".manifest.json");
    const report = { schema_version: 1, tool: "coord/scripts/test-runner.js", ticket: "COORD-480", result, suite_result: result,
      layout: "engine", workspace_root: root, content_root: path.join(root, "coord"), execution_order: ["core"],
      environment: { isolation_guard: { enabled: true } }, run_manifest: { path: runnerManifestPath, schema_version: 1, input_digest: runManifest.digestOf(inputs) },
      inventory: [{ name: "core", files }], results: [{ module: "core", files, exit_code: result === "pass" ? 0 : 1,
        test_outcomes: [{ identity: "maturity assertion", outcome: result === "pass" ? "pass" : "fail" }] }] };
    fs.writeFileSync(runnerReportPath, `${JSON.stringify(report, null, 2)}\n`);
    const runnerManifest = runManifest.finalizeManifest(runManifest.buildManifest({ tool: "coord/scripts/test-runner.js", inputs, host,
      plan: { shards: [{ lane: "core", files }], selection: null }, lanes: [{ name: "core", exit_code: result === "pass" ? 0 : 1, signal: null, duration_ms: 1 }] }), [runnerReportPath]);
    runManifest.writeManifest(runnerManifestPath, runnerManifest);
    return { run_id: runId, report, report_path: runnerReportPath, manifest: runnerManifest };
  }
  const first = writeRunner("engine-suites", result);
  const runnerReportPath = first.report_path;
  const runnerManifestPath = first.report.run_manifest.path;
  const retries = retryResult ? [writeRunner("retry", retryResult)] : [];
  const evidence = suiteEvidence.buildSuiteEvidence({ expectedSuites: files, selectedSuites: files, mandatorySuites: files,
    reports: [first], retries,
    stage: "pr", riskTier: "T1", policyDecision: "selected", source: inputs.source });
  if (schemaVersion === 1) {
    evidence.schema_version = 1;
    for (const native of [...evidence.reports, ...evidence.retry_reports]) {
      const groups = native.assertion_groups || [];
      native.suites = native.suites.map((suite) => {
        const group = groups.find((item) => item.suite_files.includes(suite.id));
        return { ...suite, assertions: suite.assertions.length ? suite.assertions : (group?.assertions || []).map((item) => ({ ...item,
          suite_files: group.suite_files, boundary: group.boundary })) };
      });
      delete native.assertion_groups;
    }
    for (const suite of evidence.suites) {
      const native = evidence.reports.flatMap((run) => run.suites).find((item) => item.id === suite.id);
      suite.assertions = native ? native.assertions.map((item) => ({ ...item, run_id: evidence.reports.find((run) => run.suites.includes(native)).run_id })) : [];
      suite.executed = Boolean(native);
      suite.result = native?.result || "missing";
    }
  }
  plan = { stage: "pr", base_stage: "pr", decision: "selected", execution: "policy", reasons: [], coverage: "advisory",
    policy: { policy_version: 2, digest: "fixture-policy-digest" }, full_suite_triggers: { fired: [], reasons: [], enforced: false },
    selection: { tier: "T1", selected_files: files, fallback_reasons: [] }, checks: [], ...(plan || {}) };
  const results = plan.results || [{ id: "engine-suites", result }];
  delete plan.results;
  const policyReport = { kind: "coord-test-policy-report", schema_version: 1, plan, result,
    results, suite_evidence: evidence };
  const policyReportPath = path.join(out, "test-policy-report.json");
  const policyManifestPath = path.join(out, "test-policy.manifest.json");
  fs.writeFileSync(policyReportPath, `${JSON.stringify(policyReport, null, 2)}\n`);
  inputs.gate_config.test_policy = { stage: plan.stage, base_stage: plan.base_stage, decision: plan.decision,
    policy_version: plan.policy.policy_version, policy_digest: plan.policy.digest,
    checks: Array.isArray(plan.checks) ? plan.checks.map((item) => item?.id ?? null) : [] };
  const manifest = runManifest.finalizeManifest(runManifest.buildManifest({ tool: "gov test-policy run", inputs, host,
    plan: { shards: [], selection: null }, lanes: [{ name: "engine-suites", exit_code: result === "pass" ? 0 : 1, signal: null, duration_ms: 1 }] }),
  [policyReportPath, runnerReportPath, runnerManifestPath, ...retries.flatMap((run) => [run.report_path, run.report.run_manifest.path])]);
  runManifest.writeManifest(policyManifestPath, manifest);
  const persistedReport = JSON.parse(fs.readFileSync(policyReportPath, "utf8"));
  return { report: persistedReport, manifest, policyReportPath, evidence: persistedReport.suite_evidence, out, runnerReportPath, runnerManifestPath, inputs, host };
}

test("COORD-1067 reports fresh selected/full evidence, a confirmed miss, retries and quarantine age descriptively", (t) => {
  const full = { source: SOURCE, run_id: "full-1" };
  const selected = { source: { ...SOURCE }, run_id: "selected-1" };
  const policy = authenticPolicyInput(t, { plan: { stage: "pr", base_stage: "pr", decision: "selected", execution: "policy",
    selection: { tier: "T1", selected_files: ["src/a.js"], fallback_reasons: [] }, checks: [{ id: "always-required-suites", suites: ["guard.js"] }] } });
  const series = { schema: "concord.quality-observation.series/v1", quarantine_count: 1, suites: [{ repository: "X", suite: "unit",
    runs: [
      { run: "first", run_status: "completed", attempt: 1, counts: { failed: 1 } },
      { run: "retry", run_status: "completed", attempt: 2, counts: { failed: 0 } },
    ], tests: [{ id: "retry case", quarantine: { state: "active", quarantine_ids: [QUARANTINE.quarantine_id] } }],
  }] };
  const report = maturity.buildSelectionMaturity({
    policyReports: [policy],
    comparisons: [{ fullReport: full, selectedReport: selected, comparison: { state: "shadow", failures: [{ kind: "detection-miss" }, { kind: "environmental" }], skipped_work: { suites: 3 } } }],
    observationSeries: series, quarantineRecords: [QUARANTINE], window: {}, now: "2026-01-11T00:00:00.000Z",
  });
  assert.equal(report.descriptive_only, true);
  assert.equal(report.enforcement_changed, false);
  assert.deepEqual([report.stages[0].risk_tier, report.stages[0].stage, report.stages[0].decision, report.stages[0].actual_execution[0].result], ["T1", "pr", "selected", "pass"]);
  assert.deepEqual([report.stages[0].evidence_status, report.stages[0].selection_classification], ["verified", "fresh-selected"]);
  assert.deepEqual([report.comparison_summary.matched_selected_full, report.comparison_summary.confirmed_misses, report.comparison_summary.infrastructure_failures], [1, 1, 1]);
  assert.deepEqual([report.reliability.first_attempt_failures, report.reliability.retries, report.reliability.quarantines[0].owner, report.reliability.quarantines[0].age_days], [1, 1, "maintainer", 10]);
});

test("COORD-1067 classifies triggers only from matching authentic stage and policy evidence", (t) => {
  const input = (plan) => authenticPolicyInput(t, { plan });
  const advisory = input({ stage: "pr", base_stage: "pr", decision: "selected", checks: [], reasons: [],
    full_suite_triggers: { fired: ["radius"], reasons: ["radius threshold reached"], enforced: false } });
  const enforced = input({ stage: "pr", base_stage: "pr", decision: "full", checks: [{ id: "full-suite" }], reasons: ["t2-change"],
    results: [{ id: "full-suite", result: "pass" }] });
  const mixed = input({ stage: "pr", base_stage: "pr", decision: "full", checks: [{ id: "full-suite" }], reasons: ["selection-fallback"],
    full_suite_triggers: { fired: ["unknown"], reasons: ["unknown impact"], enforced: false }, results: [{ id: "full-suite", result: "fail" }] });
  assert.equal(maturity.buildSelectionMaturity({ policyReports: [advisory] }).stages[0].enforcement_mode, "advisory");
  assert.deepEqual(maturity.buildSelectionMaturity({ policyReports: [advisory] }).stages[0].trigger_classifications,
    [{ id: "radius", mode: "advisory" }]);
  assert.equal(maturity.buildSelectionMaturity({ policyReports: [enforced] }).stages[0].enforcement_mode, "enforced");
  assert.equal(maturity.buildSelectionMaturity({ policyReports: [mixed] }).stages[0].enforcement_mode, "mixed");

  const missingExecution = input({ stage: "pr", base_stage: "pr", decision: "full", checks: [{ id: "full-suite" }], reasons: ["t2-change"] });
  assert.equal(maturity.buildSelectionMaturity({ policyReports: [missingExecution] }).stages[0].enforcement_mode, "unknown");
  const missingTriggerRecord = input({ stage: "pr", base_stage: "pr", decision: "selected", checks: [], reasons: [], full_suite_triggers: undefined });
  const missingTriggerAssessment = maturity.buildSelectionMaturity({ policyReports: [missingTriggerRecord] }).stages[0];
  assert.equal(missingTriggerAssessment.enforcement_mode, "unknown");
  assert.equal(missingTriggerAssessment.enforcement_reason, "advisory trigger evidence is absent");
  const contradictory = input({ stage: "pr", base_stage: "pr", decision: "full", checks: [{ id: "full-suite" }], reasons: ["t2-change"],
    results: [{ id: "full-suite", result: "pass" }] });
  contradictory.manifest.inputs.gate_config.test_policy.decision = "selected";
  assert.equal(maturity.buildSelectionMaturity({ policyReports: [contradictory] }).stages[0].enforcement_mode, "unknown");
  const legacy = authenticPolicyInput(t, { schemaVersion: 1 });
  assert.equal(maturity.buildSelectionMaturity({ policyReports: [{ report: legacy.report }] }).stages[0].enforcement_mode, "unknown");
});

test("COORD-1067 leaves malformed and ambiguous full-suite trigger evidence unknown", (t) => {
  const make = (plan) => authenticPolicyInput(t, { plan });
  const base = { stage: "pr", base_stage: "pr", decision: "selected", checks: [], reasons: [],
    full_suite_triggers: { fired: [], reasons: [], enforced: false } };
  const assess = (input) => maturity.buildSelectionMaturity({ policyReports: [input] }).stages[0];
  assert.equal(assess(make(base)).enforcement_mode, "none");
  assert.equal(assess(make({ ...base, full_suite_triggers: null })).enforcement_mode, "unknown");
  assert.equal(assess(make({ ...base, full_suite_triggers: { fired: ["radius"], reasons: [], enforced: false } })).enforcement_mode, "unknown");
  assert.equal(assess(make({ ...base, reasons: [""] })).enforcement_mode, "unknown");
  const missing = make({ ...base, checks: [{ id: "full-suite" }], reasons: ["large-change"] });
  assert.equal(assess(missing).enforcement_mode, "unknown", "an enforced decision without a result is not evidence");
  const duplicate = make({ ...base, checks: [{ id: "full-suite" }], reasons: ["large-change"],
    results: [{ id: "full-suite", result: "pass" }, { id: "full-suite", result: "pass" }] });
  assert.equal(assess(duplicate).enforcement_mode, "unknown", "ambiguous duplicate executions are not accepted");
  const malformed = make({ ...base, checks: [{ id: "full-suite" }], reasons: [], results: [{ id: "full-suite", result: "running" }] });
  assert.equal(assess(malformed).enforcement_mode, "unknown");
  const malformedChecks = assess(make({ ...base, checks: "full-suite" }));
  assert.equal(malformedChecks.enforcement_mode, "unknown", "non-array policy checks cannot be trusted");
  assert.equal(malformedChecks.mandatory_guards, null, "malformed checks do not throw while building the report");
  const nullCheck = assess(make({ ...base, checks: [null] }));
  assert.equal(nullCheck.enforcement_mode, "unknown");
  assert.equal(nullCheck.mandatory_guards, null);
  for (const check of [{}, { id: "" }, { id: "   " }]) {
    const missingId = assess(make({ ...base, checks: [check], reasons: [] }));
    assert.equal(missingId.enforcement_mode, "unknown");
    assert.equal(missingId.mandatory_guards, null, "a check requires a nonblank ID for both reports");
  }
  const digestMismatch = make(base);
  digestMismatch.manifest.inputs.gate_config.test_policy.policy_digest = "other";
  assert.equal(assess(digestMismatch).enforcement_mode, "unknown");
  const defaultFull = make({ ...base, checks: [{ id: "full-suite" }], results: [{ id: "full-suite", result: "pass" }] });
  assert.deepEqual(assess(defaultFull).trigger_classifications, [{ id: "pr:full-suite", mode: "enforced" }]);
  const nonArrayReasons = make({ ...base, reasons: "large-change" });
  assert.equal(assess(nonArrayReasons).enforcement_mode, "unknown");
  const nonArrayResults = make({ ...base, checks: [{ id: "full-suite" }], reasons: ["large-change"], results: { id: "full-suite", result: "pass" } });
  assert.equal(assess(nonArrayResults).enforcement_mode, "unknown");
});

test("COORD-1067 preserves unknown comparison and time-window evidence without claiming effectiveness", () => {
  const report = maturity.buildSelectionMaturity({
    comparisons: [{ fullReport: { source: SOURCE }, selectedReport: null, comparison: { state: "shadow", failures: [] } }],
    observationSeries: { schema: "concord.quality-observation.series/v1", quarantine_count: 0, suites: [] },
    window: { from: "2026-01-01", to: "2026-02-01" },
  });
  assert.equal(report.comparison_summary.confirmed_misses, null);
  assert.equal(report.comparison_summary.comparable_full_runs, 0);
  assert.equal(report.reliability.status, "partial");
  assert.ok(report.unknowns.includes(report.reliability.reason));
  assert.ok(report.unknowns.every((reason) => typeof reason === "string"));
  assert.equal(report.reliability.runs, null);
  assert.ok(report.unknowns.some((item) => item.includes("comparable selected/full")));
  assert.equal(report.enforcement_changed, false);
});

test("COORD-1067 marks absent temporal observations unknown", () => {
  const report = maturity.buildSelectionMaturity();
  assert.equal(report.reliability.status, "unknown");
  assert.equal(report.reliability.first_attempt_failures, null);
  assert.ok(report.unknowns.some((item) => item.includes("no verified quality-observation series")));
});

test("COORD-1067 reports schema-2 module failures separately from failing suites", (t) => {
  const policy = authenticPolicyInput(t, { result: "fail", files: ["group-a.js", "group-b.js"] });
  const report = maturity.buildSelectionMaturity({ policyReports: [policy] });
  assert.equal(report.stages[0].evidence_status, "verified");
  assert.equal(report.stages[0].first_attempt_failures, 0);
  assert.equal(report.stages[0].first_attempt_unassigned_module_failures, 1);
});

test("COORD-1067 preserves schema-1 per-suite counting for duplicated multi-file assertions", (t) => {
  const policy = authenticPolicyInput(t, { result: "fail", files: ["group-a.js", "group-b.js"], schemaVersion: 1 });
  const integrity = suiteEvidence.verifySuiteEvidenceIntegrity({ evidence: policy.evidence, manifest: policy.manifest,
    policyReportPath: policy.policyReportPath, currentSource: policy.manifest.inputs.source, requirePassing: false });
  assert.equal(integrity.verified, true, integrity.reasons.join("; "));
  const report = maturity.buildSelectionMaturity({ policyReports: [policy] });
  assert.equal(report.stages[0].evidence_status, "verified");
  assert.equal(report.stages[0].first_attempt_failures, 2);
  assert.equal(report.stages[0].first_attempt_unassigned_module_failures, 0);
});

test("COORD-1085: maturity refuses reconstructed, malformed and provisional evidence", (t) => {
  for (const schema_version of [1, 2]) {
    const source = { ...SOURCE };
    const evidence = { schema_version, kind: "coord-suite-evidence", source, stage: "pr", risk_tier: "T1", policy_decision: "selected",
      expected: ["fabricated.js"], selected: ["fabricated.js"], executed: ["fabricated.js"], skipped: [], retried: [], mandatory: [],
      missing_mandatory: [], omissions: [], native_reports_valid: true,
      reports: [{ valid: true, run_id: "invented", source, result: "pass", suites: [{ id: "fabricated.js", result: "pass", assertions: [{ ref: "invented#pass", outcome: "pass" }] }],
        ...(schema_version === 2 ? { assertion_groups: [], runner_artifacts: { report: "fake.json", manifest: "fake.manifest.json", report_sha256: `sha256:${"0".repeat(64)}`, manifest_sha256: `sha256:${"0".repeat(64)}` } } : {}) }],
      retry_reports: [], suites: [{ id: "fabricated.js", executed: true, result: "pass", assertions: [{ ref: "invented#pass", outcome: "pass" }], retries: 0, retry_assertions: [] }] };
    const policy = { kind: "coord-test-policy-report", schema_version: 1, result: "provisional",
      plan: { stage: "pr", decision: "selected", selection: { tier: "T1" } }, suite_evidence: evidence };
    const report = maturity.buildSelectionMaturity({ policyReports: [{ report: policy, manifest: { result: "provisional" } }] });
    assert.equal(report.stages[0].selection_classification, "unknown");
    assert.equal(report.stages[0].freshness, "unknown; no authentic bound native evidence");
    assert.equal(report.stages[0].first_attempt_failures, null);
  }
  const legacy = authenticPolicyInput(t, { result: "fail", schemaVersion: 1 });
  delete legacy.evidence.reports[0].runner_artifacts;
  fs.writeFileSync(legacy.policyReportPath, `${JSON.stringify(legacy.report, null, 2)}\n`);
  legacy.manifest = runManifest.finalizeManifest(legacy.manifest, [legacy.policyReportPath, legacy.runnerReportPath, legacy.runnerManifestPath]);
  const legacyPath = path.join(legacy.out, "test-policy.manifest.json");
  runManifest.writeManifest(legacyPath, legacy.manifest);
  const report = maturity.buildSelectionMaturity({ policyReports: [legacy] });
  assert.equal(report.stages[0].run_result, "fail", "the old observation remains visible");
  assert.equal(report.stages[0].evidence_status, "legacy-unverified");
  assert.equal(report.stages[0].first_attempt_failures, null, "receipt-less legacy evidence is not credited");
});

test("COORD-1067 leaves quarantine owner and age unknown when observations name records that were not supplied", () => {
  const report = maturity.buildSelectionMaturity({ observationSeries: {
    schema: "concord.quality-observation.series/v1", quarantine_count: 1,
    suites: [{ repository: "X", suite: "unit", runs: [], tests: [] }],
  }, quarantineRecords: [] });
  assert.equal(report.reliability.status, "observed");
  assert.equal(report.reliability.quarantine_owner_age_status, "unknown; some immutable quarantine records are missing");
});

test("COORD-1067 classifies an authenticated full T2 execution as a fallback, never as selected efficacy", (t) => {
  const policy = authenticPolicyInput(t, { plan: { stage: "pr", base_stage: "pr", decision: "full", execution: "policy",
    selection: { tier: "T2", fallback_reasons: ["impact selection unavailable"] }, checks: [] } });
  const report = maturity.buildSelectionMaturity({ policyReports: [policy] });
  assert.equal(report.stages[0].evidence_status, "verified");
  assert.equal(report.stages[0].risk_tier, "T2");
  assert.equal(report.stages[0].selection_classification, "full-fallback-or-unknown");
});

test("COORD-1085: a maturity report cannot substitute a different policy document for the manifest-bound bytes", (t) => {
  const policy = authenticPolicyInput(t);
  const altered = { ...policy.report, result: "provisional" };
  const report = maturity.buildSelectionMaturity({ policyReports: [{ report: altered, manifest: policy.manifest,
    policyReportPath: policy.policyReportPath }] });
  assert.equal(report.stages[0].run_result, "provisional");
  assert.equal(report.stages[0].evidence_status, "unverified");
  assert.equal(report.stages[0].selection_classification, "unknown");
  assert.ok(report.stages[0].evidence_reasons.some((reason) => reason.includes("maturity input differs")));
  assert.equal(report.stages[0].first_attempt_failures, null);
});

test("COORD-1067 counts misses only when full and selected runs bind the same commit, tree and base", () => {
  const fullSource = { ...SOURCE };
  const matched = maturity.buildSelectionMaturity({ comparisons: [{
    fullReport: { run_manifest: { inputs: { source: fullSource } }, run_id: "full" },
    selectedReport: { suite_evidence: { source: { ...fullSource } }, run_id: "selected" },
    comparison: { failures: [{ kind: "detection-miss" }, { kind: "environmental" }] },
  }] });
  assert.deepEqual([matched.comparison_summary.matched_selected_full, matched.comparison_summary.confirmed_misses,
    matched.comparison_summary.infrastructure_failures], [1, 1, 1]);

  const mismatched = maturity.buildSelectionMaturity({ comparisons: [{
    fullReport: { source: fullSource },
    selectedReport: { source: { ...fullSource, base: "d".repeat(40) } },
    comparison: { failures: [{ kind: "detection-miss" }] },
  }] });
  assert.deepEqual([mismatched.comparison_summary.matched_selected_full, mismatched.comparison_summary.confirmed_misses], [0, null]);
});

test("COORD-1067 binds exact promotion credit to the authentic clean candidate head", (t) => {
  const policy = authenticPolicyInput(t, { plan: (source) => ({ stage: "promotion", base_stage: "promotion", decision: "full",
    head: source.commit, selection: { tier: "T2" }, checks: [] }) });
  const report = maturity.buildSelectionMaturity({ policyReports: [policy] });
  assert.equal(report.stages[0].exact_candidate_promotion, true);
  assert.equal(report.stages[0].selection_classification, "full-fallback-or-unknown");

  const unbound = maturity.buildSelectionMaturity({ policyReports: [policy.report] });
  assert.equal(unbound.stages[0].exact_candidate_promotion, false);
  const stale = { ...policy, report: { ...policy.report, plan: { ...policy.report.plan, head: "f".repeat(40) } } };
  const staleReport = maturity.buildSelectionMaturity({ policyReports: [stale] });
  assert.equal(staleReport.stages[0].exact_candidate_promotion, false);
});

test("COORD-1067 preserves manifest identities and unknown fields in incomplete historical reports", () => {
  const comparison = { fullReport: { suite_evidence: { source: SOURCE }, manifest: { input_digest: "full" } },
    selectedReport: { run_manifest: { inputs: { source: SOURCE } }, manifest: { input_digest: "selected" } } };
  const manifest = { inputs: { source: SOURCE }, input_digest: "historical", result: "fail" };
  const report = maturity.buildSelectionMaturity({ policyReports: [null, { report: { manifest, plan: { decision: "full",
    checks: [{ id: "retained-guard", mandatory: true }] } } }, { report: {}, manifest }, { suite_evidence: { reports: [{ run_id: "runner" }] } }],
    comparisons: [comparison] });
  const [absent, embedded, wrapped, runner] = report.stages;
  assert.deepEqual([absent.stage, absent.decision, absent.run_result, absent.artifact_identity], [null, null, "unknown", []]);
  assert.deepEqual([embedded.source, embedded.artifact_identity, embedded.artifact_result, embedded.risk_tier], [SOURCE, "historical", "fail", "T2"]);
  assert.deepEqual(embedded.mandatory_guards, ["retained-guard"]);
  assert.deepEqual([wrapped.source, wrapped.artifact_identity], [SOURCE, "historical"]);
  assert.deepEqual(runner.artifact_identity, ["runner"]);
  assert.deepEqual([report.comparison_summary.comparisons[0].full_run, report.comparison_summary.comparisons[0].selected_run], ["full", "selected"]);
  assert.equal(report.comparison_summary.comparable_full_runs, 1);
  assert.deepEqual(maturity.buildSelectionMaturity({ policyReports: {}, observationSeries: { suites: {} } }).stages, []);
});

test("COORD-1067 preserves unknown quarantine ownership for incomplete series and partial joins", () => {
  const series = { schema: "concord.quality-observation.series/v1", suites: [{},
    { suite: "unit", runs: [{ attempt: 1 }], tests: [{}, { quarantine: { quarantine_ids: [] } },
      { id: "retry case", quarantine: { quarantine_ids: [QUARANTINE.quarantine_id] } }] }] };
  assert.equal(maturity.reliabilityFromSeries(series).quarantine_records, null);
  assert.deepEqual(maturity.quarantineDetails(series, null), []);
  series.quarantine_count = 2;
  const result = maturity.buildSelectionMaturity({ observationSeries: series, quarantineRecords: [QUARANTINE], now: "2026-03-01" });
  assert.equal(result.reliability.quarantines[0].state, "expired");
  assert.equal(result.reliability.first_attempt_failures, 0);
  assert.match(result.reliability.quarantine_owner_age_status, /missing/);
});

test("COORD-1067 reports first failures separately from manifest-bound successful and failed retries", (t) => {
  for (const retryResult of ["pass", "fail"]) {
    const policy = authenticPolicyInput(t, { result: "fail", retryResult });
    const [stage] = maturity.buildSelectionMaturity({ policyReports: [policy] }).stages;
    assert.equal(stage.evidence_status, "verified", stage.evidence_reasons.join(", "));
    assert.deepEqual([stage.first_attempt_failures, stage.retries, stage.retry_passes], [1, 1, retryResult === "pass" ? 1 : 0]);
  }
});
