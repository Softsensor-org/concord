"use strict";

// COORD-135 (Quality dimension #5: Performance budgets — size-limit + Lighthouse
// CI + k6). Tests for the EXTERNAL-tool-adapter. CRITICAL: this suite MUST NOT
// require size-limit/@lhci/k6 to be installed — every external interaction is a
// FAKE (injected spawn/kill/fileExists/lookPath/readReport) or a fixture tool
// report. The engine keeps ZERO runtime deps and these tests prove the adapter is
// graceful when the tool is absent, correct when it ran (threshold), ratcheted vs
// a base, stable-keyed by budget-name:target, and bounded when it hangs.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");

const {
  SUPPORTED_TOOLS,
  detectTool,
  slug,
  normalizeRoute,
  parseSizeLimitReport,
  parseLighthouseReport,
  parseK6Report,
  parsePerfReport,
  perfStableDetail,
  classifyPerf,
  formatPerfSummary,
  loadBudgets,
  runPerfBounded,
  runPerfGate,
  runCli,
} = require("./perf-budget-policy.js");

const { stableFindingKey } = require("./arch-checks.js");

// ---------------------------------------------------------------------------
// Fixtures: a size-limit JSON report, an LHCI report (assertion-results + raw
// LHR), and a k6 summary-export.
// ---------------------------------------------------------------------------
function sizeLimitReport(entries) {
  // size-limit --json emits [ { name, size, sizeLimit? } ].
  return entries.map((e) => ({ name: e.name, size: e.size, sizeLimit: e.sizeLimit }));
}

function lhciAssertions(rows) {
  // LHCI assertion-results array.
  return { assertionResults: rows.map((r) => ({ auditId: r.auditId, url: r.url, actual: r.actual, expected: r.expected, passed: r.passed })) };
}

function lhrReport(url, audits) {
  return { finalUrl: url, audits };
}

function k6Summary(metrics, thresholds) {
  return { metrics, thresholds: thresholds || {} };
}

// ---------------------------------------------------------------------------
// 1. DETECTION + GRACEFUL SKIP — the #1 requirement: a missing tool NEVER fails.
// ---------------------------------------------------------------------------
test("detectTool: skips when no perf tool is installed (tool unavailable)", () => {
  const d = detectTool("/repo", { fileExists: () => false, lookPath: () => null, env: {} });
  assert.equal(d.available, false);
  assert.match(d.reason, /no perf tool installed/);
});

test("detectTool: available when size-limit resolves on PATH", () => {
  const d = detectTool("/repo", {
    fileExists: () => false,
    lookPath: (n) => (n === "size-limit" ? "/usr/bin/size-limit" : null),
    env: { PATH: "/usr/bin" },
  });
  assert.equal(d.available, true);
  assert.equal(d.tool, "size-limit");
  assert.equal(d.bin, "/usr/bin/size-limit");
});

test("detectTool: GATE_PERF_TOOL=k6 forces k6 ordering; K6_BIN override wins", () => {
  const d = detectTool("/repo", {
    fileExists: (p) => p === "/opt/k6",
    lookPath: () => null,
    env: { GATE_PERF_TOOL: "k6", K6_BIN: "/opt/k6" },
  });
  assert.equal(d.available, true);
  assert.equal(d.tool, "k6");
  assert.equal(d.bin, "/opt/k6");
});

test("detectTool: lighthouse resolves via the lhci binary (LHCI_BIN)", () => {
  const d = detectTool("/repo", {
    fileExists: (p) => p === "/opt/lhci",
    lookPath: () => null,
    env: { GATE_PERF_TOOL: "lighthouse", LHCI_BIN: "/opt/lhci" },
  });
  assert.equal(d.available, true);
  assert.equal(d.tool, "lighthouse");
});

test("runPerfGate: tool ABSENT => result 'skip', the gate is NOT failed (CLI exits 0)", async () => {
  const res = await runPerfGate(
    { repoRoot: "/repo", mode: "ratchet" },
    { fileExists: () => false, lookPath: () => null, env: {} },
  );
  assert.equal(res.ran, false);
  assert.equal(res.classification.result, "skip");
  assert.match(res.summary, /^perf: skip/);
  assert.notEqual(res.classification.result, "fail");
  assert.equal(res.evidence.verdictPolicy, "no-new-findings-vs-base");
});

test("runCli: missing tool exits 0 (a missing external tool MUST NOT fail the gate)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "perf-absent-"));
  const saved = {
    PATH: process.env.PATH,
    SIZE_LIMIT_BIN: process.env.SIZE_LIMIT_BIN,
    LHCI_BIN: process.env.LHCI_BIN,
    K6_BIN: process.env.K6_BIN,
  };
  try {
    process.env.PATH = root; // a dir guaranteed to NOT contain any perf tool
    delete process.env.SIZE_LIMIT_BIN;
    delete process.env.LHCI_BIN;
    delete process.env.K6_BIN;
    let out = "";
    const code = await runCli(
      ["classify", "--root", root, "--mode", "threshold"],
      { stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} } },
    );
    assert.equal(code, 0, "missing tool must exit 0 (skip, never fail)");
    assert.match(out, /^perf: skip/);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. PARSE — all three sub-tool report shapes -> findings, with over/within budget.
// ---------------------------------------------------------------------------
test("parsePerfReport: returns null for empty/garbage input", () => {
  assert.equal(parsePerfReport(""), null);
  assert.equal(parsePerfReport("not json"), null);
  assert.equal(parsePerfReport({ nothing: true }), null);
});

test("parseSizeLimitReport: bundle OVER its sizeLimit => over-budget fail; under => within (warn)", () => {
  const parsed = parseSizeLimitReport(
    sizeLimitReport([
      { name: "main", size: 300000, sizeLimit: 250000 }, // over
      { name: "vendor", size: 90000, sizeLimit: 100000 }, // under
    ]),
  );
  assert.equal(parsed.findings.length, 2);
  assert.equal(parsed.totals.fail, 1);
  assert.equal(parsed.totals.warn, 1);
  const over = parsed.findings.find((f) => f.overBudget);
  assert.equal(over.budgetName, "main");
  assert.equal(over.target, "size");
  assert.equal(over.tool, "size-limit");
});

test("parseSizeLimitReport: a configured budget (no inline sizeLimit) is honored", () => {
  const parsed = parseSizeLimitReport([{ name: "main", size: 300000 }], { budgets: { "main:size": 200000 } });
  assert.equal(parsed.findings[0].overBudget, true);
  assert.equal(parsed.findings[0].budget, 200000);
});

test("performance parsers preserve empty valid reports and skip malformed or unmeasured rows", () => {
  const sizes = parseSizeLimitReport({ results: [null, { name: "missing-size" }, { path: "dist/app.js", size: "42" }] });
  assert.equal(sizes.findings.length, 1);
  assert.equal(sizes.findings[0].budgetName, "dist-app-js");
  assert.equal(sizes.findings[0].budget, 0, "an unspecified budget is represented as zero with within-budget severity");
  assert.equal(parseSizeLimitReport([{ size: 4 }]).findings[0].budgetName, "bundle");
  assert.equal(parseSizeLimitReport({ results: [] }).findings.length, 0);

  const assertions = parseLighthouseReport({ assertionResults: [null, { auditId: "custom-audit" }] });
  assert.equal(assertions.findings.length, 1);
  assert.equal(assertions.findings[0].budgetName, "custom-audit");
  assert.equal(assertions.findings[0].measured, 0, "missing Lighthouse values normalize to the adapter's zero sentinel");
  assert.equal(parseLighthouseReport({ assertionResults: [] }).findings.length, 0);
  assert.equal(parseLighthouseReport([{ auditId: "interactive", url: "/home", actual: 4, expected: 5 }]).totals.warn, 1);

  const lhr = parseLighthouseReport({ audits: { "largest-contentful-paint": null, "unknown-audit": { numericValue: 8 } } });
  assert.equal(lhr.findings.length, 0, "unrecognized or unmeasured audits do not claim a workload");
  assert.equal(parseLighthouseReport({ audits: {} }).findings.length, 0);
  const namedRoute = parseLighthouseReport({ requestedUrl: "https://example.test/perf/", audits: { interactive: { numericValue: 8 } } });
  assert.equal(namedRoute.findings[0].target, "/perf");
  assert.equal(parsePerfReport({ assertionResults: [] }, { tool: "lighthouse" }).evidence.status, "unverified");
});

test("k6 report skips invalid metric rows while preserving reported aggregate workloads", () => {
  const parsed = parseK6Report({ metrics: {
    invalid: null,
    "http_req_duration{endpoint:/checkout}": { "p(95)": "120", "p(99)": "bad", avg: 40 },
  } });
  assert.deepEqual(parsed.findings.map((f) => f.target), ["/checkout", "/checkout"]);
  assert.deepEqual(parsed.findings.map((f) => f.budgetName), ["http-req-duration-p95", "http-req-duration-avg"]);
});

test("k6 metric names outside the tagged grammar remain reportable by their raw key", () => {
  const parsed = parseK6Report({ metrics: { "{custom}": { "p(95)": 30 } } });
  assert.equal(parsed.findings.length, 1);
  assert.equal(parsed.findings[0].target, "{custom}");
  assert.equal(parsed.findings[0].budgetName, "custom-p95");
});

test("parseLighthouseReport: assertion-results (web vitals) -> findings; actual>expected => fail", () => {
  const parsed = parseLighthouseReport(
    lhciAssertions([
      { auditId: "largest-contentful-paint", url: "https://x/home", actual: 3200, expected: 2500, passed: false },
      { auditId: "cumulative-layout-shift", url: "https://x/home", actual: 0.05, expected: 0.1, passed: true },
    ]),
  );
  assert.equal(parsed.findings.length, 2);
  assert.equal(parsed.totals.fail, 1);
  const lcp = parsed.findings.find((f) => f.budgetName === "lcp");
  assert.equal(lcp.target, "/home"); // host stripped
  assert.equal(lcp.overBudget, true);
});

test("parseLighthouseReport: raw LHR audits map with a configured budget per metric:route", () => {
  const parsed = parseLighthouseReport(
    lhrReport("https://x/dash", {
      "largest-contentful-paint": { numericValue: 4000 },
      "total-blocking-time": { numericValue: 100 },
      "unrelated-audit": { numericValue: 999 }, // ignored (not a known metric)
    }),
    { budgets: { "lcp:/dash": 2500, "tbt:/dash": 300 } },
  );
  assert.equal(parsed.findings.length, 2); // only the two known metrics
  const lcp = parsed.findings.find((f) => f.budgetName === "lcp");
  assert.equal(lcp.overBudget, true); // 4000 > 2500
  const tbt = parsed.findings.find((f) => f.budgetName === "tbt");
  assert.equal(tbt.overBudget, false); // 100 < 300
});

test("parseK6Report: load p95 over the budget => over-budget; per-endpoint tag becomes the target", () => {
  const parsed = parseK6Report(
    k6Summary({
      "http_req_duration{endpoint:/login}": { "p(95)": 650, avg: 200 },
      http_req_duration: { "p(95)": 400, avg: 150 },
    }),
    { budgets: { "http-req-duration-p95:/login": 500, "http-req-duration-p95:http_req_duration": 9999 } },
  );
  const loginP95 = parsed.findings.find((f) => f.target === "/login" && f.budgetName.endsWith("-p95"));
  assert.ok(loginP95);
  assert.equal(loginP95.overBudget, true); // 650 > 500
  assert.equal(loginP95.tool, "k6");
});

test("parseK6Report: a FAILED k6 threshold marks the budget over even without a configured budget", () => {
  const parsed = parseK6Report(
    k6Summary(
      { http_req_duration: { "p(95)": 700 } },
      { http_req_duration: { ok: false } },
    ),
  );
  const f = parsed.findings.find((x) => x.budgetName.endsWith("-p95"));
  assert.equal(f.overBudget, true);
  const nested = parseK6Report(k6Summary({ http_req_duration: { "p(95)": 700 } }, {
    http_req_duration: { "p(95)<500": { ok: false } },
  }));
  assert.equal(nested.findings[0].overBudget, true, "nested expression failures mark measured metrics over budget");
  const failedCount = parseK6Report(k6Summary({ http_req_duration: { "p(95)": 700 } }, {
    http_req_duration: { fails: 1 },
  }));
  assert.equal(failedCount.findings[0].overBudget, true, "positive k6 failure counts mark the measured metric over budget");
  const passedNested = parseK6Report(k6Summary({ http_req_duration: { "p(95)": 700 } }, {
    http_req_duration: { "p(95)<500": { ok: true } },
  }));
  assert.equal(passedNested.findings[0].overBudget, false, "passing nested threshold entries do not make an unbudgeted metric fail");
});

test("classifyPerf handles absent and sparse parsed reports while keeping ratchet policy distinct", () => {
  assert.equal(classifyPerf({}).result, "skip");
  assert.equal(classifyPerf({ parsed: {}, mode: "ratchet", baseFindings: [] }).result, "pass");
});

test("COORD-1066 performance evidence records reported workloads and leaves missing environments unverified", () => {
  const parsed = parsePerfReport(k6Summary({
    "http_req_duration{endpoint:/orders}": { "p(95)": 240 },
  }), { tool: "k6", budgets: { "http-req-duration-p95:/orders": 200 } });
  assert.equal(parsed.evidence.status, "verified");
  assert.deepEqual(parsed.evidence.workloads.map(w => [w.tool, w.target, w.measured, w.budget]), [
    ["k6", "/orders", 240, 200],
  ]);
  assert.equal(parsed.evidence.environment.status, "unreported");
  assert.match(parsed.evidence.limitations[0], /broader workload coverage/);
  const environment = { browser: "Chromium", version: "124" };
  const browserAlias = parsePerfReport({ environment, results: [{ name: "main", size: 10, sizeLimit: 20 }] }, { tool: "size-limit" });
  assert.deepEqual(browserAlias.evidence.environment, { status: "reported", value: environment });
});

test("parsePerfReport: auto-detects the shape across all three sub-tools", () => {
  assert.equal(parsePerfReport(sizeLimitReport([{ name: "a", size: 10, sizeLimit: 5 }])).findings[0].tool, "size-limit");
  assert.equal(parsePerfReport(lhciAssertions([{ auditId: "interactive", url: "/x", actual: 1, expected: 2, passed: true }])).findings[0].tool, "lighthouse");
  assert.equal(parsePerfReport(k6Summary({ http_req_duration: { "p(95)": 1 } })).findings[0].tool, "k6");
});

// ---------------------------------------------------------------------------
// 3. STABLE KEY: budget-name:target — measured/budget drift robust.
// ---------------------------------------------------------------------------
test("normalizeRoute: strips scheme+host, query-string, trailing slash", () => {
  assert.equal(normalizeRoute("https://example.com/home/?a=1#x"), "/home");
  assert.equal(normalizeRoute("http://h/"), "/");
  assert.equal(normalizeRoute("/login"), "/login");
});

test("stable key: perf identity = perf:<target>:<budget-name>::budget (reuses arch-checks key)", () => {
  // Same budget@target, measured/budget numbers differ => SAME key (churn-robust).
  const a = parseSizeLimitReport([{ name: "main", size: 300000, sizeLimit: 250000 }]).findings[0];
  const b = parseSizeLimitReport([{ name: "main", size: 999999, sizeLimit: 100000 }]).findings[0];
  assert.equal(stableFindingKey(a), stableFindingKey(b), "measured/budget drift must NOT change the key");
  assert.match(stableFindingKey(a), /^perf:size:main::budget$/);
  assert.equal(perfStableDetail(a), a.value);
});

test("stable key: DIFFERENT budget-name OR DIFFERENT target => DIFFERENT key", () => {
  const lh = parseLighthouseReport(
    lhciAssertions([
      { auditId: "largest-contentful-paint", url: "/a", actual: 1, expected: 2, passed: true },
      { auditId: "cumulative-layout-shift", url: "/a", actual: 1, expected: 2, passed: true },
      { auditId: "largest-contentful-paint", url: "/b", actual: 1, expected: 2, passed: true },
    ]),
  );
  const keys = new Set(lh.findings.map(stableFindingKey));
  assert.equal(keys.size, 3, "budget-name and target both participate in identity");
  // lcp:/route shape (the documented example).
  assert.ok([...keys].some((k) => k === "perf:/a:lcp::budget"));
});

// ---------------------------------------------------------------------------
// 4. THRESHOLD VERDICT (DEFAULT — budget max): over budget => fail, under => pass.
// ---------------------------------------------------------------------------
test("threshold (default): a budget OVER its max => fail", () => {
  const parsed = parseSizeLimitReport([{ name: "main", size: 300000, sizeLimit: 250000 }]);
  const c = classifyPerf({ parsed }); // mode defaults to threshold
  assert.equal(c.mode, "threshold");
  assert.equal(c.result, "fail");
  assert.equal(c.overBudget, 1);
});

test("threshold (default): all budgets within max => pass (warn-class informational findings)", () => {
  const parsed = parseSizeLimitReport([
    { name: "main", size: 100000, sizeLimit: 250000 },
    { name: "vendor", size: 50000, sizeLimit: 100000 },
  ]);
  const c = classifyPerf({ parsed, mode: "threshold" });
  assert.equal(c.result, "pass");
  assert.equal(c.overBudget, 0);
  assert.equal(c.totals.warn, 2);
});

// ---------------------------------------------------------------------------
// 5. RATCHET VERDICT (regression vs base, COORD-126 reuse): fail only on NEW.
// ---------------------------------------------------------------------------
test("ratchet: a budget that newly went OVER vs base => fail (regression)", () => {
  // base: only legacy 'main' is over budget.
  const base = parseSizeLimitReport([{ name: "main", size: 300000, sizeLimit: 250000 }]);
  // current: legacy 'main' still over (pre-existing) PLUS 'vendor' newly over.
  const current = parseSizeLimitReport([
    { name: "main", size: 310000, sizeLimit: 250000 },
    { name: "vendor", size: 150000, sizeLimit: 100000 },
  ]);
  const c = classifyPerf({ parsed: current, mode: "ratchet", baseFindings: base.findings });
  assert.equal(c.mode, "ratchet");
  assert.equal(c.result, "fail");
  assert.equal(c.newFindings, 1);
  assert.equal(c.preExistingFindings, 1);
});

test("ratchet: an EQUAL-or-better budget set vs base => pass (legacy over-budget is frictionless)", () => {
  const base = parseSizeLimitReport([{ name: "main", size: 300000, sizeLimit: 250000 }]);
  // current: same budget still over, just a different measured number (churn).
  const current = parseSizeLimitReport([{ name: "main", size: 305000, sizeLimit: 250000 }]);
  const c = classifyPerf({ parsed: current, mode: "ratchet", baseFindings: base.findings });
  assert.equal(c.result, "pass");
  assert.equal(c.newFindings, 0);
  assert.equal(c.preExistingFindings, 1);
});

// ---------------------------------------------------------------------------
// 6. TIMEOUT PATH — a hung tool is process-group SIGKILLed within the bound and
// the gate is SKIPPED (never hangs, never fails). FAST fake child.
// ---------------------------------------------------------------------------
function fakeHangingChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 717171;
  // COORD-701: hold the event loop open the way a REAL child does.
  //
  // The bounded runner deliberately unrefs its timeout timer — a hung tool must
  // not keep the gate process alive — and relies on the spawned child's own
  // handles to keep the loop running until the bound elapses. This fake is a
  // bare EventEmitter with no handles at all, so on Node 22 the loop drains
  // before the unref'd timer fires and the test runner reports "Promise
  // resolution is still pending but the event loop has already resolved",
  // which CANCELS every remaining test in the file. Node 25 happens to keep the
  // loop alive long enough, which is why this was invisible there.
  //
  // The keep-alive is self-terminating: it clears on close, and gives up after
  // ~1s regardless, so a test that never closes the child cannot hang the file.
  let ticks = 0;
  const keepAlive = setInterval(() => {
    if (++ticks > 200) clearInterval(keepAlive);
  }, 5);
  child.on("close", () => clearInterval(keepAlive));
  return child;
}

test("runPerfBounded: a hung tool is SIGKILLed (negative pid = process group) within the bound", async () => {
  const child = fakeHangingChild();
  const killed = [];
  const res = await runPerfBounded(
    { bin: "/x/lhci", tool: "lighthouse", repoRoot: "/x", timeoutMs: 20 },
    {
      spawn: () => child,
      kill: (target, sig) => { killed.push([target, sig]); child.emit("close", null); },
    },
  );
  assert.equal(res.timedOut, true);
  // COORD-129: the WHOLE process group is signaled via the NEGATIVE pid.
  assert.deepEqual(killed, [[-child.pid, "SIGKILL"]]);
});

test("runPerfGate: timeout path => result 'skip' (hung tool never fails the gate)", async () => {
  const child = fakeHangingChild();
  const res = await runPerfGate(
    { repoRoot: "/x", mode: "ratchet", timeoutMs: 10 },
    {
      fileExists: () => false,
      lookPath: (n) => (n === "k6" ? "/usr/bin/k6" : null),
      env: { PATH: "/usr/bin", GATE_PERF_TOOL: "k6" },
      spawn: () => child,
      kill: () => child.emit("close", null),
      readReport: () => null,
    },
  );
  assert.equal(res.timedOut, true);
  assert.equal(res.classification.result, "skip");
  assert.match(res.summary, /skip/i);
  assert.equal(res.evidence.verdictPolicy, "no-new-findings-vs-base");
});

test("runPerfGate threshold-mode timeout and malformed output keep absolute-policy evidence", async () => {
  const timedChild = fakeHangingChild();
  const timed = await runPerfGate({ repoRoot: "/x", mode: "threshold", timeoutMs: 10 }, {
    fileExists: () => false,
    lookPath: (n) => n === "k6" ? "/usr/bin/k6" : null,
    env: { PATH: "/usr/bin", GATE_PERF_TOOL: "k6" },
    spawn: () => timedChild,
    kill: () => timedChild.emit("close", null),
  });
  assert.equal(timed.evidence.verdictPolicy, "absolute-threshold");

  const parseChild = fakeHangingChild();
  const malformed = await runPerfGate({ repoRoot: "/x", mode: "threshold" }, {
    fileExists: () => false,
    lookPath: (n) => n === "size-limit" ? "/usr/bin/size-limit" : null,
    env: { PATH: "/usr/bin", GATE_PERF_TOOL: "size-limit" },
    spawn: () => { setImmediate(() => parseChild.emit("close", 0)); return parseChild; },
    readReport: () => "not-json",
  });
  assert.equal(malformed.evidence.verdictPolicy, "absolute-threshold");
});

// ---------------------------------------------------------------------------
// 7. END-TO-END with a FAKE tool + fixture report (no size-limit/lhci/k6 install).
// ---------------------------------------------------------------------------
test("runPerfGate: tool present + fixture size-limit JSON OVER budget => fail (threshold)", async () => {
  const child = fakeHangingChild();
  const report = sizeLimitReport([{ name: "main", size: 300000, sizeLimit: 250000 }]);
  const res = await runPerfGate(
    { repoRoot: "/x", mode: "threshold" },
    {
      fileExists: () => false,
      lookPath: (n) => (n === "size-limit" ? "/usr/bin/size-limit" : null),
      env: { PATH: "/usr/bin", GATE_PERF_TOOL: "size-limit" },
      spawn: () => { setImmediate(() => child.emit("close", 1)); return child; },
      readReport: () => JSON.stringify(report),
    },
  );
  assert.equal(res.ran, true);
  assert.equal(res.classification.result, "fail");
  assert.equal(res.classification.overBudget, 1);
  assert.equal(res.evidence.verdictMode, "threshold");
  assert.equal(res.evidence.verdictPolicy, "absolute-threshold");
  assert.deepEqual(res.evidence.workloads.map(w => w.target), ["size"]);
});

test("runPerfGate: tool present + fixture UNDER budget => pass (threshold)", async () => {
  const child = fakeHangingChild();
  const report = sizeLimitReport([{ name: "main", size: 100000, sizeLimit: 250000 }]);
  const res = await runPerfGate(
    { repoRoot: "/x", mode: "threshold" },
    {
      fileExists: () => false,
      lookPath: (n) => (n === "size-limit" ? "/usr/bin/size-limit" : null),
      env: { PATH: "/usr/bin", GATE_PERF_TOOL: "size-limit" },
      spawn: () => { setImmediate(() => child.emit("close", 0)); return child; },
      readReport: () => JSON.stringify(report),
    },
  );
  assert.equal(res.classification.result, "pass");
  assert.notEqual(res.classification.result, "fail");
});

test("runPerfGate: tool ran but output unparseable => graceful skip (never fail)", async () => {
  const child = fakeHangingChild();
  const res = await runPerfGate(
    { repoRoot: "/x", mode: "ratchet" },
    {
      fileExists: () => false,
      lookPath: (n) => (n === "size-limit" ? "/usr/bin/size-limit" : null),
      env: { PATH: "/usr/bin", GATE_PERF_TOOL: "size-limit" },
      spawn: () => { setImmediate(() => child.emit("close", 0)); return child; },
      readReport: () => "garbage-not-json",
    },
  );
  assert.equal(res.classification.result, "skip");
  assert.notEqual(res.classification.result, "fail");
  assert.equal(res.evidence.verdictPolicy, "no-new-findings-vs-base");
});

// ---------------------------------------------------------------------------
// 8. BUDGET LOADING + summary helpers.
// ---------------------------------------------------------------------------
test("loadBudgets: reads a flat budget-name:target map; tolerant of a bad path", () => {
  const b = loadBudgets("/x/budgets.json", { readBudgets: () => '{"lcp:/home":2500,"bundle-main:size":250000}' });
  assert.equal(b["lcp:/home"], 2500);
  assert.equal(b["bundle-main:size"], 250000);
  assert.deepEqual(loadBudgets("/missing", { readBudgets: () => { throw new Error("nope"); } }), {});
  assert.deepEqual(loadBudgets(null), {});
});

test("slug + SUPPORTED_TOOLS sanity", () => {
  assert.equal(slug("Main Bundle!"), "main-bundle");
  assert.deepEqual(SUPPORTED_TOOLS, ["size-limit", "lighthouse", "k6"]);
});

test("formatPerfSummary: emits a grep-friendly one-liner usable as an artifact field", () => {
  const parsed = parseSizeLimitReport([{ name: "main", size: 100000, sizeLimit: 250000 }]);
  const s = formatPerfSummary(classifyPerf({ parsed, mode: "threshold" }));
  assert.match(s, /^perf: (pass|fail|warn|skip) mode=threshold/);
  // Embeddable as a JSON string value without breaking the artifact.
  assert.doesNotMatch(s, /[\n"]/);
  const empty = classifyPerf({ parsed: parseSizeLimitReport([]), mode: "ratchet" });
  assert.equal(formatPerfSummary(empty), "perf: pass mode=ratchet new=0 pre-existing=0 (budgets=0 fail=0 warn=0)");
});

// ---------------------------------------------------------------------------
// 9. The perf summary is a valid gate-artifact field shape.
// ---------------------------------------------------------------------------
test("gate artifact: the perf summary is schema-valid (round-trips as a complete-artifact field)", () => {
  const { validateGateArtifact } = require("./gate-artifact-schema.js");
  const parsed = parseSizeLimitReport([]);
  const summary = formatPerfSummary(classifyPerf({ parsed, mode: "threshold" }));
  const artifact = {
    lane: "full",
    commit: "abc123",
    result: "pass",
    duration_ms: 10,
    command_list: ["perf (performance budgets, opt-in, mode=threshold)"],
    coverage: null,
    coverage_skip_reason: "off lane",
    audit: null,
    audit_skip_reason: "no lockfile",
    artifact_paths: ["artifacts/gates/full.latest.json"],
    perf: summary, // the new field rides alongside the required fields
  };
  const v = validateGateArtifact(artifact);
  assert.equal(v.complete, true, `artifact must stay complete with the perf field: missing=${v.missing}`);
});

// Run as a script, the code runCli resolves must become the process exit
// status: a caller that shells out cannot observe a resolved promise.
test("CLI entrypoint: a usage error exits 2 with the reason on stderr and nothing on stdout", () => {
  const { spawnSync } = require("child_process");
  const cli = path.join(__dirname, "perf-budget-policy.js");

  const noVerb = spawnSync(process.execPath, [cli], { encoding: "utf8" });
  assert.equal(noVerb.status, 2);
  assert.match(noVerb.stderr, /^usage: perf-budget-policy\.js classify --root <repo> \[--target <url\|script>\]/);
  assert.equal(noVerb.stdout, "");

  const noRoot = spawnSync(process.execPath, [cli, "classify", "--mode", "ratchet"], { encoding: "utf8" });
  assert.equal(noRoot.status, 2);
  assert.equal(noRoot.stderr, "perf: ERROR --root <repo> is required\n");
  assert.equal(noRoot.stdout, "");
});

test("COORD-1052: resolveToolBin honors named tool overrides and rejects unknown tools", () => {
  const { resolveToolBin } = require("./perf-budget-policy.js");
  const deps = { env: { LHCI_BIN: "/fake/lhci" }, fileExists: (p) => p === "/fake/lhci", lookPath: () => null };
  assert.equal(resolveToolBin("lighthouse", "/repo", deps), "/fake/lhci");
  assert.equal(resolveToolBin("unknown", "/repo", deps), null);
});

test("COORD-1052: perf CLI ratchet compares a base report and handles unreadable or invalid baselines", () => {
  const { spawnSync } = require("node:child_process");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "perf-ratchet-"));
  try {
    const bin = path.join(root, "size-limit");
    const report = JSON.stringify([{ name: "main", size: 300, sizeLimit: 200 }]);
    fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s' '${report}'\n`, { mode: 0o755 });
    const base = path.join(root, "base.json");
    const invoke = () => spawnSync(process.execPath, [path.join(__dirname, "perf-budget-policy.js"), "classify", "--root", root, "--mode", "ratchet", "--base-report", base, "--tool", "size-limit"], { encoding: "utf8", env: { ...process.env, SIZE_LIMIT_BIN: bin, GATE_PERF_TOOL: "size-limit" } });
    fs.writeFileSync(base, report);
    assert.equal(invoke().status, 0, "an existing over-budget finding is tolerated");
    fs.writeFileSync(base, "not json");
    assert.equal(invoke().status, 1, "an invalid base leaves the finding new");
    fs.rmSync(base);
    assert.equal(invoke().status, 1, "an unreadable base leaves the finding new");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
