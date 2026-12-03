"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { gitFixture } = require("./test-git-fixture.js");
const runner = require("./test-runner.js");
const coverageCapture = require("./coverage-baseline-capture.js");
const captureBaseline = coverageCapture.captureCoverageBaselineFromPolicy;
const manifests = require("./run-manifest.js");

const digest = (file) => `sha256:${crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`;

function makeCaptureFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coord1091-capture-world-"));
  const evidenceDir = fs.mkdtempSync(path.join(os.tmpdir(), "coord1091-capture-evidence-"));
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(evidenceDir, { recursive: true, force: true }); });
  for (const [file, body] of Object.entries({
    "coord/GOVERNANCE.md": "# policy\n", "coord/project.config.js": "module.exports = {};\n",
    "coord/engine/governance-guards.json": "{}\n", "coord/engine-pin.json": "{}\n",
    "release/suite-inventory.json": "{}\n", "src/entry.js": "module.exports = 1;\n",
  })) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), body);
  }
  gitFixture(root, ["init", "-q", "-b", "main"]);
  gitFixture(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "add", "-A"]);
  gitFixture(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "-m", "base"]);
  const head = gitFixture(root, ["rev-parse", "HEAD"]);
  const tree = gitFixture(root, ["rev-parse", "HEAD^{tree}"]);
  const runnerPath = path.join(evidenceDir, "runner-report.json");
  const runnerManifestPath = path.join(evidenceDir, "runner.manifest.json");
  const policyPath = path.join(evidenceDir, "test-policy-report.json");
  const policyManifestPath = path.join(evidenceDir, "test-policy.manifest.json");
  const lcovPath = path.join(evidenceDir, "merged.info");
  fs.writeFileSync(lcovPath, "TN:\nSF:scripts/entry.js\nDA:1,1\nend_of_record\n");
  const nodeVersion = process.version;
  const runnerReport = {
    tool: "coord/scripts/test-runner.js", node_version: nodeVersion, result: "pass", suite_result: "pass", commit: head,
    engine_coverage: {
      measurement: { identity_format: "raw-v8-source-range-v1", exclusions: [], production_file_count: 1,
        totals: { lines: { found: 1 }, branches: { found: 1 }, functions: { found: 1 } },
        findings: [{ file: "scripts/entry.js", kind: "line", value: "lines:1" }] },
      ratchet: { result: "pass" }, error: null,
      merged_lcov: { path: lcovPath, sha256: digest(lcovPath) },
    },
    gate_artifact_validation: { complete: true },
    run_manifest: { path: runnerManifestPath, schema_version: 1, input_digest: "pending" },
  };
  const collected = manifests.collectInputs({ root });
  const runnerManifest = manifests.buildManifest({ tool: "coord/scripts/test-runner.js", inputs: collected.inputs,
    host: collected.host, lanes: [{ name: "engine-suites", exit_code: 0, signal: null, duration_ms: 10 }] });
  runnerReport.run_manifest.input_digest = runnerManifest.input_digest;
  fs.writeFileSync(runnerPath, `${JSON.stringify(runnerReport)}\n`);
  manifests.writeManifest(runnerManifestPath, manifests.finalizeManifest(runnerManifest, [runnerPath, lcovPath]));
  const policyReport = { kind: "coord-test-policy-report", schema_version: 1, result: "pass",
    plan: { stage: "promotion" }, results: [{ id: "full-suite", kind: "runner", result: "pass", ratchet: "pass", report: runnerPath }] };
  fs.writeFileSync(policyPath, `${JSON.stringify(policyReport)}\n`);
  const policyManifest = manifests.buildManifest({ tool: "gov test-policy run", inputs: collected.inputs,
    host: collected.host, lanes: [{ name: "full-suite", exit_code: 0, signal: null, duration_ms: 10 }] });
  manifests.writeManifest(policyManifestPath, manifests.finalizeManifest(policyManifest, [policyPath]));
  const baselinePath = runner.coverageBaselinePathForNode(path.join(root, "coord"), nodeVersion);
  const refreshRunner = (mutate) => {
    const report = JSON.parse(fs.readFileSync(runnerPath, "utf8"));
    mutate(report);
    fs.writeFileSync(runnerPath, `${JSON.stringify(report)}\n`);
    const manifest = JSON.parse(fs.readFileSync(runnerManifestPath, "utf8"));
    manifests.writeManifest(runnerManifestPath, manifests.finalizeManifest(manifest, [runnerPath, lcovPath]));
  };
  const refreshRunnerManifest = (mutate) => {
    const manifest = JSON.parse(fs.readFileSync(runnerManifestPath, "utf8"));
    mutate(manifest);
    manifests.writeManifest(runnerManifestPath, manifests.finalizeManifest(manifest,
      manifest.artifacts.map((artifact) => path.resolve(workspaceArtifactRoot, artifact.path))));
  };
  const workspaceArtifactRoot = root;
  const refreshPolicy = (mutate) => {
    const report = JSON.parse(fs.readFileSync(policyPath, "utf8"));
    mutate(report);
    fs.writeFileSync(policyPath, `${JSON.stringify(report)}\n`);
    const manifest = JSON.parse(fs.readFileSync(policyManifestPath, "utf8"));
    manifests.writeManifest(policyManifestPath, manifests.finalizeManifest(manifest, [policyPath]));
  };
  const capture = (options = {}) => captureBaseline({ policyReportPath: policyPath, workspaceRoot: root, baselinePath,
    nodeVersion, lcovPath, assertBaselineProvenance: () => {}, ...options });
  return { root, runnerPath, runnerManifestPath, policyPath, policyManifestPath, lcovPath, baselinePath,
    nodeVersion, refreshRunner, refreshRunnerManifest, refreshPolicy, capture };
}

test("COORD-1091 manual baseline capture reuses and binds the passing promotion measurement", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coord1091-baseline-capture-"));
  const evidenceDir = fs.mkdtempSync(path.join(os.tmpdir(), "coord1091-baseline-evidence-"));
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(evidenceDir, { recursive: true, force: true }); });
  const contentRoot = path.join(root, "coord");
  const files = {
    "coord/GOVERNANCE.md": "# policy\n",
    "coord/project.config.js": "module.exports = {};\n",
    "coord/engine/governance-guards.json": "{}\n",
    "coord/engine-pin.json": "{}\n",
    "release/suite-inventory.json": "{}\n",
    "src/entry.js": "module.exports = 1;\n",
  };
  for (const [file, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), body);
  }
  gitFixture(root, ["init", "-q", "-b", "main"]);
  gitFixture(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "add", "-A"]);
  gitFixture(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "-m", "base"]);
  const head = gitFixture(root, ["rev-parse", "HEAD"]);
  const tree = gitFixture(root, ["rev-parse", "HEAD^{tree}"]);
  const nodeVersion = process.version;
  const major = Number(nodeVersion.split(".")[0].slice(1));
  const runnerPath = path.join(evidenceDir, "runner-report.json");
  const runnerManifestPath = path.join(evidenceDir, "runner.manifest.json");
  const policyPath = path.join(evidenceDir, "test-policy-report.json");
  const policyManifestPath = path.join(evidenceDir, "test-policy.manifest.json");
  const lcovPath = path.join(evidenceDir, "merged.info");
  const lcovText = "TN:\nSF:scripts/entry.js\nDA:1,1\nend_of_record\n";
  fs.writeFileSync(lcovPath, lcovText);
  const producerBinding = coverageCapture.bindMergedLcovArtifact(lcovText, lcovPath);
  assert.deepEqual(producerBinding.artifactPaths, [lcovPath]);
  assert.deepEqual(producerBinding.receipt, { path: lcovPath, sha256: digest(lcovPath) });
  assert.throws(() => coverageCapture.bindMergedLcovArtifact("TN:different\n", lcovPath), /differs from the exact report/);
  const runnerReport = {
    tool: "coord/scripts/test-runner.js", node_version: nodeVersion, result: "pass", suite_result: "pass", commit: head,
    engine_coverage: {
      measurement: { identity_format: "raw-v8-source-range-v1", exclusions: [], production_file_count: 1,
        totals: { lines: { found: 1 }, branches: { found: 1 }, functions: { found: 1 } },
        findings: [{ file: "scripts/entry.js", kind: "line", value: "lines:1" }] },
      ratchet: { result: "pass" }, error: null,
      merged_lcov: { path: lcovPath, sha256: digest(lcovPath) },
    },
    gate_artifact_validation: { complete: true },
    run_manifest: { path: runnerManifestPath, schema_version: 1, input_digest: "pending" },
  };
  const collected = manifests.collectInputs({ root });
  const runnerManifest = manifests.buildManifest({ tool: "coord/scripts/test-runner.js", inputs: collected.inputs,
    host: collected.host, lanes: [{ name: "engine-suites", exit_code: 0, signal: null, duration_ms: 10 }] });
  runnerReport.run_manifest.input_digest = runnerManifest.input_digest;
  fs.writeFileSync(runnerPath, `${JSON.stringify(runnerReport)}\n`);
  manifests.writeManifest(runnerManifestPath, manifests.finalizeManifest(runnerManifest, [runnerPath, lcovPath]));
  const policyReport = { kind: "coord-test-policy-report", schema_version: 1, result: "pass",
    plan: { stage: "promotion" }, results: [{ id: "full-suite", kind: "runner", result: "pass", ratchet: "pass", report: runnerPath }] };
  fs.writeFileSync(policyPath, `${JSON.stringify(policyReport)}\n`);
  const policyManifest = manifests.buildManifest({ tool: "gov test-policy run", inputs: collected.inputs,
    host: collected.host, lanes: [{ name: "full-suite", exit_code: 0, signal: null, duration_ms: 10 }] });
  manifests.writeManifest(policyManifestPath, manifests.finalizeManifest(policyManifest, [policyPath]));
  const baselinePath = captureBaseline({ policyReportPath: policyPath, workspaceRoot: root,
    baselinePath: runner.coverageBaselinePathForNode(contentRoot, nodeVersion), nodeVersion, lcovPath,
    assertBaselineProvenance: runner.assertCoverageBaselineProvenance });
  const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  assert.equal(path.basename(baselinePath), `engine-coverage-baseline-node${major}.json`);
  assert.equal(baseline.source_commit, head);
  assert.equal(baseline.findings[0].file, "scripts/entry.js");
  assert.equal(baseline.qualification_provenance.policy_report_sha256, digest(policyPath));
  assert.equal(baseline.qualification_provenance.runner_report_sha256, digest(runnerPath));
  assert.equal(baseline.qualification_provenance.merged_lcov_sha256, digest(lcovPath));

  fs.appendFileSync(lcovPath, "TN:tampered\n");
  assert.throws(() => captureBaseline({ policyReportPath: policyPath, workspaceRoot: root,
    baselinePath: runner.coverageBaselinePathForNode(contentRoot, nodeVersion), nodeVersion, lcovPath,
    assertBaselineProvenance: runner.assertCoverageBaselineProvenance }), /does not match the exact artifact bound/,
  "a changed LCOV file is refused even when supplied at the expected export path");
  fs.writeFileSync(lcovPath, "TN:\nSF:scripts/entry.js\nDA:1,1\nend_of_record\n");

  policyReport.result = "fail";
  fs.writeFileSync(policyPath, `${JSON.stringify(policyReport)}\n`);
  assert.throws(() => captureBaseline({ policyReportPath: policyPath, workspaceRoot: root,
    baselinePath: runner.coverageBaselinePathForNode(contentRoot, nodeVersion), nodeVersion, lcovPath,
    assertBaselineProvenance: runner.assertCoverageBaselineProvenance }), /passing promotion policy report/,
  "a failed or edited policy result cannot be used to capture a baseline");

  assert.deepEqual(coverageCapture.bindMergedLcovArtifact("report", null), { receipt: null, artifactPaths: [] });

  const refusalCases = [
    ["policy must be an unsharded promotion", (world) => world.refreshPolicy((policy) => { policy.qualification = "provisional"; }), /unsharded passing promotion/],
    ["full-suite runner and ratchet must pass", (world) => world.refreshPolicy((policy) => { delete policy.results; }), /passing full-suite runner/],
    ["runner report must sit beside policy receipt", (world) => {
      const other = path.join(world.root, "other-runner.json");
      fs.writeFileSync(other, fs.readFileSync(world.runnerPath));
      world.refreshPolicy((policy) => { policy.results[0].report = other; });
    }, /must be adjacent/],
    ["runner measurement must be a complete matching qualification", (world) => world.refreshRunner((report) => { report.engine_coverage.ratchet.result = "fail"; }), /not a complete passing coverage qualification/],
    ["runner report must include native source-range measurement", (world) => world.refreshRunner((report) => { report.engine_coverage.measurement = null; }), /no supported native source-range/],
    ["runner manifest must sit beside policy receipt", (world) => world.refreshRunner((report) => {
      const other = path.join(world.root, "other-runner.manifest.json");
      fs.copyFileSync(world.runnerManifestPath, other);
      report.run_manifest.path = other;
    }), /must be adjacent/],
    ["runner manifest must bind clean exact source", (world) => world.refreshRunnerManifest((manifest) => { manifest.inputs.source.dirty = true; }), /runner manifest does not bind/],
    ["policy manifest must bind exact policy receipt", (world) => {
      const manifest = JSON.parse(fs.readFileSync(world.policyManifestPath, "utf8"));
      manifest.inputs.source.dirty = true;
      manifests.writeManifest(world.policyManifestPath, manifests.finalizeManifest(manifest, [world.policyPath]));
    }, /policy manifest does not bind/],
    ["merged LCOV path is required", () => {}, /path.*string/i, { lcovPath: null }],
    ["merged LCOV must be non-empty", (world) => fs.writeFileSync(world.lcovPath, ""), /artifact is empty/],
    ["merged LCOV receipt must match exact bytes and path", (world) => world.refreshRunner((report) => { report.engine_coverage.merged_lcov.sha256 = "sha256:" + "0".repeat(64); }), /does not match the exact artifact bound/],
    ["runner manifest must bind merged LCOV", (world) => world.refreshRunnerManifest((manifest) => {
      manifest.artifacts = manifest.artifacts.filter((artifact) => !artifact.path.endsWith("merged.info"));
    }), /does not bind the merged LCOV/],
    ["runner report from the other supported Node lane cannot seed this lane", (world) => world.refreshRunner((report) => {
      report.node_version = process.version.startsWith("v22.") ? "v24.22.1" : "v22.8.0";
    }), /not a complete passing coverage qualification for this checkout and Node lane/],
    ["only supported Node majors can seed a baseline", (world) => world.refreshRunner((report) => { report.node_version = "v20.19.0"; }), /requires Node 22\.x or 24\.x/, { nodeVersion: "v20.19.0" }],
    ["current source identity must resolve", (world) => {}, /cannot resolve current source identity/, { workspaceRoot: path.join(os.tmpdir(), "missing-coord-workspace") }],
  ];
  for (const [name, prepare, expected, options = {}] of refusalCases) {
    const world = makeCaptureFixture(t);
    prepare(world);
    assert.throws(() => world.capture(options), expected, name);
  }

  const callbackRefusal = makeCaptureFixture(t);
  assert.throws(() => captureBaseline({ policyReportPath: callbackRefusal.policyPath,
    workspaceRoot: callbackRefusal.root, baselinePath: callbackRefusal.baselinePath,
    nodeVersion: callbackRefusal.nodeVersion, lcovPath: callbackRefusal.lcovPath,
    assertBaselineProvenance: () => { throw new Error("baseline provenance refused"); } }), /baseline provenance refused/);
  assert.equal(fs.existsSync(callbackRefusal.baselinePath), false, "a provenance refusal writes no baseline");

  const usage = require("node:child_process").spawnSync(process.execPath, [require.resolve("./coverage-baseline-capture.js")], { encoding: "utf8" });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /usage:.*--policy-report/);
  const mainFixture = makeCaptureFixture(t);
  assert.equal(coverageCapture.main([]), 2);
  assert.equal(coverageCapture.main(["--policy-report", "--help"]), 2);
  assert.equal(coverageCapture.main(["--policy-report", path.join(mainFixture.root, "missing-policy.json")]), 2);
  const originalRunner = {
    WORKSPACE_ROOT: runner.WORKSPACE_ROOT,
    CONTENT_ROOT: runner.CONTENT_ROOT,
    coverageBaselinePathForNode: runner.coverageBaselinePathForNode,
    assertCoverageBaselineProvenance: runner.assertCoverageBaselineProvenance,
  };
  const oldLcovEnv = process.env.COORD_COVERAGE_MERGED_LCOV;
  try {
    runner.WORKSPACE_ROOT = mainFixture.root;
    runner.CONTENT_ROOT = path.join(mainFixture.root, "coord");
    runner.coverageBaselinePathForNode = () => mainFixture.baselinePath;
    runner.assertCoverageBaselineProvenance = () => {};
    process.env.COORD_COVERAGE_MERGED_LCOV = mainFixture.lcovPath;
    assert.equal(coverageCapture.main(["--policy-report", mainFixture.policyPath]), 0);
    assert.equal(fs.existsSync(mainFixture.baselinePath), true);
  } finally {
    Object.assign(runner, originalRunner);
    if (oldLcovEnv === undefined) delete process.env.COORD_COVERAGE_MERGED_LCOV;
    else process.env.COORD_COVERAGE_MERGED_LCOV = oldLcovEnv;
  }
});
