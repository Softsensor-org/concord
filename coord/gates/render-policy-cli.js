"use strict";

const fs = require("node:fs");
const path = require("node:path");

// Each policy is a distributable file. Render its process boundary in place so
// copying the file never introduces a runtime dependency on this tool.
const policies = {
  "audit-policy": ["classify [--threshold <sev>]", "runAuditClassification"],
  "coverage-policy": ["classify [--min <pct>] [--warn-band <pct>]", "runCoverageClassification"],
  "arch-checks": ["classify [--root <dir>] [--config <json-file>] [--ratchet] [--baseline <ref>]", null],
  "contract-policy": ["<gen|check> [--repo <CODE>]", null],
};

// These functions are embedded verbatim. All names they use are Node builtins
// or lexical bindings supplied by the target policy.
function readStdin(readErrorValue = "") {
  try {
    return require("node:fs").readFileSync(0, "utf8");
  } catch {
    return readErrorValue;
  }
}

function main() {
  const args = process.argv.slice(2);
  process.exitCode = args[0] === "--help" ? printUsage(process.stdout, 0) : runCli(args, {});
}

function replaceRegion(source, name, content) {
  const marker = new RegExp("^// BEGIN generated " + name + "$[\\s\\S]*?^// END generated " + name + "$", "gm");
  if ([...source.matchAll(marker)].length !== 1) throw new Error("Expected one generated " + name + " region");
  return source.replace(marker, () => "// BEGIN generated " + name + "\n" + content + "\n// END generated " + name);
}

for (const [name, [usage, classifier]] of Object.entries(policies)) {
  const file = path.resolve(__dirname, "../engine/scripts", name + ".js");
  const current = fs.readFileSync(file, "utf8");
  const message = JSON.stringify("usage: " + name + ".js " + usage + "\n");
  const usageFunction = `function printUsage(stream, exitCode = 2) {
  stream.write(${message});
  return exitCode;
}`;
  let next = replaceRegion(current, "policy CLI", main.toString() + "\n\n" + usageFunction);
  if (classifier) {
    const dispatch = `function runCli(argv, { stdin, stdout, stderr } = {}) {
  const err = stderr || process.stderr;
  if (argv[0] !== "classify") return printUsage(err);
  return ${classifier}(argv, stdin, stdout || process.stdout, err);
}`;
    next = replaceRegion(next, "classification dispatch", dispatch);
    next = replaceRegion(next, "stdin reader", readStdin.toString());
  }
  if (current === next) continue;
  if (process.argv.includes("--write")) fs.writeFileSync(file, next);
  else {
    console.error("Stale policy CLI in " + file + ". Run node coord/gates/render-policy-cli.js --write");
    process.exitCode = 1;
  }
}
