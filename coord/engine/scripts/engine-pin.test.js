"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const createEnginePin = require("./engine-pin.js");

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-pin-tree-"));
  const coord = path.join(root, "coord");
  const engine = path.join(coord, "engine");
  fs.mkdirSync(path.join(engine, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(coord, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(engine, "scripts", "engine.js"), "module.exports = 1;\n");
  fs.writeFileSync(path.join(coord, "scripts", "project-helper.js"), "module.exports = 2;\n");
  fs.writeFileSync(path.join(coord, "TEMPLATE_SYNC_MANIFEST.json"), JSON.stringify({
    schema_version: 1,
    manifest_version: "engine-v1",
    items: [{ path: "coord/scripts/project-helper.js", match_policy: "exact" }],
  }, null, 2) + "\n");
  const pin = createEnginePin({ coordDir: coord });
  return { root, coord, engine, pin };
}

function cleanup(root) { fs.rmSync(root, { recursive: true, force: true }); }

test("COORD-516: pin stores a version and one deterministic engine tree fingerprint", () => {
  const f = fixture();
  try {
    const out = f.pin.pin();
    assert.equal(out.pin.schema_version, 2);
    assert.equal(out.pin.manifest_version, "engine-v1");
    assert.equal(out.pin.engine_tree.path, "coord/engine");
    assert.equal(out.pin.engine_tree.algo, "coord-tree-v1+sha256");
    assert.match(out.pin.engine_tree.sha256, /^[0-9a-f]{64}$/);
    assert.equal(out.pin.engine_tree.entries, 1);
    assert.equal(Object.hasOwn(out.pin, "files"), false);
    assert.equal(f.pin.verify().ok, true);
  } finally { cleanup(f.root); }
});

test("COORD-516: a POSIX release pin verifies its content on Windows and executable bits on POSIX", { skip: process.platform === "win32" }, () => {
  const f = fixture();
  try {
    const file = path.join(f.engine, "scripts", "engine.js");
    fs.chmodSync(file, 0o755);
    const release = f.pin.pin();
    const windows = createEnginePin({ coordDir: f.coord, platform: "win32" });
    assert.equal(windows.verify().ok, true);
    const digest = release.pin.engine_tree.content_sha256;
    assert.match(digest, /^[a-f0-9]{64}$/);
    assert.notEqual(digest, release.pin.engine_tree.sha256);
    release.pin.engine_tree.content_sha256 = "0".repeat(64);
    fs.writeFileSync(release.path, JSON.stringify(release.pin));
    assert.equal(f.pin.verify().ok, false);
    assert.equal(windows.verify().ok, false);
    release.pin.engine_tree.content_sha256 = digest;
    fs.writeFileSync(release.path, JSON.stringify(release.pin));
    fs.chmodSync(file, 0o644);
    assert.equal(f.pin.verify().ok, false);
    assert.equal(windows.verify().ok, true);
    fs.writeFileSync(file, "changed bytes");
    assert.equal(windows.verify().ok, false);

    // A legacy digest remains comparable on the host on which it was produced.
    fs.writeFileSync(file, "module.exports = 1;\n");
    fs.chmodSync(file, 0o755);
    delete release.pin.engine_tree.content_sha256;
    fs.writeFileSync(release.path, JSON.stringify(release.pin));
    assert.equal(f.pin.verify().ok, true);
    assert.equal(windows.verify().ok, false);
    const local = windows.pin();
    delete local.pin.engine_tree.content_sha256;
    fs.writeFileSync(local.path, JSON.stringify(local.pin));
    assert.equal(windows.verify().ok, true);
    assert.equal(f.pin.verify().ok, false);
  } finally { cleanup(f.root); }
});

test("COORD-1113: an empty pinned content digest is a mismatch reported as missing, not as the live value", { skip: process.platform === "win32" }, () => {
  const f = fixture();
  try {
    const release = f.pin.pin();
    release.pin.engine_tree.content_sha256 = "";
    fs.writeFileSync(release.path, JSON.stringify(release.pin));
    const report = f.pin.verify();
    assert.equal(report.ok, false);
    const drift = report.problems.find((problem) => problem.code === "engine_tree_drift");
    assert.match(drift.detail, /^coord\/engine content fingerprint changed: pinned missing, live [a-f0-9]{64}$/);
  } finally { cleanup(f.root); }
});

test("COORD-516: engine file and executable mode changes fail the tree verdict", { skip: process.platform === "win32" }, () => {
  const f = fixture();
  try {
    f.pin.pin();
    const file = path.join(f.engine, "scripts", "engine.js");
    fs.writeFileSync(file, "module.exports = 9;\n");
    assert.equal(f.pin.verify().problems[0].code, "engine_tree_drift");
    f.pin.pin();
    fs.chmodSync(file, 0o755);
    assert.equal(f.pin.verify().problems[0].code, "engine_tree_drift");
  } finally { cleanup(f.root); }
});

test("COORD-516: tree drift reports manifest checksum paths for engine files", () => {
  const f = fixture();
  try {
    const crypto = require("node:crypto");
    const enginePath = "coord/engine/scripts/engine.js";
    const engineBytes = fs.readFileSync(path.join(f.engine, "scripts", "engine.js"));
    const manifestPath = path.join(f.coord, "TEMPLATE_SYNC_MANIFEST.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.items.push({ path: enginePath, match_policy: "exact", checksum: {
      algo: "sha256", hex: crypto.createHash("sha256").update(engineBytes).digest("hex"), bytes: engineBytes.length,
    } });
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    f.pin.pin();
    fs.writeFileSync(path.join(f.engine, "scripts", "engine.js"), "module.exports = 9;\n");
    const report = f.pin.verify();
    const treeProblem = report.problems.find((problem) => problem.code === "engine_tree_drift");
    assert.ok(treeProblem);
    assert.deepEqual(treeProblem.files.map(({ path: file, kind }) => ({ path: file, kind })), [
      { path: enginePath, kind: "checksum-drift" },
    ]);
  } finally { cleanup(f.root); }
});

test("COORD-516: project-owned files are outside the engine tree fingerprint", () => {
  const f = fixture();
  try {
    f.pin.pin();
    fs.writeFileSync(path.join(f.coord, "scripts", "project-helper.js"), "changed project state\n");
    assert.equal(f.pin.verify().ok, true);
  } finally { cleanup(f.root); }
});

test("COORD-516: untracked engine files are included in the tree fingerprint", () => {
  const f = fixture();
  try {
    f.pin.pin();
    fs.writeFileSync(path.join(f.engine, "new-module.js"), "module.exports = true;\n");
    const report = f.pin.verify();
    assert.equal(report.ok, false);
    assert.equal(report.problems.some((problem) => problem.code === "engine_tree_drift"), true);
  } finally { cleanup(f.root); }
});

test("COORD-516: tree fingerprint refuses symlinks", { skip: process.platform === "win32" }, () => {
  const f = fixture();
  try {
    fs.symlinkSync(path.join(f.root, "outside"), path.join(f.engine, "link"));
    assert.throws(() => f.pin.pin(), /refuses symlink/);
    assert.equal(fs.existsSync(path.join(f.coord, "engine-pin.json")), false);
  } finally { cleanup(f.root); }
});

test("COORD-516: manifest fingerprint remains independently checked", () => {
  const f = fixture();
  try {
    f.pin.pin();
    const manifestPath = path.join(f.coord, "TEMPLATE_SYNC_MANIFEST.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.manifest_version = "engine-v2";
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    const report = f.pin.verify();
    assert.equal(report.ok, false);
    assert.equal(report.problems.some((problem) => problem.code === "manifest_fingerprint_drift"), true);
    assert.equal(report.pinned_version, "engine-v1");
    assert.equal(report.live_version, "engine-v2");
  } finally { cleanup(f.root); }
});

test("COORD-516: version-1 per-file pins remain verifiable for existing adopters", () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.coord, "engine-pin.json"), JSON.stringify({
      schema_version: 1,
      manifest_version: "engine-v1",
      manifest_fingerprint: f.pin.deriveManifestFingerprint(),
      files: { "coord/scripts/project-helper.js": { sha256: require("node:crypto").createHash("sha256").update("module.exports = 2;\n").digest("hex"), bytes: 20, mode: 0o644 } },
    }, null, 2));
    assert.equal(f.pin.verify().ok, true);
    const win = createEnginePin({ coordDir: f.coord, platform: "win32" });
    assert.equal(win.verify().ok, true);
    fs.writeFileSync(path.join(f.coord, "scripts", "project-helper.js"), "changed\n");
    assert.equal(f.pin.verify().problems.some((problem) => problem.code === "engine_file_drift"), true);
  } finally { cleanup(f.root); }
});

test("COORD-516: legacy pins retain added, removed, missing, appeared, changed and mode diagnostics", { skip: process.platform === "win32" }, () => {
  const f = fixture();
  try {
    const crypto = require("node:crypto");
    const hash = (content) => crypto.createHash("sha256").update(content).digest("hex");
    const currentFiles = {
      "coord/scripts/appeared.js": "now present\n",
      "coord/scripts/changed.js": "current bytes\n",
      "coord/scripts/mode.js": "mode bytes\n",
      "coord/scripts/added.js": "newly tracked\n",
      "coord/scripts/advisory.js": "advisory only\n",
    };
    const manifest = JSON.parse(fs.readFileSync(path.join(f.coord, "TEMPLATE_SYNC_MANIFEST.json"), "utf8"));
    manifest.items.push(null, { path: 42 },
      { path: "coord/scripts/missing.js", match_policy: "exact" },
      { path: "coord/scripts/appeared.js", match_policy: "exact" },
      { path: "coord/scripts/changed.js", match_policy: "exact" },
      { path: "coord/scripts/mode.js", match_policy: "exact" },
      { path: "coord/scripts/added.js", match_policy: "exact" },
      { path: "coord/scripts/advisory.js", match_policy: "advisory" });
    fs.writeFileSync(path.join(f.coord, "TEMPLATE_SYNC_MANIFEST.json"), JSON.stringify(manifest, null, 2) + "\n");
    for (const [file, content] of Object.entries(currentFiles)) {
      const absolute = path.join(f.root, file);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, content);
    }
    const pinFiles = {
      "coord/scripts/project-helper.js": { sha256: hash("module.exports = 2;\n"), bytes: 20, mode: 0o644 },
      "coord/scripts/removed.js": { sha256: hash("removed\n"), bytes: 8, mode: 0o644 },
      "coord/scripts/missing.js": { sha256: hash("missing\n"), bytes: 8, mode: 0o644 },
      "coord/scripts/appeared.js": { missing: true },
      "coord/scripts/changed.js": { sha256: hash("old bytes\n"), bytes: 10, mode: 0o644 },
      "coord/scripts/mode.js": { sha256: hash(currentFiles["coord/scripts/mode.js"]), bytes: currentFiles["coord/scripts/mode.js"].length, mode: 0o755 },
      "coord/scripts/advisory.js": { sha256: hash(currentFiles["coord/scripts/advisory.js"]), bytes: currentFiles["coord/scripts/advisory.js"].length, mode: 0o644 },
    };
    fs.writeFileSync(path.join(f.coord, "engine-pin.json"), JSON.stringify({
      schema_version: 1, manifest_version: "engine-v1",
      manifest_fingerprint: f.pin.deriveManifestFingerprint(), files: pinFiles,
    }, null, 2) + "\n");
    const report = f.pin.verify();
    const problem = report.problems.find((item) => item.code === "engine_file_drift");
    assert.ok(problem);
    assert.deepEqual(new Set(problem.files.map((item) => item.kind)),
      new Set(["added", "removed", "missing", "appeared", "changed", "mode-changed"]));
    assert.equal(problem.files.length, 7, "the skipped advisory pin is also reported as removed from the v1 manifest view");
  } finally { cleanup(f.root); }
});

test("COORD-516: unsupported or incomplete pin schemas fail closed", () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.coord, "engine-pin.json"), JSON.stringify({
      schema_version: 2,
      manifest_fingerprint: f.pin.deriveManifestFingerprint(),
    }));
    const report = f.pin.verify();
    assert.equal(report.ok, false);
    assert.equal(report.problems[0].code, "invalid_engine_pin");

    fs.writeFileSync(path.join(f.coord, "engine-pin.json"), JSON.stringify({
      schema_version: 2,
      engine_tree: { path: "coord/engine", algo: "unsupported-tree-format" },
    }));
    const incompleteTree = f.pin.verify();
    const drift = incompleteTree.problems.find((problem) => problem.code === "engine_tree_drift");
    assert.ok(drift);
    assert.match(drift.detail, /pinned missing/);
  } finally { cleanup(f.root); }
});

test("COORD-516: malformed pin JSON fails through the configured refusal boundary", () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.coord, "engine-pin.json"), "{broken\n");
    assert.throws(() => f.pin.verify(), /Engine pin file is not valid JSON/);
  } finally { cleanup(f.root); }
});

test("COORD-516: verify is read-only and missing pins fail closed", () => {
  const f = fixture();
  try {
    assert.equal(f.pin.verify().problems[0].code, "no_pin");
    f.pin.pin();
    const pinPath = path.join(f.coord, "engine-pin.json");
    const before = fs.readFileSync(pinPath, "utf8");
    fs.writeFileSync(path.join(f.engine, "scripts", "engine.js"), "drift\n");
    f.pin.verify();
    assert.equal(fs.readFileSync(pinPath, "utf8"), before);
  } finally { cleanup(f.root); }
});

test("COORD-516 legacy pin verification identifies removed entries and an absent source manifest", (t) => {
  const f = fixture();
  t.after(() => cleanup(f.root));
  const manifestPath = path.join(f.coord, "TEMPLATE_SYNC_MANIFEST.json");
  fs.writeFileSync(manifestPath, JSON.stringify({ manifest_version: "old" }));
  fs.writeFileSync(path.join(f.coord, "engine-pin.json"), JSON.stringify({
    schema_version: 1, manifest_version: "old", manifest_fingerprint: f.pin.deriveManifestFingerprint(),
    files: { "coord/retired.js": { missing: true } },
  }));
  assert.deepEqual(f.pin.verify().drifted_files, [{ path: "coord/retired.js", kind: "removed", detail: "file in pin no longer tracked by manifest" }]);
  fs.unlinkSync(manifestPath);
  assert.throws(() => f.pin.verify(), /Engine manifest not found/);
});

// ---------------------------------------------------------------------------
// Version-1 (per-file) pins stay READABLE for existing adopters. Only WRITING v1
// pins was retired, so these fixtures write the v1 record with a test-local
// writer that mirrors the retired derivation, then drive the live verifier.
// ---------------------------------------------------------------------------
const crypto = require("node:crypto");

function writeV1Pin(coordDir, platform) {
  const posix = (platform || process.platform) !== "win32";
  const manifestPath = path.join(coordDir, "TEMPLATE_SYNC_MANIFEST.json");
  const manifestBytes = fs.readFileSync(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  const files = {};
  for (const item of manifest.items || []) {
    if (!item || typeof item.path !== "string" || item.match_policy === "advisory") continue;
    const absolute = path.join(coordDir, "..", item.path);
    if (!fs.existsSync(absolute)) { files[item.path] = { missing: true }; continue; }
    const bytes = fs.readFileSync(absolute);
    files[item.path] = { sha256: crypto.createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length,
      ...(posix ? { mode: fs.statSync(absolute).mode & 0o100 ? 0o755 : 0o644 } : {}) };
  }
  const pin = { schema_version: 1, pinned_at: new Date().toISOString(), manifest_version: manifest.manifest_version || null,
    manifest_fingerprint: { sha256: crypto.createHash("sha256").update(manifestBytes).digest("hex"), bytes: manifestBytes.length }, files };
  const pinPath = path.join(coordDir, "engine-pin.json");
  fs.writeFileSync(pinPath, JSON.stringify(pin, null, 2) + "\n");
  return { path: pinPath, pin };
}

function makeLegacyFixture(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ent011-v1-"));
  const coordDir = path.join(root, "coord");
  const scriptsDir = path.join(coordDir, "scripts");
  fs.mkdirSync(path.join(coordDir, "engine"), { recursive: true });
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.writeFileSync(path.join(scriptsDir, "alpha.js"), "module.exports = 1;\n");
  fs.writeFileSync(path.join(scriptsDir, "beta.js"), "module.exports = 2;\n");
  const manifest = overrides.manifest || { schema_version: 1, manifest_version: "test-engine-v1", items: [
    { path: "coord/scripts/alpha.js", match_policy: "exact" }, { path: "coord/scripts/beta.js", match_policy: "exact" } ] };
  fs.writeFileSync(path.join(coordDir, "TEMPLATE_SYNC_MANIFEST.json"), JSON.stringify(manifest, null, 2) + "\n");
  const real = createEnginePin({ coordDir, platform: overrides.platform, fail: (m) => { throw new Error(m); } });
  const mod = Object.create(real);
  mod.pin = () => writeV1Pin(coordDir, overrides.platform);
  return { root, coordDir, scriptsDir, mod };
}

// Schema-2 fixture: the real pin writer (the engine tree must exist to be fingerprinted).
function makeFixture(overrides = {}) {
  const f = makeLegacyFixture(overrides);
  f.mod = createEnginePin({ coordDir: f.coordDir, platform: overrides.platform, fail: (m) => { throw new Error(m); } });
  return f;
}
function cleanupRoot(root) { fs.rmSync(root, { recursive: true, force: true }); }

test("COORD-901: v2 pins are identical for files created under umask 0002 and 0022", { skip: process.platform === "win32" }, () => {
  const make = (mask) => {
    const previous = process.umask(mask);
    try { const f = makeFixture(); fs.writeFileSync(path.join(f.coordDir, "engine", "a.js"), "x\n"); return f; }
    finally { process.umask(previous); }
  };
  const permissive = make(0o002), standard = make(0o022);
  try {
    const left = permissive.mod.pin().pin, right = standard.mod.pin().pin;
    assert.equal(left.engine_tree.sha256, right.engine_tree.sha256);
    assert.equal(left.engine_tree.content_sha256, right.engine_tree.content_sha256);
    assert.equal(fs.statSync(path.join(permissive.coordDir, "engine", "a.js")).mode & 0o777, 0o664, "the fixture exercises the umask-controlled group-write bit");
  } finally { cleanupRoot(permissive.root); cleanupRoot(standard.root); }
});

test("COORD-901: a v2 pin of a manifest without version or items is versionless and verifies", () => {
  const f = makeFixture({ manifest: { schema_version: 1 } });
  try {
    const { pin } = f.mod.pin();
    assert.equal(pin.manifest_version, null);
    const report = f.mod.verify();
    assert.equal(report.ok, true);
    assert.equal(report.pinned_version, null);
    assert.equal(report.live_version, null);
  } finally { cleanupRoot(f.root); }
});

test("ENT-011: verify reports IN-SYNC immediately after pin [version-1 pin]", () => {
  const { root, mod } = makeLegacyFixture();
  try {
    mod.pin();
    const report = mod.verify();
    assert.equal(report.ok, true, "must be in-sync right after pin");
    assert.equal(report.pinned, true);
    assert.equal(report.manifest_fingerprint_drift, false);
    assert.deepEqual(report.drifted_files, []);
    assert.deepEqual(report.problems, []);
  } finally {
    cleanupRoot(root);
  }
});

test("COORD-786: advisory manifest entries are not included in the pinned engine surface [version-1 pin]", () => {
  const { root, mod } = makeLegacyFixture({ manifest: {
    schema_version: 1,
    manifest_version: "test-advisory-v1",
    items: [
      { path: "coord/scripts/alpha.js", match_policy: "exact" },
      { path: "coord/scripts/advisory-only.js", match_policy: "advisory" },
    ],
  } });
  try {
    const { pin } = mod.pin();
    assert.deepEqual(Object.keys(pin.files), ["coord/scripts/alpha.js"]);
    assert.equal(mod.verify().ok, true);
  } finally {
    cleanupRoot(root);
  }
});

test("COORD-901: malformed manifest items are skipped while valid exact entries remain pinned [version-1 pin]", () => {
  const { root, mod } = makeLegacyFixture({ manifest: {
    schema_version: 1,
    manifest_version: "test-mixed-items",
    items: [null, {}, { path: 7 }, { path: "coord/scripts/advisory.js", match_policy: "advisory" },
      { path: "coord/scripts/alpha.js", match_policy: "exact" }],
  } });
  try {
    const { pin } = mod.pin();
    assert.deepEqual(Object.keys(pin.files), ["coord/scripts/alpha.js"]);
    assert.equal(mod.verify().ok, true);
  } finally {
    cleanupRoot(root);
  }
});

test("ENT-011: mutating a tracked engine file -> DRIFT with the offending path [version-1 pin]", () => {
  const { root, scriptsDir, mod } = makeLegacyFixture();
  try {
    mod.pin();
    // Mutate one tracked engine file.
    fs.writeFileSync(path.join(scriptsDir, "alpha.js"), "module.exports = 999;\n");
    const report = mod.verify();
    assert.equal(report.ok, false, "must report drift after a tracked file changes");
    assert.equal(report.manifest_fingerprint_drift, false, "manifest itself did not change");
    const fileProblem = report.problems.find((p) => p.code === "engine_file_drift");
    assert.ok(fileProblem, "must surface an engine_file_drift problem");
    const drifted = fileProblem.files.find((f) => f.path === "coord/scripts/alpha.js");
    assert.ok(drifted, "the offending path must be named");
    assert.equal(drifted.kind, "changed");
    // The untouched file must NOT be reported.
    assert.ok(!fileProblem.files.some((f) => f.path === "coord/scripts/beta.js"));
  } finally {
    cleanupRoot(root);
  }
});

test("COORD-509: POSIX executable-mode drift is part of engine verification [version-1 pin]", { skip: process.platform === "win32" }, () => {
  const { root, scriptsDir, mod } = makeLegacyFixture();
  try {
    const alpha = path.join(scriptsDir, "alpha.js");
    fs.chmodSync(alpha, 0o644);
    mod.pin();
    fs.chmodSync(alpha, 0o755);
    const report = mod.verify();
    assert.strictEqual(report.ok, false);
    const drift = report.drifted_files.find((entry) => entry.path === "coord/scripts/alpha.js");
    assert.strictEqual(drift.kind, "mode-changed");
    assert.match(drift.detail, /644.*755/);
  } finally {
    cleanupRoot(root);
  }
});

test("COORD-901: only Git's owner-execute bit determines the pinned mode [version-1 pin]", { skip: process.platform === "win32" }, () => {
  const { root, scriptsDir, mod } = makeLegacyFixture();
  try {
    const alpha = path.join(scriptsDir, "alpha.js");
    fs.chmodSync(alpha, 0o744);
    mod.pin();
    fs.chmodSync(alpha, 0o755);
    assert.strictEqual(mod.verify().ok, true, "0744 and 0755 both map to Git mode 100755");
    fs.chmodSync(alpha, 0o654);
    assert.strictEqual(mod.verify().ok, false, "removing owner execute changes Git's mode to 100644");
    const drift = mod.verify().drifted_files.find((entry) => entry.path === "coord/scripts/alpha.js");
    assert.strictEqual(drift.kind, "mode-changed");
    assert.match(drift.detail, /755.*644/);
  } finally {
    cleanupRoot(root);
  }
});

test("COORD-901: a POSIX pin missing its mode remains a mode drift [version-1 pin]", { skip: process.platform === "win32" }, () => {
  const { root, coordDir, mod } = makeLegacyFixture();
  try {
    const { path: pinPath } = mod.pin();
    const incompletePin = JSON.parse(fs.readFileSync(pinPath, "utf8"));
    delete incompletePin.files["coord/scripts/alpha.js"].mode;
    fs.writeFileSync(pinPath, JSON.stringify(incompletePin, null, 2) + "\n");
    const drift = mod.verify().drifted_files.find((entry) => entry.path === "coord/scripts/alpha.js");
    assert.strictEqual(drift.kind, "mode-changed");
    assert.match(drift.detail, /missing.*644/);
  } finally {
    cleanupRoot(root);
  }
});

test("COORD-901: legacy raw-mode pins verify against normalized Git modes [version-1 pin]", { skip: process.platform === "win32" }, () => {
  const { root, coordDir, scriptsDir, mod } = makeLegacyFixture();
  try {
    const alpha = path.join(scriptsDir, "alpha.js");
    fs.chmodSync(alpha, 0o644);
    const { path: pinPath } = mod.pin();
    const legacyPin = JSON.parse(fs.readFileSync(pinPath, "utf8"));
    legacyPin.files["coord/scripts/alpha.js"].mode = 0o664;
    fs.writeFileSync(pinPath, JSON.stringify(legacyPin, null, 2) + "\n");
    assert.strictEqual(mod.verify().ok, true, "legacy 0664 pin equals Git mode 100644");
    fs.chmodSync(alpha, 0o744);
    assert.strictEqual(mod.verify().ok, false, "legacy pin still detects executable-bit changes");
  } finally {
    cleanupRoot(root);
  }
});

test("COORD-509: Windows engine pins omit and ignore POSIX mode bits [version-1 pin]", () => {
  const { root, scriptsDir, mod } = makeLegacyFixture({ platform: "win32" });
  try {
    const alpha = path.join(scriptsDir, "alpha.js");
    fs.chmodSync(alpha, 0o644);
    const pinned = mod.pin().pin;
    assert.strictEqual(pinned.files["coord/scripts/alpha.js"].mode, undefined);
    fs.chmodSync(alpha, 0o755);
    assert.strictEqual(mod.verify().ok, true);
  } finally {
    cleanupRoot(root);
  }
});

test("ENT-011: mutating the manifest -> manifest_fingerprint_drift [version-1 pin]", () => {
  const { root, coordDir, mod } = makeLegacyFixture();
  try {
    mod.pin();
    // Bump the manifest version (changes the file bytes -> fingerprint).
    const manifestPath = path.join(coordDir, "TEMPLATE_SYNC_MANIFEST.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.manifest_version = "test-engine-v2";
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    const report = mod.verify();
    assert.equal(report.ok, false);
    assert.equal(report.manifest_fingerprint_drift, true);
    assert.ok(report.problems.some((p) => p.code === "manifest_fingerprint_drift"));
    assert.equal(report.pinned_version, "test-engine-v1");
    assert.equal(report.live_version, "test-engine-v2");
  } finally {
    cleanupRoot(root);
  }
});

test("ENT-011: a missing tracked file -> DRIFT (kind: missing) [version-1 pin]", () => {
  const { root, scriptsDir, mod } = makeLegacyFixture();
  try {
    mod.pin();
    fs.rmSync(path.join(scriptsDir, "beta.js"));
    const report = mod.verify();
    assert.equal(report.ok, false);
    const fileProblem = report.problems.find((p) => p.code === "engine_file_drift");
    const missing = fileProblem.files.find((f) => f.path === "coord/scripts/beta.js");
    assert.ok(missing);
    assert.equal(missing.kind, "missing");
  } finally {
    cleanupRoot(root);
  }
});

test("COORD-901: a file absent at pin time is reported when it later appears [version-1 pin]", () => {
  const { root, scriptsDir, mod } = makeLegacyFixture();
  try {
    const beta = path.join(scriptsDir, "beta.js");
    fs.rmSync(beta);
    const { path: pinPath, pin } = mod.pin();
    const pinnedBytes = fs.readFileSync(pinPath, "utf8");
    assert.deepEqual(pin.files["coord/scripts/beta.js"], { missing: true });
    fs.writeFileSync(beta, "module.exports = 2;\n");
    const report = mod.verify();
    assert.equal(report.ok, false);
    assert.equal(report.drifted_files.find((entry) => entry.path === "coord/scripts/beta.js").kind, "appeared");
    assert.equal(fs.readFileSync(pinPath, "utf8"), pinnedBytes, "verify remains read-only");
  } finally {
    cleanupRoot(root);
  }
});

test("COORD-901: a pin entry no longer tracked by the manifest is reported as removed [version-1 pin]", () => {
  const { root, coordDir, mod } = makeLegacyFixture();
  try {
    const { path: pinPath } = mod.pin();
    const pinnedBytes = fs.readFileSync(pinPath, "utf8");
    const manifestPath = path.join(coordDir, "TEMPLATE_SYNC_MANIFEST.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.items = manifest.items.filter((item) => item.path !== "coord/scripts/beta.js");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    const report = mod.verify();
    assert.equal(report.ok, false);
    assert.equal(report.manifest_fingerprint_drift, true);
    assert.equal(report.drifted_files.find((entry) => entry.path === "coord/scripts/beta.js").kind, "removed");
    assert.equal(fs.readFileSync(pinPath, "utf8"), pinnedBytes, "verify remains read-only");
  } finally {
    cleanupRoot(root);
  }
});

test("COORD-901: incomplete pin metadata fails closed with fingerprint and file drift [version-1 pin]", () => {
  const { root, mod } = makeLegacyFixture();
  try {
    const { path: pinPath } = mod.pin();
    const incompletePin = JSON.parse(fs.readFileSync(pinPath, "utf8"));
    delete incompletePin.manifest_fingerprint;
    delete incompletePin.files;
    fs.writeFileSync(pinPath, JSON.stringify(incompletePin, null, 2) + "\n");
    const pinnedBytes = fs.readFileSync(pinPath, "utf8");
    const report = mod.verify();
    assert.equal(report.ok, false);
    assert.equal(report.manifest_fingerprint_drift, true);
    assert.ok(report.problems.some((problem) => problem.code === "manifest_fingerprint_drift"));
    assert.deepEqual(report.drifted_files.map((entry) => [entry.path, entry.kind]), [
      ["coord/scripts/alpha.js", "added"],
      ["coord/scripts/beta.js", "added"],
    ]);
    assert.equal(fs.readFileSync(pinPath, "utf8"), pinnedBytes, "verify remains read-only");
  } finally {
    cleanupRoot(root);
  }
});

test("COORD-901: invalid pin JSON is rejected with the pin path [version-1 pin]", () => {
  const { root, coordDir, mod } = makeLegacyFixture();
  try {
    const pinPath = path.join(coordDir, "engine-pin.json");
    fs.writeFileSync(pinPath, "{ invalid json\n");
    assert.throws(() => mod.verify(), (error) => error.message.includes(`Engine pin file is not valid JSON: ${pinPath}`));
    assert.equal(fs.readFileSync(pinPath, "utf8"), "{ invalid json\n", "verify does not overwrite invalid pin data");
  } finally {
    cleanupRoot(root);
  }
});

test("ENT-011: verify with no pin reports no_pin (read-only, no crash) [version-1 pin]", () => {
  const { root, coordDir, mod } = makeLegacyFixture();
  try {
    const report = mod.verify();
    assert.equal(report.pinned, false);
    assert.equal(report.ok, false);
    assert.ok(report.problems.some((p) => p.code === "no_pin"));
    // verify must NOT have written a pin file.
    assert.ok(!fs.existsSync(path.join(coordDir, "engine-pin.json")));
  } finally {
    cleanupRoot(root);
  }
});

test("ENT-011: verify is read-only — it never mutates the pin file [version-1 pin]", () => {
  const { root, coordDir, scriptsDir, mod } = makeLegacyFixture();
  try {
    mod.pin();
    const pinPath = path.join(coordDir, "engine-pin.json");
    const before = fs.readFileSync(pinPath, "utf8");
    // Drift the surface, then run verify a couple of times.
    fs.writeFileSync(path.join(scriptsDir, "alpha.js"), "module.exports = 3;\n");
    mod.verify();
    mod.verify();
    const after = fs.readFileSync(pinPath, "utf8");
    assert.equal(after, before, "verify must leave the pin file byte-identical");
  } finally {
    cleanupRoot(root);
  }
});

test("ENT-011: the manifest fingerprint is deterministic", () => {
  const { root: r1, mod: m1 } = makeFixture();
  const { root: r2, mod: m2 } = makeFixture();
  try {
    // Identical fixture bytes must yield identical fingerprints.
    assert.equal(
      m1.deriveManifestFingerprint().sha256,
      m2.deriveManifestFingerprint().sha256
    );
    // And recomputing on the same fixture is stable.
    assert.equal(
      m1.deriveManifestFingerprint().sha256,
      m1.deriveManifestFingerprint().sha256
    );
  } finally {
    cleanupRoot(r1);
    cleanupRoot(r2);
  }
});

test("COORD-901: invalid manifest JSON is rejected with the manifest path", () => {
  const { root, coordDir, mod } = makeFixture();
  try {
    const manifestPath = path.join(coordDir, "TEMPLATE_SYNC_MANIFEST.json");
    fs.writeFileSync(manifestPath, "{ invalid json\n");
    assert.throws(() => mod.pin(), (error) => error.message.includes(`Engine manifest is not valid JSON: ${manifestPath}`));
    assert.ok(!fs.existsSync(path.join(coordDir, "engine-pin.json")), "invalid manifests do not create a pin");
  } finally {
    cleanupRoot(root);
  }
});

test("ENT-011: without an injected fail callback the factory throws on a missing manifest", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ent011-nofail-"));
  const coordDir = path.join(root, "coord");
  fs.mkdirSync(coordDir, { recursive: true });
  try {
    const mod = createEnginePin({ coordDir });
    assert.throws(() => mod.pin(), /Engine manifest not found/);
    assert.ok(!fs.existsSync(path.join(coordDir, "engine-pin.json")), "no pin is written when the manifest is missing");
  } finally {
    cleanupRoot(root);
  }
});

test("COORD-516: a schema-2 pin whose tree digest is absent or not a SHA-256 value is tree drift", () => {
  const f = fixture();
  try {
    const { path: pinPath, pin } = f.pin.pin();
    pin.engine_tree.sha256 = "not-a-digest";
    fs.writeFileSync(pinPath, JSON.stringify(pin));
    const report = f.pin.verify();
    assert.equal(report.ok, false);
    assert.equal(report.problems.find((problem) => problem.code === "engine_tree_drift").pinned.sha256, "not-a-digest");
    delete pin.engine_tree.sha256;
    fs.writeFileSync(pinPath, JSON.stringify(pin));
    const missing = f.pin.verify();
    assert.equal(missing.ok, false);
    assert.match(missing.problems.find((problem) => problem.code === "engine_tree_drift").detail, /pinned missing/);
  } finally { cleanup(f.root); }
});
