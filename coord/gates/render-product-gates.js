"use strict";
const fs = require("node:fs");
const path = require("node:path");

const template = fs.readFileSync(path.join(__dirname, "product-gate.sh.in"), "utf8");
for (const repo of ["backend", "frontend"]) {
  const output = template.replace(/^## (backend|frontend)\n([\s\S]*?)^## end\n/gm,
    (_, target, body) => target === repo ? body : "");
  const file = path.resolve(__dirname, "../..", repo, "scripts/gate.sh");
  if (process.argv.includes("--write")) fs.writeFileSync(file, output);
  else if (fs.readFileSync(file, "utf8") !== output) {
    console.error(`Stale ${repo} gate. Run node coord/gates/render-product-gates.js --write`);
    process.exitCode = 1;
  }
}
