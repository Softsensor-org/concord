"use strict";

// COORD-987 (F-11): the one read-only NDJSON journal reader for consumers that
// display, index or export journal events. It skips only blank lines. Every
// other line is returned as { line, record, index, error }:
//   line    the trimmed line text (the bytes event hashes are computed over)
//   record  the parsed JSON value, or undefined when the line did not parse
//   index   the zero-based PHYSICAL line index in the file (blank lines count)
//   error   null for a parsed line, else the SyntaxError from JSON.parse
// A caller decides what a flagged line means. Chain verification in journal.js
// keeps its own strict reader and never uses this module.

const fs = require("fs");

function* parseNdjsonLines(text, newestFirst = false) {
  const lines = text.split("\n");
  for (let offset = 0; offset < lines.length; offset += 1) {
    const index = newestFirst ? lines.length - 1 - offset : offset;
    const line = lines[index].trim();
    if (!line) continue;
    try {
      yield { line, record: JSON.parse(line), index, error: null };
    } catch (error) {
      yield { line, record: undefined, index, error };
    }
  }
}

function readNdjsonRecords(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return Array.from(parseNdjsonLines(fs.readFileSync(filePath, "utf8")));
}

function* newestEffectGroups(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return;
  }
  for (const { record: event } of parseNdjsonLines(text, true)) {
    const effects = event?.details?.external_side_effects;
    if (Array.isArray(effects)) yield { event, effects };
  }
}

module.exports = { readNdjsonRecords, newestEffectGroups };
