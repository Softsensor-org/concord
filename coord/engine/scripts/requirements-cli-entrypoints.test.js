"use strict";
const { resolveEngineModule } = require("../../paths.js");
const COORD_ROOT_DIR = require("node:path").resolve(__dirname, "..", "..");
// COORD-991: a removable legacy shim adds exactly one deprecation line to stderr; a permanent entrypoint adds none.
const shimLine = (name) => require("../../paths.js").loadShimRegistry(COORD_ROOT_DIR).shims.some((s) => s.path === `scripts/${name}.js` && s.kind === "removable")
  ? `DEPRECATED: coord/scripts/${name}.js is a legacy shim and will be removed in 0.3.0. Use coord/engine/scripts/${name}.js instead.\n` : "";

// COORD-865 (COORD-589 batch 2): the 22 requirements-* CLIs moved under
// coord/engine/scripts and their legacy coord/scripts paths became registered
// CLI shims. Every engine module now exports main(), which the shim re-dispatches
// when it is the process entrypoint. This suite runs both entrypoints of every
// module end to end, and checks that the shim, the engine module and the coord
// CLI dispatcher all reach the same engine code.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const MODULES = [
  "requirements-artifact-model",
  "requirements-baseline-gate",
  "requirements-cockpit-model",
  "requirements-command-contracts",
  "requirements-conformance",
  "requirements-domain-boundary",
  "requirements-donor-derived",
  "requirements-donor-reuse",
  "requirements-evidence-policy",
  "requirements-generalization-audit",
  "requirements-import",
  "requirements-linkage-backfill",
  "requirements-linkage",
  "requirements-persona-workflow",
  "requirements-review-pack",
  "requirements-screen-coverage",
  "requirements-sequencing",
  "requirements-stale-impact",
  "requirements-surface-conformance",
  "requirements-traceability",
  "requirements-walking-skeleton",
  "requirements-workflow-alignment",
];

const LEGACY_DIR = path.join(COORD_ROOT_DIR, "scripts");
const REPO_ROOT = path.dirname(COORD_ROOT_DIR);

function runNode(file, args, options = {}) {
  return spawnSync(process.execPath, [file, ...args], { cwd: REPO_ROOT, encoding: "utf8", ...options });
}

test("COORD-865: the batch covers every moved requirements-* module", () => {
  const moved = fs.readdirSync(__dirname)
    .filter((name) => /^requirements-.*\.js$/.test(name) && !name.endsWith(".test.js"))
    .map((name) => name.replace(/\.js$/, ""))
    .sort();
  assert.deepEqual(moved, [...MODULES].sort());
});

for (const name of MODULES) {
  test(`COORD-865: ${name} --help runs through the legacy CLI shim and the engine entrypoint`, () => {
    const engineFile = path.join(__dirname, `${name}.js`);
    const legacyFile = path.join(LEGACY_DIR, `${name}.js`);
    const engine = runNode(engineFile, ["--help"]);
    const legacy = runNode(legacyFile, ["--help"]);
    assert.ifError(engine.error);
    assert.ifError(legacy.error);
    assert.equal(engine.status, 0, engine.stderr);
    assert.equal(legacy.status, 0, legacy.stderr);
    if (name === "requirements-command-contracts") assert.match(engine.stdout, /^# Requirements Command Contracts/);
    else assert.match(engine.stdout, new RegExp(`^Usage: ${name === "requirements-artifact-model" ? "requirements-artifacts" : name} `));
    assert.equal(legacy.stdout, engine.stdout, "the shim re-dispatches the engine main");
    assert.equal(legacy.stderr, `${shimLine(name)}${engine.stderr}`);

    // Required as a module (not the entrypoint), the shim is the engine module
    // object and neither runs main.
    const legacyModule = require(legacyFile);
    assert.equal(legacyModule, require(engineFile));
    assert.equal(legacyModule, require(resolveEngineModule(COORD_ROOT_DIR, `scripts/${name}.js`)));
    assert.equal(typeof legacyModule.main, "function");
    assert.equal(typeof legacyModule.run, "function");
  });
}

test("COORD-865: a failing CLI keeps its non-zero exit code through the shim", () => {
  for (const name of ["requirements-import", "requirements-linkage", "requirements-stale-impact"]) {
    const engine = runNode(path.join(__dirname, `${name}.js`), ["--definitely-unknown-option"]);
    const legacy = runNode(path.join(LEGACY_DIR, `${name}.js`), ["--definitely-unknown-option"]);
    assert.notEqual(engine.status, 0, `${name}: ${engine.stdout}`);
    assert.equal(legacy.status, engine.status, name);
    assert.equal(legacy.stdout, engine.stdout, name);
  }
});

test("COORD-865: requirements-import through the shim names the engine generator and defaults the project", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-865-import-"));
  try {
    fs.writeFileSync(path.join(dir, "URS.md"), "## URS-001: Import works\nThe system shall import requirements.\n");
    const result = runNode(path.join(LEGACY_DIR, "requirements-import.js"), ["--dir", dir, "--source", "URS.md", "--json"]);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const registry = JSON.parse(result.stdout);
    assert.equal(registry.generator.command, "coord/engine/scripts/requirements-import.js");
    assert.equal(registry.project.name, "unknown");
    assert.equal(registry.requirements.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("COORD-865: the coord CLI dispatches requirements commands to the engine modules", () => {
  const cli = require(resolveEngineModule(COORD_ROOT_DIR, "scripts/coord-cli.js"));
  const lines = [];
  const result = cli.dispatch(["requirements-import", "--help"], { log: (line) => lines.push(String(line)) });
  assert.equal(result.code, 0);
  assert.match(lines.join("\n"), /^Usage: requirements-import /);
  const spawned = runNode(path.join(LEGACY_DIR, "coord-cli.js"), ["requirements-linkage", "--help"]);
  assert.equal(spawned.status, 0, spawned.stderr);
  assert.equal(spawned.stdout, runNode(path.join(__dirname, "requirements-linkage.js"), ["--help"]).stdout);
});

// COORD-865 follow-up: the move wrapped each module's former require.main block
// in main(), so the refusal branches at the top of run() (missing input files,
// malformed options) and two pure rendering fallbacks lost their move-aware
// coverage credit. They are exercised here directly, through run() with an
// empty sandbox directory, instead of being written back into the baselines.

function capture() {
  const lines = [];
  return { log: (line) => lines.push(String(line)), text: () => lines.join("\n") };
}

function withEmptyDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-865-empty-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Each entry: the module, the argv that reaches its first missing-input check in
// an empty directory, and the refusal line run() must log before returning code 1.
const MISSING_INPUT_REFUSALS = [
  ["requirements-conformance", ["--registry", "registry.json"], /^requirements-conformance: board not found: coord\/board\/tasks\.json$/],
  ["requirements-domain-boundary", [], /^requirements-domain-boundary: manifest not found: coord\/\.runtime\/requirements\/domain-boundary\.json$/],
  ["requirements-donor-derived", [], /^requirements-donor-derived: inventory not found: /],
  ["requirements-donor-reuse", [], /^requirements-donor-reuse: matrix not found: /],
  ["requirements-generalization-audit", [], /^requirements-generalization-audit: audit not found: coord\/\.runtime\/requirements\/generalization-audit\.json$/],
  ["requirements-linkage-backfill", [], /^requirements-linkage-backfill: board not found: /],
  ["requirements-linkage", ["--lane", "full"], /^requirements-linkage: board not found: coord\/board\/tasks\.json$/],
  ["requirements-persona-workflow", [], /^requirements-persona-workflow: matrix not found: /],
  ["requirements-screen-coverage", [], /^requirements-screen-coverage: screen index not found: /],
  ["requirements-sequencing", ["--registry", "registry.json"], /^requirements-sequencing: board not found: coord\/board\/tasks\.json$/],
  ["requirements-surface-conformance", ["--registry", "registry.json"], /^requirements-surface-conformance: matrix not found: /],
  ["requirements-workflow-alignment", [], /^requirements-workflow-alignment: inventory not found: /],
];

for (const [name, extraArgs, refusal] of MISSING_INPUT_REFUSALS) {
  test(`COORD-865: ${name} run() refuses a missing input file with code 1 and names the path`, () => {
    withEmptyDir((dir) => {
      const { run } = require(path.join(__dirname, `${name}.js`));
      const out = capture();
      const result = run(["--dir", dir, ...extraArgs], { log: out.log });
      assert.equal(result.code, 1, out.text());
      assert.match(out.text(), refusal);
      assert.equal(out.text().split("\n").length, 1, "exactly one refusal line, no report");
      assert.deepEqual(fs.readdirSync(dir), [], "a refused run writes nothing");
    });
  });
}

test("COORD-1054: shared report inputs preserve malformed, optional and missing CLI paths", () => {
  const linkage = require("./requirements-linkage.js");
  withEmptyDir((dir) => {
    const malformedPath = path.join(dir, "malformed.json");
    fs.writeFileSync(malformedPath, "{");
    const messages = [];
    const malformed = linkage.readReportJsonInputs([
      { key: "value", filePath: malformedPath, label: "registry", displayPath: "registry.json" },
    ], { command: "requirements-linkage", log: (message) => messages.push(message) });
    assert.deepEqual(malformed, { ok: false });
    assert.match(messages[0], /^requirements-linkage: malformed JSON in registry registry\.json:/);
    assert.throws(() => linkage.readReportJsonInputs([
      { key: "value", filePath: malformedPath, label: "registry", displayPath: "registry.json", parseFailure: "throw" },
    ], { command: "requirements-linkage", log: () => {} }), SyntaxError);

    const optional = linkage.readReportJsonInputs([
      { key: "registry", filePath: path.join(dir, "absent.json"), missing: "fallback", fallback: {} },
    ], { command: "requirements-linkage", log: () => assert.fail("optional input should not log") });
    assert.deepEqual(optional, { ok: true, values: { registry: {} } });
    fs.writeFileSync(path.join(dir, "valid.json"), JSON.stringify({ value: 1 }));
    const valid = linkage.readReportJsonInputs([
      { key: "registry", filePath: path.join(dir, "valid.json"), label: "registry", displayPath: "valid.json" },
    ], { command: "requirements-linkage", log: () => assert.fail("valid input should not log") });
    assert.deepEqual(valid, { ok: true, values: { registry: { value: 1 } } });

    const artifact = require("./requirements-artifact-model.js").run;
    const artifactOut = capture();
    assert.deepEqual(artifact(["--validate", "missing.json"], { cwd: dir, log: artifactOut.log }), { code: 1 });
    assert.equal(artifactOut.text(), "requirements-artifacts: artifact not found: missing.json");

    const boardPath = path.join(dir, "coord/board/tasks.json");
    fs.mkdirSync(path.dirname(boardPath), { recursive: true });
    fs.writeFileSync(boardPath, JSON.stringify({ sections: [] }));
    const evidenceOut = capture();
    const evidencePolicy = require("./requirements-evidence-policy.js").run;
    assert.deepEqual(evidencePolicy(["--dir", dir, "--registry", "missing.json"], { cwd: dir, log: evidenceOut.log }), { code: 1 });
    assert.equal(evidenceOut.text(), "requirements-evidence-policy: registry not found: missing.json");

    const traceOut = capture();
    fs.writeFileSync(path.join(dir, "bad-registry.json"), "{");
    const traceability = require("./requirements-traceability.js").run;
    assert.deepEqual(traceability(["--dir", dir, "--registry", "bad-registry.json"], { cwd: dir, log: traceOut.log }), { code: 1 });
    assert.match(traceOut.text(), /^requirements-traceability: malformed JSON in registry bad-registry\.json:/);

    const staleOut = capture();
    const staleImpact = require("./requirements-stale-impact.js").run;
    assert.deepEqual(staleImpact(["--dir", dir, "--baseline", "missing.json"], { cwd: dir, log: staleOut.log }), { code: 1 });
    assert.equal(staleOut.text(), "requirements-stale-impact: baseline not found: missing.json");

    fs.writeFileSync(path.join(dir, "screen.json"), JSON.stringify({ version: 1, apps: [], requirements: { headings: [] } }));
    const screenCoverage = require("./requirements-screen-coverage.js").run;
    const screenOut = capture();
    const screenResult = screenCoverage(["--dir", dir, "--screen-index", "screen.json", "--registry", "absent.json"], { cwd: dir, log: screenOut.log });
    assert.equal(screenResult.code, 0, screenOut.text());
    assert.deepEqual(screenResult.report.requirements_without_screen, []);
  });
});

test("COORD-1054: report writer preserves JSON files and Markdown logging", () => {
  const linkage = require("./requirements-linkage.js");
  withEmptyDir((dir) => {
    const report = { status: "ok" };
    const logs = [];
    linkage.writeReport(report, true, "json/report.json", dir, () => "markdown", (message) => logs.push(message));
    assert.equal(fs.readFileSync(path.join(dir, "json/report.json"), "utf8"), '{\n  "status": "ok"\n}\n');
    linkage.writeReport(report, false, null, dir, (value) => `status=${value.status}`, (message) => logs.push(message));
    assert.deepEqual(logs, ["status=ok"]);
  });
});

test("COORD-865: requirements-linkage-backfill run() refuses a flag without its value before touching the board", () => {
  withEmptyDir((dir) => {
    const { run } = require("./requirements-linkage-backfill.js");
    const out = capture();
    const result = run(["--board"], { log: out.log, cwd: dir });
    assert.equal(result.code, 1);
    assert.equal(out.text(), "requirements-linkage-backfill: --board requires a value");
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

test("COORD-865: requirements-linkage run() takes --lane and refuses a --lane without a value", () => {
  withEmptyDir((dir) => {
    const { run } = require("./requirements-linkage.js");
    const refused = capture();
    assert.equal(run(["--dir", dir, "--lane"], { log: refused.log, cwd: dir }).code, 1);
    assert.equal(refused.text(), "requirements-linkage: --lane requires a value");
    const accepted = capture();
    assert.equal(run(["--dir", dir, "--lane", "quick"], { log: accepted.log, cwd: dir }).code, 1);
    assert.equal(accepted.text(), "requirements-linkage: board not found: coord/board/tasks.json");
  });
});

test("COORD-865: requirements-command-contracts renders a contract-only stub when a command has no implementation", () => {
  const { renderContracts, contractReport, CONTRACTS } = require("./requirements-command-contracts.js");
  const report = contractReport();
  assert.ok(CONTRACTS.every((command) => command.implementation), "every real contract names its implementation");
  const stub = {
    ...report,
    commands: [{ ...report.commands[0], verb: "stubbed", implementation: undefined }],
  };
  const rendered = renderContracts(stub);
  assert.match(rendered, /^## requirements stubbed$/m);
  assert.match(rendered, /^Implementation: contract-only stub$/m);
  assert.match(renderContracts(report), new RegExp(`^Implementation: ${report.commands[0].implementation.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}$`, "m"));
});

test("COORD-865: requirements-import buildRegistry defaults the project name, profile and source policy", () => {
  const { buildRegistry } = require("./requirements-import.js");
  const registry = buildRegistry([], [], {});
  assert.equal(registry.project.name, "unknown");
  assert.equal(registry.project.profile, "product-engineering");
  assert.equal(registry.project.source_policy, "direct-or-imported");
  assert.equal(registry.generated_at_utc, "1970-01-01T00:00:00.000Z");
  const named = buildRegistry([], [], { projectName: "demo" });
  assert.equal(named.project.name, "demo");
});

test("requirement report commands return policy failure for readable but invalid input", () => {
  const cases = [
    ["artifact-model", "--validate", { kind: "unknown" }, []],
    ["domain-boundary", "--manifest", { product_class: "decision_support" }, []],
    ["donor-derived", "--inventory", { sources: [{ id: "SRC-1", customer_specific_residue: ["private label"], scrub_status: "needs_scrub" }] }, []],
    ["donor-reuse", "--matrix", { entries: [{ id: "DR-1", reuse_decision: "unknown" }] }, []],
    ["persona-workflow", "--matrix", { personas: [{ blocker_tickets: ["T-unknown"] }] }, ["--board", "board.json"]],
    ["workflow-alignment", "--inventory", { workflows: [{ id: "WF-1", requirement_ids: ["REQ-unknown"] }] }, []],
  ];
  withEmptyDir((dir) => {
    fs.writeFileSync(path.join(dir, "board.json"), JSON.stringify({ sections: [] }));
    for (const [name, flag, input, extra] of cases) {
      const file = path.join(dir, name + ".json");
      fs.writeFileSync(file, JSON.stringify(input));
      const args = name === "artifact-model" ? [] : ["--dir", dir];
      const out = capture();
      const result = require("./requirements-" + name + ".js").run([...args, flag, file, "--json", ...extra], { log: out.log });
      assert.equal(result.code, 2, name + ": " + out.text());
      assert.equal(JSON.parse(out.text()).ok, false, name);
    }
    const baseline = require("./requirements-baseline-gate.js").run(["--dir", dir, "--track", "enterprise", "--json"], { log() {} });
    assert.equal(baseline.code, 2);
    assert.equal(baseline.report.summary.ok, false);
  });
});

test("conformance distinguishes missing sources, stale artifacts and matching artifacts", () => {
  const audit = require("./requirements-conformance.js");
  withEmptyDir((dir) => {
    fs.writeFileSync(path.join(dir, "board.json"), JSON.stringify({ sections: [] }));
    const check = (...args) => {
      const out = capture();
      const result = audit.run(["--dir", dir, "--board", "board.json", ...args], { log: out.log });
      return { ...result, text: out.text() };
    };
    assert.match(check().text, /--registry is required/);
    const args = ["--registry", "requirements.json"];
    assert.match(check(...args).text, /registry not found/);
    fs.writeFileSync(path.join(dir, "requirements.json"), JSON.stringify({ requirements: [] }));
    assert.match(check(...args, "--source", "absent.md").text, /source not found/);
    assert.match(check(...args, "--check", "report.json").text, /check target not found/);
    fs.writeFileSync(path.join(dir, "report.json"), "{}");
    const stale = check(...args, "--check", "report.json");
    assert.equal(stale.code, 2);
    assert.match(stale.text, /is stale/);
    assert.equal(check(...args, "--json", "--output", "report.json").code, 0);
    assert.equal(check(...args, "--check", "report.json").code, 0);
  });
});

test("linkage and screen reports distinguish a missing registry from an unreadable registry", () => {
  withEmptyDir((dir) => {
    fs.writeFileSync(path.join(dir, "board.json"), '{"sections":[]}');
    fs.writeFileSync(path.join(dir, "screen.json"), '{"apps":[]}');
    fs.writeFileSync(path.join(dir, "registry.json"), "{");
    const linkage = require("./requirements-linkage.js");
    const args = ["--dir", dir, "--board", "board.json", "--registry", "registry.json", "--json"];
    const failed = capture();
    assert.equal(linkage.run(args, { log: failed.log }).code, 1);
    assert.match(failed.text(), /malformed JSON in registry/);
    const screen = capture();
    assert.equal(require("./requirements-screen-coverage.js").run(["--dir", dir, "--screen-index", "screen.json", "--registry", "registry.json"], { log: screen.log }).code, 1);
    assert.match(screen.text(), /malformed JSON in registry/);
    fs.writeFileSync(path.join(dir, "registry.json"), '{"requirements":[]}');
    const clean = capture();
    assert.equal(linkage.run(args.filter((arg) => arg !== "--json"), { log: clean.log }).code, 0);
    assert.match(clean.text(), /No linkage findings/);
  });
});

test("walking skeleton reports missing files, invalid JSON, and insufficient linked tickets", () => {
  withEmptyDir((dir) => {
    const walk = require("./requirements-walking-skeleton.js");
    const args = ["--dir", dir, "--source", "URS.md", "--board", "board.json", "--json"];
    const out = capture();
    assert.equal(walk.run(args, { log: out.log }).code, 1);
    assert.match(out.text(), /source not found/);
    fs.writeFileSync(path.join(dir, "URS.md"), "### REQ-001: Retain evidence\n");
    fs.writeFileSync(path.join(dir, "board.json"), "{");
    assert.equal(walk.run(args, { log: out.log }).code, 1);
    assert.match(out.text(), /malformed JSON in board/);
    fs.writeFileSync(path.join(dir, "board.json"), '{"sections":[]}');
    assert.equal(walk.run(args, { log: out.log }).code, 2);
    const readError = new Error("read failed");
    assert.throws(() => walk.run(args, { log: out.log, fs: { existsSync: fs.existsSync, readFileSync() { throw readError; } } }), (error) => error === readError);
  });
});

test("an unlinked requirement is reported by the import, evidence, and trace commands", () => {
  withEmptyDir((dir) => {
    const product = path.join(dir, "coord/product");
    fs.mkdirSync(product, { recursive: true });
    fs.writeFileSync(path.join(product, "REQUIREMENTS.md"), "### REQ-001: Trace receipts\n\nA release has a signed receipt.\n");
    const imported = capture();
    const registry = require("./requirements-import.js").run(["--dir", dir], { log: imported.log }).registry;
    assert.match(imported.text(), /REQ-001/);
    registry.requirements[0].classification = { risk_class: "high" };
    fs.writeFileSync(path.join(dir, "registry.json"), JSON.stringify(registry));
    fs.writeFileSync(path.join(dir, "board.json"), '{"sections":[]}');
    const args = ["--dir", dir, "--board", "board.json"];
    const policy = require("./requirements-evidence-policy.js");
    const missing = capture();
    assert.equal(policy.run(args, { log: missing.log }).code, 1);
    assert.match(missing.text(), /--registry is required/);
    const output = capture();
    const result = policy.run([...args, "--registry", "registry.json"], { log: output.log });
    assert.equal(result.code, 2);
    assert.match(output.text(), /REQ-001/);
    const trace = capture();
    require("./requirements-traceability.js").run([...args, "--registry", "registry.json"], { log: trace.log });
    assert.match(trace.text(), /REQ-001/);
    const conformance = capture();
    assert.equal(require("./requirements-conformance.js").run([...args, "--registry", "registry.json"], { log: conformance.log }).code, 2);
    assert.match(conformance.text(), /REQ-001/);
    const empty = capture();
    assert.equal(require("./requirements-traceability.js").run(args, { log: empty.log }).code, 0);
    assert.match(empty.text(), /Requirements: 0/);
  });
});

test("stale-impact refuses a missing baseline before reading optional screen and current inputs", () => {
  withEmptyDir((dir) => {
    const stale = require("./requirements-stale-impact.js");
    const messages = capture();
    assert.equal(stale.run(["--dir", dir], { log: messages.log }).code, 1);
    assert.match(messages.text(), /--baseline is required/);
    assert.equal(stale.run(["--dir", dir, "--baseline", "old.json", "--screen-index", "screens.json"], { log: messages.log }).code, 1);
    assert.match(messages.text(), /baseline not found: old.json/);
  });
});

test("reverting an empty migration stamp preserves unrelated rows and refuses conflicting modes", () => {
  const backfill = require("./requirements-linkage-backfill.js");
  const board = { sections: [{ kind: "table", rows: [{ ID: "T-1", [backfill.STAMP_FIELD]: "migration" }, { ID: "T-2" }] }] };
  const result = backfill.revertBackfill(board, { stamp: "migration" });
  assert.deepEqual(result.board.sections[0].rows, [{ ID: "T-1" }, { ID: "T-2" }]);
  assert.equal(board.sections[0].rows[0][backfill.STAMP_FIELD], "migration");
  const messages = capture();
  assert.equal(backfill.run(["--apply", "--revert"], { log: messages.log }).code, 1);
  assert.match(messages.text(), /Use only one/);
});

test("empty donor and workflow inventories contain zero observed items", () => {
  assert.equal(require("./requirements-donor-derived.js").analyzeDonorDerived(null).summary.sources, 0);
  assert.equal(require("./requirements-workflow-alignment.js").analyzeWorkflowAlignment({}).summary.workflows, 0);
});

test("sequencing prints the planned dry-run waves from an empty registry", () => {
  withEmptyDir((dir) => {
    fs.writeFileSync(path.join(dir, "board.json"), '{"sections":[]}');
    fs.writeFileSync(path.join(dir, "registry.json"), '{"requirements":[]}');
    const output = capture();
    const result = require("./requirements-sequencing.js").run(["--dir", dir, "--board", "board.json", "--registry", "registry.json"], { log: output.log });
    assert.equal(result.code, 0);
    assert.match(output.text(), /Dry run: true/);
    assert.match(output.text(), /Items: 0/);
  });
});

test("import refuses duplicate requirement IDs across separate source files", () => {
  withEmptyDir((dir) => {
    const requirement = "### REQ-001: Trace receipts\n";
    fs.writeFileSync(path.join(dir, "first.md"), requirement);
    fs.writeFileSync(path.join(dir, "second.md"), requirement);
    const out = capture();
    const result = require("./requirements-import.js").run(["--dir", dir, "--source", "first.md", "--source", "second.md"], { log: out.log });
    assert.equal(result.code, 1);
    assert.match(out.text(), /duplicate requirement id REQ-001.*first.md and second.md/);
  });
});

test("Markdown findings retain ticket IDs and source-only findings without a requirement ID", () => {
  const board = { sections: [] };
  const finding = { severity: "warning", code: "source-hygiene", message: "Review source citation" };
  const audit = require("./requirements-conformance.js");
  const report = audit.buildConformanceReport(board, {}, [], {
    sourceFindings: [finding, { ...finding, ticket_id: "T-1" }, { ...finding, source: "URS.md" }],
  });
  const rendered = audit.renderMarkdown(report);
  assert.match(rendered, /WARNING T-1: source-hygiene/);
  assert.match(rendered, /WARNING URS.md: source-hygiene/);
  assert.match(rendered, /WARNING : source-hygiene/);

  const policy = require("./requirements-evidence-policy.js");
  const evidence = policy.analyzeEvidencePolicy(board, {}, []);
  assert.match(policy.renderMarkdown(evidence), /## Findings\nNone\./);
  assert.match(policy.renderMarkdown({ ...evidence, findings: [{ ...finding, ticket_id: "T-1" }] }), /WARNING T-1:/);

  const trace = require("./requirements-traceability.js");
  const matrix = trace.buildTraceabilityMatrix(board, {}, []);
  const missing = { kind: "ticket-without-requirement", ticket_id: "T-1" };
  assert.match(trace.renderMarkdown({ ...matrix, missing_links: [missing] }), /ticket-without-requirement: T-1/);
});
