"use strict";

// COORD-1099 (ADR 0036, amending ADR 0025): the per-PR DIRECT-IMPACT selection that GOVERNANCE 7.1 gates a
// pull request into dev on, run on Node 22. It is the in-repo port of the human-admin direct-impact selector
// (ruling 2026-11-12, one transitive hop since 2026-11-14), with the same selection semantics:
//   (a) changed or new test files;
//   (b) suites that directly require/import a changed module, plus one hop through production modules;
//   (c) for a changed non-code file, suites that name that exact repo path;
//   (d) checker suites for the regenerated files (template sync, engine pin, suite inventory);
//   (e) doc-class, ADR and guard-registry checkers; (f) CLI-integration suites and the test-harness guards.
// The regenerated files are never selectors themselves: (d) covers them.
//
// FAIL CLOSED: an unresolvable base, an unparsable diff, an incomplete inventory (an unreadable suite, or a changed
// test the inventory does not list), an empty change, or zero suites for a code change throws DirectImpactError.
// Code is JavaScript, shell, TypeScript, Python, YAML and TOML. A change with no code and no suite that reaches
// it reports nothing_selected distinctly; it never looks like a run.
//
// BASE-REVISION PINNING: the pin protects against an accident, not against a hostile PR. pinnedSelection() reads
// the selector and the policy from the base revision, runs BOTH the base selector and this (head) selector on the
// head tree, and takes the union plus the protected suites for every protected path the change touches. The head
// resolver, the protected suites and the workflow are still the PR's own; review and branch protection are the
// backstop for a PR that rewrites them.

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const VERSION = 1;
const SELF_REL = "coord/engine/scripts/direct-impact.js";
const POLICY_REL = "coord/engine/test-policy.json";
const MODE = "DIRECT_IMPACT";
const GENERATED = /^(coord\/TEMPLATE_SYNC_MANIFEST\.json|coord\/engine-pin\.json|release\/suite-inventory\.json)$/;
const CODE = /\.(js|mjs|cjs)$/;
const EXECUTABLE = /\.(sh|bash|ts|tsx|jsx|py|ya?ml|toml)$/;
const TEST = /\.test\.(js|mjs|cjs)$/;
const CLI_SUITES = new RegExp(`(${[
  "missing-ticket-lock", "governance-session", "agent-commands", "closeout", "lifecycle-repox-closeout",
  "governance-context",
].join("|")})\\.test\\.js$`);
const GENERATED_CHECKERS = new RegExp([
  "check-template-sync\\.test\\.js$", "engine-pin\\.test\\.js$", "verify-engine[^/]*\\.test\\.js$",
  "suite-inventory\\.test\\.js$", "suite-titles\\.test\\.js$",
].join("|"));
const DOC_CHECKERS = new RegExp([
  "documented[^/]*\\.test\\.js$", "check-public-claims\\.test\\.js$", "scan-donor-refs[^/]*\\.test\\.js$",
  "doc[^/]*parity[^/]*\\.test\\.js$", "scan-fail-closed\\.test\\.js$",
].join("|"));
const DOCS_DIR = "coord/docs/";
const STATUS = /^[ACDMRTUXB]\d*$/;

class DirectImpactError extends Error {
  constructor(message) {
    super(`direct-impact: ${message}`);
    this.name = "DirectImpactError";
  }
}

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const requirerRe = (name) =>
  new RegExp(`(require|import)\\s*\\(?[^\\n]*['"\`][^'"\`]*\\b${escapeRe(name)}(\\.js)?['"\`]`);
const stem = (file) => path.basename(file).replace(/\.(js|mjs|cjs)$/, "");
const enginePathOf = (t) => (t.match(/coord\/(?:engine\/)?(scripts\/.+)$/) || [])[1] || null;
// A predicate: does this source text require or name the module at path t?
const reachesModule = (t) => {
  const re = requirerRe(stem(t));
  const enginePath = enginePathOf(t);
  return (text) => re.test(text) || Boolean(enginePath && text.includes(enginePath));
};
const isCode = (p) => Boolean(p) && (CODE.test(p) || (EXECUTABLE.test(p) && !p.startsWith(".github/")));

function git(root, args, { allowFailure = false } = {}) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0 && !allowFailure) {
    throw new DirectImpactError(`git ${args.join(" ")} failed: ${(r.stderr || "").trim()}`);
  }
  return r.status === 0 ? r.stdout : null;
}

// `git diff --name-status -z`: status, path (and the old path for a rename or copy), NUL separated.
function parseNameStatus(raw) {
  const tokens = String(raw).split("\0");
  if (tokens.at(-1) === "") tokens.pop();
  const changes = [];
  for (let i = 0; i < tokens.length;) {
    const status = tokens[i++];
    if (!STATUS.test(status || "")) {
      throw new DirectImpactError(`cannot parse the diff: unexpected status ${JSON.stringify(status)}`);
    }
    const names = "RC".includes(status[0]) ? [tokens[i++], tokens[i++]] : [tokens[i++]];
    if (names.some((n) => !n)) throw new DirectImpactError("cannot parse the diff: a path is missing");
    changes.push({ status: status[0], path: names.at(-1), old_path: names.length === 2 ? names[0] : null });
  }
  return changes;
}

function changesOf(root, base, head) {
  if (!base) throw new DirectImpactError("no base revision: the change cannot be established");
  git(root, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
  const diff = ["diff", "--name-status", "-z", "--find-renames", base, ...(head ? [head] : []), "--"];
  return parseNameStatus(git(root, diff));
}

const readerFor = (root) => (f) => {
  try {
    return fs.readFileSync(path.join(root, f), "utf8");
  } catch {
    return null;
  }
};

// The suites as [{path, text}]; an unreadable or empty inventory is incomplete, never "nothing to run".
function readSuites(root, inventory, readText) {
  const modules = inventory && inventory.modules;
  if (!Array.isArray(modules)) throw new DirectImpactError("the suite inventory is missing or malformed");
  const files = [...new Set(modules.flatMap((m) => (m && Array.isArray(m.files) ? m.files : [])))].sort();
  if (!files.length) throw new DirectImpactError("the suite inventory lists no suites");
  return new Map(files.map((f) => {
    const text = readText(f);
    if (typeof text !== "string") throw new DirectImpactError(`the suite inventory is incomplete: ${f} is not readable`);
    return [f, text];
  }));
}

function defaultInventory(root) {
  return require("./test-runner.js").buildInventory({ contentRoot: path.join(root, "coord"), workspaceRoot: root });
}

function productionModules(root, readText) {
  const out = git(root, ["ls-files", "-z", "--", "coord/engine/scripts/*.js", "coord/scripts/*.js"]) || "";
  const listed = out.split("\0").filter((f) => f && !TEST.test(f) && !f.includes("__fixtures__"));
  return new Map(listed.map((f) => [f, readText(f) || ""]));
}

// The selection semantics, applied to explicit inputs (no I/O). `unlisted(path)` says a changed test that the
// inventory does not list is outside the runner's coverage (a product repository's test) and is not an error.
function select({ changes, suites, production, unlisted = () => false }) {
  const picked = new Map();
  const add = (suite, why) => {
    if (!suites.has(suite)) return;
    if (!picked.has(suite)) picked.set(suite, []);
    if (!picked.get(suite).includes(why)) picked.get(suite).push(why);
  };
  const all = [...suites.keys()];
  const generated = [];
  for (const c of changes) {
    if (GENERATED.test(c.path)) {
      generated.push(c.path);
      continue;
    }
    if (TEST.test(c.path)) {
      if (c.status !== "D" && !suites.has(c.path) && !unlisted(c.path)) {
        throw new DirectImpactError(`the suite inventory is incomplete: changed test ${c.path} is not listed`);
      }
      add(c.path, "changed test");
      continue;
    }
    for (const t of [c.path, c.old_path].filter(Boolean)) {
      if (!CODE.test(t)) {
        for (const [f, text] of suites) if (text.includes(t)) add(f, `names ${t}`);
        continue;
      }
      const reaches = reachesModule(t);
      for (const [f, text] of suites) if (reaches(text)) add(f, `requires ${t}`);
      for (const [pf, ptext] of production) {
        if (pf === t || !reaches(ptext)) continue;
        const pre = requirerRe(stem(pf));
        for (const [f, text] of suites) if (pre.test(text)) add(f, `requires ${pf} (requires ${t})`);
      }
    }
  }
  const touches = (test) => changes.some((c) => test(c.path));
  const addAll = (pattern, why) => {
    for (const f of all) if (pattern.test(f)) add(f, why);
  };
  if (touches((p) => /\.md$/.test(p) || p.startsWith(DOCS_DIR))) {
    addAll(DOC_CHECKERS, "doc-class checker (incl. Community-cut leak scan)");
  }
  if (touches((p) => p.startsWith(`${DOCS_DIR}decisions/`))) addAll(/adr-[^/]*\.test\.js$/, "ADR checker");
  if (touches((p) => p.startsWith("coord/engine/governance-guards.json") || p.endsWith("GUARD_REGISTRY.md"))) {
    addAll(/guard-registry\.test\.js$/, "guard registry checker");
  }
  if (touches((p) => /^coord\/(engine\/)?scripts\/.*\.js$/.test(p) && !TEST.test(p))) {
    addAll(CLI_SUITES, "CLI-integration suite (engine production change)");
  }
  if (touches((p) => TEST.test(p))) addAll(/test-harness-guards\.test\.js$/, "test-harness guards (test change)");
  if (generated.length) addAll(GENERATED_CHECKERS, "checks regenerated files");
  return { picked, generated };
}

// opts: { root, base, head = null (working tree), inventory, readText, ignorePrefixes }. A change under an
// ignored prefix (a product repository) belongs to that repository's own scope and is not part of this selection.
function selectDirectImpact({ root, base, head = null, inventory = null, readText = null, ignorePrefixes = [] } = {}) {
  const read = readText || readerFor(root);
  const changes = changesOf(root, base, head);
  if (!changes.length) {
    const to = head || "the working tree";
    throw new DirectImpactError(`no changed files between ${base} and ${to}: the impact cannot be established`);
  }
  const suites = readSuites(root, inventory || defaultInventory(root), read);
  const tops = new Set([...suites.keys()].map((f) => f.split("/")[0]));
  const ignored = (p) => ignorePrefixes.some((prefix) => p.startsWith(prefix));
  const outsideRunner = (p) => p.includes("/") && !tops.has(p.split("/")[0]);
  const unlisted = (p) => ignored(p) || outsideRunner(p);
  const { picked, generated } = select({ changes, suites, production: productionModules(root, read), unlisted });
  const counts = (p) => isCode(p) && !ignored(p) && !(TEST.test(p) && outsideRunner(p));
  const codeChange = changes.some((c) => counts(c.path) || counts(c.old_path));
  const list = [...picked.keys()].sort();
  if (!list.length && codeChange) {
    throw new DirectImpactError("zero suites are selected for a code change: the check cannot pass with nothing run");
  }
  return {
    version: VERSION, mode: MODE, base, head, changes, generated, inventory_total: suites.size,
    inventory: [...suites.keys()], selected: list.map((suite) => ({ suite, reasons: picked.get(suite) })),
    selected_count: list.length, ratio: Number((list.length / suites.size).toFixed(3)),
    nothing_selected: list.length ? null : "non-code-change",
  };
}

// The base revision's selector and policy. null: the base does not carry the pinned selection (bootstrap).
function readPin(root, base) {
  const source = git(root, ["show", `${base}:${SELF_REL}`], { allowFailure: true });
  const policyText = git(root, ["show", `${base}:${POLICY_REL}`], { allowFailure: true });
  if (source === null || policyText === null) return null;
  let policy;
  try {
    policy = JSON.parse(policyText);
  } catch (e) {
    throw new DirectImpactError(`the base policy is not valid JSON: ${e.message}`);
  }
  if (!policy.stages || policy.stages.pr?.selection !== "direct-impact") return null;
  const config = policy.direct_impact;
  if (!config || !Array.isArray(config.protected_paths) || !Array.isArray(config.protected_suites)) {
    throw new DirectImpactError("the base policy has no direct_impact protected paths and suites");
  }
  const allowed = config.no_pass_allowed === undefined ? [] : config.no_pass_allowed;
  if (!Array.isArray(allowed) || allowed.some((s) => typeof s !== "string")) {
    throw new DirectImpactError("the base policy's no_pass_allowed must be a list of suite paths");
  }
  return { policy, config, source, selector_sha256: sha256(source), policy_sha256: sha256(policyText) };
}

function loadSelector(source) {
  if (sha256(fs.readFileSync(__filename, "utf8")) === sha256(source)) return module.exports;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-direct-impact-base-"));
  try {
    const file = path.join(dir, "direct-impact.js");
    fs.writeFileSync(file, source);
    return require(file);
  } catch (e) {
    throw new DirectImpactError(`the base selector cannot be loaded: ${e.message}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Source text without comments and without the contents of string and template literals, so that a mention of
// `test(` in a comment or a string is not taken for a test.
// A `/` after one of these (or at the start) opens a regular expression literal, not a division.
const REGEX_PREFIX = /^$|[(,=:[!&|?{};+\-*%<>~^]/;

const REGEX_KEYWORD = /(?:^|[^\w$.])(?:return|typeof|case|throw|else|do|in|of|void|delete)$/;
const opensRegex = (before) => {
  const tail = before.trimEnd();
  return REGEX_PREFIX.test(tail.slice(-1)) || REGEX_KEYWORD.test(tail);
};

function stripSource(text) {
  let out = "";
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
    } else if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
    } else if (ch === "/" && opensRegex(out)) {
      i += 1;
      for (let inClass = false; i < text.length && (inClass || text[i] !== "/") && text[i] !== "\n"; i += 1) {
        if (text[i] === "\\") i += 1;
        else if (text[i] === "[") inClass = true;
        else if (text[i] === "]") inClass = false;
      }
      i += 1;
      out += "/ /";
    } else if (ch === "'" || ch === '"' || ch === "`") {
      i += 1;
      for (let depth = 0; i < text.length && !(text[i] === ch && depth === 0); i += 1) {
        if (text[i] === "\\") i += 1;
        else if (ch === "`" && text[i] === "$" && text[i + 1] === "{") depth += 1;
        else if (depth > 0 && text[i] === "}") depth -= 1;
      }
      i += 1;
      out += '""';
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

// A top-level `test(` or `it(` call (also `.only(`); `.skip(` and `.todo(`, comments, strings and `describe`
// alone do not count.
const LIVE_TEST = /(?<![.\w$])(?:test|it)(?:\.only)?\s*\(/;
const hasLiveTests = (text) => LIVE_TEST.test(stripSource(String(text)));

// Every suite the BASE policy requires: protected suites, always-required suites, docs and pinned-file checks.
function requiredByBase(pin) {
  const checks = pin.policy.checks || {};
  const required = [...pin.config.protected_suites, ...(pin.policy.selection.always_required_suites || []),
    ...((checks["docs-checks"] || {}).suites || []), ...((checks["pinned-file-checks"] || {}).suites || [])];
  return [...new Set(required)].sort();
}

// A base-revision required suite that the head no longer runs fails the check (deleted, renamed, dropped from the
// runner inventory, or emptied of tests), whether or not a protected path changed. A suite the base tree does not
// have (an edition that does not ship it) is not required. Returns the problems.
function missingRequired({ root, base, pin, changes, inventory, readText }) {
  const read = readText || readerFor(root);
  const listed = new Set(inventory);
  const renamedTo = new Map(changes.filter((c) => c.old_path).map((c) => [c.old_path, c.path]));
  const problems = [];
  for (const suite of requiredByBase(pin)) {
    if (git(root, ["cat-file", "-e", `${base}:${suite}`], { allowFailure: true }) === null) continue;
    if (!listed.has(suite)) {
      const text = read(suite);
      let why = "not in the runner inventory";
      if (renamedTo.has(suite)) why = `renamed to ${renamedTo.get(suite)}`;
      else if (text === null) why = "deleted";
      problems.push(`${suite} (${why})`);
    } else if (!hasLiveTests(read(suite) || "")) {
      problems.push(`${suite} (no tests)`);
    }
  }
  return problems;
}

// Every production module that requires `start`, at any depth: the module, then its requirers, then theirs.
function requirerClosure(start, production) {
  const seen = new Set([start]);
  for (const queue = [start]; queue.length;) {
    const reaches = reachesModule(queue.shift());
    for (const [pf, ptext] of production) {
      if (!seen.has(pf) && reaches(ptext)) {
        seen.add(pf);
        queue.push(pf);
      }
    }
  }
  return seen;
}

// A suite deleted or renamed away in the PR that also changes a module the suite covered must not shrink the run.
// "Covered" uses the selection's own reach rule at any depth: the suite requires the changed module, or a
// production module that requires it, however many hops away. Every suite that reaches the changed module the same
// way is added (the radius itself stops after one hop). The removed suite's source comes from the base revision;
// if it cannot be read the widening cannot be computed and the check fails.
function widenForRemovedSuites({ root, base, mine, read, baseText }) {
  const present = new Set(mine.inventory);
  const removed = [...new Set(mine.changes.map((c) => (c.status === "D" ? c.path : c.old_path))
    .filter((p) => p && TEST.test(p) && !present.has(p)))].sort();
  const changedCode = [...new Set(mine.changes.flatMap((c) => [c.path, c.old_path])
    .filter((p) => p && CODE.test(p) && !TEST.test(p)))];
  const widened = new Map();
  const widenedFor = [];
  if (!removed.length || !changedCode.length) return { widened, widenedFor };
  const suites = readSuites(root, { modules: [{ files: mine.inventory }] }, read);
  const production = productionModules(root, read);
  const closures = new Map(changedCode.map((m) => [m, requirerClosure(m, production)]));
  const readBase = baseText || ((f) => git(root, ["show", `${base}:${f}`], { allowFailure: true }));
  for (const gone of removed) {
    const text = readBase(gone);
    if (typeof text !== "string") {
      throw new DirectImpactError(`the widening for the removed suite ${gone} cannot be computed: its base source is not readable`);
    }
    const modules = changedCode.filter((m) => [...closures.get(m)].some((via) => reachesModule(via)(text)));
    for (const m of modules) {
      for (const via of closures.get(m)) {
        const reaches = reachesModule(via);
        const why = `widened: ${gone} was deleted or renamed away and covered ${m}, which this change also touches`;
        for (const [f, ftext] of suites) {
          if (reaches(ftext)) widened.set(f, [...new Set([...(widened.get(f) || []), why])]);
        }
      }
    }
    if (modules.length) widenedFor.push({ suite: gone, modules: modules.sort() });
  }
  return { widened, widenedFor };
}

// Base selector and head selector both run on the head tree; the plan is their union plus the protected suites.
function pinnedSelection({ root, base, head = null, pin, inventory = null, readText = null, baseText = null, ignorePrefixes = [] }) {
  const shared = { root, base, head, inventory: inventory || defaultInventory(root), readText, ignorePrefixes };
  const mine = selectDirectImpact(shared);
  const missing = missingRequired({ root, base, pin, changes: mine.changes, inventory: mine.inventory, readText });
  if (missing.length) {
    throw new DirectImpactError(`suites required by the base revision are missing or empty on the head: ${missing.join(", ")}`);
  }
  const baseModule = loadSelector(pin.source);
  const baseSide = baseModule === module.exports ? mine : baseModule.selectDirectImpact(shared);
  const merged = new Map();
  for (const sel of baseSide === mine ? [mine] : [baseSide, mine]) {
    for (const { suite, reasons } of sel.selected) {
      const labelled = reasons.map((r) => (sel !== mine ? `base selector: ${r}` : r));
      merged.set(suite, [...new Set([...(merged.get(suite) || []), ...labelled])]);
    }
  }
  const read = readText || readerFor(root);
  const { widened, widenedFor } = widenForRemovedSuites({ root, base, mine, read, baseText });
  for (const [suite, reasons] of widened) merged.set(suite, [...new Set([...(merged.get(suite) || []), ...reasons])]);
  const patterns = pin.config.protected_paths.map((p) => new RegExp(p));
  const touched = mine.changes.flatMap((c) => [c.path, c.old_path]).filter(Boolean);
  const protectedHits = touched.filter((p) => patterns.some((re) => re.test(p)));
  const present = new Set(mine.inventory);
  const protectedSuites = protectedHits.length ? pin.config.protected_suites.filter((s) => present.has(s)) : [];
  for (const s of protectedSuites) {
    const why = "protected surface changed (selector, policy, runner or workflow)";
    merged.set(s, [...new Set([...(merged.get(s) || []), why])]);
  }
  const selected = [...merged.keys()].sort().map((suite) => ({ suite, reasons: merged.get(suite) }));
  const deleted = mine.changes.filter((c) => (c.status === "D" && TEST.test(c.path)) || (c.old_path && TEST.test(c.old_path)));
  return {
    ...mine, selected, selected_count: selected.length, ratio: Number((selected.length / mine.inventory_total).toFixed(3)),
    nothing_selected: selected.length ? null : mine.nothing_selected,
    deleted_tests: deleted.map((c) => c.old_path || c.path).sort(),
    pin: {
      source: "base-revision", selector_sha256: pin.selector_sha256, policy_sha256: pin.policy_sha256,
      head_selector_differs: baseSide !== mine, protected_paths_changed: [...new Set(protectedHits)].sort(),
      protected_suites_added: protectedSuites, widened_for: widenedFor,
      no_pass_allowed: pin.config.no_pass_allowed || [], base_selected: baseSide.selected_count,
      head_selected: mine.selected_count,
    },
  };
}

// Every planned suite must have passed at least one test in the run. `census` maps a suite path to its
// {pass, fail, skip, todo} counts. A suite listed in `allowed` (read from the base policy) is exempt.
function censusProblems({ planned, census, allowed = [] }) {
  if (!census || typeof census !== "object") {
    return ["the run carries no per-suite test census: no suite can be shown to have passed a test"];
  }
  const exempt = new Set(allowed);
  return planned.filter((suite) => !exempt.has(suite) && !(census[suite] && census[suite].pass > 0))
    .map((suite) => `${suite} passed no test (skipped, empty or not run)`);
}

// A pull request that touches only product repositories runs those repositories' own checks: every planned check
// must exist, be configured and have passed.
function verifyProductReport(report) {
  const plan = report.plan;
  const results = Array.isArray(report.results) ? report.results : [];
  const planned = plan.checks.filter((c) => c.command || c.unconfigured);
  const problems = report.result === "pass" ? [] : ["the policy run did not pass"];
  if (!planned.length) problems.push("no product check was planned: nothing ran");
  for (const c of planned) {
    const id = c.target || c.id;
    if (c.unconfigured) problems.push(`product check ${id} is not configured`);
    else if (!results.some((r) => r.id === id && r.result === "pass")) problems.push(`product check ${id} did not pass`);
  }
  return problems;
}

// What the PR workflow checks after the run: the report names a direct-impact (or product) decision, every result
// passed, every selected suite ran and passed a test, and nothing-selected is only accepted for a change that has no
// code. Returns the problems.
function verifyReport(report) {
  const plan = report && report.plan;
  if (plan && plan.decision === "product") return verifyProductReport(report);
  if (!plan || plan.decision !== "direct-impact" || !plan.direct_impact) return ["the report is not a direct-impact PR decision"];
  const results = Array.isArray(report.results) ? report.results : [];
  const problems = [...(report.result === "pass" ? [] : ["the policy run did not pass"]),
    ...results.filter((r) => r.result !== "pass").map((r) => `check ${r.id} did not pass`)];
  const planned = [...new Set(plan.checks.flatMap((c) => c.suites || []))];
  if (!planned.length && !plan.direct_impact.nothing_selected) {
    problems.push("no suite was selected and the change is not documentation-only: nothing ran");
  }
  const ran = results.find((r) => r.id === "engine-suites");
  if (planned.length && !(ran && ran.totals && ran.totals.tests > 0)) {
    problems.push("the selected suites did not execute any test");
  } else if (planned.length) {
    problems.push(...censusProblems({ planned, census: ran.file_census, allowed: plan.direct_impact.no_pass_allowed }));
  }
  if ([...plan.checks, ...results].some((c) => c.id === "full-suite")) {
    problems.push("a pull request into dev must not run the full suite");
  }
  return problems;
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const flag = (name) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : null);
  try {
    if (cmd === "verify-report") {
      const report = JSON.parse(fs.readFileSync(flag("--report"), "utf8"));
      const problems = verifyReport(report);
      if (problems.length) {
        process.stderr.write(`direct-impact: check failed:${problems.join("; ")}\n`);
        return 1;
      }
      const di = report.plan.direct_impact;
      if (!di) process.stdout.write("direct-impact: product checks passed\n");
      else if (di.nothing_selected) {
        process.stdout.write(`direct-impact: NOTHING SELECTED (${di.nothing_selected}): no code changed and no suite reaches the change\n`);
      } else process.stdout.write(`direct-impact: ${di.selected_count} suites selected and run\n`);
      return 0;
    }
    if (cmd === "select") {
      const root = path.resolve(flag("--root") || process.cwd());
      const sel = selectDirectImpact({ root, base: flag("--base"), head: flag("--head") });
      process.stdout.write(`${JSON.stringify({ ...sel, inventory: undefined }, null, 2)}\n`);
      return 0;
    }
    process.stderr.write("usage: direct-impact.js select --base <rev> [--head <rev>] [--root <dir>] | verify-report --report <file>\n");
    return 2;
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = {
  requiredByBase, missingRequired, VERSION, SELF_REL, POLICY_REL, MODE, DirectImpactError, parseNameStatus, select,
  selectDirectImpact, readPin, pinnedSelection, verifyReport, censusProblems, hasLiveTests, stripSource, main,
};
