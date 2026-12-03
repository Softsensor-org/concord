"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

function bindMergedLcovArtifact(report, target = process.env.COORD_COVERAGE_MERGED_LCOV) {
  if (!target) return { receipt: null, artifactPaths: [] };
  const absolute = path.resolve(target);
  const bytes = fs.readFileSync(absolute);
  if (bytes.toString("utf8") !== report) {
    throw new Error("exported merged LCOV differs from the exact report used for coverage measurement");
  }
  return {
    receipt: { path: absolute, sha256: `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}` },
    artifactPaths: [absolute],
  };
}

function captureCoverageBaselineFromPolicy({ policyReportPath, workspaceRoot, baselinePath, nodeVersion = process.version,
  lcovPath = process.env.COORD_COVERAGE_MERGED_LCOV, assertBaselineProvenance }) {
  const fsReal = fs.realpathSync;
  const fileDigest = (file) => `sha256:${crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`;
  const policyPath = path.resolve(policyReportPath);
  const policyDir = fsReal(path.dirname(policyPath));
  const policy = JSON.parse(fs.readFileSync(policyPath, "utf8"));
  if (policy.kind !== "coord-test-policy-report" || policy.result !== "pass" || policy.plan?.stage !== "promotion" || policy.qualification) {
    throw new Error("coverage baseline capture requires an unsharded passing promotion policy report");
  }
  const full = (policy.results || []).find((result) => result.id === "full-suite" && result.kind === "runner");
  if (!full || full.result !== "pass" || full.ratchet !== "pass" || typeof full.report !== "string") {
    throw new Error("coverage baseline capture requires the passing full-suite runner measurement and ratchet");
  }
  const runnerPath = fsReal(path.resolve(full.report));
  if (path.dirname(runnerPath) !== policyDir) throw new Error("full-suite report must be adjacent to its policy receipt");
  const runner = JSON.parse(fs.readFileSync(runnerPath, "utf8"));
  const policyManifestPath = fsReal(path.join(policyDir, "test-policy.manifest.json"));
  const policyManifest = JSON.parse(fs.readFileSync(policyManifestPath, "utf8"));
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: workspaceRoot, encoding: "utf8" });
  const tree = spawnSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: workspaceRoot, encoding: "utf8" });
  if (head.status !== 0 || tree.status !== 0) throw new Error("cannot resolve current source identity for coverage baseline capture");
  const commit = head.stdout.trim();
  if (runner.tool !== "coord/scripts/test-runner.js" || runner.result !== "pass" || runner.suite_result !== "pass" ||
      runner.node_version !== nodeVersion || runner.commit !== commit || runner.engine_coverage?.error ||
      runner.engine_coverage?.ratchet?.result !== "pass" || runner.gate_artifact_validation?.complete !== true ||
      runner.run_manifest?.path == null || runner.run_manifest.input_digest == null) {
    throw new Error("full-suite report is not a complete passing coverage qualification for this checkout and Node lane");
  }
  const measurement = runner.engine_coverage.measurement;
  if (!measurement || measurement.identity_format !== "raw-v8-source-range-v1" || !Array.isArray(measurement.findings) ||
      !measurement.totals || !Number.isInteger(measurement.production_file_count)) {
    throw new Error("full-suite report has no supported native source-range coverage measurement");
  }
  const runnerManifestPath = fsReal(path.resolve(runner.run_manifest.path));
  if (path.dirname(runnerManifestPath) !== policyDir) throw new Error("runner manifest must be adjacent to its policy receipt");
  const runnerManifest = JSON.parse(fs.readFileSync(runnerManifestPath, "utf8"));
  const manifestErrors = require("./run-manifest.js").validateManifest(runnerManifest);
  if (manifestErrors.length || runnerManifest.result !== "pass" || runnerManifest.tool !== "coord/scripts/test-runner.js" ||
      runnerManifest.input_digest !== runner.run_manifest.input_digest || runnerManifest.inputs.source.commit !== commit ||
      runnerManifest.inputs.source.tree !== tree.stdout.trim() || runnerManifest.inputs.source.dirty !== false ||
      !runnerManifest.artifacts.some((artifact) => path.resolve(workspaceRoot, artifact.path) === runnerPath && artifact.sha256 === fileDigest(runnerPath))) {
    throw new Error("runner manifest does not bind a clean passing measurement to this exact source tree");
  }
  const policyManifestErrors = require("./run-manifest.js").validateManifest(policyManifest);
  if (policyManifestErrors.length || policyManifest.result !== "pass" || policyManifest.tool !== "gov test-policy run" ||
      policyManifest.inputs.source.commit !== commit || policyManifest.inputs.source.tree !== tree.stdout.trim() ||
      policyManifest.inputs.source.dirty !== false ||
      !policyManifest.artifacts.some((artifact) => path.resolve(workspaceRoot, artifact.path) === policyPath && artifact.sha256 === fileDigest(policyPath))) {
    throw new Error("policy manifest does not bind the passing promotion receipt to this exact source tree");
  }
  const lcov = fsReal(path.resolve(lcovPath));
  const lcovBytes = fs.readFileSync(lcov);
  if (!lcovBytes.length) throw new Error("merged LCOV provenance artifact is empty");
  const lcovSha256 = fileDigest(lcov);
  const lcovReceipt = runner.engine_coverage.merged_lcov;
  if (!lcovReceipt || fsReal(path.resolve(lcovReceipt.path)) !== lcov || lcovReceipt.sha256 !== lcovSha256) {
    throw new Error("merged LCOV does not match the exact artifact bound by the passing runner report");
  }
  if (!runnerManifest.artifacts.some((artifact) => path.resolve(workspaceRoot, artifact.path) === lcov && artifact.sha256 === lcovSha256)) {
    throw new Error("runner manifest does not bind the merged LCOV artifact to the measured report");
  }
  const major = Number(/^v(\d+)\./.exec(nodeVersion)?.[1]);
  if (![22, 24].includes(major)) throw new Error(`coverage baseline capture requires Node 22.x or 24.x, found ${nodeVersion}`);
  const baseline = {
    schema_version: 1,
    identity_version: 4,
    identity_format: "raw-v8-source-range-v1",
    aggregation: "node-testcoverage-native-v1",
    measured_at: new Date().toISOString(),
    node_major: major,
    measured_node_version: nodeVersion,
    source_commit: commit,
    exclusions: measurement.exclusions,
    production_file_count: measurement.production_file_count,
    totals: measurement.totals,
    findings: measurement.findings,
    qualification_provenance: {
      policy_report_sha256: fileDigest(policyPath),
      runner_report_sha256: fileDigest(runnerPath),
      runner_manifest_input_digest: runnerManifest.input_digest,
      merged_lcov_sha256: lcovSha256,
    },
  };
  assertBaselineProvenance(baseline, baselinePath, nodeVersion);
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
  return baselinePath;
}

function main(argv = process.argv.slice(2)) {
  if (argv.length !== 2 || argv[0] !== "--policy-report" || argv[1] === "--help") {
    process.stderr.write("usage: node coord/engine/scripts/coverage-baseline-capture.js --policy-report <test-policy-report.json>\n");
    return 2;
  }
  try {
    const runner = require("./test-runner.js");
    const baselinePath = captureCoverageBaselineFromPolicy({
      policyReportPath: argv[1],
      workspaceRoot: runner.WORKSPACE_ROOT,
      baselinePath: runner.coverageBaselinePathForNode(runner.CONTENT_ROOT),
      assertBaselineProvenance: runner.assertCoverageBaselineProvenance,
    });
    process.stdout.write(`coverage baseline captured from passing promotion measurement: ${baselinePath}\n`);
    return 0;
  } catch (error) {
    // guard:coverage-ratchet
    process.stderr.write(`coverage baseline capture refused: ${error.message}\n`);
    return 2;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = { bindMergedLcovArtifact, captureCoverageBaselineFromPolicy, main };
