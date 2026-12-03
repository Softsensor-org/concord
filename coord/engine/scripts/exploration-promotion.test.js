"use strict";
const { resolveEngineModule } = require("../../paths.js");
const COORD_ROOT_DIR = require("node:path").resolve(__dirname, "..", "..");

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const promotion = require("./exploration-promotion.js");
const { buildRegistry } = require(resolveEngineModule(COORD_ROOT_DIR, "scripts/coord-cli.js"));

function artifact() {
  return {
    id: "EXP-001",
    kind: "rendered_ui_qa",
    source: { uri: "private://review/rendered-site", label: "Rendered QA" },
    evidence_classes: ["manual_review", "screenshot"],
    confidence: "explicit",
    findings: [
      {
        id: "F-001",
        title: "Checkout CTA is hidden on mobile",
        summary: "Rendered review found mobile CTA below fold.",
        proposed_ticket: { repo: "F", type: "bug", pri: "P1", title: "Fix mobile checkout CTA visibility" },
      },
      {
        id: "F-002",
        title: "Rejected color experiment",
        rejected: true,
        rejection_reason: "Not supported by buyer review evidence.",
      },
    ],
  };
}

test("promoteExplorationArtifact emits dry-run ticket specs with evidence", () => {
  const report = promotion.promoteExplorationArtifact(artifact());
  assert.equal(report.ok, true);
  assert.equal(report.dry_run, true);
  assert.equal(report.proposed_tickets.length, 1);
  assert.equal(report.proposed_tickets[0].source_evidence.source_uri, "private://review/rendered-site");
  assert.equal(report.unpromoted_findings[0].authoritative, false);
});

test("markdown report renders the source and both populated finding sections", () => {
  const report = promotion.promoteExplorationArtifact(artifact());
  const markdown = promotion.renderMarkdown(report);
  assert.match(markdown, /Source: private:\/\/review\/rendered-site/);
  assert.match(markdown, /Proposed tickets: 1/);
  assert.match(markdown, /## Proposed Tickets\n- P1 bug F: Fix mobile checkout CTA visibility \(explicit\)/);
  assert.match(markdown, /## Unpromoted Findings\n- F-002: Rejected color experiment — Not supported by buyer review evidence\./);

  const sparse = artifact();
  sparse.findings = [{ rejected: true, summary: "Rejected finding without an ID" }];
  assert.match(
    promotion.renderMarkdown(promotion.promoteExplorationArtifact(sparse)),
    /- unknown: Rejected finding without an ID — not promoted/
  );
});

test("CLI entrypoint covers help and argument-error output", () => {
  const cliPath = path.join(__dirname, "exploration-promotion.js");
  const help = spawnSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: exploration-promote/);

  const invalid = spawnSync(process.execPath, [cliPath, "--unknown"], { encoding: "utf8" });
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stdout, /Unexpected argument: --unknown/);
});

test("invalid artifacts fail without producing authoritative tickets", () => {
  const report = promotion.promoteExplorationArtifact({ kind: "mystery", findings: [{ title: "x" }] });
  assert.equal(report.ok, false);
  assert.deepEqual(report.findings.map((finding) => finding.code), ["unknown-exploration-kind", "missing-source"]);
  assert.equal(report.proposed_tickets[0].dry_run, true);
});

test("run reads artifact and writes explicit output only", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "exploration-promotion-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "exploration.json"), JSON.stringify(artifact(), null, 2));
  const out = "promotion.json";
  const result = promotion.run(["--artifact", "exploration.json", "--output", out, "--json"], { cwd: dir, log: () => {} });
  assert.equal(result.code, 0);
  const written = JSON.parse(fs.readFileSync(path.join(dir, out), "utf8"));
  assert.equal(written.kind, "concord.exploration.promotion_report");
  assert.equal(written.summary.proposed_tickets, 1);
});

test("coord CLI registers exploration-promote", () => {
  const registry = buildRegistry({ log: () => {} });
  assert.ok(registry["exploration-promote"]);
});

test("exploration promotion covers argument, file, JSON, and refusal result paths", (t) => {
  const messages = [];
  assert.equal(promotion.run([], { log: (line) => messages.push(line) }).code, 1);
  assert.equal(promotion.run(["--artifact", "absent.json"], { cwd: "/tmp", log: (line) => messages.push(line) }).code, 1);
  assert.match(messages[0], /--artifact is required/);
  assert.match(messages[1], /artifact not found/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "exploration-promotion-run-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const goodPath = path.join(root, "good.json");
  const badPath = path.join(root, "bad.json");
  fs.writeFileSync(goodPath, JSON.stringify(artifact()), "utf8");
  fs.writeFileSync(badPath, "{}", "utf8");
  assert.equal(promotion.run(["--artifact", goodPath, "--json"], { log: (line) => messages.push(line) }).code, 0);
  assert.equal(promotion.run(["--artifact", badPath], { log: (line) => messages.push(line) }).code, 2);
});
