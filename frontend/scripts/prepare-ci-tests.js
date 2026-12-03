"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

// The reference frontend can run on its own. Its optional governance UI
// has a separate lockfile and is included in Node's test discovery.
const ui = path.resolve(__dirname, "../apps/coord-ui");
if (fs.existsSync(path.join(ui, "package.json"))) {
  execFileSync(process.execPath, [
    process.env.npm_execpath, "ci", "--include=dev", "--no-audit", "--no-fund",
  ], { cwd: ui, stdio: "inherit" });
}
