"use strict";

// COORD-1099 (ADR 0036): the per-PR direct-impact selection, its fail-closed errors, its base-revision pinning and
// the PR stage that uses it.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { gitFixture } = require("./test-git-fixture.js");

const di = require("./direct-impact.js");
const tp = require("./test-policy.js");
const tpr = require("./test-policy-run.js");

const SCRIPTS = "coord/engine/scripts";
const SELF = fs.readFileSync(path.join(__dirname, "direct-impact.js"), "utf8");
const POLICY_TEXT = fs.readFileSync(path.join(__dirname, "..", "test-policy.json"), "utf8");
const DEFAULTS = tp.loadEngineDefaults();
const PR428 = JSON.parse(fs.readFileSync(path.join(__dirname, "__fixtures__", "pr428-changeset.json"), "utf8"));

function tmp(t, prefix = "coord1099-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    if (body === null) { fs.rmSync(path.join(root, rel), { force: true }); continue; }
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
}

function commit(root, files, message) {
  write(root, files);
  gitFixture(root, ["add", "-A"]);
  gitFixture(root, ["commit", "-q", "-m", message]);
  return gitFixture(root, ["rev-parse", "HEAD"]);
}

function repo(t, files) {
  const root = tmp(t);
  gitFixture(root, ["init", "-q"]);
  const base = commit(root, files, "base");
  return { root, base };
}

const inventoryOf = (...files) => ({ modules: [{ name: "core", files }] });

// A small tree: a.js is required by b.js; a.test.js requires a.js; c.test.js requires b.js (one hop); n.test.js names docs/x.json.
const TREE = {
  [`${SCRIPTS}/a.js`]: "module.exports = 1;\n",
  [`${SCRIPTS}/b.js`]: "module.exports = require('./a.js');\n",
  [`${SCRIPTS}/a.test.js`]: "require('./a.js');\n",
  [`${SCRIPTS}/c.test.js`]: "require('./b.js');\n",
  [`${SCRIPTS}/z.test.js`]: "// unrelated\n",
  [`${SCRIPTS}/n.test.js`]: "const f = 'docs/x.json';\n",
  [`${SCRIPTS}/closeout.test.js`]: "// cli suite\n",
  [`${SCRIPTS}/test-harness-guards.test.js`]: "// harness\n",
  [`${SCRIPTS}/check-template-sync.test.js`]: "// generated checker\n",
  [`${SCRIPTS}/guard-registry.test.js`]: "// guards\n",
  [`${SCRIPTS}/adr-validator.test.js`]: "// adr\n",
  "coord/scripts/documented-gov-verbs.test.js": "// docs\n",
  "docs/x.json": "{}\n",
  "docs/readme.md": "a\n",
  "docs/logo.png": "1",
  "coord/engine-pin.json": "{}\n",
};
for (const key of Object.keys(TREE)) if (key.endsWith(".test.js")) TREE[key] += 'test("a suite", () => {});\n';
const TREE_SUITES = Object.keys(TREE).filter((f) => f.endsWith(".test.js"));

function select(t, change, base = {}) {
  const { root, base: baseSha } = repo(t, { ...TREE, ...base });
  commit(root, change, "head");
  return { root, baseSha, sel: () => di.selectDirectImpact({ root, base: baseSha, inventory: inventoryOf(...TREE_SUITES) }) };
}

const reasonsOf = (sel) => Object.fromEntries(sel.selected.map((x) => [x.suite, x.reasons]));

test("COORD-1099 selection: a changed module selects its direct requirer and one hop through a production module, nothing else", (t) => {
  const { sel } = select(t, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n" });
  const r = reasonsOf(sel());
  assert.deepEqual(r[`${SCRIPTS}/a.test.js`], [`requires ${SCRIPTS}/a.js`]);
  assert.deepEqual(r[`${SCRIPTS}/c.test.js`], [`requires ${SCRIPTS}/b.js (requires ${SCRIPTS}/a.js)`]);
  assert.ok(!(`${SCRIPTS}/z.test.js` in r), "an unrelated suite is not selected");
  assert.ok(r[`${SCRIPTS}/closeout.test.js`], "an engine production change adds the CLI-integration suites");
  assert.equal(sel().mode, "DIRECT_IMPACT");
  assert.equal(sel().nothing_selected, null);
});

test("COORD-1099 selection: a changed test selects itself and the harness guards; a non-code file selects the suites that name it", (t) => {
  const changedTest = select(t, { [`${SCRIPTS}/z.test.js`]: "// changed\n" }).sel();
  assert.deepEqual(changedTest.selected.map((x) => x.suite).sort(), [`${SCRIPTS}/test-harness-guards.test.js`, `${SCRIPTS}/z.test.js`]);
  const named = select(t, { "docs/x.json": '{"a":1}\n' }).sel();
  assert.deepEqual(named.selected.map((x) => x.suite), [`${SCRIPTS}/n.test.js`]);
});

test("COORD-1099 selection: regenerated files select only their checkers; docs and ADRs select their checker suites", (t) => {
  const generated = select(t, { "coord/engine-pin.json": '{"a":1}\n' }).sel();
  assert.deepEqual(generated.selected.map((x) => x.suite), [`${SCRIPTS}/check-template-sync.test.js`]);
  assert.deepEqual(generated.generated, ["coord/engine-pin.json"]);
  const adr = select(t, { "coord/docs/decisions/0099-x.md": "x\n" }).sel();
  assert.deepEqual(adr.selected.map((x) => x.suite).sort(), [`${SCRIPTS}/adr-validator.test.js`, "coord/scripts/documented-gov-verbs.test.js"]);
  const guards = select(t, { "coord/engine/governance-guards.json": "{}\n" }).sel();
  assert.ok(guards.selected.some((x) => x.suite === `${SCRIPTS}/guard-registry.test.js`));
});

test("COORD-1099 selection: a rename considers the old path as well as the new one", (t) => {
  const { root, base } = repo(t, TREE);
  gitFixture(root, ["mv", `${SCRIPTS}/a.js`, `${SCRIPTS}/a2.js`]);
  gitFixture(root, ["commit", "-q", "-m", "rename"]);
  const sel = di.selectDirectImpact({ root, base, inventory: inventoryOf(...TREE_SUITES) });
  assert.deepEqual(sel.changes.map((c) => [c.status, c.old_path]), [["R", `${SCRIPTS}/a.js`]]);
  assert.ok(reasonsOf(sel)[`${SCRIPTS}/a.test.js`], "the suite that requires the old path is selected");
});

test("COORD-1099 fail closed: an unresolvable base, an unparsable diff and an empty change are errors, never a pass", (t) => {
  const { root, base } = repo(t, TREE);
  assert.throws(() => di.selectDirectImpact({ root, base: "does-not-exist", inventory: inventoryOf(...TREE_SUITES) }), di.DirectImpactError);
  assert.throws(() => di.selectDirectImpact({ root, base: null, inventory: inventoryOf(...TREE_SUITES) }), /no base revision/);
  assert.throws(() => di.selectDirectImpact({ root, base, inventory: inventoryOf(...TREE_SUITES) }), /no changed files/);
  assert.throws(() => di.parseNameStatus("Q\0x.js\0"), /cannot parse the diff/);
  assert.throws(() => di.parseNameStatus("M\0"), /a path is missing/);
  assert.deepEqual(di.parseNameStatus("M\0a.js\0R90\0old.js\0new.js\0"), [{ status: "M", path: "a.js", old_path: null }, { status: "R", path: "new.js", old_path: "old.js" }]);
});

test("COORD-1099 fail closed: an incomplete inventory is an error (none, empty, unreadable suite, changed test not listed)", (t) => {
  const { root, baseSha } = select(t, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n" });
  const run = (inventory) => di.selectDirectImpact({ root, base: baseSha, inventory });
  assert.throws(() => run({}), /missing or malformed/);
  assert.throws(() => run({ modules: [] }), /lists no suites/);
  assert.throws(() => run(inventoryOf(`${SCRIPTS}/ghost.test.js`)), /ghost\.test\.js is not readable/);
  const changed = select(t, { [`${SCRIPTS}/new.test.js`]: "// new\n" });
  assert.throws(() => di.selectDirectImpact({ root: changed.root, base: changed.baseSha, inventory: inventoryOf(...TREE_SUITES) }), /changed test .*new\.test\.js is not listed/);
});

test("COORD-1099 fail closed: zero suites for a code change is an error; a change with no code reports nothing selected distinctly", (t) => {
  const code = select(t, { [`${SCRIPTS}/lonely.js`]: "module.exports = 1;\n", [`${SCRIPTS}/a.js`]: "module.exports = 1;\n" });
  assert.throws(() => di.selectDirectImpact({ root: code.root, base: code.baseSha, inventory: inventoryOf(`${SCRIPTS}/z.test.js`) }), /zero suites are selected for a code change/);
  const picture = select(t, { "docs/logo.png": "2" }).sel();
  assert.equal(picture.selected_count, 0);
  assert.equal(picture.nothing_selected, "non-code-change");
});

// --- base-revision pinning -------------------------------------------------------------------------------------

const PROTECTED = `${SCRIPTS}/test-policy.test.js`;
const BASE_FILES = { ...TREE, [`${SCRIPTS}/direct-impact.js`]: SELF, "coord/engine/test-policy.json": POLICY_TEXT, [`${SCRIPTS}/test-policy.test.js`]: 'test("a protected suite, unchanged by the PR", () => {});\n' };

// A head selector that returns nothing, whatever the change is.
const EMPTY_SELECTOR = SELF.replace("function selectDirectImpact(", "function realSelect(")
  .replace("class DirectImpactError", "function selectDirectImpact(o) { const r = realSelect(o); return { ...r, selected: [], selected_count: 0, nothing_selected: null }; }\nclass DirectImpactError");

function load(t, source) {
  const dir = tmp(t, "coord1099-head-selector-");
  const file = path.join(dir, "direct-impact.js");
  fs.writeFileSync(file, source);
  return require(file);
}

function attack(t, headFiles) {
  const { root, base } = repo(t, BASE_FILES);
  commit(root, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n", ...headFiles }, "head");
  const pin = di.readPin(root, base);
  return { root, base, pin };
}

test("COORD-1099 pin: a base without the selector or without the pr mode has no pin (bootstrap), a malformed base policy is an error", (t) => {
  const bare = repo(t, TREE);
  assert.equal(di.readPin(bare.root, bare.base), null);
  const noMode = repo(t, { ...BASE_FILES, "coord/engine/test-policy.json": JSON.stringify({ stages: { pr: {} } }) });
  assert.equal(di.readPin(noMode.root, noMode.base), null);
  const broken = repo(t, { ...BASE_FILES, "coord/engine/test-policy.json": "{" });
  assert.throws(() => di.readPin(broken.root, broken.base), /not valid JSON/);
  const noConfig = repo(t, { ...BASE_FILES, "coord/engine/test-policy.json": JSON.stringify({ stages: { pr: { selection: "direct-impact" } } }) });
  assert.throws(() => di.readPin(noConfig.root, noConfig.base), /no direct_impact protected paths/);
});

test("COORD-1099 pin: a PR that empties its own selector still runs everything the base selector selects", (t) => {
  const { root, base, pin } = attack(t, { [`${SCRIPTS}/direct-impact.js`]: EMPTY_SELECTOR });
  const head = load(t, EMPTY_SELECTOR);
  assert.equal(head.selectDirectImpact({ root, base, inventory: inventoryOf(...TREE_SUITES, PROTECTED) }).selected_count, 0, "the attack selector selects nothing");
  const sel = head.pinnedSelection({ root, base, pin, inventory: inventoryOf(...TREE_SUITES, PROTECTED) });
  assert.ok(sel.selected.some((x) => x.suite === `${SCRIPTS}/a.test.js`), "the base selector's suite is still selected");
  assert.equal(sel.pin.head_selector_differs, true);
  assert.ok(sel.selected.every((x) => x.reasons.some((r) => r.startsWith("base selector: ") || r.startsWith("protected"))));
});

test("COORD-1099 pin: a PR that deletes the selector module is still selected by the base copy", (t) => {
  const { root, base, pin } = attack(t, { [`${SCRIPTS}/direct-impact.js`]: null });
  assert.equal(fs.existsSync(path.join(root, SCRIPTS, "direct-impact.js")), false);
  const sel = di.pinnedSelection({ root, base, pin, inventory: inventoryOf(...TREE_SUITES, PROTECTED) });
  assert.ok(sel.selected.some((x) => x.suite === `${SCRIPTS}/a.test.js`));
  assert.ok(sel.pin.protected_paths_changed.includes(`${SCRIPTS}/direct-impact.js`), "deleting the selector touches a protected path");
});

test("COORD-1099 pin: a PR that shrinks the protected list or the mode in the policy cannot, the base policy is the one read", (t) => {
  const weak = JSON.parse(POLICY_TEXT);
  weak.direct_impact.protected_paths = [];
  weak.direct_impact.protected_suites = [];
  weak.stages.pr.selection = "legacy";
  weak.selection.always_required_suites = [];
  const protectedSuite = "coord/engine/scripts/test-policy.test.js";
  const { root, base, pin } = attack(t, { "coord/engine/test-policy.json": JSON.stringify(weak) });
  assert.ok(pin.config.protected_paths.length > 0, "the pin carries the base's protected list");
  const sel = di.pinnedSelection({ root, base, pin, inventory: inventoryOf(...TREE_SUITES, protectedSuite) });
  assert.ok(sel.pin.protected_paths_changed.includes("coord/engine/test-policy.json"));
  assert.deepEqual(sel.selected.find((x) => x.suite === protectedSuite).reasons, ["protected surface changed (selector, policy, runner or workflow)"], "the unchanged protected suite is added by the base policy");
  const headPolicy = tp.effectivePolicy({ defaults: weak });
  const plan = tp.resolveStage({ root, stage: "pr", base, policy: headPolicy, config: {}, edition: "donor", landingGateFor: fakeGate(),
    triggerInputs: { landings: [], lastQualified: null } });
  assert.equal(plan.decision, "direct-impact", "the weakened head mode cannot switch the PR back to anything else");
  assert.ok(plan.checks.find((c) => c.id === "always-required-suites").suites.length >= 0);
  const required = DEFAULTS.selection.always_required_suites.filter((s) => fs.existsSync(path.join(root, s)));
  assert.deepEqual(plan.checks.find((c) => c.id === "always-required-suites").suites, required.sort(), "the base's always-required suites still run");
});

// One suite of each kind the base revision requires: protected, always-required, docs check, pinned-file check.
const REQUIRED_BY_KIND = { protected: PROTECTED, "always-required": `${SCRIPTS}/guard-registry.test.js`,
  "docs-check": "coord/scripts/documented-gov-verbs.test.js", "pinned-file check": `${SCRIPTS}/closeout.test.js` };
const ALL_SUITES = [...TREE_SUITES, PROTECTED];

function attackSuite(t, suite, kind) {
  const { root, base } = repo(t, BASE_FILES);
  const renamed = `${suite.replace(/\.test\.js$/, "")}-renamed.test.js`;
  if (kind === "rename") {
    gitFixture(root, ["mv", suite, renamed]);
    write(root, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n" });
    gitFixture(root, ["add", "-A"]);
    gitFixture(root, ["commit", "-q", "-m", "rename"]);
  } else {
    commit(root, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n", ...(kind === "delete" ? { [suite]: null } : {}), ...(kind === "empty" ? { [suite]: "// nothing is tested here\n" } : {}) }, "head");
  }
  const files = ALL_SUITES.filter((f) => (kind === "rename" ? f !== suite : kind === "delete" || kind === "exclude" ? f !== suite : true)).concat(kind === "rename" ? [renamed] : []);
  return () => di.pinnedSelection({ root, base, pin: di.readPin(root, base), inventory: inventoryOf(...files) });
}

for (const [kind, suite] of Object.entries(REQUIRED_BY_KIND)) {
  test(`COORD-1099 pin: a PR that deletes, renames, excludes from the runner inventory or empties the ${kind} suite fails the check, with no protected path changed`, (t) => {
    const expected = { delete: /\(deleted\)/, rename: /\(renamed to .*-renamed\.test\.js\)/, exclude: /\(not in the runner inventory\)/, empty: /\(no tests\)/ };
    for (const attack of ["delete", "rename", "exclude", "empty"]) {
      assert.throws(attackSuite(t, suite, attack), (e) => e instanceof di.DirectImpactError && e.message.includes(suite) && expected[attack].test(e.message) && /missing or empty on the head/.test(e.message), `${attack} ${suite}`);
    }
    assert.doesNotThrow(attackSuite(t, suite, "none"), "an untouched required suite is accepted");
  });
}

test("COORD-1099 pin: a deleted or renamed-away test file is reported in the plan output and never silently dropped from the radius", (t) => {
  const { root, base } = repo(t, BASE_FILES);
  gitFixture(root, ["rm", "-q", `${SCRIPTS}/z.test.js`]);
  write(root, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n" });
  gitFixture(root, ["add", "-A"]);
  gitFixture(root, ["commit", "-q", "-m", "delete a suite"]);
  const plan = tp.resolveStage({ root, stage: "pr", base, policy: tp.effectivePolicy({ defaults: DEFAULTS }), config: {}, edition: "donor", landingGateFor: fakeGate(), triggerInputs: { landings: [] } });
  assert.deepEqual(plan.direct_impact.deleted_tests, [`${SCRIPTS}/z.test.js`]);
  assert.deepEqual(plan.direct_impact.widened_for, [], "z.test.js covers no module this change touches");
  assert.match(tp.formatPlan(plan), /1 test file\(s\) deleted or renamed away: .*z\.test\.js/);
});

test("COORD-1099 pin: a base selector that fails to load or a head selector that throws fails the PR check", (t) => {
  const { root, base, pin } = attack(t, {});
  assert.throws(() => di.pinnedSelection({ root, base, pin: { ...pin, source: "this is not javascript (" }, inventory: inventoryOf(...TREE_SUITES, PROTECTED) }), /base selector cannot be loaded/);
  assert.throws(() => di.pinnedSelection({ root, base: "does-not-exist", pin, inventory: inventoryOf(...TREE_SUITES, PROTECTED) }), di.DirectImpactError);
});

// --- the PR stage ----------------------------------------------------------------------------------------------

function fakeGate(over = {}) {
  return () => ({
    selection: { tier: "T2", decision: "full", categories: ["engine-module"], fallback_reasons: [{ code: "t2_surface" }, { code: "core_surface" }],
      selected: Array.from({ length: 352 }, (_, i) => ({ suite: `s${i}.test.js` })), omitted: [], suites_total: 469, ...over.selection },
    wouldGate: { gate: "full", reason: "T2 changes always run the full relevant gate", ...over.wouldGate },
  });
}

// PR 428 replayed as DATA: the recorded 37-path change set applied to a fixture whose base carries the pinned selector.
const SUITE = 'test("a suite", () => {});\n';
function pr428Repo(t) {
  const files = {};
  const suites = [];
  for (const { status, path: p } of PR428.changes) {
    if (status !== "A") files[p] = "module.exports = 1;\n";
    if (p.endsWith(".test.js")) suites.push(p);
  }
  const dependent = `${SCRIPTS}/worktree-dependent.test.js`;
  const unrelated = Array.from({ length: 40 }, (_, i) => `${SCRIPTS}/unrelated-${i}.test.js`);
  Object.assign(files, { [dependent]: "require('./worktree-ops.js');\n" }, Object.fromEntries(unrelated.map((u) => [u, "// no link\n"])),
    { [`${SCRIPTS}/direct-impact.js`]: SELF, "coord/engine/test-policy.json": POLICY_TEXT, [`${SCRIPTS}/closeout.test.js`]: SUITE, [`${SCRIPTS}/test-harness-guards.test.js`]: SUITE });
  const { root, base } = repo(t, files);
  const head = {};
  for (const { status, path: p } of PR428.changes) head[p] = status === "D" ? null : `module.exports = 2; // ${status}\n`;
  commit(root, head, "head");
  return { root, base, dependent, unrelated, changedSuites: suites };
}

test("COORD-1099 PR 428 replay (change set as data, fixture repo): the PR stage resolves to direct-impact, never full, with the triggers reported and not enforced", (t) => {
  const { root, base, dependent, unrelated, changedSuites } = pr428Repo(t);
  const inputs = { landings: Array.from({ length: 516 }, (_, i) => ({ ticket: `T-${i}`, recorded_at: "2026-11-20T00:00:00.000Z" })), lastQualified: null };
  const plan = tp.resolveStage({ root, stage: "pr", base, policy: tp.effectivePolicy({ defaults: DEFAULTS }), config: {}, edition: "donor", landingGateFor: fakeGate(), triggerInputs: inputs });
  assert.equal(plan.decision, "direct-impact");
  assert.deepEqual(plan.reasons, []);
  assert.equal(plan.qualifies, false);
  assert.equal(plan.coverage, "advisory");
  assert.ok(!plan.checks.some((c) => c.id === "full-suite" || (c.args || []).includes("--engine-coverage")), "no full suite and no coverage ratchet");
  const planned = new Set(plan.checks.flatMap((c) => c.suites || []));
  for (const s of changedSuites) assert.ok(planned.has(s), `${s}: a changed test runs`);
  assert.ok(planned.has(dependent), "a suite that directly requires a changed module runs");
  for (const u of unrelated) assert.ok(!planned.has(u), `${u}: an unrelated suite does not run`);
  assert.deepEqual(plan.full_suite_triggers.fired, ["counter", "radius", "core"], "the triggers that fired on PR 428 are still reported");
  assert.equal(plan.full_suite_triggers.enforced, false);
  assert.equal(plan.direct_impact.changes, PR428.changes.length);
  assert.equal(plan.direct_impact.selected_count, plan.direct_impact.selected.length);
  assert.match(tp.formatPlan(plan), /decision=direct-impact/);
  assert.match(tp.formatPlan(plan), /direct-impact: radius=\d+\/\d+ suites/);
});

test("COORD-1099 PR 428 replay: the same change set against a base WITHOUT the pinned selector keeps the old full gate (this PR's own bootstrap)", (t) => {
  const { root, base } = pr428Repo(t);
  // a base commit that predates the selector: same tree minus the module
  const old = repo(t, { ...TREE });
  commit(old.root, Object.fromEntries(PR428.changes.filter((c) => c.status !== "D").map((c) => [c.path, "x\n"])), "head");
  const plan = tp.resolveStage({ root: old.root, stage: "pr", base: old.base, policy: tp.effectivePolicy({ defaults: DEFAULTS }), config: {}, edition: "donor", landingGateFor: fakeGate(), triggerInputs: { landings: [], lastQualified: null } });
  assert.equal(plan.decision, "full");
  assert.match(plan.reasons[0], /t2-change/);
  assert.ok(base && root, "the pinned fixture exists");
});

test("COORD-1099 run handler: a change with no code that no suite reaches is announced as NOTHING SELECTED and still passes only through the mandatory checks", (t) => {
  const { root, base } = repo(t, { ...BASE_FILES, "docs/logo.png": "1", "release/build-public-release.sh": "#!/bin/sh\nexit 0\n", [`${SCRIPTS}/z.test.js`]: "// unrelated\n" });
  commit(root, { "docs/logo.png": "2" }, "head");
  const logs = [];
  const ledger = path.join(tmp(t), "ledger");
  const run = ({ plan }) => ({ report: { result: "pass", results: [], metrics: { feedback_ms: 1 }, plan }, manifest: {}, manifestFile: "m.json" });
  const cmd = tpr.createTestPolicyCommands({ root, fail: (m) => { throw new Error(m); }, log: (x) => logs.push(x), env: {}, ledgerDir: ledger, readBoard: () => ({ metadata: {} }), run, landingGateFor: fakeGate() });
  const report = cmd("run", ["--stage", "pr", "--base", base, "--out", path.join(tmp(t), "out")]);
  assert.equal(report.result, "pass");
  const text = logs.join("");
  assert.match(text, /decision=direct-impact/);
  assert.match(text, /test-policy: NOTHING SELECTED by the direct-impact radius \(non-code-change\)/);
  assert.match(text, /direct-impact: radius=0\/\d+ suites/);
  assert.match(text, /NOTHING SELECTED by the radius \(non-code-change\)/);
});

test("COORD-1099 PR stage: the developer stage and the urgent-release trigger are unchanged (T2 still runs full there)", (t) => {
  const { root, base } = pr428Repo(t);
  const policy = tp.effectivePolicy({ defaults: DEFAULTS });
  const dev = tp.resolveStage({ root, stage: "developer", base, policy, config: {}, edition: "donor", landingGateFor: fakeGate(), triggerInputs: { landings: [] } });
  assert.equal(dev.decision, "full");
  const urgent = tp.resolveStage({ root, stage: "pr", base, trigger: "urgent-release", policy, config: {}, edition: "donor", landingGateFor: fakeGate(), triggerInputs: { landings: [] } });
  assert.equal(urgent.decision, "full");
  const noBase = tp.resolveStage({ root, stage: "pr", policy, config: {}, edition: "donor", landingGateFor: fakeGate(), triggerInputs: { landings: [] } });
  assert.equal(noBase.decision, "full", "no --base: the blast radius cannot be established, so the full suite runs");
});

test("COORD-1099 PR stage: the shipped policy keeps the PR on direct-impact with the full suite only on urgent-release", () => {
  assert.equal(DEFAULTS.stages.pr.selection, "direct-impact");
  assert.deepEqual(DEFAULTS.stages.pr.full_on, ["urgent-release"]);
  assert.deepEqual(DEFAULTS.stages.pr.full_on_without_pinned_selector, ["urgent-release", "t2-change", "selection-fallback"]);
  assert.equal(DEFAULTS.stages.pr.coverage, "advisory");
  assert.deepEqual(DEFAULTS.stages.developer.full_on, ["urgent-release", "t2-change", "selection-fallback"], "the developer stage is not part of this change");
  // Release cuts do not ship the donor-only release/ suites; the donor must still carry every protected suite.
  const workspace = path.join(__dirname, "..", "..", "..");
  const donorTree = fs.existsSync(path.join(workspace, "release", "build-public-release.sh"));
  for (const p of DEFAULTS.direct_impact.protected_suites) {
    if (!donorTree && p.startsWith("release/")) continue;
    assert.ok(fs.existsSync(path.join(workspace, p)), `${p} exists`);
  }
  assert.equal(DEFAULTS.full_suite_triggers.landed_tickets, 10);
  assert.equal(DEFAULTS.full_suite_triggers.radius_percent, 70);
});

// --- the run and the report ------------------------------------------------------------------------------------

const planWith = (over = {}) => ({ decision: "direct-impact", checks: [{ id: "selected-suites", suites: ["a.test.js"] }], direct_impact: { nothing_selected: null, selected_count: 1 }, ...over });
const CENSUS = { "a.test.js": { pass: 3, fail: 0, skip: 0, todo: 0 } };
const reportWith = (over = {}) => ({ result: "pass", plan: planWith(), results: [{ id: "engine-suites", result: "pass", totals: { tests: 3 }, file_census: CENSUS }], ...over });

test("COORD-1099 run: an empty selection for a code change, a carried full suite or a run that executed no test is refused", () => {
  assert.deepEqual(tpr.directImpactRefusals({ plan: planWith(), results: [{ id: "engine-suites", totals: { tests: 3 }, file_census: CENSUS }] }), []);
  assert.match(tpr.directImpactRefusals({ plan: planWith({ checks: [] }), results: [] })[0], /nothing ran/);
  assert.deepEqual(tpr.directImpactRefusals({ plan: planWith({ checks: [], direct_impact: { nothing_selected: "non-code-change" } }), results: [] }), []);
  assert.match(tpr.directImpactRefusals({ plan: planWith({ checks: [{ id: "full-suite" }, { id: "x", suites: ["a"] }] }), results: [{ id: "engine-suites", totals: { tests: 1 }, file_census: CENSUS }] }).join(), /must not carry the full suite/);
  assert.match(tpr.directImpactRefusals({ plan: planWith(), results: [{ id: "engine-suites", totals: { tests: 0 } }] })[0], /executed no test/);
  assert.deepEqual(tpr.directImpactRefusals({ plan: { decision: "full", checks: [] }, results: [] }), []);
});

test("COORD-1099 report: a failing selected suite fails the PR check; verify-report refuses every unsafe shape and prints nothing-selected distinctly", (t) => {
  assert.deepEqual(di.verifyReport(reportWith()), []);
  assert.match(di.verifyReport(reportWith({ result: "fail", results: [{ id: "engine-suites", result: "fail", totals: { tests: 3 } }] })).join(), /did not pass.*engine-suites did not pass/);
  assert.match(di.verifyReport({ plan: { decision: "full" } })[0], /not a direct-impact PR decision/);
  assert.match(di.verifyReport(reportWith({ plan: planWith({ checks: [] }) }))[0], /nothing ran/);
  assert.match(di.verifyReport(reportWith({ results: [{ id: "engine-suites", result: "pass", totals: { tests: 0 } }] })).join(), /did not execute any test/);
  assert.match(di.verifyReport(reportWith({ results: [{ id: "engine-suites", result: "pass", totals: { tests: 1 } }, { id: "full-suite", result: "pass" }] })).join(), /must not run the full suite/);
  const dir = tmp(t);
  const file = path.join(dir, "r.json");
  const out = [];
  const realOut = process.stdout.write;
  const realErr = process.stderr.write;
  process.stdout.write = (s) => { out.push(String(s)); return true; };
  process.stderr.write = (s) => { out.push(String(s)); return true; };
  try {
    fs.writeFileSync(file, JSON.stringify(reportWith({ plan: planWith({ checks: [], direct_impact: { nothing_selected: "non-code-change" } }), results: [] })));
    assert.equal(di.main(["verify-report", "--report", file]), 0);
    fs.writeFileSync(file, JSON.stringify(reportWith()));
    assert.equal(di.main(["verify-report", "--report", file]), 0);
    fs.writeFileSync(file, JSON.stringify(reportWith({ result: "fail" })));
    assert.equal(di.main(["verify-report", "--report", file]), 1);
    assert.equal(di.main(["verify-report", "--report", path.join(dir, "missing.json")]), 1);
    assert.equal(di.main(["bogus"]), 2);
    const { root, base } = repo(t, TREE);
    assert.equal(di.main(["select", "--root", root, "--base", base]), 1, "an empty change fails closed through the CLI");
  } finally {
    process.stdout.write = realOut;
    process.stderr.write = realErr;
  }
  const text = out.join("");
  assert.match(text, /NOTHING SELECTED \(non-code-change\)/);
  assert.match(text, /1 suites selected and run/);
});

// A suite that covers module a.js is deleted or renamed away in the same PR that changes a.js: the run widens to every
// suite that reaches a.js at any depth (the radius itself stops after one hop), never to fewer.
const DEEP = { [`${SCRIPTS}/d.js`]: "module.exports = require('./b.js');\n", [`${SCRIPTS}/e.test.js`]: `require('./d.js');\n${SUITE}` };
function removal(t, headChange) {
  const { root, base } = repo(t, { ...BASE_FILES, ...DEEP });
  commit(root, headChange, "head");
  const present = Object.keys({ ...BASE_FILES, ...DEEP, ...headChange }).filter((f) => f.endsWith(".test.js") && fs.existsSync(path.join(root, f)));
  return di.pinnedSelection({ root, base, pin: di.readPin(root, base), inventory: inventoryOf(...present) });
}

test("COORD-1099 pin: deleting or renaming away a suite that covers a module the PR also changes widens the run to every suite that reaches the module", (t) => {
  const E = `${SCRIPTS}/e.test.js`;
  const control = removal(t, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n" });
  assert.ok(!control.selected.some((x) => x.suite === E), "without a removed suite the radius stops after one hop");
  assert.deepEqual(control.pin.widened_for, []);
  for (const [label, change] of [["deleted", { [`${SCRIPTS}/a.test.js`]: null }], ["renamed to a non-suite name", { [`${SCRIPTS}/a.test.js`]: null, [`${SCRIPTS}/a.spec.js`]: "require('./a.js');\n" }]]) {
    const sel = removal(t, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n", ...change });
    const widened = sel.selected.find((x) => x.suite === E);
    assert.ok(widened, `${label}: the deep requirer is selected`);
    assert.ok(widened.reasons.some((r) => /^widened: .*a\.test\.js was deleted or renamed away.*a\.js/.test(r)), `${label}: the reason names the removed suite and the module`);
    assert.deepEqual(sel.pin.widened_for, [{ suite: `${SCRIPTS}/a.test.js`, modules: [`${SCRIPTS}/a.js`] }]);
    assert.ok(sel.selected_count > control.selected_count);
  }
});

test("COORD-1099 pin: a removed suite whose module the PR does not change widens nothing, and the removal is still reported", (t) => {
  const sel = removal(t, { [`${SCRIPTS}/a.test.js`]: null, "docs/readme.md": "b\n" });
  assert.deepEqual(sel.pin.widened_for, []);
  assert.deepEqual(sel.deleted_tests, [`${SCRIPTS}/a.test.js`]);
});

test("COORD-1099 pin: a removed suite the base cannot show fails closed instead of narrowing the run", (t) => {
  const { root, base } = repo(t, { ...BASE_FILES, ...DEEP });
  commit(root, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n", [`${SCRIPTS}/a.test.js`]: null }, "head");
  const present = Object.keys({ ...BASE_FILES, ...DEEP }).filter((f) => f.endsWith(".test.js") && f !== `${SCRIPTS}/a.test.js`);
  assert.throws(() => di.pinnedSelection({ root, base, pin: di.readPin(root, base), inventory: inventoryOf(...present), baseText: () => null }), /cannot be computed/);
});

test("COORD-1099 pin: the plan output names the removed suites that widened the run", (t) => {
  const { root, base } = repo(t, { ...BASE_FILES, ...DEEP });
  commit(root, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n", [`${SCRIPTS}/a.test.js`]: null }, "head");
  const plan = tp.resolveStage({ root, stage: "pr", base, policy: tp.effectivePolicy({ defaults: DEFAULTS }), config: {}, edition: "donor", landingGateFor: fakeGate(), triggerInputs: { landings: [] } });
  assert.deepEqual(plan.direct_impact.widened_for, [{ suite: `${SCRIPTS}/a.test.js`, modules: [`${SCRIPTS}/a.js`] }]);
  assert.match(tp.formatPlan(plan), /widened for 1 removed suite\(s\) covering changed modules: .*a\.test\.js \(.*a\.js\)/);
  assert.ok(plan.checks.flatMap((c) => c.suites || []).includes(`${SCRIPTS}/e.test.js`));
});

// F1: a removed suite that reached the changed module through a production hop (any depth) still widens the run.
test("COORD-1099 pin: a removed suite that reached the changed module through a production module still widens the run, at any depth", (t) => {
  const E = `${SCRIPTS}/e.test.js`;
  const files = { ...DEEP, [`${SCRIPTS}/g.js`]: "module.exports = require('./d.js');\n",
    [`${SCRIPTS}/h.test.js`]: `require('./g.js');\n${SUITE}` };
  // h.test.js reaches a.js only through g.js, d.js and b.js: three production hops.
  const { root, base } = repo(t, { ...BASE_FILES, ...files });
  commit(root, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n", [`${SCRIPTS}/h.test.js`]: null }, "head");
  const present = Object.keys({ ...BASE_FILES, ...files }).filter((f) => f.endsWith(".test.js") && f !== `${SCRIPTS}/h.test.js`);
  const sel = di.pinnedSelection({ root, base, pin: di.readPin(root, base), inventory: inventoryOf(...present) });
  assert.deepEqual(sel.pin.widened_for, [{ suite: `${SCRIPTS}/h.test.js`, modules: [`${SCRIPTS}/a.js`] }]);
  assert.ok(sel.selected.some((x) => x.suite === E), "every suite that reaches the module is added");
});

// F2: static and dynamic evidence that a selected suite really passed a test.
test("COORD-1099 tests: comments, strings, skipped and todo tests and describe alone are not tests", () => {
  const live = ["test('x', () => {});", "it('x', () => {});", "test.only('x', () => {});", "const { test } = require('node:test');\ntest\n('x', () => {});"];
  for (const text of live) assert.equal(di.hasLiveTests(text), true, text);
  const hollow = ["// test('x', () => {});", "/* it('x') */", "const s = 'it(';", "const s = `test(${1})`;", "test.skip('x', () => {});",
    "test.todo('x');", "describe('x', () => {});", "tap.test('x', () => {});", "", "// test(\n"];
  for (const text of hollow) assert.equal(di.hasLiveTests(text), false, JSON.stringify(text));
  assert.equal(di.hasLiveTests("const s = 'a // b';\ntest('x', () => {});"), true, "a // inside a string is not a comment");
  assert.equal(di.hasLiveTests("const a = [...b.matchAll(/\"([^\"]+)\"/g)];\ntest('x', () => {});"), true, "quotes inside a regex literal");
  assert.equal(di.hasLiveTests("const r = /[/']/;\ntest('x', () => {});"), true, "a slash and quote inside a regex class");
  assert.equal(di.hasLiveTests("const q = a / b; const s = 'x';\ntest('x', () => {});"), true, "division is not a regex");
  assert.equal(di.hasLiveTests("function f(x) {\n  return /require\\([\"']node:test[\"']\\)/.test(x);\n}\ntest('x', () => {});"), true, "a regex after return");
  assert.equal(di.hasLiveTests("const r = /test(/;"), false, "a test( inside a regex literal is not a test");
});

test("COORD-1099 pin: a required suite that is skipped, commented out or only mentions a test is reported as having no tests", (t) => {
  for (const body of ["const test = require('node:test');\ntest.skip('x', () => {});\n", "// test('x', () => {});\n", "const s = 'it(';\n", "\n"]) {
    const { root, base } = repo(t, BASE_FILES);
    commit(root, { [PROTECTED]: body, [`${SCRIPTS}/a.js`]: "module.exports = 2;\n" }, "head");
    assert.throws(() => di.pinnedSelection({ root, base, pin: di.readPin(root, base), inventory: inventoryOf(...TREE_SUITES, PROTECTED) }),
      /no tests/, JSON.stringify(body));
  }
});

test("COORD-1099 report: every planned suite must have passed a test; only a base-listed suite may pass none", () => {
  const planned = { ...planWith({ checks: [{ id: "selected-suites", suites: ["a.test.js", "b.test.js"] }] }) };
  const census = (over) => ({ "a.test.js": { pass: 2, fail: 0, skip: 0, todo: 0 }, "b.test.js": { pass: 1, fail: 0, skip: 0, todo: 0 }, ...over });
  const report = (c, allowed) => reportWith({ plan: { ...planned, direct_impact: { ...planned.direct_impact, no_pass_allowed: allowed } },
    results: [{ id: "engine-suites", result: "pass", totals: { tests: 5 }, file_census: c }] });
  assert.deepEqual(di.verifyReport(report(census())), []);
  assert.match(di.verifyReport(report(census({ "b.test.js": { pass: 0, fail: 0, skip: 4, todo: 0 } }))).join(), /b\.test\.js passed no test/);
  const missing = census();
  delete missing["b.test.js"];
  assert.match(di.verifyReport(report(missing)).join(), /b\.test\.js passed no test/);
  assert.match(di.verifyReport(report(null)).join(), /no per-suite test census/);
  assert.deepEqual(di.verifyReport(report(census({ "b.test.js": { pass: 0, fail: 0, skip: 4, todo: 0 } }), ["b.test.js"])), []);
  assert.match(di.verifyReport(report(census({ "b.test.js": { pass: 0, fail: 0, skip: 4, todo: 0 } }), ["a.test.js"])).join(), /b\.test\.js/);
});

test("COORD-1099 census reporter: records passed, skipped and failed tests per file, given relative subdirectory paths", (t) => {
  const dir = tmp(t);
  const suites = {
    "sub/ok.test.js": "const test = require('node:test');\ntest('a', () => {});\ntest.skip('b', () => {});\n",
    "sub/nested.test.js": "const test = require('node:test');\ntest('outer', async (t) => { await t.test('inner', () => {}); });\n",
    "sub/hollow.test.js": "const test = require('node:test');\ntest.skip('b', () => {});\n",
    "sub/empty.test.js": "",
    "sub/d\u00e9/vide.test.js": "",
    "sub/exits.test.js": "process.exit(0);\n",
    "sub/crash.test.js": "throw new Error('boom');\n",
    "sub/first.test.js": "require('node:test')('real test on line 1', () => {});\n",
  };
  for (const [file, text] of Object.entries(suites)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  fs.symlinkSync(path.join(dir, "sub"), path.join(dir, "link"));
  const census = path.join(dir, "census.ndjson");
  const { spawnSync } = require("node:child_process");
  const reporter = path.join(__dirname, "test-file-census-reporter.js");
  const run = spawnSync(process.execPath, ["--test", `--test-reporter=${reporter}`, `--test-reporter-destination=${path.join(dir, "sink")}`,
    ...Object.keys(suites), "link/empty.test.js"], { cwd: dir, env: { ...process.env, NODE_TEST_CONTEXT: undefined, COORD_TEST_FILE_CENSUS: census }, encoding: "utf8" });
  assert.equal(run.status, 1, "the crashing file fails the run");
  const got = JSON.parse(fs.readFileSync(census, "utf8").trim().split("\n").pop());
  assert.deepEqual(got["sub/ok.test.js"], { pass: 1, fail: 0, skip: 1, todo: 0 });
  assert.ok(got["sub/nested.test.js"].pass >= 2, "subtests are tests");
  assert.deepEqual(got["sub/hollow.test.js"], { pass: 0, fail: 0, skip: 1, todo: 0 });
  assert.ok(got["sub/crash.test.js"].fail > 0, "a file that crashes is counted as a failure, not hidden");
  assert.equal(got["sub/first.test.js"].pass, 1, "a real test on line 1 is still a test");
  const none = ["sub/empty.test.js", "sub/d\u00e9/vide.test.js", "sub/exits.test.js", "link/empty.test.js"];
  for (const file of none) assert.ok(!(file in got), `${file}: node's file-level event for a file with no test is not a test`);
  const planned = [...none, "sub/hollow.test.js", "sub/crash.test.js"];
  assert.equal(di.censusProblems({ planned, census: got }).length, planned.length, "no real passing test: skipped, empty, exiting and crashing alike");
  assert.deepEqual(di.censusProblems({ planned: ["sub/ok.test.js", "sub/nested.test.js", "sub/first.test.js"], census: got }), []);
});

// F3: git ls-files -z, so a production module with a non-ASCII or quoted name is seen.
test("COORD-1099 selection: a production module with a non-ASCII or quote in its name still selects the suite that chains through it", (t) => {
  for (const name of ["cafe", "caf\u00e9", "we ird"]) {
    const { root, base } = repo(t, { ...TREE, [`${SCRIPTS}/${name}.js`]: "require('./a.js');\nmodule.exports = {};\n",
      [`${SCRIPTS}/zz-${name}.test.js`]: `require('./${name}.js');\n${SUITE}` });
    commit(root, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n" }, "head");
    const sel = di.selectDirectImpact({ root, base, inventory: inventoryOf(...TREE_SUITES, `${SCRIPTS}/zz-${name}.test.js`) });
    assert.ok(sel.selected.some((x) => x.suite === `${SCRIPTS}/zz-${name}.test.js`), name);
  }
});

// F4: executable and configuration files are code; nothing silently "non-code".
test("COORD-1099 selection: a changed shell, TypeScript, Python or YAML file that no suite names fails closed; one a suite names is selected", (t) => {
  for (const file of ["scripts/run.sh", "tools/x.ts", "tools/y.py", "ci/z.yml", "ci/z.yaml", "tools/t.toml"]) {
    assert.throws(() => select(t, { [file]: "x\n" }).sel(), /zero suites are selected for a code change/, file);
  }
  const named = select(t, { "scripts/run.sh": "changed\n" }, { "scripts/run.sh": "x\n", [`${SCRIPTS}/n.test.js`]: `const f = 'scripts/run.sh';\n${SUITE}` });
  assert.ok(named.sel().selected.some((x) => x.suite === `${SCRIPTS}/n.test.js`));
  assert.doesNotThrow(() => select(t, { "docs/readme.md": "b\n" }).sel(), "a document is not code");
  assert.equal(select(t, { "coord/engine-pin.json": "{\"a\":1}\n" }).sel().nothing_selected, null, "a regenerated file selects its checkers");
  assert.equal(select(t, { ".github/workflows/x.yml": "on: push\n" }).sel().nothing_selected, "non-code-change", "workflows are covered by the protected-path rule, not by zero-suite");
});

// F5: tests outside the runner's inventory and product-repository changes.
test("COORD-1099 selection: a changed test outside the runner inventory, or under an ignored product prefix, does not make the check throw", (t) => {
  const { root, base } = repo(t, { ...TREE, "packages/x/foo.test.js": SUITE, "frontend/app/b.test.js": SUITE, "frontend/app/b.js": "1\n" });
  commit(root, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n", "packages/x/foo.test.js": `${SUITE}// c\n`, "frontend/app/b.test.js": `${SUITE}// c\n` }, "head");
  const sel = di.selectDirectImpact({ root, base, inventory: inventoryOf(...TREE_SUITES) });
  assert.ok(sel.selected_count > 0);
  assert.throws(() => di.selectDirectImpact({ root, base, inventory: inventoryOf(...TREE_SUITES, `${SCRIPTS}/q.test.js`) }), /not readable/);
  commit(root, { [`${SCRIPTS}/unlisted.test.js`]: SUITE }, "an engine test the inventory forgot");
  assert.throws(() => di.selectDirectImpact({ root, base, inventory: inventoryOf(...TREE_SUITES) }), /changed test .* is not listed/);
  const only = repo(t, { ...TREE, "frontend/app/zq.js": "1\n" });
  commit(only.root, { "frontend/app/zq.js": "2\n" }, "head");
  assert.throws(() => di.selectDirectImpact({ root: only.root, base: only.base, inventory: inventoryOf(...TREE_SUITES) }), /zero suites/);
  assert.equal(di.selectDirectImpact({ root: only.root, base: only.base, inventory: inventoryOf(...TREE_SUITES), ignorePrefixes: ["frontend/"] }).nothing_selected, "non-code-change");
});

test("COORD-1099 report: a product-only pull request is accepted only when every planned product check passed", () => {
  const plan = { decision: "product", checks: [{ id: "product-tests", repo: "F", target: "F:test", command: "npm test", cwd: "frontend" }] };
  const report = (over = {}) => ({ result: "pass", plan, results: [{ id: "F:test", kind: "command", result: "pass" }], ...over });
  assert.deepEqual(di.verifyReport(report()), []);
  assert.match(di.verifyReport(report({ result: "fail", results: [{ id: "F:test", result: "fail" }] })).join(), /did not pass/);
  assert.match(di.verifyReport(report({ results: [] })).join(), /F:test did not pass/);
  assert.match(di.verifyReport(report({ plan: { decision: "product", checks: [] } })).join(), /nothing ran/);
  assert.match(di.verifyReport(report({ plan: { decision: "product", checks: [{ id: "product-tests", unconfigured: true }] } })).join(), /not configured/);
});

test("COORD-1099 pin: the base policy's no_pass_allowed must be a list of suite paths", (t) => {
  const withAllowed = (value) => {
    const policy = JSON.parse(POLICY_TEXT);
    policy.direct_impact.no_pass_allowed = value;
    const { root, base } = repo(t, { ...BASE_FILES, "coord/engine/test-policy.json": JSON.stringify(policy) });
    return () => di.readPin(root, base);
  };
  assert.deepEqual(withAllowed(["coord/a.test.js"])().config.no_pass_allowed, ["coord/a.test.js"]);
  assert.throws(withAllowed("coord/a.test.js"), /no_pass_allowed must be a list/);
  assert.throws(withAllowed([1]), /no_pass_allowed must be a list/);
});

test("COORD-1099 pin: the no-pass allowance in the plan comes from the BASE policy, never from the head's", (t) => {
  const withAllowed = (list) => {
    const policy = JSON.parse(POLICY_TEXT);
    policy.direct_impact.no_pass_allowed = list;
    return JSON.stringify(policy);
  };
  const { root, base } = repo(t, { ...BASE_FILES, "coord/engine/test-policy.json": withAllowed(["coord/a.test.js"]) });
  commit(root, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n", "coord/engine/test-policy.json": withAllowed(["coord/a.test.js", "coord/z.test.js"]) }, "head");
  const sel = di.pinnedSelection({ root, base, pin: di.readPin(root, base), inventory: inventoryOf(...TREE_SUITES, PROTECTED) });
  assert.deepEqual(sel.pin.no_pass_allowed, ["coord/a.test.js"]);
  const headPolicy = tp.effectivePolicy({ defaults: DEFAULTS });
  headPolicy.direct_impact = { ...headPolicy.direct_impact, no_pass_allowed: ["coord/z.test.js"] };
  const plan = tp.resolveStage({ root, stage: "pr", base, policy: headPolicy, config: {}, edition: "donor", landingGateFor: fakeGate(), triggerInputs: { landings: [] } });
  assert.deepEqual(plan.direct_impact.no_pass_allowed, ["coord/a.test.js"]);
});

// Runs the reporter in this process over `events`, with the cwd and COORD_TEST_FILE_CENSUS it reads; returns what it recorded.
async function runCensusReporter(t, dir, events) {
  const census = path.join(dir, "census.ndjson");
  const reporter = require("./test-file-census-reporter.js");
  const before = process.cwd();
  const saved = process.env.COORD_TEST_FILE_CENSUS;
  process.chdir(dir);
  process.env.COORD_TEST_FILE_CENSUS = census;
  try {
    for await (const chunk of reporter((async function* () { yield* events; })())) assert.fail(`unexpected output ${chunk}`);
  } finally {
    process.chdir(before);
    if (saved === undefined) delete process.env.COORD_TEST_FILE_CENSUS;
    else process.env.COORD_TEST_FILE_CENSUS = saved;
  }
  return JSON.parse(fs.readFileSync(census, "utf8"));
}

test("COORD-1099 census reporter: only an event that is node's file-level entry by identity is skipped", async (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "sub", "x.test.js");
  const event = (name, over = {}, type = "test:pass") => ({ type, data: { name, file, nesting: 0, line: 1, column: 1, ...over } });
  const events = [
    event("sub/x.test.js"),
    event("a real test that is first on the first line"),
    event("sub/x.test.js", { line: 4 }),
    event("sub/x.test.js", { column: 9 }),
    event("sub/x.test.js", { nesting: 1 }),
    event("../elsewhere/x.test.js"),
    event("sub/x.test.js", {}, "test:fail"),
  ];
  const counted = await runCensusReporter(t, dir, events);
  assert.deepEqual(counted["sub/x.test.js"], { pass: 5, fail: 1, skip: 0, todo: 0 }, "five real passes (the file-level pass is skipped) and the failure");
});

test("COORD-1099 census reporter: other events, suites and file-less events are ignored; skip and todo are counted apart from a pass", async (t) => {
  const dir = tmp(t);
  const file = path.join(dir, "y.test.js");
  const at = (name, over = {}, type = "test:pass") => ({ type, data: { name, file, nesting: 1, line: 3, column: 3, ...over } });
  const events = [
    { type: "test:start", data: { name: "started", file } },
    { type: "test:pass" },
    { type: "test:pass", data: { name: "no file", nesting: 1 } },
    at("a suite", { details: { type: "suite" } }),
    at("a test with details", { details: { type: "test" } }),
    at("skipped by flag", { skip: true }),
    at("skipped with a reason", { skip: "not on this platform" }),
    at("explicitly not skipped", { skip: false }),
    at("todo by flag", { todo: true }),
    at("todo with a reason", { todo: "later" }),
    at("explicitly not todo", { todo: false }),
    at("failed and skipped", { skip: true }, "test:fail"),
  ];
  const counted = await runCensusReporter(t, dir, events);
  assert.deepEqual(counted, { "y.test.js": { pass: 3, fail: 1, skip: 2, todo: 2 } }, "only the real tests are counted, by outcome");
});

// --- COORD-1113: the remaining branches of the selector, the pin and the report ------------------------------------

test("COORD-1113 selection: an explicit head revision bounds the diff, a malformed inventory module is ignored and an empty one fails closed", (t) => {
  const { root, base } = repo(t, TREE);
  const first = commit(root, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n" }, "head one");
  commit(root, { [`${SCRIPTS}/z.test.js`]: `// later\n${SUITE}` }, "head two");
  const bounded = di.selectDirectImpact({ root, base, head: first, inventory: inventoryOf(...TREE_SUITES) });
  assert.equal(bounded.head, first);
  assert.deepEqual(bounded.changes.map((c) => c.path), [`${SCRIPTS}/a.js`], "the later commit is outside base..head");
  const odd = { modules: [null, { name: "bad", files: "not-a-list" }, { name: "core", files: TREE_SUITES }] };
  assert.equal(di.selectDirectImpact({ root, base, head: first, inventory: odd }).inventory_total, TREE_SUITES.length);
  assert.throws(() => di.selectDirectImpact({ root, base, head: first, inventory: { modules: [null, { files: "not-a-list" }] } }), /lists no suites/);
});

test("COORD-1113 selection: a tree with no production module, an unreadable one and an empty one still select by name and by requirement", (t) => {
  const none = repo(t, { "docs/x.json": "{}\n", "tools/n.test.js": `const f = 'docs/x.json';\n${SUITE}` });
  commit(none.root, { "docs/x.json": '{"a":1}\n' }, "head");
  const named = di.selectDirectImpact({ root: none.root, base: none.base, inventory: inventoryOf("tools/n.test.js") });
  assert.deepEqual(reasonsOf(named), { "tools/n.test.js": ["names docs/x.json"] });
  const { root, base } = repo(t, { ...TREE, [`${SCRIPTS}/empty.js`]: "" });
  write(root, { [`${SCRIPTS}/b.js`]: null }); // tracked, removed from the working tree: unreadable, treated as empty
  const sel = di.selectDirectImpact({ root, base, inventory: inventoryOf(...TREE_SUITES) });
  assert.deepEqual(reasonsOf(sel)[`${SCRIPTS}/c.test.js`], [`requires ${SCRIPTS}/b.js`]);
});

test("COORD-1113 selection: with no way to list a changed test as outside the runner, a changed unlisted test is an error and a deleted one is not", () => {
  const changed = (status, p) => ({ status, path: p, old_path: null });
  const suites = new Map([["listed.test.js", "x"]]);
  assert.throws(() => di.select({ changes: [changed("M", "ghost.test.js")], suites, production: new Map() }), /changed test ghost\.test\.js is not listed/);
  assert.deepEqual([...di.select({ changes: [changed("D", "ghost.test.js")], suites, production: new Map() }).picked.keys()], []);
  assert.deepEqual([...di.select({ changes: [changed("M", "listed.test.js")], suites, production: new Map() }).picked.keys()], ["listed.test.js"]);
});

test("COORD-1113 CLI: select without --root uses the working directory and the runner's own inventory; verify-report prints the product verdict", (t) => {
  const { spawnSync } = require("node:child_process");
  const { root, base } = repo(t, TREE);
  commit(root, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n" }, "head");
  const cli = (args, cwd) => spawnSync(process.execPath, [path.join(__dirname, "direct-impact.js"), ...args], { cwd, encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
  const selected = cli(["select", "--base", base], root);
  assert.equal(selected.status, 0, selected.stderr);
  const out = JSON.parse(selected.stdout);
  assert.ok(out.selected.some((x) => x.suite === `${SCRIPTS}/a.test.js`), "the runner's inventory lists the suites of the working directory's tree");
  assert.equal(out.inventory, undefined);
  const file = path.join(root, "product.json");
  const plan = { decision: "product", checks: [{ id: "product-tests", target: "F:test", command: "npm test" }] };
  fs.writeFileSync(file, JSON.stringify({ result: "pass", plan, results: [{ id: "F:test", result: "pass" }] }));
  const verdict = cli(["verify-report", "--report", file], root);
  assert.equal(verdict.status, 0);
  assert.equal(verdict.stdout, "direct-impact: product checks passed\n");
  fs.writeFileSync(file, JSON.stringify({ result: "pass", plan, results: null }));
  const refused = cli(["verify-report", "--report", file], root);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /product check F:test did not pass/);
});

test("COORD-1113 diff parsing: an empty status token is refused as an unparsable diff", () => {
  assert.throws(() => di.parseNameStatus("\0"), /unexpected status ""/);
});

test("COORD-1113 pin: a base policy without a no-pass allowance allows none, in the pin and in the plan", (t) => {
  const policy = JSON.parse(POLICY_TEXT);
  delete policy.direct_impact.no_pass_allowed;
  const { root, base } = repo(t, { ...BASE_FILES, "coord/engine/test-policy.json": JSON.stringify(policy) });
  commit(root, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n" }, "head");
  const pin = di.readPin(root, base);
  assert.equal(pin.config.no_pass_allowed, undefined);
  assert.deepEqual(di.pinnedSelection({ root, base, pin, inventory: inventoryOf(...TREE_SUITES, PROTECTED) }).pin.no_pass_allowed, []);
});

test("COORD-1113 pin: a base selector that differs from the head's is run beside it and labels what only it selected", (t) => {
  const { root, base, pin } = attack(t, {});
  const older = { ...pin, source: `${SELF}\n// the base copy differs from the head's only in a comment\n` };
  const sel = di.pinnedSelection({ root, base, pin: older, inventory: inventoryOf(...TREE_SUITES, PROTECTED) });
  assert.equal(sel.pin.head_selector_differs, true);
  assert.deepEqual(reasonsOf(sel)[`${SCRIPTS}/a.test.js`], [`base selector: requires ${SCRIPTS}/a.js`, `requires ${SCRIPTS}/a.js`]);
  assert.equal(sel.pin.base_selected, sel.pin.head_selected, "the same selection from both selectors");
});

test("COORD-1113 pin: a renamed-away test file is reported with the deleted tests under its old path", (t) => {
  const { root, base } = repo(t, BASE_FILES);
  gitFixture(root, ["mv", `${SCRIPTS}/z.test.js`, `${SCRIPTS}/z2.test.js`]);
  write(root, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n" });
  gitFixture(root, ["add", "-A"]);
  gitFixture(root, ["commit", "-q", "-m", "rename a suite"]);
  const files = [...TREE_SUITES.filter((f) => f !== `${SCRIPTS}/z.test.js`), `${SCRIPTS}/z2.test.js`, PROTECTED];
  const sel = di.pinnedSelection({ root, base, pin: di.readPin(root, base), inventory: inventoryOf(...files) });
  assert.deepEqual(sel.deleted_tests, [`${SCRIPTS}/z.test.js`]);
});

test("COORD-1113 pin: the suites the base requires come from its protected, always-required, docs and pinned-file lists, and absent lists add none", () => {
  const pin = (policy) => ({ config: { protected_suites: ["p.test.js"] }, policy });
  assert.deepEqual(di.requiredByBase(pin({ selection: {} })), ["p.test.js"], "no checks and no always-required list");
  assert.deepEqual(di.requiredByBase(pin({ selection: {}, checks: { "docs-checks": {}, "pinned-file-checks": {} } })), ["p.test.js"], "checks without suites");
  assert.deepEqual(di.requiredByBase(pin({ selection: { always_required_suites: ["r.test.js", "p.test.js"] },
    checks: { "docs-checks": { suites: ["d.test.js"] }, "pinned-file-checks": { suites: ["f.test.js", "d.test.js"] } } })),
  ["d.test.js", "f.test.js", "p.test.js", "r.test.js"], "merged, de-duplicated and sorted");
});

test("COORD-1113 pin: a required suite that is listed but cannot be read has no tests", (t) => {
  const { root, base } = repo(t, BASE_FILES);
  const problems = di.missingRequired({ root, base, pin: di.readPin(root, base), changes: [], inventory: [PROTECTED], readText: () => null });
  assert.ok(problems.includes(`${PROTECTED} (no tests)`), problems.join());
});

test("COORD-1113 tests: an unterminated block comment hides what follows it and a backslash in a string does not end it", () => {
  assert.equal(di.hasLiveTests("test('x', () => {});\n/* test('y') never closed"), true, "the test before the comment counts");
  assert.equal(di.hasLiveTests("/* test('x', () => {}); never closed"), false);
  assert.equal(di.hasLiveTests("const s = 'it\\'; test(';\n"), false, "the escaped quote keeps the string open over `test(`");
  assert.equal(di.hasLiveTests("const s = 'a\\\\';\ntest('x', () => {});"), true, "an escaped backslash does not escape the closing quote");
});

test("COORD-1113 report: a product or direct-impact report with no results list, or a check without suites, is judged on what it carries", () => {
  const product = { decision: "product", checks: [{ id: "product-tests", target: "F:test", command: "npm test" }] };
  assert.deepEqual(di.verifyReport({ result: "pass", plan: product, results: null }), ["product check F:test did not pass"]);
  assert.match(di.verifyReport(reportWith({ results: null })).join(), /did not execute any test/);
  assert.deepEqual(di.verifyReport(reportWith({ plan: planWith({ checks: [{ id: "selected-suites", suites: ["a.test.js"] }, { id: "mandatory" }] }) })), []);
});

const prPlan = (root, base, over = {}) => tp.resolveStage({ root, stage: "pr", base, policy: tp.effectivePolicy({ defaults: DEFAULTS }), config: {}, edition: "donor",
  landingGateFor: fakeGate(), triggerInputs: { landings: [] }, ...over });

test("COORD-1113 plan output: a base selector that differs from the head's, and a protected surface that changed, are both stated", (t) => {
  const { root, base } = repo(t, { ...BASE_FILES, [`${SCRIPTS}/direct-impact.js`]: `${SELF}\n// an older copy of the selector\n` });
  commit(root, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n", "coord/engine/test-policy.json": `${POLICY_TEXT}\n` }, "head");
  const plan = prPlan(root, base);
  assert.equal(plan.direct_impact.head_selector_differs, true);
  const text = tp.formatPlan(plan);
  assert.match(text, /pinned to the base revision selector [0-9a-f]{12} \(head selector differs; union taken\)/);
  assert.match(text, /direct-impact: protected surface changed \(coord\/engine\/test-policy\.json\); \d+ protected suite\(s\) added/);
  const unchanged = repoWithHead(t);
  const same = prPlan(unchanged.root, unchanged.base);
  assert.doesNotMatch(tp.formatPlan(same), /head selector differs|protected surface changed/);
});

// A PR whose base carries the head's own selector and whose change touches no protected path.
function repoWithHead(t) {
  const { root, base } = repo(t, BASE_FILES);
  commit(root, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n" }, "head");
  return { root, base };
}

test("COORD-1113 plan: a head or base policy that lists no always-required suites contributes none, and a plan with no fallback has one note", (t) => {
  const { root, base } = repoWithHead(t);
  const headPolicy = structuredClone(tp.effectivePolicy({ defaults: DEFAULTS }));
  delete headPolicy.selection.always_required_suites;
  const noFallback = fakeGate({ selection: { fallback_reasons: [] } });
  const plan = prPlan(root, base, { policy: headPolicy, landingGateFor: noFallback });
  const normal = prPlan(root, base, { landingGateFor: noFallback });
  assert.deepEqual(plan.checks.find((c) => c.id === "always-required-suites").suites, normal.checks.find((c) => c.id === "always-required-suites").suites,
    "the base policy's list still applies");
  assert.equal(plan.notes.length, 1, "no legacy fallback is reported");
  const bare = JSON.parse(POLICY_TEXT);
  delete bare.selection.always_required_suites;
  const bareBase = repo(t, { ...BASE_FILES, "coord/engine/test-policy.json": JSON.stringify(bare) });
  commit(bareBase.root, { [`${SCRIPTS}/a.js`]: "module.exports = 2;\n" }, "head");
  const both = prPlan(bareBase.root, bareBase.base, { policy: headPolicy, landingGateFor: noFallback });
  assert.deepEqual(both.checks.find((c) => c.id === "always-required-suites").suites, []);
  assert.ok(both.checks.find((c) => c.id === "selected-suites").suites.includes(`${SCRIPTS}/a.test.js`));
});

test("COORD-1113 plan: a change only under a product repository's path selects nothing and is not refused as an unreached code change", (t) => {
  const { root, base } = repo(t, { ...BASE_FILES, "frontend/app/page.js": "1\n", "assets/logo.png": "1" });
  commit(root, { "frontend/app/page.js": "2\n", "assets/logo.png": "2" }, "head");
  const config = { repos: { F: { path: "frontend" } } };
  const plan = prPlan(root, base, { config });
  assert.equal(plan.decision, "direct-impact");
  assert.equal(plan.direct_impact.nothing_selected, "non-code-change", "frontend/ is the product repository's own scope");
  assert.throws(() => prPlan(root, base), /zero suites are selected for a code change/, "without the repository, the same change is an unreached code change");
});
