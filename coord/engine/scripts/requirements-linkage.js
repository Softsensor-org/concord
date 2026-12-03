#!/usr/bin/env node
"use strict";
const { createReportMain, reportArgumentResult, parseReportFlags } = require("./flag-tables.js");

const fs = require("node:fs");
const path = require("node:path");

const REQUIREMENT_ID_RE = /\b(?:REQ|URS|PRD|SRS|FR|NFR|SEC|DONOR-REQ)-[A-Za-z0-9_.-]+\b/g;
const EVIDENCE_CLASSES = new Set([
  "test_gate",
  "manual_review",
  "screenshot",
  "runtime_receipt",
  "deploy_receipt",
  "data_contract",
  "security_scan",
  "attestation",
  "controlled_document",
  "waiver",
]);

function splitList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  return String(value || "")
    .split(/[,;|]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function readReportJsonInputs(inputs, { fsImpl = fs, command, log }) {
  const present = inputs.map((input) => ({ ...input, exists: Boolean(input.filePath && fsImpl.existsSync(input.filePath)) }));
  for (const input of present) {
    if (!input.exists && input.missing !== "fallback") {
      log(input.missingMessage || `${command}: ${input.label} not found: ${input.displayPath}`);
      return { ok: false };
    }
  }
  const values = {};
  for (const input of present) {
    if (!input.exists) { values[input.key] = input.fallback; continue; }
    try { values[input.key] = JSON.parse(fsImpl.readFileSync(input.filePath, "utf8")); }
    catch (error) {
      if (input.parseFailure === "throw") throw error;
      log(`${command}: malformed JSON in ${input.label} ${input.displayPath}: ${error.message}`);
      return { ok: false };
    }
  }
  return { ok: true, values };
}

function parseExplicitRequirementIds(value) {
  const ids = splitList(value);
  const invalid = ids.filter((id) => !new RegExp(`^${REQUIREMENT_ID_RE.source}$`, "i").test(id));
  if (invalid.length > 0) throw new Error(`invalid requirement id(s): ${invalid.join(", ")}`);
  return Array.from(new Set(ids.map((id) => id.toUpperCase()))).sort();
}

function extractRequirementIds(value) {
  const ids = [];
  const seen = new Set();
  for (const match of String(value || "").matchAll(REQUIREMENT_ID_RE)) {
    const id = match[0].toUpperCase();
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

function collectTicketRows(board) {
  const rows = [];
  for (const section of board.sections || []) {
    if (section.kind !== "table" || !Array.isArray(section.rows)) continue;
    for (const row of section.rows) {
      if (row && typeof row === "object" && row.ID) rows.push(row);
    }
  }
  return rows.sort((a, b) => String(a.ID).localeCompare(String(b.ID)));
}

function normalizeLinkage(row) {
  const hasExplicitRequirementIds = Object.prototype.hasOwnProperty.call(row, "Requirement IDs");
  const explicitRequirementIds = splitList(row["Requirement IDs"]).map((id) => id.toUpperCase());
  const inferredRequirementIds = extractRequirementIds(row.Description || "");
  // An authored field is authoritative, including an explicitly empty value.
  // Keep prose inference separate so old rows remain diagnosable without
  // silently converting historical mentions into declared links.
  const requirementIds = hasExplicitRequirementIds
    ? Array.from(new Set(explicitRequirementIds)).sort()
    : inferredRequirementIds.slice().sort();
  const evidenceClasses = splitList(row["Expected Evidence Class"] || row["Evidence Class"]).map((item) => item.trim());
  const externalRefs = splitList(row["External Refs"] || row["External References"] || row["External Tickets"]);
  return {
    ticket_id: String(row.ID || "").trim(),
    repo: row.Repo || "",
    type: row.Type || "",
    status: row.Status || "",
    requirement_ids: requirementIds,
    has_explicit_requirement_ids: hasExplicitRequirementIds,
    explicit_requirement_ids: explicitRequirementIds.sort(),
    inferred_requirement_ids: inferredRequirementIds.sort(),
    expected_evidence_classes: evidenceClasses.sort(),
    external_refs: externalRefs.sort(),
  };
}

function requirementRegistryIds(registry) {
  return new Set((registry.requirements || []).map((req) => String(req.id || "").toUpperCase()).filter(Boolean));
}

function rowRequiresLinkage(row, options = {}) {
  const status = String(row.Status || "");
  if (["superseded", "deferred"].includes(status)) return false;
  if (options.onlyOpen && ["done"].includes(status)) return false;
  const type = String(row.Type || "").toLowerCase();
  return ["feature", "bug", "test", "docs", "design", "task", "refactor", "infra", "scaffold"].includes(type);
}

function severityForMissing(options = {}) {
  const profile = String(options.profile || "").toLowerCase();
  const lane = String(options.lane || "").toLowerCase();
  if (profile === "regulated" || lane === "regulated") return "fail";
  if (lane === "full" || profile === "product-engineering") return "warning";
  return "info";
}

function analyzeLinkage(board, registry = {}, options = {}) {
  const registryIds = requirementRegistryIds(registry);
  const rows = collectTicketRows(board);
  const tickets = [];
  const findings = [];

  for (const row of rows) {
    const linkage = normalizeLinkage(row);
    tickets.push(linkage);
    if (!rowRequiresLinkage(row, options)) continue;

    if (linkage.requirement_ids.length === 0) {
      findings.push({
        severity: severityForMissing(options),
        code: "missing-requirement-link",
        ticket_id: linkage.ticket_id,
        message: linkage.has_explicit_requirement_ids
          ? "Ticket explicitly declares no requirement IDs."
          : "Ticket has no Requirement IDs field and no requirement id in the description.",
      });
    }

    for (const id of linkage.requirement_ids) {
      if (registryIds.size > 0 && !registryIds.has(id)) {
        findings.push({
          severity: "warning",
          code: "unknown-requirement-id",
          ticket_id: linkage.ticket_id,
          requirement_id: id,
          message: `Requirement id ${id} is not present in the imported registry.`,
        });
      }
    }

    for (const evidence of linkage.expected_evidence_classes) {
      if (!EVIDENCE_CLASSES.has(evidence)) {
        findings.push({
          severity: "warning",
          code: "unknown-evidence-class",
          ticket_id: linkage.ticket_id,
          evidence_class: evidence,
          message: `Expected evidence class ${evidence} is not in the shared vocabulary.`,
        });
      }
    }
  }

  const linked = tickets.filter((ticket) => ticket.requirement_ids.length > 0);
  const explicit = tickets.filter((ticket) => ticket.explicit_requirement_ids.length > 0);
  const findingCounts = countFindings(findings);
  return {
    kind: "concord.requirements.ticket_linkage",
    schema_version: 1,
    profile: options.profile || "product-engineering",
    lane: options.lane || "full",
    tickets,
    findings: findings.sort((a, b) => `${a.severity}:${a.code}:${a.ticket_id}`.localeCompare(`${b.severity}:${b.code}:${b.ticket_id}`)),
    summary: {
      tickets_checked: tickets.length,
      tickets_with_requirement_links: linked.length,
      tickets_with_explicit_requirement_links: explicit.length,
      ...findingCounts,
    },
    ok: findingCounts.failures === 0,
  };
}

function renderMarkdown(report) {
  const lines = [];
  lines.push("# Requirements Linkage");
  lines.push("");
  lines.push(`Profile: ${report.profile}`);
  lines.push(`Lane: ${report.lane}`);
  lines.push(`Tickets checked: ${report.summary.tickets_checked}`);
  lines.push(`Linked tickets: ${report.summary.tickets_with_requirement_links}`);
  lines.push(`Findings: ${report.summary.findings}`);
  lines.push("");
  if (report.findings.length === 0) {
    lines.push("No linkage findings.");
  } else {
    for (const finding of report.findings) {
      lines.push(`- ${finding.severity.toUpperCase()} ${finding.ticket_id}: ${finding.code} - ${finding.message}`);
    }
  }
  return lines.join("\n");
}

function parseArgs(argv) {
  const options = {
    dir: process.cwd(),
    board: "coord/board/tasks.json",
    registry: null,
    json: false,
    profile: "product-engineering",
    lane: "full",
  };
  return parseReportFlags(argv, options, {
    "--dir": { expects: "path" },
    "--board": { expects: "path" },
    "--registry": { expects: "path" },
    "--profile": {},
    "--lane": {},
  });
}

function run(argv = [], deps = {}) {
  const log = deps.log || ((line) => console.log(line));
  const parsed = parseArgs(argv);
  const argumentResult = reportArgumentResult(parsed, "requirements-linkage", "[--dir <root>] [--board <path>] [--registry <path>] [--profile <name>] [--lane <name>] [--json]", log);
  if (argumentResult) return argumentResult;
  const cwd = deps.cwd || process.cwd();
  const fsImpl = deps.fs || fs;
  const root = path.resolve(cwd, parsed.options.dir);
  const boardPath = path.resolve(root, parsed.options.board);
  const boardInput = readReportJsonInputs([
    { key: "board", filePath: boardPath, label: "board", displayPath: parsed.options.board },
  ], { fsImpl, command: "requirements-linkage", log });
  if (!boardInput.ok) return { code: 1 };
  const board = boardInput.values.board;
  let registry = {};
  if (parsed.options.registry) {
    const registryPath = path.resolve(root, parsed.options.registry);
    const registryInput = readReportJsonInputs([
      { key: "registry", filePath: registryPath, label: "registry", displayPath: parsed.options.registry },
    ], { fsImpl, command: "requirements-linkage", log });
    if (!registryInput.ok) return { code: 1 };
    registry = registryInput.values.registry;
  }
  const report = analyzeLinkage(board, registry, {
    profile: parsed.options.profile,
    lane: parsed.options.lane,
  });
  log(parsed.options.json ? JSON.stringify(report, null, 2) : renderMarkdown(report));
  return { code: report.ok ? 0 : 2, report };
}

function countFindings(findings) {
  return { findings: findings.length, failures: findings.filter((item) => item.severity === "fail").length };
}

function writeOrLog(body, output, cwd, log) {
  if (!output) {
    log(body);
    return;
  }
  const outputPath = path.resolve(cwd, output);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${body}\n`);
}

function writeReport(report, json, output, cwd, renderMarkdown, log) {
  writeOrLog(json ? JSON.stringify(report, null, 2) : renderMarkdown(report), output, cwd, log);
}

const main = createReportMain(run);

module.exports = {
  writeOrLog,
  writeReport,
  readReportJsonInputs,
  countFindings,
  analyzeLinkage,
  extractRequirementIds,
  splitList,
  parseExplicitRequirementIds,
  REQUIREMENT_ID_RE,
  normalizeLinkage,
  renderMarkdown,
  main,
  run,
};

if (require.main === module) main();
