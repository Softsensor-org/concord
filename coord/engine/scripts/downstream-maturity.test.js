"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const runManifest = require("./run-manifest.js");
const { gitFixture } = require("./test-git-fixture.js");
const suiteEvidence = require("./suite-evidence.js");
const fixture = require("./__fixtures__/downstream-maturity.js");
const maturity = require("./downstream-maturity.js");

const source = { commit: "a".repeat(40), tree: "b".repeat(40), base: "c".repeat(40) };
const simulatedSelection = { policyReports: [{ plan: { stage: "pr", base_stage: "pr", decision: "selected", execution: "policy",
  selection: { tier: "T1", selected_files: ["src/presence.js"] }, checks: [{ id: "always-required-suites", suites: ["unit"] }] },
  result: "pass", results: [{ id: "unit", result: "pass" }], suite_evidence: { source, reports: [{ valid: true, source }] } }],
  comparisons: [{ fullReport: { source }, selectedReport: { source }, comparison: { state: "shadow", failures: [], skipped_work: { suites: 1 } } }] };

function authenticPolicy(t, { nullSuite = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coord1070-observed-root-"));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "coord1070-observed-out-"));
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(out, { recursive: true, force: true }); });
  gitFixture(root, ["init", "-q"]);
  fs.writeFileSync(path.join(root, "source.js"), "module.exports = true;\n");
  gitFixture(root, ["add", "source.js"]); gitFixture(root, ["commit", "-qm", "observed run fixture"]);
  const { inputs, host } = runManifest.collectInputs({ root, env: {} });
  const runnerReportPath = path.join(out, "runner-report.json");
  const runnerManifestPath = path.join(out, "runner.manifest.json");
  const runner = { schema_version: 1, tool: "coord/scripts/test-runner.js", ticket: "COORD-480", result: "pass", suite_result: "pass",
    layout: "engine", workspace_root: root, content_root: root, execution_order: ["unit"], environment: { isolation_guard: { enabled: true } },
    run_manifest: { path: runnerManifestPath, schema_version: 1, input_digest: runManifest.digestOf(inputs) }, inventory: [{ name: "unit", files: ["unit.test.js"] }],
    results: [{ module: "unit", files: ["unit.test.js"], exit_code: 0, test_outcomes: [{ identity: "observed behavior", outcome: "pass" }] }] };
  fs.writeFileSync(runnerReportPath, `${JSON.stringify(runner, null, 2)}\n`);
  const runnerManifest = runManifest.finalizeManifest(runManifest.buildManifest({ tool: "coord/scripts/test-runner.js", inputs, host,
    plan: { shards: [{ lane: "unit", files: ["unit.test.js"] }], selection: null }, lanes: [{ name: "unit", exit_code: 0, signal: null, duration_ms: 1 }] }), [runnerReportPath]);
  runManifest.writeManifest(runnerManifestPath, runnerManifest);
  const evidence = suiteEvidence.buildSuiteEvidence({ expectedSuites: ["unit.test.js"], selectedSuites: ["unit.test.js"], mandatorySuites: ["unit.test.js"],
    reports: [{ run_id: "observed", report: runner, report_path: runnerReportPath, manifest: runnerManifest }],
    stage: "pr", riskTier: "T1", policyDecision: "selected", source: inputs.source });
  if (nullSuite) evidence.suites.unshift(null);
  const policyReport = { kind: "coord-test-policy-report", schema_version: 1, plan: { stage: "pr", base_stage: "pr", decision: "selected",
    execution: "policy", selection: { tier: "T1", selected_files: ["unit.test.js"] }, checks: [] }, result: "pass",
    results: [{ id: "unit", result: "pass" }], suite_evidence: evidence };
  const policyReportPath = path.join(out, "policy-report.json");
  const policyManifestPath = path.join(out, "policy.manifest.json");
  fs.writeFileSync(policyReportPath, `${JSON.stringify(policyReport, null, 2)}\n`);
  const manifest = runManifest.finalizeManifest(runManifest.buildManifest({ tool: "gov test-policy run", inputs, host,
    plan: { shards: [], selection: null }, lanes: [{ name: "unit", exit_code: 0, signal: null, duration_ms: 1 }] }), [policyReportPath, runnerReportPath, runnerManifestPath]);
  runManifest.writeManifest(policyManifestPath, manifest);
  return { report: policyReport, manifest, policyReportPath, policyManifestPath, root, inputs };
}

function gapEvidenceRecord(id, gapId, repository, run, source = run.inputs.source) {
  const manifestBytes = fs.readFileSync(run.policyManifestPath);
  const reportBytes = fs.readFileSync(run.policyReportPath);
  return { id, gap_id: gapId, repository, commit: source.commit, tree: source.tree,
    manifest_path: run.policyManifestPath, manifest_sha256: runManifest.sha256(manifestBytes),
    policy_report_path: run.policyReportPath, policy_report_sha256: runManifest.sha256(reportBytes) };
}

function observedGap(id, repository, run) {
  return { id, repository, commit: run.inputs.source.commit, tree: run.inputs.source.tree,
    required_suites: ["unit.test.js"],
    required_assertions: [{ ref: "unit#observed behavior", behavior: "the observed native assertion passes",
      boundary: "the assertion result is attributed to the unit suite" }] };
}

test("COORD-1070 shared source profiles use synthetic aliases and preserve the two workflow shapes", () => {
  assert.equal(fixture.repositories.length, 22);
  assert.equal(fixture.repositories.find((row) => row.code === "A").name, "presence-service");
  assert.equal(fixture.repositories.find((row) => row.code === "Z").name, "mobile-driver");
  assert.deepEqual(fixture.observations.map((row) => row.repository), ["A", "Z"]);
  assert.match(fixture.observations[0].facts.test, /node --test/);
  assert.deepEqual(fixture.observations[0].facts.pull_request_jobs, ["unit", "integration"]);
  assert.match(fixture.observations[0].facts.integration_infra, /cache.*message broker/);
  assert.match(fixture.observations[1].facts.staging, /Android.*beta distribution/);
  assert.match(fixture.observations[1].facts.production, /exact package.*production app store/);
  assert.deepEqual(fixture.observations.map((row) => row.head), ["1".repeat(40), "2".repeat(40)]);
});

test("COORD-1070 keeps local source observations separate from reproducible fixture outcomes and unknown fleet rows", () => {
  const report = maturity.buildDownstreamMaturity({
    repositories: fixture.repositories,
    observations: fixture.observations,
    serviceSelection: [{ repository: "A", evidence_class: "simulated-fixture", evidence: simulatedSelection }],
    mobileJourneys: [{ repository: "Z", workflow: "final-edit-through-upload", evidence_class: "simulated-fixture", events: fixture.simulatedMobileEvents }],
  });
  assert.deepEqual([report.fleet.repository_denominator, report.fleet.source_assessed, report.fleet.unknown], [22, 2, 20]);
  assert.equal(report.evidence.downstream_observations.length, 2);
  assert.equal(report.evidence.fixture_results.length, 2);
  assert.equal(report.workflows.denominator, 2);
  assert.equal(report.workflows.verified_from_observed_runs, 0);
  assert.deepEqual(report.evidence.fixture_results.map((row) => row.evidence_class), ["simulated-fixture", "simulated-fixture"]);
  assert.equal(report.evidence.fixture_results[0].report.stages[0].selection_classification, "unknown");
  assert.equal(report.evidence.fixture_results[0].report.stages[0].evidence_status, "malformed-unverified");
  assert.equal(report.evidence.fixture_results[1].result.same_artifact, true);
  assert.deepEqual([report.same_artifact_releases.verified, report.same_artifact_releases.unknown], [0, null]);
  assert.equal(report.enforcement_changed, false);
  assert.ok(report.unknowns.some((item) => item.includes("20 of 22")));
});

test("COORD-1070 mobile journey requires the ordered full path and the exact final artifact digest", () => {
  const changed = fixture.simulatedMobileEvents.map((event) => ({ ...event }));
  changed[4].artifact_sha256 = "d".repeat(64);
  assert.equal(maturity.mobileJourney(changed).status, "unknown");
  for (const step of [1, 2, 3]) {
    const swapped = fixture.simulatedMobileEvents.map((event) => ({ ...event }));
    swapped[step].artifact_sha256 = "b".repeat(64);
    assert.equal(maturity.mobileJourney(swapped).same_artifact, false);
    assert.equal(maturity.mobileJourney(swapped).status, "unknown");
  }
  const reordered = fixture.simulatedMobileEvents.map((event) => ({ ...event }));
  [reordered[2], reordered[3]] = [reordered[3], reordered[2]];
  assert.equal(maturity.mobileJourney(reordered).status, "unknown");
  assert.equal(maturity.mobileJourney(fixture.simulatedMobileEvents).status, "simulated-pass");
});

test("COORD-1070 unrelated green runs preserve known gaps; only repo-scoped qualifying evidence closes them", (t) => {
  const run = authenticPolicy(t);
  const rows = maturity.assessGaps([observedGap("A-suite-selection", "A", run),
    { ...observedGap("Z-upload", "Z", run), id: "Z-upload" }], [
    { repository: "A", result: "pass", evidence_id: "green-unrelated" },
    { repository: "A", gap_id: "A-suite-selection", qualifying: true, evidence_id: "selection-proof" },
    { repository: "Z", gap_id: "Z-upload", qualifying: true, evidence_id: "selection-proof" },
  ], [gapEvidenceRecord("selection-proof", "A-suite-selection", "A", run)], { A: run.root });
  assert.deepEqual(rows.map((row) => row.state), ["closed-by-qualifying-evidence", "open"]);
  assert.deepEqual(rows.map((row) => row.evidence_status), ["verified", "mismatch"]);
  assert.equal(rows[1].closing_evidence_id, null);
  assert.equal(rows[1].unrelated_green_events, 1);
});

test("COORD-1070 gap closure verifies native bytes, expected source and assertion; forged status cannot close", (t) => {
  const run = authenticPolicy(t);
  const gaps = [observedGap("A-verified", "A", run), observedGap("A-unknown", "A", run),
    observedGap("Z-cross-repo", "Z", run), observedGap("Z-forged", "Z", run)];
  const events = [
    { gap_id: "A-verified", repository: "A", qualifying: true, evidence_id: "forged-first" },
    { gap_id: "A-verified", repository: "foreign", qualifying: true, evidence_id: "receipt-A" },
    { gap_id: "A-verified", repository: "A", qualifying: true, evidence_id: "receipt-A" },
    { gap_id: "A-unknown", repository: "A", qualifying: true, evidence_id: "missing-receipt" },
    { gap_id: "Z-cross-repo", repository: "Z", qualifying: true, evidence_id: "receipt-A" },
    { gap_id: "Z-forged", repository: "Z", qualifying: true, evidence_id: "forged-proof" },
  ];
  const records = [
    gapEvidenceRecord("receipt-A", "A-verified", "A", run),
    { id: "forged-first", gap_id: "A-verified", repository: "A", commit: gaps[0].commit, tree: gaps[0].tree, status: "verified" },
    { id: "forged-proof", gap_id: "Z-forged", repository: "Z", commit: gaps[3].commit, tree: gaps[3].tree, status: "verified" },
  ];
  const rows = maturity.assessGaps(gaps, events, records, { A: run.root, Z: run.root });
  assert.deepEqual(rows.map((row) => [row.state, row.evidence_status]), [
    ["closed-by-qualifying-evidence", "verified"],
    ["open", "unknown"],
    ["open", "mismatch"],
    ["open", "unverified"],
  ]);
  assert.deepEqual(rows.map((row) => row.closing_evidence_id), ["receipt-A", null, null, null]);
});

test("COORD-1070 malformed native suite rows remain unverified without throwing", (t) => {
  const run = authenticPolicy(t, { nullSuite: true });
  const gap = observedGap("A-malformed-suite", "A", run);
  const rows = maturity.assessGaps([gap], [
    { gap_id: gap.id, repository: "A", qualifying: true, evidence_id: "malformed-native" },
  ], [gapEvidenceRecord("malformed-native", gap.id, "A", run)], { A: run.root });
  assert.deepEqual([rows[0].state, rows[0].evidence_status], ["open", "unverified"]);
});

test("COORD-1070 malformed gap expectations and unavailable git source cannot close gaps", (t) => {
  const run = authenticPolicy(t);
  const baseline = observedGap("A-valid", "A", run);
  const cases = [
    { ...baseline, id: "A-bad-commit", commit: "not-a-commit" },
    { ...baseline, id: "A-missing-source", commit: null, tree: null },
    { ...baseline, id: "A-no-suites", required_suites: [] },
    { ...baseline, id: "A-no-assertions", required_assertions: [] },
    { ...baseline, id: "A-no-git-tree", commit: "f".repeat(40) },
  ];
  const records = cases.map((gap) => gapEvidenceRecord(`proof-${gap.id}`, gap.id, "A", run,
    { commit: gap.commit || "", tree: gap.tree || "" }));
  const rows = maturity.assessGaps(cases, cases.map((gap) => ({ gap_id: gap.id, repository: "A",
    qualifying: true, evidence_id: `proof-${gap.id}` })), records, { A: run.root });
  assert.deepEqual(rows.map((row) => [row.state, row.evidence_status]), [
    ["open", "unknown"], ["open", "unknown"], ["open", "unknown"], ["open", "unknown"], ["open", "mismatch"],
  ]);

  const noRoot = maturity.assessGaps([baseline], [{ gap_id: baseline.id, repository: "A", qualifying: true, evidence_id: "rootless" }],
    [gapEvidenceRecord("rootless", baseline.id, "A", run)], {});
  assert.deepEqual([noRoot[0].state, noRoot[0].evidence_status], ["open", "unknown"]);

  const wrongTree = { ...baseline, id: "A-wrong-tree", tree: "e".repeat(40) };
  const treeMismatch = maturity.assessGaps([wrongTree], [{ gap_id: wrongTree.id, repository: "A", qualifying: true, evidence_id: "wrong-tree" }],
    [gapEvidenceRecord("wrong-tree", wrongTree.id, "A", run, { commit: wrongTree.commit, tree: wrongTree.tree })], { A: run.root });
  assert.deepEqual([treeMismatch[0].state, treeMismatch[0].evidence_status], ["open", "mismatch"]);
});

test("COORD-1070 native artifact hashes and parsed policy source remain bound", (t) => {
  const run = authenticPolicy(t);
  const gap = observedGap("A-artifact-binding", "A", run);
  const event = [{ gap_id: gap.id, repository: "A", qualifying: true, evidence_id: "proof" }];
  const baselineRecord = () => gapEvidenceRecord("proof", gap.id, "A", run);
  const assess = (record) => maturity.assessGaps([gap], event, [record], { A: run.root })[0];

  const wrongDigest = baselineRecord();
  wrongDigest.manifest_sha256 = "sha256:" + "0".repeat(64);
  assert.equal(assess(wrongDigest).evidence_status, "unverified");
  assert.equal(assess({ ...baselineRecord(), manifest_path: run.root }).evidence_status, "unverified", "directories are not artifact files");
  assert.equal(assess({ ...baselineRecord(), policy_report_path: path.join(run.root, "missing-report.json") }).evidence_status,
    "unverified", "missing artifact paths remain unverified");
  const duplicateIds = maturity.assessGaps([gap], event,
    [null, {}, { ...baselineRecord(), id: "duplicate" }, { ...baselineRecord(), id: "duplicate" }], { A: run.root });
  assert.deepEqual([duplicateIds[0].state, duplicateIds[0].evidence_status], ["open", "unknown"]);
  const noIdEvent = maturity.assessGaps([gap], [{ ...event[0], evidence_id: 7 }], [baselineRecord()], { A: run.root });
  assert.deepEqual([noIdEvent[0].state, noIdEvent[0].evidence_status], ["open", "unknown"]);

  fs.writeFileSync(run.policyReportPath, "{ malformed json\n");
  assert.equal(assess(baselineRecord()).evidence_status, "unverified", "matching digest does not make malformed JSON valid");

  // Rebuild a clean run for schema and expected-source validation cases.
  const clean = authenticPolicy(t);
  const cleanGap = observedGap("A-policy-shape", "A", clean);
  const cleanEvent = [{ gap_id: cleanGap.id, repository: "A", qualifying: true, evidence_id: "shape" }];
  const verifyChanged = (mutateManifest, mutateReport) => {
    const manifest = structuredClone(clean.manifest);
    const report = structuredClone(clean.report);
    mutateManifest?.(manifest);
    mutateReport?.(report);
    fs.writeFileSync(clean.policyReportPath, `${JSON.stringify(report, null, 2)}\n`);
    runManifest.writeManifest(clean.policyManifestPath, manifest);
    const record = gapEvidenceRecord("shape", cleanGap.id, "A", clean);
    return maturity.assessGaps([cleanGap], cleanEvent, [record], { A: clean.root })[0].evidence_status;
  };
  assert.equal(verifyChanged((manifest) => { manifest.tool = "untrusted tool"; }), "unverified");
  assert.equal(verifyChanged(null, (report) => { report.kind = "untrusted report"; }), "unverified");
  assert.equal(verifyChanged((manifest) => { manifest.inputs.source.dirty = true; }), "unverified");
  assert.equal(verifyChanged(null, (report) => { report.schema_version = 99; }), "unverified");
  assert.equal(verifyChanged(null, (report) => { report.suite_evidence.suites = []; }), "unverified");
  assert.equal(verifyChanged(null, (report) => { report.suite_evidence.suites[0].result = "fail"; }), "unverified");
  assert.equal(verifyChanged(null, (report) => { report.suite_evidence.suites[0].assertions[0].ref = "unknown#assertion"; }), "unverified");
});

test("COORD-1070 deduplicates reminders by repository, trigger identity, and workflow-change identity", () => {
  const result = maturity.deduplicateReminders([
    { repository: "A", kind: "time", window: "2026-11" },
    { repository: "A", kind: "time", window: "2026-11" },
    { repository: "Z", kind: "time", window: "2026-11" },
    { repository: "Z", kind: "merged-pr", pr_number: 81 },
    { repository: "Z", kind: "merged-pr", pr_number: 81 },
    { repository: "Z", kind: "workflow-change", workflow: "deploy.yml", change_id: "abc" },
    { repository: "Z", kind: "workflow-change", workflow: "deploy.yml", change_id: "abc" },
    { repository: "Z", kind: "workflow-change", workflow: "deploy.yml", change_id: "def" },
    { kind: "time" },
  ]);
  assert.deepEqual([result.unique.length, result.duplicate_count, result.unknown_count], [5, 3, 1]);
  assert.equal(new Set(result.unique.map((row) => row.dedupe_key)).size, 5);
});

test("COORD-1070 leaves release denominator basis explicit when receipt evidence is absent", () => {
  const report = maturity.buildDownstreamMaturity({ repositories: fixture.repositories });
  assert.deepEqual([report.same_artifact_releases.configured_evidence_rows, report.same_artifact_releases.denominator,
    report.same_artifact_releases.verified, report.same_artifact_releases.unknown], [0, null, 0, null]);
  const unnamed = maturity.buildDownstreamMaturity({ releaseStrength: [{ same_build_credit: "verified" }] });
  assert.deepEqual(unnamed.same_artifact_releases.rows, [{ release_unit: null, same_build_credit: "unknown" }]);
  const measured = maturity.buildDownstreamMaturity({ releaseStrength: [{ release_unit: "community", same_build_credit: "not-verified" }] });
  assert.equal(measured.same_artifact_releases.assessed_non_unknown, 1);
  assert.equal(measured.same_artifact_releases.verified, 0);
  assert.deepEqual(measured.unknowns, []);
  assert.match(report.same_artifact_releases.denominator_basis, /unknown/);
  assert.ok(report.unknowns.some((item) => item.includes("same-artifact release")));
});

test("COORD-1070 leaves malformed journey, reminder, selection and release rows explicitly unknown", () => {
  assert.equal(maturity.mobileJourney([]).status, "unknown");
  assert.equal(maturity.reminderKey({ repository: "A", kind: "unknown" }), null);
  assert.equal(maturity.reminderKey({ repository: "A", kind: "workflow-change", workflow: "deploy.yml" }), null);

  const report = maturity.buildDownstreamMaturity({
    repositories: [{ code: "A", name: "A" }],
    observations: [{ repository: "A", evidence_class: "observed-run" }],
    serviceSelection: [{ repository: "A" }],
    mobileJourneys: [{ repository: "A", workflow: "upload", events: [] }],
    gaps: [{ id: "A-gap" }],
    reassessmentEvents: [{ gap_id: "A-gap", qualifying: true, evidence_id: "scoped-proof" }],
    reminders: [{ repository: "A", kind: "unsupported" }],
    releaseStrength: [{ release_unit: "community", same_build_credit: "verified" }, { release_unit: "enterprise" }],
  });

  assert.deepEqual([report.fleet.source_assessed, report.fleet.unknown], [0, 1], "observed runs do not imply source assessment");
  assert.equal(report.evidence.downstream_observations.length, 1);
  assert.equal(report.evidence.fixture_results[0].report.stages.length, 0);
  assert.equal(report.evidence.fixture_results[0].evidence_class, "unknown");
  assert.equal(report.evidence.fixture_results[1].result.status, "unknown");
  assert.deepEqual([report.gaps[0].state, report.gaps[0].evidence_status], ["open", "unknown"],
    "a claimed identifier without a resolved evidence record cannot close a gap");
  assert.deepEqual([report.reminders.unknown_count, report.reminders.duplicate_count], [1, 0]);
  assert.deepEqual([report.same_artifact_releases.denominator, report.same_artifact_releases.verified,
    report.same_artifact_releases.assessed_non_unknown, report.same_artifact_releases.unknown], [2, 1, 1, 1]);
  assert.ok(report.unknowns.some((item) => item.includes("same-artifact release evidence is incomplete")));
});

test("COORD-1070 rejects malformed mobile artifact digests even when final and uploaded labels match", () => {
  const events = fixture.simulatedMobileEvents.map((event) => ({ ...event, artifact_sha256: "not-a-sha256" }));
  assert.deepEqual([maturity.mobileJourney(events).status, maturity.mobileJourney(events).same_artifact], ["unknown", false]);
});

test("COORD-1070 credits observed service adoption only from receipt-verified native evidence", (t) => {
  const evidence = authenticPolicy(t);
  const verified = maturity.buildDownstreamMaturity({ serviceSelection: [{ repository: "A", evidence_class: "observed-run",
    evidence: { policyReports: [evidence] } }] });
  assert.deepEqual([verified.workflows.verified_from_observed_runs, verified.workflows.rows[0].status], [1, "verified"]);
  assert.equal(verified.evidence.fixture_results.length, 0);
  assert.equal(verified.evidence.downstream_observations[0].report.stages[0].evidence_status, "verified");
  const invented = maturity.buildDownstreamMaturity({ serviceSelection: [{ repository: "A", evidence_class: "observed-run",
    evidence: simulatedSelection }] });
  assert.deepEqual([invented.workflows.verified_from_observed_runs, invented.workflows.rows[0].status], [0, "unverified"]);
});
