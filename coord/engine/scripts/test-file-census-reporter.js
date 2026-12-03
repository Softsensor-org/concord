"use strict";

// COORD-1099: a node:test reporter that records, per test file, how many tests passed, failed, were skipped or
// were todo. The direct-impact PR run uses it to prove every selected suite passed at least one test. It guards
// against an accident, not a forgery: a file that registers one trivial passing test passes. It writes
// nothing to its own destination; each process appends one JSON line to the file named by COORD_TEST_FILE_CENSUS.
const fs = require("node:fs");
const path = require("node:path");

module.exports = async function* fileCensus(source) {
  const files = {};
  for await (const event of source) {
    if (event.type !== "test:pass" && event.type !== "test:fail") continue;
    const data = event.data;
    if (!data || !data.file || (data.details && data.details.type === "suite")) continue;
    // Node reports a file that registers no test (empty, or exiting at the top level) as one passing "test"
    // at line 1, column 1 whose name is the path it was given, resolved against the cwd node itself used.
    const fileEvent = data.nesting === 0 && data.line === 1 && data.column === 1
      && path.resolve(process.cwd(), data.name) === data.file;
    if (fileEvent && event.type === "test:pass") continue;
    const file = path.relative(process.cwd(), data.file).split(path.sep).join("/");
    const entry = files[file] || (files[file] = { pass: 0, fail: 0, skip: 0, todo: 0 });
    if (event.type === "test:fail") entry.fail += 1;
    else if (data.skip !== undefined && data.skip !== false) entry.skip += 1;
    else if (data.todo !== undefined && data.todo !== false) entry.todo += 1;
    else entry.pass += 1;
  }
  const out = process.env.COORD_TEST_FILE_CENSUS;
  if (out) fs.appendFileSync(out, `${JSON.stringify(files)}\n`);
};
