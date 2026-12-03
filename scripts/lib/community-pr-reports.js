"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { validateManifest } = require("../../coord/engine/scripts/run-manifest.js");

const BINDING_FILE = "coverage-artifacts.json";

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

// Hash the extracted coverage tree using sorted relative names and file bytes.
// Refuse links and special files so an artifact cannot escape its worker root.
function directoryDigest(directory) {
  const root = path.resolve(directory);
  const rootStat = fs.lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error(`Coverage artifact is not a real directory: ${root}`);
  const entries = [];
  function walk(current) {
    for (const name of fs.readdirSync(current).sort()) {
      const file = path.join(current, name);
      const relative = path.relative(root, file).split(path.sep).join("/");
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) throw new Error(`Coverage artifact contains a symlink: ${relative}`);
      if (stat.isDirectory()) walk(file);
      else if (stat.isFile()) entries.push({ path: relative, sha256: sha256(fs.readFileSync(file)), bytes: stat.size });
      else throw new Error(`Coverage artifact contains a special file: ${relative}`);
    }
  }
  walk(root);
  if (!entries.length) throw new Error("Coverage artifact is empty");
  return { sha256: sha256(Buffer.from(JSON.stringify(entries))), files: entries };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// Called by the trusted worker wrapper only after it has copied the raw module
// directories. The binding records exact report/manifest bytes plus each
// copied directory tree, so aggregation can detect swaps or partial uploads.
function writeCommunityCoverageBinding({ directory, reportFile, manifestFile }) {
  const report = readJson(reportFile);
  const manifest = readJson(manifestFile);
  if (!Array.isArray(report.engine_coverage?.raw_modules) || report.engine_coverage.raw_modules.length !== report.results?.length) {
    throw new Error("Cannot bind incomplete Community coverage modules");
  }
  const modules = report.engine_coverage.raw_modules.map((module, index) => {
    const coverageDirectory = path.join(directory, `coverage-${index}`);
    return { index, name: module.name, workspace_root: module.workspace_root, ...directoryDigest(coverageDirectory) };
  });
  const binding = {
    schema_version: 1,
    report_sha256: sha256(fs.readFileSync(reportFile)),
    manifest_sha256: sha256(fs.readFileSync(manifestFile)),
    manifest_input_digest: manifest.input_digest,
    modules,
  };
  fs.writeFileSync(path.join(directory, BINDING_FILE), `${JSON.stringify(binding, null, 2)}\n`, { flag: "wx" });
  return binding;
}

function validateCommunityCoverageBinding(worker) {
  const { dir, report, manifest } = worker;
  if (!dir) throw new Error(`Community shard ${worker.id} has no artifact directory`);
  for (const filename of [BINDING_FILE, "report.json", "manifest.json"]) {
    const stat = fs.lstatSync(path.join(dir, filename));
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Community shard ${worker.id} artifact is not a regular file: ${filename}`);
  }
  let binding;
  try { binding = readJson(path.join(dir, BINDING_FILE)); }
  catch { throw new Error(`Community shard ${worker.id} is missing its coverage artifact binding`); }
  if (binding.schema_version !== 1 || binding.manifest_input_digest !== manifest.input_digest ||
      binding.report_sha256 !== sha256(fs.readFileSync(path.join(dir, "report.json"))) ||
      binding.manifest_sha256 !== sha256(fs.readFileSync(path.join(dir, "manifest.json")))) {
    throw new Error(`Community shard ${worker.id} report or manifest does not match its coverage binding`);
  }
  if (!isDeepStrictEqual(report, readJson(path.join(dir, "report.json"))) ||
      !isDeepStrictEqual(manifest, readJson(path.join(dir, "manifest.json")))) {
    throw new Error(`Community shard ${worker.id} in-memory evidence differs from its artifact`);
  }
  const parts = report.engine_coverage?.raw_modules;
  if (!Array.isArray(parts) || !parts.length || parts.length !== report.results?.length || binding.modules?.length !== parts.length) {
    throw new Error(`Community shard ${worker.id} has incomplete raw coverage evidence`);
  }
  const actual = parts.map((module, index) => {
    if (module.workspace_root !== report.workspace_root || typeof module.name !== "string" || !module.name) {
      throw new Error(`Community shard ${worker.id} has invalid raw module metadata`);
    }
    return { index, name: module.name, workspace_root: module.workspace_root, ...directoryDigest(path.join(dir, `coverage-${index}`)) };
  });
  if (!isDeepStrictEqual(binding.modules, actual)) throw new Error(`Community shard ${worker.id} raw coverage differs from its binding`);
  const expectedNames = new Set(actual.map((_, index) => `coverage-${index}`));
  for (const name of fs.readdirSync(dir)) {
    if (/^coverage-\d+$/.test(name) && !expectedNames.has(name)) throw new Error(`Community shard ${worker.id} has unexpected raw coverage artifact ${name}`);
  }
}

// The aggregate job computes its plan from the public checkout independently
// of the uploaded worker evidence. Node versions qualify separately.
function validateCommunityWorkers(plan, workers, expected) {
  const remaining = new Map(plan.shards.map(shard => [shard.id, shard.suites.map(suite => suite.path).sort()]));
  let commonToolchain;
  let commonEnvironment;
  for (const worker of workers) {
    const { id, report, manifest } = worker;
    const files = remaining.get(id);
    if (!files) throw new Error(`Duplicate or unexpected Community shard ${id}`);
    const errors = validateManifest(manifest);
    if (errors.length) throw new Error(`Invalid shard ${id} manifest: ${errors.join(", ")}`);
    const { source, edition, toolchain, environment } = manifest.inputs;
    if (edition !== "Community" || source.dirty || source.commit !== expected.commit ||
        source.tree !== expected.tree || source.base !== expected.base || toolchain.node !== expected.node ||
        report.node_version !== expected.node || report.platform !== environment.platform || report.arch !== environment.arch ||
        report.run_manifest?.input_digest !== manifest.input_digest || report.run_manifest?.schema_version !== manifest.schema_version) {
      throw new Error(`Community shard ${id} tested different inputs or has an unbound report`);
    }
    const comparableEnvironment = Object.fromEntries(Object.entries(environment)
      .filter(([key]) => !["tmpdir", "tmpdir_symlink", "tmpdir_fs_type"].includes(key)));
    if (commonToolchain && !isDeepStrictEqual(commonToolchain, toolchain) ||
        commonEnvironment && !isDeepStrictEqual(commonEnvironment, comparableEnvironment)) {
      throw new Error(`Community shard ${id} used a different toolchain or runtime environment`);
    }
    commonToolchain ??= toolchain;
    commonEnvironment ??= comparableEnvironment;
    if (report.shard_plan && report.shard_plan.shard_id !== undefined && report.shard_plan.shard_id !== id ||
        report.sharding_authority && report.sharding_authority.shard_id !== undefined && report.sharding_authority.shard_id !== id) {
      throw new Error(`Community shard ${id} report names a different shard assignment`);
    }
    if (manifest.result !== "pass" || report.suite_result !== "pass" || report.result !== "partial" ||
        report.engine_coverage?.shard_partial !== true || report.engine_coverage.error ||
        report.totals.cancelled !== 0 || report.totals.fail !== 0 ||
        !isDeepStrictEqual([...report.execution_order].sort(), files) ||
        !isDeepStrictEqual(manifest.plan.shards.flatMap(lane => lane.files).sort(), files)) {
      throw new Error(`Community shard ${id} failed or has incomplete suite evidence`);
    }
    validateCommunityCoverageBinding(worker);
    remaining.delete(id);
  }
  if (remaining.size) throw new Error(`Missing Community shards: ${[...remaining.keys()].join(", ")}`);
}

module.exports = { validateCommunityWorkers, writeCommunityCoverageBinding, validateCommunityCoverageBinding };
