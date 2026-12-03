"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const runManifest = require("./run-manifest.js");
const { gitFixture } = require("./test-git-fixture.js");
const { buildSuiteEvidence, importNativeReport, verifyBehavioralClaim, verifySuiteEvidenceIntegrity, validateSuiteEvidence } = require("./suite-evidence.js");

function native(t, { result = "pass", outcome = "pass", identity = "saves and reloads", files = ["coord/a.test.js"], outcomes = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coord1064-native-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  gitFixture(root, ["init", "-q"]);
  fs.writeFileSync(path.join(root, "source.js"), "module.exports = true;\n");
  gitFixture(root, ["add", "source.js"]); gitFixture(root, ["commit", "-qm", "source"]);
  const collected = runManifest.collectInputs({ root, env: {} });
  const manifestPath = path.join(root, "runner.manifest.json");
  const reportPath = path.join(root, "runner-report.json");
  const report = { schema_version: 1, tool: "coord/scripts/test-runner.js", ticket: "COORD-480", result, suite_result: result,
    layout: "engine", workspace_root: root, content_root: path.join(root, "coord"), execution_order: ["core"], environment: { isolation_guard: { enabled: true } },
    run_manifest: { path: manifestPath, schema_version: 1, input_digest: runManifest.digestOf(collected.inputs) },
    inventory: [{ name: "core", files }],
    results: [{ module: "core", files, exit_code: result === "pass" ? 0 : 1,
      test_outcomes: outcomes || [{ identity, outcome }], skipped_tests: outcome === "skip" ? [identity] : [] }] };
  fs.writeFileSync(reportPath, JSON.stringify(report));
  const manifest = runManifest.finalizeManifest(runManifest.buildManifest({ tool: "coord/scripts/test-runner.js", inputs: collected.inputs,
    host: collected.host, lanes: [{ name: "core", exit_code: result === "pass" ? 0 : 1, signal: null, duration_ms: 2 }] }), [reportPath]);
  runManifest.writeManifest(manifestPath, manifest);
  return { report, manifest, report_path: reportPath, manifest_path: manifestPath, source: manifest.inputs.source, inputs: collected.inputs, host: collected.host, root };
}

function policyManifest(evidence, run, exitCode = 0) {
  const policyReportPath = path.join(run.root, "test-policy-report.json");
  fs.writeFileSync(policyReportPath, JSON.stringify({ kind: "coord-test-policy-report", schema_version: 1,
    result: exitCode === 0 ? "pass" : "fail", suite_evidence: evidence }));
  const retryArtifacts = (Array.isArray(evidence.retry_reports) ? evidence.retry_reports : []).flatMap((item) => [item?.runner_artifacts?.report, item?.runner_artifacts?.manifest])
    .filter((name) => typeof name === "string").map((name) => path.join(run.root, name));
  const manifest = runManifest.finalizeManifest(runManifest.buildManifest({ tool: "gov test-policy run", inputs: run.inputs, host: run.host,
    plan: { shards: [], selection: null }, lanes: [{ name: "engine-suites", exit_code: exitCode, signal: null, duration_ms: 3 }] }),
  [policyReportPath, run.report_path, run.manifest_path, ...retryArtifacts]);
  return { manifest, policyReportPath };
}

test("COORD-1064: impact omissions differ from missing mandatory suites and bind native assertion outcomes", (t) => {
  const run = native(t);
  const evidence = buildSuiteEvidence({ expectedSuites: ["coord/a.test.js", "coord/b.test.js"], selectedSuites: ["coord/a.test.js"],
    mandatorySuites: ["coord/a.test.js"], omissions: [{ suite: "coord/b.test.js", reason: "unaffected by changed paths" }],
    reports: [{ run_id: "engine-suites", ...run }], stage: "pr", riskTier: "T1", policyDecision: "selected", source: run.source });
  assert.deepEqual(evidence.executed, ["coord/a.test.js"]);
  assert.deepEqual(evidence.omissions, [{ suite: "coord/b.test.js", reason: "unaffected by changed paths" }]);
  assert.deepEqual(evidence.missing_mandatory, []);
  const { manifest, policyReportPath } = policyManifest(evidence, run);
  assert.deepEqual(runManifest.validateManifest(manifest), []);
  const claim = { required_assertions: [{ ref: "core#saves and reloads", kind: "behavioral", behavior: "saved state is restored on reload",
    boundary: "covers serialization and restoration for the representative persisted record" }] };
  assert.deepEqual(verifyBehavioralClaim({ evidence, claim, currentSource: run.source, manifest, policyReportPath }), { verified: true, reasons: [] });
  assert.equal(verifyBehavioralClaim({ evidence, claim, currentSource: { ...run.source, commit: "stale" }, manifest, policyReportPath }).verified, false);
  assert.equal(verifyBehavioralClaim({ evidence, claim: { required_assertions: ["core#saves and reloads"] }, currentSource: run.source, manifest, policyReportPath }).verified, false,
    "an unqualified test title cannot stand in for a behavioral assertion declaration");
  assert.equal(verifyBehavioralClaim({ evidence, claim: { required_assertions: [{ ...claim.required_assertions[0], kind: "syntax" }] }, currentSource: run.source, manifest, policyReportPath }).verified, false,
    "syntax-only evidence cannot verify a behavioral guarantee");
  const relocated = path.join(run.root, "relocated-evidence");
  fs.mkdirSync(relocated);
  for (const item of manifest.artifacts) fs.copyFileSync(item.path, path.join(relocated, path.basename(item.path)));
  assert.equal(verifyBehavioralClaim({ evidence, claim, currentSource: run.source, manifest,
    policyReportPath: path.join(relocated, path.basename(policyReportPath)) }).verified, true,
  "report-relative native receipts remain valid after the evidence archive is relocated");
});

test("COORD-1064: imported report must equal the digest-bound artifact and short assertion identities are retained", (t) => {
  const run = native(t, { identity: "x" });
  const files = ["coord/a.test.js", "coord/b.test.js"];
  const multi = native(t, { files, identity: "shared-case" });
  const evidence = buildSuiteEvidence({ reports: [multi], selectedSuites: files, mandatorySuites: files,
    expectedSuites: files, stage: "pr", riskTier: "T2", policyDecision: "full", source: multi.source });
  assert.deepEqual(evidence.reports[0].assertion_groups[0].suite_files, files);
  assert.ok(evidence.suites.every(suite => suite.assertions.length === 0), "a module outcome cannot name its source file");
  assert.equal(JSON.stringify(evidence).split("core#shared-case").length - 1, 1);
  const claim = { required_assertions: [{ ref: "core#shared-case", kind: "behavioral", behavior: "tested", boundary: "module" }] };
  function verify(candidate) {
    return verifyBehavioralClaim({ evidence: candidate, claim, currentSource: multi.source, ...policyManifest(candidate, multi) }).verified;
  }
  assert.equal(verify(evidence), true);
  const forged = structuredClone(evidence);
  forged.suites[0].assertions.push({ ref: "fabricated#not-in-runner-report", outcome: "pass" });
  assert.equal(verify(forged), false, "repaired policy evidence cannot override the bound native runner outcomes");
  const movedGroup = structuredClone(evidence);
  movedGroup.reports[0].assertion_groups[0].module = "other-module";
  assert.equal(verify(movedGroup), false, "a valid outcome cannot be reassigned to another module");
  const { manifest: originalManifest, policyReportPath: originalPolicyReport } = policyManifest(evidence, multi);
  assert.equal(verifyBehavioralClaim({ evidence: forged, claim: { required_assertions: [{ ref: "fabricated#not-in-runner-report", kind: "behavioral", behavior: "fabricated", boundary: "none" }] },
    currentSource: multi.source, manifest: originalManifest, policyReportPath: originalPolicyReport }).verified, false,
  "a caller-supplied evidence object also fails against the original policy report bytes");
  const partial = buildSuiteEvidence({ reports: [multi], expectedSuites: files.slice(0, 1), selectedSuites: files.slice(0, 1),
    mandatorySuites: files.slice(0, 1), stage: "pr", riskTier: "T1", policyDecision: "selected", source: multi.source });
  assert.equal(verify(partial), false, "one file cannot take credit for an unattributed outcome in a larger module");
  const legacyEvidence = { ...evidence, schema_version: 1 };
  assert.equal(verify(legacyEvidence), false, "legacy records credit only their inline assertions");
  assert.equal(verify({ ...legacyEvidence, suites: [{ ...legacyEvidence.suites[0], assertions: [{ ref: "core#shared-case", outcome: "pass" }] }] }), false,
    "schema v1 cannot add an assertion absent from its per-suite report record");
  const legacySingle = buildSuiteEvidence({ reports: [run], expectedSuites: ["coord/a.test.js"], selectedSuites: ["coord/a.test.js"],
    stage: "pr", riskTier: "T1", policyDecision: "selected", source: run.source });
  legacySingle.schema_version = 1;
  const legacyClaim = { required_assertions: [{ ref: "core#x", kind: "behavioral", behavior: "legacy behavior", boundary: "single file" }] };
  assert.equal(verifyBehavioralClaim({ evidence: legacySingle, claim: legacyClaim, currentSource: run.source,
    ...policyManifest(legacySingle, run) }).verified, true, "legitimate v1 direct assertion evidence remains readable");
  const reconstructedV1 = structuredClone(legacySingle);
  const invented = { ref: "fabricated#legacy-claim", outcome: "pass", suite_files: ["coord/a.test.js"], boundary: "invented" };
  reconstructedV1.suites[0].assertions.push(invented);
  reconstructedV1.reports[0].suites[0].assertions.push(invented);
  const forgedV1Claim = { required_assertions: [{ ref: invented.ref, kind: "behavioral", behavior: "invented behavior", boundary: "invented" }] };
  assert.equal(verifyBehavioralClaim({ evidence: reconstructedV1, claim: forgedV1Claim, currentSource: run.source,
    ...policyManifest(reconstructedV1, run) }).verified, false,
  "rebuilding a downgraded v1 policy report cannot invent outcomes absent from bound runner bytes");
  const legacyWithoutRunner = structuredClone(legacySingle);
  delete legacyWithoutRunner.reports[0].runner_artifacts;
  assert.equal(verifyBehavioralClaim({ evidence: legacyWithoutRunner, claim: legacyClaim, currentSource: run.source,
    ...policyManifest(legacyWithoutRunner, run) }).verified, false,
  "legacy evidence without an obtainable runner receipt is readable but unverified");
  const conflicting = structuredClone(evidence);
  conflicting.reports[0].assertion_groups[0].assertions.unshift({ ref: "core#shared-case", outcome: "fail" });
  assert.equal(verify(conflicting), false);
  const malformed = structuredClone(evidence);
  malformed.reports[0].assertion_groups = [null];
  assert.equal(verify(malformed), false);
  const changedReport = structuredClone(run.report);
  changedReport.results[0].test_outcomes[0].outcome = "fail";
  const altered = importNativeReport(changedReport, { runId: "altered", manifest: run.manifest, reportPath: run.report_path });
  assert.equal(altered.valid, false, "caller-supplied outcomes cannot differ from the digest-bound report");
  const imported = importNativeReport(run.report, { manifest: run.manifest, reportPath: run.report_path });
  assert.equal(imported.valid, true);
  assert.equal(imported.suites[0].assertions[0].ref, "core#x", "valid short test identities are not filtered by suite path length");
  delete run.report.results[0].skipped_tests;
  delete run.report.results[0].test_outcomes;
  fs.writeFileSync(run.report_path, JSON.stringify(run.report));
  const legacyManifest = runManifest.finalizeManifest(runManifest.buildManifest({ tool: "coord/scripts/test-runner.js", inputs: run.inputs,
    host: run.host, lanes: [{ name: "core", exit_code: 0, signal: null, duration_ms: 1 }] }), [run.report_path]);
  runManifest.writeManifest(run.manifest_path, legacyManifest);
  const legacy = importNativeReport(run.report, { manifest: legacyManifest, reportPath: run.report_path });
  assert.equal(legacy.valid, true);
  assert.deepEqual(legacy.suites[0].assertions, []);
  assert.deepEqual(legacy.suites[0].skipped_assertions, []);
  fs.writeFileSync(run.report_path, "{");
  const options = { manifest: legacyManifest, reportPath: run.report_path };
  assert.equal(importNativeReport(run.report, options).valid, false);
  fs.unlinkSync(run.report_path);
  assert.equal(importNativeReport(run.report, options).valid, false);
  run.report.results[0].test_outcomes = [{ identity: "x", outcome: "pass" }];
  const noIdentity = structuredClone(run.report);
  delete noIdentity.results[0].test_outcomes[0].identity;
  fs.writeFileSync(run.report_path, JSON.stringify(noIdentity));
  const reboundManifest = runManifest.finalizeManifest(runManifest.buildManifest({ tool: "coord/scripts/test-runner.js", inputs: run.inputs,
    host: run.host, lanes: [{ name: "core", exit_code: 0, signal: null, duration_ms: 2 }] }), [run.report_path]);
  const noIdentityImport = importNativeReport(noIdentity, { manifest: reboundManifest, reportPath: run.report_path });
  assert.equal(noIdentityImport.valid, false, "malformed native cases cannot verify behavioral claims");
  assert.deepEqual(noIdentityImport.suites, [], "missing identities never become module#undefined references");
});

test("COORD-1064: malformed suite and assertion shapes refuse claims without throwing", (t) => {
  const run = native(t);
  const valid = buildSuiteEvidence({ expectedSuites: ["coord/a.test.js"], selectedSuites: ["coord/a.test.js"],
    reports: [{ ...run, run_id: "engine-suites" }], stage: "pr", riskTier: "T1", policyDecision: "selected", source: run.source });
  const claim = { required_assertions: [{ ref: "core#saves and reloads", kind: "behavioral", behavior: "observed", boundary: "defined" }] };
  assert.equal(verifyBehavioralClaim({ evidence: null }).verified, false);
  const incomplete = buildSuiteEvidence({ expectedSuites: null, omissions: null, retries: [{}] });
  assert.deepEqual([incomplete.expected, incomplete.retried], [[], []]);
  assert.deepEqual([incomplete.stage, incomplete.risk_tier, incomplete.policy_decision], [null, null, null]);
  const absentRetry = buildSuiteEvidence({ expectedSuites: ["coord/a.test.js"], retries: [{}] });
  assert.equal(absentRetry.suites[0].retries, 0);
  const stale = { commit: "stale", tree: "stale" };
  for (const [changed, diagnostic] of [
    [{ ...valid, reports: [{ ...valid.reports[0], source: stale }] }, "native report source is stale or unbound"],
    [{ ...valid, retry_reports: [{ ...valid.reports[0], source: stale }] }, "retry report source is stale or unbound"],
    [{ ...valid, source: stale }, "run manifest source differs from suite evidence"],
  ]) {
    const result = verifyBehavioralClaim({ evidence: changed, currentSource: run.source, claim, ...policyManifest(changed, run) });
    assert.ok(result.reasons.includes(diagnostic), result.reasons.join(", "));
  }
  const unbound = verifyBehavioralClaim({ evidence: valid, claim, currentSource: run.source });
  assert.ok(unbound.reasons.includes("validated passing run manifest does not bind this suite evidence"));
  for (const digestField of ["report_sha256", "manifest_sha256"]) {
    const missingDigest = structuredClone(valid);
    delete missingDigest.reports[0].runner_artifacts[digestField];
    const result = verifyBehavioralClaim({ evidence: missingDigest, claim, currentSource: run.source,
      ...policyManifest(missingDigest, run) });
    assert.equal(result.verified, false);
    assert.ok(result.reasons.includes("native runner report and manifest receipts are required"), digestField);
  }
  const malformedPolicy = policyManifest(valid, run);
  const malformedManifest = { ...malformedPolicy.manifest, artifacts: [null] };
  assert.doesNotThrow(() => verifyBehavioralClaim({ evidence: valid, claim, currentSource: run.source,
    manifest: malformedManifest, policyReportPath: malformedPolicy.policyReportPath }));
  assert.equal(verifyBehavioralClaim({ evidence: valid, claim, currentSource: run.source,
    manifest: malformedManifest, policyReportPath: malformedPolicy.policyReportPath }).verified, false);
  for (const malformed of [
    { ...valid, source: {} },
    { ...valid, stage: null },
    { ...valid, suites: [{ ...valid.suites[0], assertions: [null] }] },
    { ...valid, suites: [{ ...valid.suites[0], assertions: null }] },
    { ...valid, suites: [null] },
    { ...valid, suites: "not-an-array" },
    { ...valid, reports: [{ ...valid.reports[0], runner_artifacts: null }] },
    { ...valid, reports: [null] },
    { ...valid, retry_reports: {} },
  ]) {
    const bound = policyManifest(malformed, run);
    assert.doesNotThrow(() => verifyBehavioralClaim({ evidence: malformed, claim, currentSource: run.source, ...bound }));
    assert.equal(verifyBehavioralClaim({ evidence: malformed, claim, currentSource: run.source, ...bound }).verified, false);
  }
  for (const malformed of [
    { ...valid, reports: [{ ...valid.reports[0], suites: null }] },
    { ...valid, reports: [{ ...valid.reports[0], suites: [] }] },
    { ...valid, reports: [{ ...valid.reports[0], suites: [{ id: "coord/a.test.js" }] }] },
    { ...valid, retry_reports: [{ ...valid.reports[0], suites: null }] },
    { ...valid, retry_reports: [{ ...valid.reports[0], suites: [{ id: "coord/a.test.js", assertions: null }] }] },
    { ...valid, suites: [{ ...valid.suites[0], executed: false }] },
  ]) {
    assert.doesNotThrow(() => verifyBehavioralClaim({ evidence: malformed, claim, currentSource: run.source,
      ...policyManifest(malformed, run) }));
    assert.equal(verifyBehavioralClaim({ evidence: malformed, claim, currentSource: run.source,
      ...policyManifest(malformed, run) }).verified, false);
  }
  const missingNativeSuites = { ...valid, reports: [{ ...valid.reports[0], suites: null }],
    suites: [{ ...valid.suites[0], executed: false, result: "missing", assertions: [] }] };
  assert.equal(verifyBehavioralClaim({ evidence: missingNativeSuites, claim, currentSource: run.source,
    ...policyManifest(missingNativeSuites, run) }).verified, false);
  const unrelatedNativeSuite = { ...valid, reports: [{ ...valid.reports[0], suites: [{ id: "unrelated", result: "pass", assertions: [] }] }],
    suites: [{ ...valid.suites[0], executed: false, result: "missing", assertions: [] }] };
  assert.equal(verifyBehavioralClaim({ evidence: unrelatedNativeSuite, claim, currentSource: run.source,
    ...policyManifest(unrelatedNativeSuite, run) }).verified, false);
  for (const malformedClaim of [{ required_assertions: {} }, { required_assertions: [null] }]) {
    assert.doesNotThrow(() => verifyBehavioralClaim({ evidence: valid, claim: malformedClaim, currentSource: run.source,
      ...policyManifest(valid, run) }));
    assert.equal(verifyBehavioralClaim({ evidence: valid, claim: malformedClaim, currentSource: run.source,
      ...policyManifest(valid, run) }).verified, false);
  }
});

test("COORD-1085: schema-v1 imported suite records are validated without rejecting readable legacy evidence", (t) => {
  const run = native(t);
  const evidence = buildSuiteEvidence({ expectedSuites: ["coord/a.test.js"], selectedSuites: ["coord/a.test.js"],
    reports: [run], stage: "pr", riskTier: "T1", policyDecision: "selected", source: run.source });
  const claim = { required_assertions: [{ ref: "core#saves and reloads", kind: "behavioral", behavior: "observed", boundary: "legacy single suite" }] };
  const legacy = { ...evidence, schema_version: 1 };
  const bound = policyManifest(legacy, run);
  assert.deepEqual(validateSuiteEvidence(legacy), [], "valid v1 direct assertions remain readable");
  assert.equal(verifyBehavioralClaim({ evidence: legacy, claim, currentSource: run.source, ...bound }).verified, true,
    "a valid legacy direct assertion with bound raw artifacts remains verifiable");
  const missingSource = verifyBehavioralClaim({ evidence: legacy, claim, ...bound });
  assert.ok(missingSource.reasons.includes("evidence source is stale or unbound"));

  const failedRun = native(t, { result: "fail", outcome: "fail" });
  const failedEvidence = buildSuiteEvidence({ expectedSuites: ["coord/a.test.js"], selectedSuites: ["coord/a.test.js"],
    reports: [failedRun], stage: "pr", riskTier: "T1", policyDecision: "selected", source: failedRun.source });
  const failedBound = policyManifest(failedEvidence, failedRun, 1);
  const failedPolicyReport = JSON.parse(fs.readFileSync(failedBound.policyReportPath, "utf8"));
  assert.equal(verifySuiteEvidenceIntegrity({ evidence: failedEvidence, manifest: failedBound.manifest,
    policyReportPath: failedBound.policyReportPath, currentSource: failedRun.source, requirePassing: false }).verified, true,
  "maturity integrity checks may validate a bound failed run without upgrading it to a passing claim");
  const mismatchedExpected = verifySuiteEvidenceIntegrity({ evidence: failedEvidence, manifest: failedBound.manifest,
    policyReportPath: failedBound.policyReportPath, currentSource: failedRun.source, requirePassing: false,
    expectedPolicyReport: { ...failedPolicyReport, result: "pass" } });
  assert.ok(mismatchedExpected.reasons.includes("maturity input differs from the policy-manifest-bound report"));

  const emptyRun = native(t);
  emptyRun.report.results[0].test_outcomes = [];
  fs.writeFileSync(emptyRun.report_path, JSON.stringify(emptyRun.report));
  emptyRun.manifest = runManifest.finalizeManifest(runManifest.buildManifest({ tool: "coord/scripts/test-runner.js",
    inputs: emptyRun.inputs, host: emptyRun.host, lanes: [{ name: "core", exit_code: 0, signal: null, duration_ms: 2 }] }), [emptyRun.report_path]);
  runManifest.writeManifest(emptyRun.manifest_path, emptyRun.manifest);
  const emptyLegacy = buildSuiteEvidence({ expectedSuites: ["coord/a.test.js"], selectedSuites: ["coord/a.test.js"],
    reports: [emptyRun], stage: "pr", riskTier: "T1", policyDecision: "selected", source: emptyRun.source });
  emptyLegacy.schema_version = 1;
  const emptyBound = policyManifest(emptyLegacy, emptyRun);
  assert.equal(verifySuiteEvidenceIntegrity({ evidence: emptyLegacy, manifest: emptyBound.manifest,
    policyReportPath: emptyBound.policyReportPath, currentSource: emptyRun.source }).verified, true,
  "schema-v1 empty suite assertions remain readable when bound to the original runner artifacts");

  const skippedRun = native(t, { outcome: "skip" });
  const skippedLegacy = buildSuiteEvidence({ expectedSuites: ["coord/a.test.js"], selectedSuites: ["coord/a.test.js"],
    reports: [skippedRun], stage: "pr", riskTier: "T1", policyDecision: "selected", source: skippedRun.source });
  skippedLegacy.schema_version = 1;
  const skippedBound = policyManifest(skippedLegacy, skippedRun);
  assert.equal(verifySuiteEvidenceIntegrity({ evidence: skippedLegacy, manifest: skippedBound.manifest,
    policyReportPath: skippedBound.policyReportPath, currentSource: skippedRun.source }).verified, true,
  "schema-v1 skipped assertions preserve their per-suite outcomes");

  const malformedSuiteRecords = [
    null,
    "not-an-array",
    {},
    [],
    [null],
    [[]],
    [{ result: "pass", assertions: [] }],
    [{ id: 1, result: "pass", assertions: [] }],
    [{ id: "  ", result: "pass", assertions: [] }],
    [{ id: "coord/a.test.js", result: "unknown", assertions: [] }],
    [{ id: "coord/a.test.js", result: "pass", assertions: {} }],
    [{ id: "coord/a.test.js", result: "pass", assertions: [null] }],
  ];
  for (const schema_version of [1, 2]) {
    for (const reportCollection of ["reports", "retry_reports"]) {
      for (const suites of malformedSuiteRecords) {
        const original = legacy[reportCollection][0] || legacy.reports[0];
        const malformed = { ...legacy, schema_version,
          [reportCollection]: [{ ...original, valid: true, suites }] };
        const policy = policyManifest(malformed, run);
        const errors = validateSuiteEvidence(malformed);
        assert.ok(errors.includes(`${reportCollection} suite records are malformed`),
          `${schema_version} ${reportCollection} rejects ${JSON.stringify(suites)}`);
        assert.doesNotThrow(() => verifyBehavioralClaim({ evidence: malformed, claim, currentSource: run.source, ...policy }));
        assert.equal(verifyBehavioralClaim({ evidence: malformed, claim, currentSource: run.source, ...policy }).verified, false);
      }
    }
  }
});

test("COORD-1085: altered and malformed bound runner artifacts fail closed", (t) => {
  const run = native(t);
  const evidence = buildSuiteEvidence({ expectedSuites: ["coord/a.test.js"], selectedSuites: ["coord/a.test.js"],
    reports: [run], stage: "pr", riskTier: "T1", policyDecision: "selected", source: run.source });
  const claim = { required_assertions: [{ ref: "core#saves and reloads", kind: "behavioral", behavior: "observed", boundary: "fixture" }] };
  const reportBytes = fs.readFileSync(run.report_path);
  const manifestBytes = fs.readFileSync(run.manifest_path);
  const hash = (bytes) => runManifest.sha256(bytes);
  function rejectBound(mutate, afterBuild = () => {}) {
    fs.writeFileSync(run.report_path, reportBytes);
    fs.writeFileSync(run.manifest_path, manifestBytes);
    const candidate = structuredClone(evidence);
    mutate(candidate);
    const bound = policyManifest(candidate, run);
    afterBuild(candidate);
    assert.equal(verifyBehavioralClaim({ evidence: candidate, claim, currentSource: run.source, ...bound }).verified, false);
  }
  rejectBound(() => {}, () => fs.writeFileSync(run.report_path, "tampered"));
  rejectBound(() => {}, () => fs.unlinkSync(run.report_path));
  rejectBound((candidate) => {
    fs.writeFileSync(run.report_path, "{");
    candidate.reports[0].runner_artifacts.report_sha256 = hash(fs.readFileSync(run.report_path));
  });
  rejectBound((candidate) => {
    fs.writeFileSync(run.manifest_path, "{}");
    candidate.reports[0].runner_artifacts.manifest_sha256 = hash(fs.readFileSync(run.manifest_path));
  });
  rejectBound((candidate) => {
    const malformed = JSON.parse(manifestBytes.toString("utf8"));
    malformed.artifacts[0].path = ".";
    fs.writeFileSync(run.manifest_path, JSON.stringify(malformed));
    candidate.reports[0].runner_artifacts.manifest_sha256 = hash(fs.readFileSync(run.manifest_path));
  });
  rejectBound((candidate) => {
    const duplicate = JSON.parse(manifestBytes.toString("utf8"));
    duplicate.artifacts.push({ ...duplicate.artifacts[0], path: `another/${path.basename(duplicate.artifacts[0].path)}` });
    fs.writeFileSync(run.manifest_path, JSON.stringify(duplicate));
    candidate.reports[0].runner_artifacts.manifest_sha256 = hash(fs.readFileSync(run.manifest_path));
  });
});

test("COORD-1064: schema v2 stays compact for a 459-suite, 6,474-outcome native report", (t) => {
  const files = Array.from({ length: 459 }, (_, index) => `coord/suite-${index}.test.js`);
  const outcomes = Array.from({ length: 6474 }, (_, index) => ({ identity: `case-${index}`, outcome: "pass" }));
  const run = native(t, { files, outcomes });
  const evidence = buildSuiteEvidence({ expectedSuites: files, selectedSuites: files, mandatorySuites: files,
    reports: [run], stage: "promotion", riskTier: "T2", policyDecision: "full", source: run.source });
  assert.equal(evidence.reports[0].assertion_groups.length, 1);
  assert.equal(evidence.reports[0].assertion_groups[0].assertions.length, outcomes.length);
  assert.ok(evidence.suites.every((suite) => suite.assertions.length === 0));
  assert.equal(JSON.stringify(evidence).split("core#case-0").length - 1, 1, "module outcomes are stored once");
  const { manifest, policyReportPath } = policyManifest(evidence, run);
  const claim = { required_assertions: [{ ref: "core#case-6473", kind: "behavioral", behavior: "last case passed", boundary: "module group" }] };
  assert.equal(verifyBehavioralClaim({ evidence, claim, currentSource: run.source, manifest, policyReportPath }).verified, true);
});

test("COORD-1064: retry outcomes are also rederived from the bound native report", (t) => {
  const run = native(t);
  const retryPath = path.join(run.root, "runner-retry-report.json");
  const retryManifestPath = path.join(run.root, "runner-retry.manifest.json");
  const retryReport = structuredClone(run.report);
  retryReport.run_manifest.path = retryManifestPath;
  retryReport.results[0].test_outcomes = [{ identity: "retry assertion", outcome: "pass" }];
  fs.writeFileSync(retryPath, JSON.stringify(retryReport));
  const retryManifest = runManifest.finalizeManifest(runManifest.buildManifest({ tool: "coord/scripts/test-runner.js", inputs: run.inputs,
    host: run.host, lanes: [{ name: "core", exit_code: 0, signal: null, duration_ms: 2 }] }), [retryPath]);
  runManifest.writeManifest(retryManifestPath, retryManifest);
  const evidence = buildSuiteEvidence({ expectedSuites: ["coord/a.test.js"], selectedSuites: ["coord/a.test.js"],
    reports: [run], retries: [{ report: retryReport, report_path: retryPath, manifest: retryManifest, run_id: "retry-run" }],
    stage: "pr", riskTier: "T1", policyDecision: "selected", source: run.source });
  const claim = { required_assertions: [{ ref: "core#saves and reloads", kind: "behavioral", behavior: "primary result passed", boundary: "original run" }] };
  assert.equal(verifyBehavioralClaim({ evidence, claim, currentSource: run.source, ...policyManifest(evidence, run) }).verified, true);
  const alteredRetry = structuredClone(evidence);
  alteredRetry.retry_reports[0].suites[0].assertions[0].outcome = "fail";
  assert.equal(verifyBehavioralClaim({ evidence: alteredRetry, claim, currentSource: run.source,
    ...policyManifest(alteredRetry, run) }).verified, false);
});

test("COORD-1064: missing mandatory suites and skipped/synthesized/malformed reports cannot verify behavior", (t) => {
  const skipped = native(t, { outcome: "skip" });
  const retry = native(t);
  const evidence = buildSuiteEvidence({ expectedSuites: ["coord/a.test.js", "coord/b.test.js"], selectedSuites: ["coord/a.test.js"],
    mandatorySuites: ["coord/a.test.js", "coord/b.test.js"], reports: [{ ...skipped, run_id: "first" }, { report: { result: "pass" } }],
    retries: [{ ...retry, run_id: "retry" }], stage: "promotion", riskTier: "T2", policyDecision: "full", source: skipped.source });
  assert.deepEqual(evidence.missing_mandatory, ["coord/b.test.js"]);
  assert.deepEqual(evidence.retried, ["coord/a.test.js"]);
  assert.equal(verifyBehavioralClaim({ evidence, claim: { required_assertions: [{ ref: "core#saves and reloads", kind: "behavioral", behavior: "observed", boundary: "defined" }] }, currentSource: skipped.source,
    ...policyManifest(evidence, skipped) }).verified, false,
    "a retry pass cannot repair skipped primary evidence");
  assert.equal(evidence.native_reports_valid, false, "one malformed or synthesized report invalidates the report set");
});

test("COORD-1064: failing native suite outcomes remain failures even when a retry passes", (t) => {
  const failed = native(t, { result: "fail", outcome: "fail" });
  const retry = native(t);
  const evidence = buildSuiteEvidence({ expectedSuites: ["coord/a.test.js"], selectedSuites: ["coord/a.test.js"],
    reports: [{ ...failed, run_id: "first" }], retries: [{ ...retry, run_id: "retry" }], stage: "pr", riskTier: "T1", policyDecision: "selected", source: failed.source });
  assert.equal(evidence.suites[0].result, "fail");
  assert.equal(verifyBehavioralClaim({ evidence, claim: { required_assertions: [{ ref: "core#saves and reloads", kind: "behavioral", behavior: "observed", boundary: "defined" }] }, currentSource: failed.source,
    ...policyManifest(evidence, failed, 1) }).verified, false);
});
