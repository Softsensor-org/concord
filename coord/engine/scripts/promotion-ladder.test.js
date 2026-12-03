"use strict";

// COORD-1099 (ADR 0036, GOVERNANCE 7.1): the promotion ladder. Each edge keeps the gate GOVERNANCE 7.1 gives it, and
// each requirement below is its own assertion, so removing the requirement from the policy, the gate runner table or the
// verb makes the matching test fail. The edges are enforced locally by `gov promote` (a journaled gate manifest), not by
// a hosted run on the promoted branch (ADR 0036, known limits).

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { gitFixture } = require("./test-git-fixture.js");

const promote = require("./promote.js");

const POLICY_TEXT = fs.readFileSync(path.join(__dirname, "..", "test-policy.json"), "utf8");
const POLICY = JSON.parse(POLICY_TEXT);
const gates = (edge) => POLICY.promotion_edges[edge].gates;

const LADDER = {
  "dev->staging": { has: ["full-suite-sharded-node22"], lacks: ["full-suite-node24"] },
  "staging->main": { has: ["full-suite-node22", "coverage-ratchet"], lacks: ["full-suite-node24"] },
  "main->concord-public-release": { has: ["full-suite-node22", "full-suite-node24", "community-cut-build", "donor-hygiene-scan", "release-secret-scan", "dual-release-verify", "install-canaries-npm-sea"], lacks: [] },
  "main->concord-enterprise-release": { has: ["enterprise-cut-build", "enterprise-qualification"], lacks: ["full-suite-node24"] },
};

test("COORD-1099 ladder: the policy names exactly the four edges", () => {
  assert.deepEqual(Object.keys(POLICY.promotion_edges).sort(), Object.keys(LADDER).sort());
  assert.deepEqual(Object.keys(promote.EDGES).sort(), Object.keys(LADDER).sort());
});

for (const [edge, { has, lacks }] of Object.entries(LADDER)) {
  test(`COORD-1099 ladder: ${edge} requires ${has.join(", ")} and nothing from the other edges' Node lanes`, () => {
    assert.deepEqual([...gates(edge)].sort(), [...has].sort());
    for (const gate of lacks) assert.ok(!gates(edge).includes(gate), `${edge} must not name ${gate}`);
  });
}

test("COORD-1099 ladder: dev->staging runs the sharded full suite on Node 22 through the promotion stage with its ratchet", () => {
  const run = promote.GATE_RUNS["full-suite-sharded-node22"];
  assert.deepEqual([run.lane, run.shardedPromotion], ["node22", true]);
  const source = fs.readFileSync(path.join(__dirname, "promote.js"), "utf8");
  assert.match(source, /"--stage", "promotion"[\s\S]*"--shards", "auto"/, "the gate runs the promotion stage sharded");
  assert.match(source, /runner\?\.engine_coverage\?\.ratchet\?\.result === "pass"/, "a sharded promotion gate passes only with a passing ratchet");
});

test("COORD-1099 ladder: staging->main runs the full suite on Node 22 and measures the coverage ratchet from that run", () => {
  assert.deepEqual([promote.GATE_RUNS["full-suite-node22"].lane, promote.GATE_RUNS["full-suite-node22"].shardedPromotion], ["node22", true]);
  assert.equal(promote.GATE_RUNS["coverage-ratchet"].derivedFrom, "full-suite-node22");
});

test("COORD-1099 ladder: the release edges run Node 22 and Node 24 full suites and every public or Enterprise gate with a runner", () => {
  assert.deepEqual([promote.GATE_RUNS["full-suite-node22"].lane, promote.GATE_RUNS["full-suite-node24"].lane], ["node22", "node24"]);
  for (const gate of [...LADDER["main->concord-public-release"].has, ...LADDER["main->concord-enterprise-release"].has]) {
    assert.ok(promote.GATE_RUNS[gate], `${gate} has a runner, so the producer never records it as passing without running it`);
  }
});

function fixtureAt(t, policyText) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coord1099-ladder-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  gitFixture(root, ["init", "-q"]);
  fs.mkdirSync(path.join(root, "coord", "engine"), { recursive: true });
  fs.writeFileSync(path.join(root, "coord", "engine", "test-policy.json"), policyText);
  gitFixture(root, ["add", "-A"]);
  gitFixture(root, ["commit", "-q", "-m", "policy"]);
  return { root, commit: gitFixture(root, ["rev-parse", "HEAD"]), tree: gitFixture(root, ["rev-parse", "HEAD^{tree}"]) };
}

test("COORD-1099 ladder: the producer plans each edge's gates, with their Node lanes, from the policy at the commit", (t) => {
  const f = fixtureAt(t, POLICY_TEXT);
  const lanes = { "dev->staging": [["full-suite-sharded-node22", "node22"]], "staging->main": [["full-suite-node22", "node22"], ["coverage-ratchet", "node22"]] };
  for (const [edge, expected] of Object.entries(lanes)) {
    const out = promote.produceGateManifest({ edge, commit: f.commit, dryRun: true }, { repo: f.root });
    assert.deepEqual(out.plan.gates.map((g) => [g.gate, g.lane]), expected, edge);
  }
  const planned = (edge) => promote.produceGateManifest({ edge, commit: f.commit, dryRun: true }, { repo: f.root }).plan.gates.map((g) => g.gate);
  assert.ok(planned("main->concord-enterprise-release").includes("enterprise-qualification"));
});

test("COORD-1099 ladder: a candidate policy that drops a required gate cannot produce or verify a manifest for the edge", (t) => {
  const dropped = JSON.parse(POLICY_TEXT);
  dropped.promotion_edges["staging->main"].gates = ["full-suite-node22"];
  dropped.promotion_edges["main->concord-public-release"].gates = dropped.promotion_edges["main->concord-public-release"].gates.filter((g) => g !== "full-suite-node24");
  const f = fixtureAt(t, JSON.stringify(dropped, null, 2));
  const planned = promote.produceGateManifest({ edge: "staging->main", commit: f.commit, dryRun: true }, { repo: f.root }).plan.gates.map((g) => g.gate);
  assert.ok(!planned.includes("coverage-ratchet"), "the dropped gate is visibly absent from the plan (and from the shipped policy test above)");
  assert.throws(() => promote.produceGateManifest({ edge: "main->concord-public-release", commit: f.commit, dryRun: true }, { repo: f.root }), /requires full Node 22 and Node 24 gates/);
});

function manifestFor(t, f, edge, gateMap, policyText) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "coord1099-manifest-")), "m.json");
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  fs.writeFileSync(file, JSON.stringify({ schema: promote.MANIFEST_SCHEMA, edge, commit: f.commit, tree: f.tree,
    policy_sha256: crypto.createHash("sha256").update(policyText).digest("hex"), gates: gateMap }));
  return file;
}

test("COORD-1099 ladder: `gov promote` refuses a manifest that lacks, or has red, any required gate of an edge", (t) => {
  const f = fixtureAt(t, POLICY_TEXT);
  const refuse = (m) => { throw new Error(m); };
  for (const edge of Object.keys(LADDER)) {
    const all = Object.fromEntries(gates(edge).map((g) => [g, "pass"]));
    for (const gate of gates(edge)) {
      const { [gate]: _omitted, ...without } = all;
      assert.throws(() => promote.readGateManifest(manifestFor(t, f, edge, without, POLICY_TEXT), edge, f.commit, f.tree, POLICY_TEXT, refuse, []),
        new RegExp(`missing required gates: .*${gate}`), `${edge} without ${gate}`);
      assert.throws(() => promote.readGateManifest(manifestFor(t, f, edge, { ...all, [gate]: "fail" }, POLICY_TEXT), edge, f.commit, f.tree, POLICY_TEXT, refuse, []),
        new RegExp(`red gate \\(${gate}=fail`), `${edge} red ${gate}`);
    }
  }
});
