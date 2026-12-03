"use strict";

const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { isUtf8 } = require("node:buffer");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const runner = require("../coord/engine/scripts/test-runner.js");
const sharding = require("../coord/engine/scripts/test-sharding.js");
const coverage = require("../coord/engine/scripts/engine-coverage.js");
const { aggregateRawCoverage } = require("../coord/engine/scripts/coverage-aggregate.js");
const { validateCommunityWorkers, writeCommunityCoverageBinding } = require("./lib/community-pr-reports.js");

const root = process.cwd();
const content = path.join(root, "coord");
const controllerRoot = path.resolve(__dirname, "..");
const trustedContent = path.join(controllerRoot, "coord");
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value) + "\n");
const git = ref => execFileSync("git", ["rev-parse", "--verify", ref], { encoding: "utf8" }).trim();

function plan() {
  const inventory = runner.buildInventory({ workspaceRoot: root, contentRoot: content });
  const isolated = new Set(sharding.loadTimingSensitiveSuites(trustedContent));
  const suites = inventory.modules.flatMap(group => group.files.map(file =>
    ({ path: file, module: group.name, timing_sensitive: isolated.has(file) })));
  return sharding.planShards(suites, 8);
}

function runWorker(directory, base, id) {
  const shard = plan().shards.find(candidate => candidate.id === id);
  if (!shard) throw new Error("Invalid Community shard number");
  const ui = require("../coord/engine/scripts/test-worker-ui-bootstrap.js").bootstrapWorkerUi({ workspaceRoot: root });
  if (!["passed", "skipped"].includes(ui.status)) throw new Error(ui.message);
  fs.mkdirSync(directory, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(path.dirname(directory), "community-worker-"));
  const reportFile = path.join(directory, "report.json");
  const manifestFile = path.join(directory, "manifest.json");
  execFileSync(process.execPath, ["coord/scripts/test-runner.js", "--engine-coverage", "--shard-child",
    "--base", base, "--report", reportFile, "--manifest", manifestFile,
    ...shard.suites.flatMap(suite => ["--file", suite.path])], {
    stdio: "inherit",
    env: {
      ...process.env, TMPDIR: tmp, COORD_SHARD_ID: String(id),
      GIT_AUTHOR_NAME: "Community CI", GIT_AUTHOR_EMAIL: "community-ci@example.invalid",
      GIT_COMMITTER_NAME: "Community CI", GIT_COMMITTER_EMAIL: "community-ci@example.invalid",
    },
  });
  const report = json(reportFile);
  for (const [index, module] of report.engine_coverage.raw_modules.entries()) {
    const raw = fs.realpathSync(module.rawDirectory);
    if (path.dirname(raw) !== fs.realpathSync(tmp)) throw new Error("Unexpected worker coverage directory");
    fs.cpSync(raw, path.join(directory, "coverage-" + index), { recursive: true });
  }
  writeCommunityCoverageBinding({ directory, reportFile, manifestFile });
}

function assessCommunityCoverage(measured, sources) {
  const baselinePath = runner.coverageBaselinePathForNode(trustedContent);
  const major = process.versions.node.split(".")[0];
  const baseline = json(path.join(controllerRoot, "scripts", "coverage-baselines", `node${major}.json`));
  runner.assertCoverageBaselineProvenance(baseline, baselinePath);
  if (JSON.stringify(coverage.EXCLUSIONS) !== JSON.stringify(baseline.exclusions)) throw new Error("Coverage exclusions differ");
  return coverage.ratchet(measured, baseline, { sourceProvider(file) {
    const oid = baseline.community_source_blobs[file];
    if (!sources.has(file) || !/^[0-9a-f]{40}$/.test(oid || "")) return null;
    // The candidate checkout already contains public history. The trusted base
    // checkout is shallow and can lack this blob after earlier PRs edit the file.
    const original = execFileSync("git", ["--no-replace-objects", "-C", root, "cat-file", "blob", oid], { maxBuffer: 16 * 1024 * 1024 });
    const current = fs.readFileSync(path.join(content, file));
    const hash = bytes => createHash("sha256").update(bytes).digest("hex");
    if (hash(original) !== baseline.community_source_hashes[file] || hash(current) !== sources.get(file) ||
        !isUtf8(original) || !isUtf8(current)) throw new Error("Invalid Community coverage source for " + file);
    return { baselineSource: original.toString("utf8"), currentSource: current.toString("utf8") };
  } });
}

function aggregate(directory, base) {
  const expected = { commit: git("HEAD"), tree: git("HEAD^{tree}"), base: git(base + "^{commit}"), node: process.version };
  const workers = fs.readdirSync(directory).map(name => {
    const match = /^worker-(22|24)-([1-9][0-9]*)$/.exec(name);
    if (!match || match[1] !== process.versions.node.split(".")[0]) throw new Error("Unexpected Community artifact " + name);
    const dir = path.join(directory, name);
    return { id: Number(match[2]), dir, manifest: json(path.join(dir, "manifest.json")), report: json(path.join(dir, "report.json")) };
  });
  validateCommunityWorkers(plan(), workers, expected);
  const modules = workers.flatMap(worker => {
    const parts = worker.report.engine_coverage.raw_modules;
    if (!Array.isArray(parts) || !parts.length || parts.length !== worker.report.results.length) throw new Error("Missing worker coverage");
    return parts.map((part, index) => ({ ...part, rawDirectory: path.join(worker.dir, "coverage-" + index) }));
  });
  const normalized = sharding.normalizeRawCoverageModules(modules, { sourceWorkspaceRoots: modules.map(m => m.workspace_root),
    targetWorkspaceRoot: root, outDir: path.dirname(directory) });
  const sources = coverage.fingerprintProductionSources(content);
  const merged = aggregateRawCoverage(normalized.modules, root, [...sources.keys()].map(file => path.relative(root, path.join(content, file))));
  const measured = coverage.measure(content, [merged.report], { rangeWitnesses: merged.witnesses });
  if (["lines", "branches", "functions"].some(key => !measured.totals[key].found)) throw new Error("Missing aggregate coverage");
  const result = assessCommunityCoverage(measured, sources);
  write(path.join(path.dirname(directory), "community-coverage.json"), { expected, workers: workers.map(w => w.manifest.input_digest), result });
  if (result.result !== "pass") throw new Error("Community coverage ratchet failed");
}

if (require.main === module) {
  const [command, directory, base, id] = process.argv.slice(2);
  if (!/^[0-9a-f]{40}$/.test(base || "")) throw new Error("Expected the immutable pull-request base");
  const controllerHead = execFileSync("git", ["-C", controllerRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (controllerHead !== base) throw new Error("Gate controller checkout differs from the pull-request base");
  if (command === "worker") runWorker(path.resolve(directory), base, Number(id));
  else if (command === "aggregate") aggregate(path.resolve(directory), base);
  else throw new Error("Expected worker or aggregate");
}

module.exports = { assessCommunityCoverage };
