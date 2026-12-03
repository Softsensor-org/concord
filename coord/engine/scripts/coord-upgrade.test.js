"use strict";
const { performance } = require("node:perf_hooks");

// COORD-118: tests for `coord upgrade`. All fixtures are os.tmpdir() scratch
// trees — a fake SOURCE engine surface and a TARGET repo — so the live repo,
// the real manifest, and coord/engine-pin.json are never touched. We compose
// the REAL engine-pin module (no stub) for the happy/idempotent/dry-run paths so
// the pin/verify verdict is the genuine ENT-011 engine, and inject a stubbed
// engine-pin only to deterministically force a verify failure for the rollback
// proof.
//
// We prove:
//   - apply: changed surface files updated + a new file added; engine-pin.json
//     regenerated; engine verify passes; exit 0;
//   - idempotent: re-running the same upgrade is a no-op (all unchanged), exit 0,
//     no writes;
//   - --dry-run: prints the plan, writes NOTHING;
//   - rollback: a forced verify failure restores every applied target file to its
//     exact pre-upgrade bytes (and removes added files) + non-zero exit;
//   - project-local files (board, project.config.js) are NEVER touched;
//   - no-argument automatic upgrade is plan-only and digest-gated;
//   - dispatcher registry now routes `upgrade`.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");

const createCoordUpgrade = require("./coord-upgrade.js");
const createEnginePin = require("./engine-pin.js");
const { resolveEngineModule } = require("../../paths.js");
const COORD_ROOT_DIR = path.resolve(__dirname, "..", "..");
const { dispatch, buildRegistry } = require(resolveEngineModule(COORD_ROOT_DIR, "scripts/coord-cli.js"));

// A minimal exact-match manifest tracking two engine files. (The manifest file
// itself is always part of the applied surface.)
function checksum(content) {
  const bytes = Buffer.from(content);
  return {
    algo: "sha256",
    hex: crypto.createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  };
}

function manifest(version, items, contents = {}) {
  return JSON.stringify(
    {
      schema_version: 1,
      manifest_version: version,
      items: items.map((p) => ({ path: p, match_policy: "exact", checksum: checksum(contents[p] || "") })),
    },
    null,
    2
  ) + "\n";
}

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function read(root, rel) {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

function capture() {
  const lines = [];
  return { log: (l) => lines.push(String(l)), text: () => lines.join("\n") };
}

function fixedReleaseSource(source) {
  return {
    resolveLatest: () => ({
      sourceRoot: source,
      ref: "refs/heads/main",
      sha: "2".repeat(40),
      archiveSha256: "3".repeat(64),
      cleanup: () => {},
    }),
  };
}

async function waitForFile(file, timeoutMs = 5000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (fs.existsSync(file)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${file}`);
}

test("COORD-753: readiness polling survives an adjustable wall clock", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord753-ready-"));
  const ready = path.join(dir, "ready");
  const originalWallClock = Date.now;
  const jump = setTimeout(() => { Date.now = () => originalWallClock() + 60000; }, 5);
  const create = setTimeout(() => fs.writeFileSync(ready, "ready"), 40);
  try {
    await waitForFile(ready);
    assert.ok(fs.existsSync(ready));
  } finally {
    clearTimeout(jump);
    clearTimeout(create);
    Date.now = originalWallClock;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
// Build a SOURCE engine (new version) and a TARGET repo (old version). The
// source bumps alpha.js, adds gamma.js, leaves beta.js identical. The target
// also has project-local files that must never be touched.
function makeFixture(opts = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "coord-118-"));
  const source = path.join(tmp, "source");
  const target = path.join(tmp, "target");

  const tracked = ["coord/scripts/alpha.js", "coord/scripts/beta.js", "coord/scripts/gamma.js"];
  const sourceContents = {
    "coord/scripts/alpha.js": "module.exports = 2; // v2\n",
    "coord/scripts/beta.js": "module.exports = 'beta';\n",
    "coord/scripts/gamma.js": "module.exports = 'gamma-new';\n",
  };

  // SOURCE (new engine v2): alpha changed, beta same, gamma new.
  writeFile(source, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v2", tracked, sourceContents));
  for (const [rel, content] of Object.entries(sourceContents)) writeFile(source, rel, content);

  // TARGET (old engine v1): alpha old, beta same, gamma absent. Plus project-local.
  writeFile(target, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v1", tracked, {
    "coord/scripts/alpha.js": "module.exports = 1; // v1\n",
    "coord/scripts/beta.js": "module.exports = 'beta';\n",
    "coord/scripts/gamma.js": "",
  }));
  writeFile(target, "coord/scripts/alpha.js", "module.exports = 1; // v1\n");
  writeFile(target, "coord/scripts/beta.js", "module.exports = 'beta';\n");
  writeFile(target, "coord/project.config.js", "module.exports = { repos: {} }; // LOCAL\n");
  writeFile(target, "coord/board/tasks.json", '{"tasks":[{"ID":"LOCAL-1"}]}\n');
  // COORD-516: every adopter has an engine tree, even when an old source fixture
  // exercises the compatibility per-file source path below.
  writeFile(target, "coord/engine/compatibility-fixture.js", "installed engine tree\n");

  return { tmp, source, target, tracked };
}

function makeTreeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "coord-516-tree-"));
  const source = path.join(tmp, "source"), target = path.join(tmp, "target");
  const rel = "coord/engine/scripts/engine.js";
  const sourceText = "module.exports = 'new';\n";
  const oldText = "module.exports = 'old';\n";
  writeFile(source, rel, sourceText);
  writeFile(source, "coord/engine/scripts/new-unlisted-file.js", "included by the tree pin\n");
  writeFile(source, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v2", [rel], { [rel]: sourceText }));
  createEnginePin({ coordDir: path.join(source, "coord") }).pin({ pinnedAt: "2026-11-27T00:00:00.000Z" });
  writeFile(target, rel, oldText);
  writeFile(target, "coord/engine/scripts/obsolete.js", "removed by whole-tree replacement\n");
  writeFile(target, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v1", [rel], { [rel]: oldText }));
  writeFile(target, "coord/project.config.js", "project bytes\n");
  writeFile(target, "coord/board/tasks.json", "board bytes\n");
  return { tmp, source, target, rel };
}

function writeLegacySourcePin(root, rel) {
  const enginePin = createEnginePin({ coordDir: path.join(root, "coord") });
  const surface = enginePin.deriveSurface();
  const content = fs.readFileSync(path.join(root, rel));
  const stat = fs.statSync(path.join(root, rel));
  writeFile(root, "coord/engine-pin.json", JSON.stringify({
    schema_version: 1,
    pinned_at: "2026-11-27T00:00:00.000Z",
    manifest_version: "engine-v2",
    manifest_fingerprint: surface.manifest_fingerprint,
    files: {
      [rel]: {
        sha256: crypto.createHash("sha256").update(content).digest("hex"),
        bytes: content.length,
        mode: (stat.mode & 0o111) ? 0o755 : 0o644,
      },
    },
  }, null, 2) + "\n");
}

function cleanup(tmp) {
  fs.rmSync(tmp, { recursive: true, force: true });
}

test("atomic upgrade writes preserve explicit modes and clean up descriptors on both open and write failures", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coord-upgrade-atomic-write-"));
  const target = path.join(root, "nested", "target.json");
  try {
    const command = createCoordUpgrade({ log: () => {} });
    command.writeFileAtomicSync(target, "{\"ok\":true}\n", { mode: 0o640 });
    assert.equal(fs.readFileSync(target, "utf8"), "{\"ok\":true}\n");
    if (process.platform !== "win32") assert.equal(fs.statSync(target).mode & 0o777, 0o640);

    const openFailureFs = Object.create(fs);
    openFailureFs.openSync = () => { throw new Error("injected open failure"); };
    assert.throws(() => createCoordUpgrade({ fs: openFailureFs, log: () => {} })
      .writeFileAtomicSync(target, "next"), /injected open failure/);

    const writeFailureFs = Object.create(fs);
    writeFailureFs.writeFileSync = () => { throw new Error("injected write failure"); };
    writeFailureFs.closeSync = (fd) => {
      fs.closeSync(fd);
      throw new Error("injected close failure after write failure");
    };
    assert.throws(() => createCoordUpgrade({ fs: writeFailureFs, log: () => {} })
      .writeFileAtomicSync(target, "next"), /injected write failure/);
    assert.equal(fs.readFileSync(target, "utf8"), "{\"ok\":true}\n", "failed replacement preserves the prior target");
    assert.deepEqual(fs.readdirSync(path.dirname(target)), ["target.json"], "failed temp files are removed");
  } finally {
    cleanup(root);
  }
});

test("apply: updates changed + adds new surface file, regenerates pin, verify passes, exit 0", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const cap = capture();
    const cmd = createCoordUpgrade({ log: cap.log, cwd: () => tmp });
    const result = cmd.run(["--from", source, "--dir", target]);

    assert.strictEqual(result.code, 0, JSON.stringify(result));
    // alpha updated to v2, gamma added, beta unchanged.
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), "module.exports = 2; // v2\n");
    assert.strictEqual(read(target, "coord/scripts/gamma.js"), "module.exports = 'gamma-new';\n");
    assert.strictEqual(read(target, "coord/scripts/beta.js"), "module.exports = 'beta';\n");
    // Manifest applied (target now declares engine-v2).
    assert.match(read(target, "coord/TEMPLATE_SYNC_MANIFEST.json"), /engine-v2/);
    // engine-pin.json regenerated over the new surface, and it verifies in-sync.
    const pinPath = path.join(target, "coord", "engine-pin.json");
    assert.ok(fs.existsSync(pinPath), "engine-pin.json must be written");
    const pin = JSON.parse(read(target, "coord/engine-pin.json"));
    assert.strictEqual(pin.manifest_version, "engine-v2");
    assert.match(cap.text(), /engine verify PASS/);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-516: upgrade replaces the engine directory as one tree and preserves project paths", () => {
  const { tmp, source, target, rel } = makeTreeFixture();
  try {
    const configBefore = fs.readFileSync(path.join(target, "coord/project.config.js"));
    const boardBefore = fs.readFileSync(path.join(target, "coord/board/tasks.json"));
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.equal(result.code, 0);
    assert.equal(read(target, rel), "module.exports = 'new';\n");
    assert.equal(fs.existsSync(path.join(target, "coord/engine/scripts/obsolete.js")), false);
    assert.equal(fs.existsSync(path.join(target, "coord/engine/scripts/new-unlisted-file.js")), true);
    const pin = JSON.parse(read(target, "coord/engine-pin.json"));
    assert.equal(pin.schema_version, 2);
    assert.equal(pin.engine_tree.path, "coord/engine");
    assert.equal(fs.readFileSync(path.join(target, "coord/project.config.js")).compare(configBefore), 0);
    assert.equal(fs.readFileSync(path.join(target, "coord/board/tasks.json")).compare(boardBefore), 0);
  } finally { cleanup(tmp); }
});

test("COORD-516: source tree that differs from its v2 pin is refused before target writes", () => {
  const { tmp, source, target, rel } = makeTreeFixture();
  try {
    const before = treeState(path.join(target, "coord/engine"));
    const targetManifest = read(target, "coord/TEMPLATE_SYNC_MANIFEST.json");
    writeFile(source, "coord/engine/scripts/new-unlisted-file.js", "changed after source pin\n");
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.equal(result.code, 1);
    assert.match(result.error, /source engine pin verification failed/);
    assert.deepEqual(treeState(path.join(target, "coord/engine")), before);
    assert.equal(read(target, rel), "module.exports = 'old';\n");
    assert.equal(read(target, "coord/TEMPLATE_SYNC_MANIFEST.json"), targetManifest);
    assert.equal(fs.existsSync(path.join(target, "coord/engine-pin.json")), false);
  } finally { cleanup(tmp); }
});

test("COORD-516: malformed source pin JSON is refused before target writes", () => {
  const { tmp, source, target, rel } = makeTreeFixture();
  try {
    const before = treeState(path.join(target, "coord/engine"));
    const targetManifest = read(target, "coord/TEMPLATE_SYNC_MANIFEST.json");
    writeFile(source, "coord/engine-pin.json", "{broken\n");
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.equal(result.code, 1);
    assert.match(result.error, /source engine pin is not valid JSON/);
    assert.deepEqual(treeState(path.join(target, "coord/engine")), before);
    assert.equal(read(target, rel), "module.exports = 'old';\n");
    assert.equal(read(target, "coord/TEMPLATE_SYNC_MANIFEST.json"), targetManifest);
  } finally { cleanup(tmp); }
});

test("COORD-516: source pin verification also rejects a self-consistent pin with stale manifest checksums", () => {
  const { tmp, source, target, rel } = makeTreeFixture();
  try {
    const before = treeState(path.join(target, "coord/engine"));
    const manifestPath = path.join(source, "coord/TEMPLATE_SYNC_MANIFEST.json");
    const sourceManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    sourceManifest.items[0].checksum.hex = "0".repeat(64);
    writeFile(source, "coord/TEMPLATE_SYNC_MANIFEST.json", JSON.stringify(sourceManifest, null, 2) + "\n");
    // Refresh the tree pin over the changed manifest. Tree/pin verification
    // now passes, so the separate manifest-vs-files check must refuse it.
    createEnginePin({ coordDir: path.join(source, "coord") }).pin({ pinnedAt: "2026-11-27T00:00:00.000Z" });
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.equal(result.code, 1);
    assert.match(result.error, /source engine tree does not match its template manifest/);
    assert.deepEqual(treeState(path.join(target, "coord/engine")), before);
    assert.equal(read(target, rel), "module.exports = 'old';\n");
  } finally { cleanup(tmp); }
});

test("COORD-516: a v2-pinned source with a malformed manifest is refused before target writes", () => {
  const { tmp, source, target } = makeTreeFixture();
  try {
    const prior = treeState(target);
    writeFile(source, "coord/TEMPLATE_SYNC_MANIFEST.json", "{malformed\n");
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.equal(result.code, 1);
    assert.match(result.error, /engine manifest is not valid JSON/);
    assert.deepEqual(treeState(target), prior);
  } finally { cleanup(tmp); }
});

test("COORD-516: source manifest changing after planning is rejected by the pin verification callback", () => {
  const { tmp, source, target } = makeTreeFixture();
  try {
    const prior = treeState(target);
    const manifestPath = path.join(source, "coord/TEMPLATE_SYNC_MANIFEST.json");
    const sourceFs = Object.create(fs);
    let firstRead = true;
    sourceFs.readFileSync = (file, ...args) => {
      const value = fs.readFileSync(file, ...args);
      if (firstRead && path.resolve(String(file)) === manifestPath) {
        firstRead = false;
        fs.writeFileSync(manifestPath, "{changed after initial manifest read\n");
      }
      return value;
    };
    const result = createCoordUpgrade({ fs: sourceFs, log: () => {}, cwd: () => tmp })
      .run(["--from", source, "--dir", target]);
    assert.equal(result.code, 1);
    assert.match(result.error, /Engine manifest is not valid JSON/);
    assert.deepEqual(treeState(target), prior);
  } finally { cleanup(tmp); }
});

test("COORD-516: a missing target engine tree is added as one pinned tree", () => {
  const { tmp, source, target, rel } = makeTreeFixture();
  try {
    fs.rmSync(path.join(target, "coord/engine"), { recursive: true, force: true });
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.equal(result.code, 0, JSON.stringify(result));
    assert.equal(read(target, rel), "module.exports = 'new';\n");
    assert.equal(fs.existsSync(path.join(target, "coord/engine/scripts/new-unlisted-file.js")), true);
    assert.equal(JSON.parse(read(target, "coord/engine-pin.json")).schema_version, 2);
  } finally { cleanup(tmp); }
});

test("COORD-516 failed first-time tree installation restores the missing engine directory", (t) => {
  const { tmp, source, target } = makeTreeFixture();
  t.after(() => cleanup(tmp));
  const engine = path.join(target, "coord/engine");
  fs.rmSync(engine, { recursive: true });
  const pinPath = path.join(target, "coord/engine-pin.json");
  assert.equal(fs.existsSync(pinPath), false);
  const result = createCoordUpgrade({ cwd: () => tmp, log: () => {}, checkpoint(name) {
    if (name === "after-engine-tree-replace") throw new Error("interrupt first tree install");
  } }).run(["--from", source, "--dir", target]);
  assert.equal(result.code, 1);
  assert.match(result.error, /interrupt first tree install/);
  assert.equal(fs.existsSync(engine), false);
  assert.deepEqual(result.rollbackFailures, []);
  assert.equal(fs.existsSync(pinPath), false);
  assert.deepEqual(fs.readdirSync(path.join(target, "coord/.runtime/upgrade-transactions")), []);
});

test("COORD-516: v2 tree upgrade updates a shipped legacy mirror when target engine file is absent", () => {
  for (const platform of [undefined, "win32"]) {
    const { tmp, source, target } = makeTreeFixture();
    const engineRel = "coord/engine/gates/affected-targets.json";
    const legacyRel = "coord/gates/affected-targets.json";
    try {
      const shipped = fs.readFileSync(path.join(COORD_ROOT_DIR, "gates/affected-targets.json"), "utf8");
      const next = `${shipped.trimEnd()}\n\n`;
      writeFile(source, engineRel, next);
      const items = ["coord/engine/scripts/engine.js", engineRel];
      writeFile(source, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v2", items, {
        [items[0]]: read(source, items[0]), [engineRel]: next,
      }));
      createEnginePin({ coordDir: path.join(source, "coord") }).pin({ pinnedAt: "2026-11-27T00:00:00.000Z" });
      writeFile(target, legacyRel, shipped);

      const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp, platform }).run(["--from", source, "--dir", target]);
      assert.equal(result.code, 0, JSON.stringify(result));
      assert.equal(read(target, engineRel), next);
      assert.equal(read(target, legacyRel), next, "the known shipped legacy copy follows the tree update");
    } finally { cleanup(tmp); }
  }
});

test("COORD-516: an unpinned source tree retains authenticated legacy file upgrade behavior", () => {
  const { tmp, source, target, rel } = makeTreeFixture();
  try {
    fs.rmSync(path.join(source, "coord/engine-pin.json"));
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.equal(result.code, 0, JSON.stringify(result));
    assert.equal(read(target, rel), "module.exports = 'new';\n");
    assert.equal(fs.existsSync(path.join(target, "coord/engine/scripts/new-unlisted-file.js")), false);
    assert.equal(fs.existsSync(path.join(target, "coord/engine/scripts/obsolete.js")), true);
  } finally { cleanup(tmp); }
});

test("COORD-516: a missing legacy source file is skipped and never deletes the target copy", () => {
  const { tmp, source, target, rel } = makeTreeFixture();
  try {
    fs.rmSync(path.join(source, "coord/engine-pin.json"));
    fs.rmSync(path.join(source, rel));
    const prior = read(target, rel);
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.equal(result.code, 1);
    assert.equal(read(target, rel), prior, "the old target copy remains intact");
  } finally { cleanup(tmp); }
});

test("COORD-516: staged tree copy is rejected and rolled back when it differs from the reviewed source", () => {
  const { tmp, source, target } = makeTreeFixture();
  try {
    const prior = treeState(path.join(target, "coord/engine"));
    const corruptingFs = Object.create(fs);
    corruptingFs.cpSync = (from, to, options) => {
      fs.cpSync(from, to, options);
      if (path.basename(to) === "next-engine-tree") {
        writeFile(to, "scripts/engine.js", "unexpected staged bytes\n");
      }
    };
    const result = createCoordUpgrade({ fs: corruptingFs, log: () => {}, cwd: () => tmp })
      .run(["--from", source, "--dir", target]);
    assert.equal(result.code, 1);
    assert.match(result.error, /staged engine tree fingerprint does not match reviewed source/);
    assert.deepEqual(treeState(path.join(target, "coord/engine")), prior);
  } finally { cleanup(tmp); }
});

test("COORD-516: backup fingerprint mismatch aborts before mutation and removes the incomplete transaction", () => {
  const { tmp, source, target } = makeTreeFixture();
  try {
    const prior = treeState(path.join(target, "coord/engine"));
    const corruptingFs = Object.create(fs);
    corruptingFs.cpSync = (from, to, options) => {
      fs.cpSync(from, to, options);
      if (String(to).endsWith(".tree")) {
        writeFile(to, "scripts/engine.js", "corrupt transaction backup\n");
      }
    };
    const result = createCoordUpgrade({ fs: corruptingFs, log: () => {}, cwd: () => tmp })
      .run(["--from", source, "--dir", target]);
    assert.equal(result.code, 1);
    assert.match(result.error, /transaction tree backup did not verify/);
    assert.deepEqual(treeState(path.join(target, "coord/engine")), prior);
    assert.deepEqual(fs.readdirSync(path.join(target, "coord/.runtime/upgrade-transactions")), []);
  } finally { cleanup(tmp); }
});

test("COORD-516: an engine tree replaced by a symlink during transaction capture is refused", () => {
  const { tmp, source, target } = makeTreeFixture();
  try {
    const enginePath = path.resolve(target, "coord/engine");
    const prior = treeState(enginePath);
    const racingFs = Object.create(fs);
    racingFs.lstatSync = (file, ...args) => {
      const stat = fs.lstatSync(file, ...args);
      const stack = new Error().stack || "";
      if (path.resolve(String(file)) === enginePath && stack.includes("captureBackup")) {
        return new Proxy(stat, {
          get(targetStat, key, receiver) {
            if (key === "isSymbolicLink") return () => true;
            return Reflect.get(targetStat, key, receiver);
          },
        });
      }
      return stat;
    };
    const result = createCoordUpgrade({ fs: racingFs, log: () => {}, cwd: () => tmp })
      .run(["--from", source, "--dir", target]);
    assert.equal(result.code, 1);
    assert.match(result.error, /transaction target has unsupported file type: coord\/engine/);
    assert.deepEqual(treeState(enginePath), prior);
  } finally { cleanup(tmp); }
});

test("COORD-516: a tree disappearing during backup capture aborts and cleans transaction state", () => {
  const { tmp, source, target } = makeTreeFixture();
  try {
    const enginePath = path.resolve(target, "coord/engine");
    const prior = treeState(enginePath);
    const racingFs = Object.create(fs);
    let disappeared = false;
    racingFs.existsSync = (file) => {
      const stack = new Error().stack || "";
      if (path.resolve(String(file)) === enginePath && stack.includes("captureBackup")) {
        disappeared = true;
        return false;
      }
      return fs.existsSync(file);
    };
    const result = createCoordUpgrade({ fs: racingFs, log: () => {}, cwd: () => tmp })
      .run(["--from", source, "--dir", target]);
    assert.equal(disappeared, true);
    assert.equal(result.code, 1);
    assert.match(result.error, /transaction target has unsupported file type: coord\/engine/);
    assert.deepEqual(treeState(enginePath), prior);
    const transactionRoot = path.join(target, "coord/.runtime/upgrade-transactions");
    if (fs.existsSync(transactionRoot)) assert.deepEqual(fs.readdirSync(transactionRoot), []);
  } finally { cleanup(tmp); }
});

test("COORD-516: corrupted tree backup is refused and retained for recovery", () => {
  const { tmp, source, target } = makeTreeFixture();
  let corrupted = false;
  try {
    const prior = treeState(path.join(target, "coord/engine"));
    const result = createCoordUpgrade({
      log: () => {}, cwd: () => tmp,
      checkpoint: (name) => {
        if (name === "after-transaction-prepared") {
          const root = path.join(target, "coord/.runtime/upgrade-transactions");
          const tx = fs.readdirSync(root)[0];
          const txDir = path.join(root, tx);
          const journal = JSON.parse(fs.readFileSync(path.join(txDir, "transaction.json"), "utf8"));
          const treeEntry = journal.entries.find((entry) => entry.rel === "coord/engine");
          assert.equal(treeEntry.kind, "directory");
          writeFile(path.join(txDir, treeEntry.backup), "scripts/engine.js", "corrupt backup bytes\n");
          corrupted = true;
        }
        if (name === "after-transaction-applying") throw new Error("injected failure after backup corruption");
      },
    }).run(["--from", source, "--dir", target]);
    assert.equal(corrupted, true);
    assert.equal(result.code, 1);
    assert.ok(result.rollbackFailures.some((failure) =>
      failure.path === "coord/engine" && /backup fingerprint mismatch/.test(failure.error)));
    assert.deepEqual(treeState(path.join(target, "coord/engine")), prior);
    const root = path.join(target, "coord/.runtime/upgrade-transactions");
    const tx = fs.readdirSync(root)[0];
    const journal = JSON.parse(fs.readFileSync(path.join(root, tx, "transaction.json"), "utf8"));
    assert.equal(journal.status, "incomplete-recovery");
  } finally { cleanup(tmp); }
});

test("COORD-516: failed retirement verification restores a reappeared target file", () => {
  const { tmp, source, target } = makeFixture();
  const retired = "coord/scripts/beta.js";
  try {
    const prior = fs.readFileSync(path.join(target, retired));
    const items = ["coord/scripts/alpha.js", "coord/scripts/gamma.js"];
    writeFile(source, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v3", items, {
      [items[0]]: read(source, items[0]), [items[1]]: read(source, items[1]),
    }));
    let reappeared = false;
    const result = createCoordUpgrade({
      log: () => {}, cwd: () => tmp,
      checkpoint: (name) => {
        if (name === `after-remove:${retired}`) {
          writeFile(target, retired, "concurrent reappearance\n");
          reappeared = true;
        }
      },
    }).run(["--from", source, "--dir", target]);
    assert.equal(reappeared, true);
    assert.equal(result.code, 1);
    assert.equal(result.error, "independent target verification failed");
    assert.deepEqual(fs.readFileSync(path.join(target, retired)), prior);
  } finally { cleanup(tmp); }
});

test("COORD-516: surface-path validation skips null items and refuses project-owned or policy-less entries", () => {
  const command = createCoordUpgrade({ log: () => {} });
  assert.deepEqual(command.surfacePaths({}), ["coord/TEMPLATE_SYNC_MANIFEST.json"]);
  assert.deepEqual(command.surfacePaths({ items: [null] }), ["coord/TEMPLATE_SYNC_MANIFEST.json"]);
  assert.throws(() => command.surfacePaths({
    items: [{ path: "coord/PLAN.md", match_policy: "exact" }],
  }), /may not manage project-owned path/);
  assert.throws(() => command.surfacePaths({
    items: [{ path: "coord/scripts/future.js" }],
  }), /match_policy.*missing/);
});

test("COORD-516: tree replacement updates a pristine legacy gate mirror", () => {
  const { tmp, source, target } = makeTreeFixture();
  try {
    const gate = "coord/engine/gates/affected-targets.json";
    const legacy = "coord/gates/affected-targets.json";
    writeFile(source, gate, "new engine gate bytes\n");
    createEnginePin({ coordDir: path.join(source, "coord") }).pin({ pinnedAt: "2026-11-27T00:00:00.000Z" });
    writeFile(target, gate, "old engine gate bytes\n");
    writeFile(target, legacy, "old engine gate bytes\n");
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.equal(result.code, 0, JSON.stringify(result));
    assert.equal(read(target, gate), "new engine gate bytes\n");
    assert.equal(read(target, legacy), "new engine gate bytes\n");
  } finally { cleanup(tmp); }
});

test("COORD-516: --check reports manifest checksum drift separately from a valid tree pin", () => {
  const { tmp, target } = makeTreeFixture();
  try {
    const manifestPath = path.join(target, "coord/TEMPLATE_SYNC_MANIFEST.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.items[0].checksum.hex = "0".repeat(64);
    writeFile(target, "coord/TEMPLATE_SYNC_MANIFEST.json", JSON.stringify(manifest, null, 2) + "\n");
    createEnginePin({ coordDir: path.join(target, "coord") }).pin({ pinnedAt: "2026-11-27T00:00:00.000Z" });
    const cap = capture();
    const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp }).run(["--check", "--dir", target, "--json"]);
    assert.equal(result.code, 1);
    const report = JSON.parse(cap.text());
    assert.equal(report.verdict, "engine-drift");
    assert.ok(report.problems.some((problem) => problem.code === "template_manifest_drift"));
  } finally { cleanup(tmp); }
});

test("COORD-516: --check reports a malformed integrity pin through its refusal boundary", () => {
  const { tmp, target } = makeTreeFixture();
  try {
    writeFile(target, "coord/engine-pin.json", "{broken\n");
    const cap = capture();
    const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp }).run(["--check", "--dir", target, "--json"]);
    assert.equal(result.code, 1);
    assert.match(result.error, /Engine pin file is not valid JSON/);
    assert.equal(JSON.parse(cap.text()).verdict, "fail");
    const human = capture();
    const humanResult = createCoordUpgrade({ log: human.log, cwd: () => tmp }).run(["--check", "--dir", target]);
    assert.equal(humanResult.code, 1);
    assert.match(human.text(), /engine verify errored: Engine pin file is not valid JSON/);
  } finally { cleanup(tmp); }
});

test("COORD-516: target engine tree symlinks are refused without touching their destination", { skip: process.platform === "win32" }, () => {
  const { tmp, source, target } = makeTreeFixture();
  try {
    const outside = path.join(tmp, "outside-engine");
    writeFile(tmp, "outside-engine/keep.txt", "outside bytes\n");
    fs.rmSync(path.join(target, "coord/engine"), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(target, "coord/engine"), "dir");
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.equal(result.code, 1);
    assert.match(result.error, /target coord\/engine must be a real directory/);
    assert.equal(read(tmp, "outside-engine/keep.txt"), "outside bytes\n");
    assert.equal(fs.lstatSync(path.join(target, "coord/engine")).isSymbolicLink(), true);
  } finally { cleanup(tmp); }
});

test("COORD-516: a tree change after swap fails independent verification and restores the exact prior tree", () => {
  const { tmp, source, target, rel } = makeTreeFixture();
  try {
    const oldTree = treeState(path.join(target, "coord/engine"));
    const result = createCoordUpgrade({
      log: () => {}, cwd: () => tmp,
      checkpoint: (name) => {
        if (name === "after-transaction-verifying") writeFile(target, rel, "post-swap concurrent edit\n");
      },
    }).run(["--from", source, "--dir", target]);
    assert.equal(result.code, 1);
    assert.equal(result.error, "independent target verification failed");
    assert.deepEqual(treeState(path.join(target, "coord/engine")), oldTree);
    assert.equal(read(target, rel), "module.exports = 'old';\n");
  } finally { cleanup(tmp); }
});

test("COORD-516: legacy v1 source applies authenticated manifest files without copying extra engine files", () => {
  const { tmp, source, target, rel } = makeTreeFixture();
  try {
    writeLegacySourcePin(source, rel);
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.equal(result.code, 0, JSON.stringify(result));
    assert.equal(read(target, rel), "module.exports = 'new';\n");
    assert.equal(fs.existsSync(path.join(target, "coord/engine/scripts/new-unlisted-file.js")), false);
    assert.equal(fs.existsSync(path.join(target, "coord/engine/scripts/obsolete.js")), true);
    const pinPath = "coord/engine-pin.json";
    assert.equal(read(target, pinPath), read(source, pinPath));
    const upgrade = createCoordUpgrade({ log: () => {}, cwd: () => tmp });
    const args = ["--from", source, "--dir", target];
    require("./engine-pin.js")({ coordDir: path.join(target, "coord") }).pin();
    assert.equal(upgrade.run(args).code, 0);
    assert.equal(read(target, pinPath), read(source, pinPath));
    assert.equal(upgrade.run(args).applied, 0);
  } finally { cleanup(tmp); }
});

test("COORD-516: injected failure after tree swap restores exact engine tree and project bytes", () => {
  const { tmp, source, target, rel } = makeTreeFixture();
  try {
    const oldTree = treeState(path.join(target, "coord/engine"));
    const configBefore = fs.readFileSync(path.join(target, "coord/project.config.js"));
    const boardBefore = fs.readFileSync(path.join(target, "coord/board/tasks.json"));
    const result = createCoordUpgrade({
      log: () => {}, cwd: () => tmp,
      checkpoint: (name) => { if (name === "after-engine-tree-replace") throw new Error("injected after engine replacement"); },
    }).run(["--from", source, "--dir", target]);
    assert.equal(result.code, 1);
    assert.deepEqual(treeState(path.join(target, "coord/engine")), oldTree);
    assert.equal(read(target, rel), "module.exports = 'old';\n");
    assert.equal(fs.readFileSync(path.join(target, "coord/project.config.js")).compare(configBefore), 0);
    assert.equal(fs.readFileSync(path.join(target, "coord/board/tasks.json")).compare(boardBefore), 0);
  } finally { cleanup(tmp); }
});

test("COORD-895: an upgrade preserves the project-configured board branch", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const config = 'module.exports = { boardBranch: "governance", repos: {} }; // LOCAL\n';
    writeFile(target, "coord/project.config.js", config);
    // The new engine ships its own (template) config; it is not managed surface.
    writeFile(source, "coord/project.config.js", "module.exports = { repos: {} };\n");
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.strictEqual(result.code, 0);
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), "module.exports = 2; // v2\n", "the engine did upgrade");
    assert.strictEqual(read(target, "coord/project.config.js"), config);
    const { resolveProjectConfig } = require("../../paths.js");
    assert.strictEqual(resolveProjectConfig(path.join(target, "coord"), undefined, { forceDefault: true }).boardBranch, "governance");
  } finally {
    cleanup(tmp);
  }
});

test("idempotent: re-running the same upgrade is a no-op (all unchanged), exit 0", () => {
  const { tmp, source, target } = makeFixture();
  try {
    createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    // Second run: source == target surface now → no changes.
    const pinBefore = read(target, "coord/engine-pin.json");
    const cap = capture();
    const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.strictEqual(result.code, 0);
    assert.strictEqual(result.applied, 0);
    assert.match(cap.text(), /Already up to date/);
    // No-op must not rewrite the pin.
    assert.strictEqual(read(target, "coord/engine-pin.json"), pinBefore);
    const beforeDryRun = treeState(target);
    const dryRunOutput = capture();
    const dryRun = createCoordUpgrade({ log: dryRunOutput.log })
      .run(["--from", source, "--dir", target, "--dry-run", "--json"]);
    assert.equal(dryRun.code, 0);
    assert.equal(dryRun.applied, 0);
    assert.equal(JSON.parse(dryRunOutput.text()).verdict, "noop");
    assert.deepStrictEqual(treeState(target), beforeDryRun);
  } finally {
    cleanup(tmp);
  }
});

test("--dry-run: prints the plan and writes nothing", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const alphaBefore = read(target, "coord/scripts/alpha.js");
    const cap = capture();
    const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp }).run([
      "--from", source, "--dir", target, "--dry-run",
    ]);
    assert.strictEqual(result.code, 0);
    assert.match(cap.text(), /dry run/);
    assert.match(cap.text(), /add\s+coord\/scripts\/gamma\.js/);
    assert.match(cap.text(), /update\s+coord\/scripts\/alpha\.js/);
    // Nothing written.
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), alphaBefore);
    assert.ok(!fs.existsSync(path.join(target, "coord/scripts/gamma.js")));
    assert.ok(!fs.existsSync(path.join(target, "coord/engine-pin.json")));
  } finally {
    cleanup(tmp);
  }
});

test("rollback: forced verify failure restores exact pre-upgrade bytes + removes added files, non-zero exit", () => {
  const { tmp, source, target } = makeFixture();
  try {
    // Snapshot pre-upgrade bytes of every file the upgrade will touch.
    const alphaBefore = read(target, "coord/scripts/alpha.js");
    const manifestBefore = read(target, "coord/TEMPLATE_SYNC_MANIFEST.json");
    const configBefore = read(target, "coord/project.config.js");
    const boardBefore = read(target, "coord/board/tasks.json");

    // Stub engine-pin so verify deterministically FAILS after apply.
    const stubCreateEnginePin = () => ({
      pin: ({ pinPath }) => fs.writeFileSync(pinPath, "{}\n"),
      verify: () => ({ ok: false, problems: [{ code: "engine_file_drift", detail: "injected" }] }),
    });

    const cap = capture();
    const result = createCoordUpgrade({
      log: cap.log,
      cwd: () => tmp,
      createEnginePin: stubCreateEnginePin,
    }).run(["--from", source, "--dir", target, "--json"]);

    assert.strictEqual(result.code, 1);
    assert.ok(result.rolledBack > 0, "must report rolled-back count");
    assert.equal(result.error, "engine verify failed after apply");
    const report = JSON.parse(cap.text());
    assert.equal(report.verdict, "rolled-back");
    assert.deepStrictEqual(report.problems, [{ code: "engine_file_drift", detail: "injected" }]);

    // Every touched file restored to its exact pre-upgrade bytes.
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), alphaBefore, "alpha restored");
    assert.strictEqual(read(target, "coord/TEMPLATE_SYNC_MANIFEST.json"), manifestBefore, "manifest restored");
    // The added file (gamma) must be removed by rollback (did not exist before).
    assert.ok(!fs.existsSync(path.join(target, "coord/scripts/gamma.js")), "added file removed on rollback");

    // Project-local files never touched.
    assert.strictEqual(read(target, "coord/project.config.js"), configBefore);
    assert.strictEqual(read(target, "coord/board/tasks.json"), boardBefore);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-786 engine-pin failure callback aborts upgrade and restores the target", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const before = read(target, "coord/scripts/alpha.js");
    const createEnginePin = ({ fail }) => {
      fail("injected engine-pin failure");
      assert.fail("engine-pin failure callback must throw");
    };
    const cap = capture();
    const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp, createEnginePin })
      .run(["--from", source, "--dir", target]);
    assert.equal(result.code, 1);
    assert.match(result.error, /injected engine-pin failure/);
    assert.equal(read(target, "coord/scripts/alpha.js"), before);
    assert.equal(fs.existsSync(path.join(target, "coord/scripts/gamma.js")), false);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-786 read-only upgrade check propagates engine-pin failure without writing", () => {
  const { tmp, target } = makeFixture();
  try {
    const before = read(target, "coord/TEMPLATE_SYNC_MANIFEST.json");
    const command = createCoordUpgrade({
      log: () => {},
      cwd: () => tmp,
      createEnginePin: ({ fail }) => fail("injected check pin failure"),
    });
    assert.throws(() => command.run(["--check", "--dir", target]), /injected check pin failure/);
    assert.equal(read(target, "coord/TEMPLATE_SYNC_MANIFEST.json"), before);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-786 warns when the target upgrade lock changes owner before release", () => {
  const { tmp, source, target } = makeFixture();
  const lines = [];
  let changedOwner = false;
  const command = createCoordUpgrade({
    cwd: () => tmp,
    log: (line) => {
      const message = String(line);
      lines.push(message);
      if (!changedOwner && message.startsWith("coord upgrade:")) {
        const ownerPath = path.join(command.upgradeLockPath(target), "owner.json");
        const owner = JSON.parse(fs.readFileSync(ownerPath, "utf8"));
        owner.lock_id = "0".repeat(32);
        fs.writeFileSync(ownerPath, JSON.stringify(owner));
        changedOwner = true;
      }
    },
  });
  try {
    fs.rmSync(path.join(source, "coord", "TEMPLATE_SYNC_MANIFEST.json"));
    const result = command.run(["--from", source, "--dir", target]);
    assert.equal(result.code, 1, "invalid source manifest must be refused");
    assert.equal(changedOwner, true, "fixture must swap lock ownership during error reporting");
    assert.ok(lines.some((line) => /WARNING — upgrade lock ownership changed before release/.test(line)));
  } finally {
    cleanup(tmp);
  }
});

test("surface-only: project-local files are never written even on success", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const configBefore = read(target, "coord/project.config.js");
    const boardBefore = read(target, "coord/board/tasks.json");
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.strictEqual(result.code, 0);
    assert.strictEqual(read(target, "coord/project.config.js"), configBefore);
    assert.strictEqual(read(target, "coord/board/tasks.json"), boardBefore);
  } finally {
    cleanup(tmp);
  }
});

test("automatic latest upgrade is plan-only, digest-gated, and writes a receipt", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const requests = [];
    const releaseSource = {
      resolveLatest: (request) => {
        requests.push(request);
        return fixedReleaseSource(source).resolveLatest();
      },
    };
    const cap = capture();
    const command = createCoordUpgrade({ log: cap.log, cwd: () => tmp, releaseSource, now: "2026-07-12T00:00:00Z" });
    const planned = command.run(["--dir", target]);
    assert.strictEqual(planned.code, 0);
    assert.strictEqual(planned.planned, true);
    assert.strictEqual(requests[0].repo, "https://github.com/Softsensor-org/concord");
    assert.strictEqual(requests[0].channel, "community");
    assert.match(planned.planDigest, /^[0-9a-f]{64}$/);
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), "module.exports = 1; // v1\n");

    const refused = command.run(["--dir", target, "--apply-plan", "0".repeat(64)]);
    assert.strictEqual(refused.code, 1);
    assert.match(cap.text(), /REFUSED/);
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), "module.exports = 1; // v1\n");

    const applied = command.run(["--dir", target, "--apply-plan", planned.planDigest]);
    assert.strictEqual(applied.code, 0);
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), "module.exports = 2; // v2\n");
    assert.ok(fs.existsSync(path.join(target, "coord/.runtime/upgrade-receipts", `${planned.planDigest}.json`)));
    const pin = JSON.parse(read(target, "coord/.coord-engine.json"));
    assert.strictEqual(pin.source.sha, "2".repeat(40));
  } finally {
    cleanup(tmp);
  }
});

test("reviewed plan refuses a user surface edit and requires a new digest", () => {
  const { tmp, source, target } = makeFixture();
  try {
    writeFile(target, "coord/.coord-engine.json", JSON.stringify({
      schema: 1,
      engine_version: "engine-v1",
      source: { repo: "https://github.com/Softsensor-org/concord", channel: "community", ref: "old", sha: "1".repeat(40) },
    }) + "\n");
    const command = createCoordUpgrade({ log: () => {}, cwd: () => tmp, releaseSource: fixedReleaseSource(source) });
    const planned = command.run(["--dir", target]);
    assert.strictEqual(planned.code, 0);
    writeFile(target, "coord/scripts/alpha.js", "developer edit after review\n");

    const refused = command.run(["--dir", target, "--apply-plan", planned.planDigest]);
    assert.strictEqual(refused.code, 1);
    assert.strictEqual(refused.error, "plan digest mismatch");
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), "developer edit after review\n");
    assert.ok(!fs.existsSync(path.join(target, "coord/scripts/gamma.js")));

    const replanned = command.run(["--dir", target]);
    assert.notStrictEqual(replanned.planDigest, planned.planDigest);
  } finally {
    cleanup(tmp);
  }
});

test("reviewed plan digest binds the upstream pin identity", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const pin = {
      schema: 1,
      engine_version: "engine-v1",
      source: { repo: "https://github.com/Softsensor-org/concord", channel: "community", ref: "old", sha: "1".repeat(40) },
    };
    writeFile(target, "coord/.coord-engine.json", JSON.stringify(pin) + "\n");
    const command = createCoordUpgrade({ log: () => {}, cwd: () => tmp, releaseSource: fixedReleaseSource(source) });
    const planned = command.run(["--dir", target]);
    pin.source.sha = "4".repeat(40);
    writeFile(target, "coord/.coord-engine.json", JSON.stringify(pin) + "\n");

    const refused = command.run(["--dir", target, "--apply-plan", planned.planDigest]);
    assert.strictEqual(refused.code, 1);
    assert.strictEqual(refused.error, "plan digest mismatch");
    assert.strictEqual(JSON.parse(read(target, "coord/.coord-engine.json")).source.sha, "4".repeat(40));
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), "module.exports = 1; // v1\n");
  } finally {
    cleanup(tmp);
  }
});

test("final pre-apply revalidation refuses an edit made inside the locked invocation", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const manifestBefore = read(target, "coord/TEMPLATE_SYNC_MANIFEST.json");
    const result = createCoordUpgrade({
      log: () => {},
      cwd: () => tmp,
      checkpoint: (name) => {
        if (name === "before-preapply-revalidation") {
          writeFile(target, "coord/scripts/alpha.js", "concurrent developer edit\n");
        }
      },
    }).run(["--from", source, "--dir", target]);

    assert.strictEqual(result.code, 1);
    assert.strictEqual(result.error, "target changed after planning");
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), "concurrent developer edit\n");
    assert.strictEqual(read(target, "coord/TEMPLATE_SYNC_MANIFEST.json"), manifestBefore);
    assert.ok(!fs.existsSync(path.join(target, "coord/scripts/gamma.js")));
    assert.ok(!fs.existsSync(path.join(target, "coord/engine-pin.json")));
  } finally {
    cleanup(tmp);
  }
});

test("two live upgrade processes cannot interleave on one target", { skip: process.platform === "win32" }, async () => {
  const { tmp, source, target } = makeFixture();
  const ready = path.join(tmp, "holder-ready");
  const release = path.join(tmp, "holder-release");
  const contenderResult = path.join(tmp, "contender-result.json");
  const modulePath = path.resolve(__dirname, "coord-upgrade.js");
  const holderScript = [
    "const fs = require('node:fs');",
    "const create = require(process.argv[1]);",
    "const ready = process.argv[4]; const release = process.argv[5];",
    "const wait = new Int32Array(new SharedArrayBuffer(4));",
    "const result = create({ log: () => {}, checkpoint(name) {",
    "  if (name === 'after-upgrade-lock-acquired') {",
    "    fs.writeFileSync(ready, 'ready');",
    "    while (!fs.existsSync(release)) Atomics.wait(wait, 0, 0, 25);",
    "  }",
    "} }).run(['--from', process.argv[2], '--dir', process.argv[3]]);",
    "process.exitCode = result.code;",
  ].join("\n");
  const contenderScript = [
    "const fs = require('node:fs');",
    "const create = require(process.argv[1]);",
    "const result = create({ log: () => {} }).run(['--from', process.argv[2], '--dir', process.argv[3]]);",
    "fs.writeFileSync(process.argv[4], JSON.stringify(result)); process.exitCode = result.code;",
  ].join("\n");
  const holder = spawn(process.execPath, ["-e", holderScript, modulePath, source, target, ready, release], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await waitForFile(ready);
    const liveLockDir = path.join(target, "coord/.runtime/upgrade-lock");
    assert.strictEqual(fs.statSync(liveLockDir).mode & 0o777, 0o700);
    assert.strictEqual(fs.statSync(path.join(liveLockDir, "owner.json")).mode & 0o777, 0o600);
    const contender = spawnSync(process.execPath, ["-e", contenderScript, modulePath, source, target, contenderResult], { encoding: "utf8" });
    assert.strictEqual(contender.status, 1);
    assert.ok(fs.existsSync(contenderResult), contender.stderr || "contender produced no result");
    const refused = JSON.parse(fs.readFileSync(contenderResult, "utf8"));
    assert.match(refused.error, /upgrade lock busy/);
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), "module.exports = 1; // v1\n");
    assert.ok(!fs.existsSync(path.join(target, "coord/scripts/gamma.js")));

    fs.writeFileSync(release, "release");
    const [code] = await once(holder, "close");
    assert.strictEqual(code, 0);
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), "module.exports = 2; // v2\n");
    assert.ok(!fs.existsSync(path.join(target, "coord/.runtime/upgrade-lock")));
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGKILL");
    cleanup(tmp);
  }
});

test("dead same-host lock recovery records the prior holder and decision", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const lockDir = path.join(target, "coord/.runtime/upgrade-lock");
    fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    writeFile(lockDir, "owner.json", JSON.stringify({
      schema: 1,
      lock_id: "a".repeat(32),
      pid: 424242,
      host: os.hostname(),
      acquired_at: "2026-07-14T00:00:00.000Z",
    }) + "\n");
    const cap = capture();
    const result = createCoordUpgrade({
      log: cap.log,
      cwd: () => tmp,
      signalProcess: () => {
        const error = new Error("not running");
        error.code = "ESRCH";
        throw error;
      },
      nowMs: () => Date.parse("2026-07-14T12:00:00.000Z"),
    }).run(["--from", source, "--dir", target, "--dry-run"]);

    assert.strictEqual(result.code, 0);
    assert.ok(!fs.existsSync(lockDir));
    const receiptDir = path.join(target, "coord/.runtime/upgrade-receipts");
    const receiptName = fs.readdirSync(receiptDir).find((name) => name.startsWith("lock-recovery-"));
    assert.ok(receiptName);
    const receipt = JSON.parse(fs.readFileSync(path.join(receiptDir, receiptName), "utf8"));
    assert.strictEqual(receipt.outcome, "stale-lock-recovered");
    assert.strictEqual(receipt.prior_holder.pid, 424242);
    assert.match(receipt.recovery_reason, /no longer running/);
    assert.strictEqual(fs.statSync(path.join(receiptDir, receiptName)).mode & 0o777, 0o600);
  } finally {
    cleanup(tmp);
  }
});

test("foreign-host lock is fail-closed and is not recovered by age alone", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const lockDir = path.join(target, "coord/.runtime/upgrade-lock");
    fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    writeFile(lockDir, "owner.json", JSON.stringify({
      schema: 1,
      lock_id: "b".repeat(32),
      pid: 10,
      host: "another-host",
      acquired_at: "2000-01-01T00:00:00.000Z",
    }) + "\n");
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp, hostname: () => "this-host" })
      .run(["--from", source, "--dir", target, "--dry-run"]);
    assert.strictEqual(result.code, 1);
    assert.match(result.error, /foreign-host ownership cannot be verified safely/);
    assert.ok(fs.existsSync(lockDir));
  } finally {
    cleanup(tmp);
  }
});

test("--check reports a live upgrade lock without mutating it", () => {
  const { tmp, target } = makeFixture();
  try {
    const lockDir = path.join(target, "coord/.runtime/upgrade-lock");
    fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    writeFile(lockDir, "owner.json", JSON.stringify({
      schema: 1,
      lock_id: "c".repeat(32),
      pid: process.pid,
      host: os.hostname(),
      acquired_at: "2026-07-14T12:00:00.000Z",
    }) + "\n");
    const before = fs.readFileSync(path.join(lockDir, "owner.json"));
    const result = createCoordUpgrade({ log: () => {} }).run(["--check", "--dir", target]);
    assert.strictEqual(result.code, 1);
    assert.match(result.error, /currently owns the target lock/);
    assert.deepStrictEqual(fs.readFileSync(path.join(lockDir, "owner.json")), before);
  } finally {
    cleanup(tmp);
  }
});

test("invalid target path is refused without creating a repository skeleton", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "coord-508-invalid-"));
  const missing = path.join(tmp, "typo-target");
  try {
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp })
      .run(["--from", tmp, "--dir", missing]);
    assert.strictEqual(result.code, 1);
    assert.match(result.error, /ENOENT|target root must be a real directory/);
    assert.ok(!fs.existsSync(missing));
    const json = [];
    const jsonResult = createCoordUpgrade({ log: (line) => json.push(String(line)), cwd: () => tmp })
      .run(["--from", tmp, "--dir", missing, "--json"]);
    assert.equal(jsonResult.code, 1);
    assert.equal(JSON.parse(json.join("\n")).verdict, "refused");
  } finally {
    cleanup(tmp);
  }
});

test("POSIX upgrades copy executable modes and treat mode-only drift as a managed change", { skip: process.platform === "win32" }, () => {
  const { tmp, source, target } = makeFixture();
  try {
    fs.chmodSync(path.join(source, "coord/scripts/alpha.js"), 0o755);
    fs.chmodSync(path.join(source, "coord/scripts/beta.js"), 0o755);
    fs.chmodSync(path.join(source, "coord/scripts/gamma.js"), 0o750);
    fs.chmodSync(path.join(target, "coord/scripts/alpha.js"), 0o640);
    fs.chmodSync(path.join(target, "coord/scripts/beta.js"), 0o644);

    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp })
      .run(["--from", source, "--dir", target]);
    assert.strictEqual(result.code, 0);
    assert.strictEqual(result.modeChanged, 1, "unchanged beta bytes still require a mode action");
    assert.strictEqual(fs.statSync(path.join(target, "coord/scripts/alpha.js")).mode & 0o777, 0o755);
    assert.strictEqual(fs.statSync(path.join(target, "coord/scripts/beta.js")).mode & 0o777, 0o755);
    assert.strictEqual(fs.statSync(path.join(target, "coord/scripts/gamma.js")).mode & 0o777, 0o750);
  } finally {
    cleanup(tmp);
  }
});

// COORD-938: a mode-only difference that is only the group-write bit is a
// umask artifact under a group-writable umask. The upgrade plan must name the
// umask and the remedy there; under umask 0022 the same fixture gets no note.
test("COORD-938: an upgrade mode change explained by a group-writable umask names the umask and remedy", { skip: process.platform === "win32" }, () => {
  const planUnder = (umask) => {
    const { tmp, source, target } = makeFixture();
    const logs = [];
    const previous = process.umask(umask);
    try {
      fs.chmodSync(path.join(source, "coord/scripts/beta.js"), 0o644);
      fs.chmodSync(path.join(target, "coord/scripts/beta.js"), 0o664);
      const result = createCoordUpgrade({ log: (line) => logs.push(String(line)), cwd: () => tmp })
        .run(["--from", source, "--dir", target, "--dry-run"]);
      assert.strictEqual(result.code, 0);
      return logs.join("\n");
    } finally {
      process.umask(previous);
      cleanup(tmp);
    }
  };
  if (process.platform === "win32") return;
  const underGroupWritable = planUnder(0o002);
  assert.match(underGroupWritable, /mode       coord\/scripts\/beta\.js/);
  assert.match(underGroupWritable, /group-writable umask 0002 explains this mode difference/);
  assert.match(underGroupWritable, /Remedy: run under `umask 0022`/);
  const underStandard = planUnder(0o022);
  assert.doesNotMatch(underStandard, /group-writable umask/);
});

// v0.1.16 -> current upgrades add whole new directories (coord/engine/**). The
// planner used to resolve every add under a missing directory to that first
// missing ancestor, so all of them were written onto one FILE at coord/<newdir>
// and independent verification then rolled the upgrade back.
test("adds into directories the target lacks land at their real paths with traversable dirs", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const added = { "coord/newdir/a.js": "module.exports = 'a';\n", "coord/newdir/sub/b.js": "module.exports = 'b';\n" };
    const tracked = ["coord/scripts/alpha.js", "coord/scripts/beta.js", "coord/scripts/gamma.js", ...Object.keys(added)];
    const contents = { "coord/scripts/alpha.js": read(source, "coord/scripts/alpha.js"),
      "coord/scripts/beta.js": read(source, "coord/scripts/beta.js"), "coord/scripts/gamma.js": read(source, "coord/scripts/gamma.js"), ...added };
    writeFile(source, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v2", tracked, contents));
    for (const [rel, content] of Object.entries(added)) writeFile(source, rel, content);
    assert.equal(fs.existsSync(path.join(target, "coord/newdir")), false);

    const cmd = createCoordUpgrade({ log: () => {}, cwd: () => tmp });
    const targets = cmd.plan(source, target).actions.filter((a) => a.rel in added).map((a) => [a.action, path.relative(target, a.tgtAbs)]);
    assert.deepEqual(targets, [["add", "coord/newdir/a.js"], ["add", "coord/newdir/sub/b.js"]]);

    const result = cmd.run(["--from", source, "--dir", target, "--json"]);
    assert.strictEqual(result.code, 0, JSON.stringify(result));
    for (const [rel, content] of Object.entries(added)) assert.strictEqual(read(target, rel), content);
    for (const dir of ["coord/newdir", "coord/newdir/sub"]) {
      const stat = fs.lstatSync(path.join(target, dir));
      assert.ok(stat.isDirectory(), `${dir} must be a directory`);
      if (process.platform !== "win32") assert.strictEqual(stat.mode & 0o777, 0o755 & ~process.umask(), `${dir} mode`);
    }
    const check = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--check", "--dir", target]);
    assert.strictEqual(check.code, 0, "the upgraded surface verifies clean");
  } finally {
    cleanup(tmp);
  }
});

// COORD-961 (must_still_cover of upgrade-bridge: the v0.1.16 apply rollback,
// COORD-885/COORD-886): a new-directory upgrade whose post-write verification
// fails must roll back to the exact pre-upgrade bytes and remove the files it
// added under the new directories. In-suite replacement for the archived v0.1.16
// bridge rollback fixture while the guard is kept.
test("COORD-961: a new-directory upgrade whose post-write verification fails rolls back to the pre-upgrade bytes", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const added = { "coord/newdir/a.js": "module.exports = 'a';\n", "coord/newdir/sub/b.js": "module.exports = 'b';\n" };
    const tracked = ["coord/scripts/alpha.js", "coord/scripts/beta.js", "coord/scripts/gamma.js", ...Object.keys(added)];
    const contents = { "coord/scripts/alpha.js": read(source, "coord/scripts/alpha.js"),
      "coord/scripts/beta.js": read(source, "coord/scripts/beta.js"), "coord/scripts/gamma.js": read(source, "coord/scripts/gamma.js"), ...added };
    writeFile(source, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v2", tracked, contents));
    for (const [rel, content] of Object.entries(added)) writeFile(source, rel, content);
    const before = treeState(target);
    const corruptTarget = path.join(target, "coord/newdir/sub/b.js");
    let corruptNextWrite = true;
    const corruptingFs = Object.create(fs);
    corruptingFs.renameSync = (from, to) => {
      if (corruptNextWrite && to === corruptTarget) {
        corruptNextWrite = false;
        fs.writeFileSync(from, fs.readFileSync(from).subarray(0, 4));
      }
      return fs.renameSync(from, to);
    };
    const cap = capture();
    const result = createCoordUpgrade({ fs: corruptingFs, log: cap.log, cwd: () => tmp })
      .run(["--from", source, "--dir", target]);
    assert.strictEqual(result.code, 1);
    assert.strictEqual(result.error, "independent target verification failed");
    // The rollback receipt under coord/.runtime is the audit record of the rollback itself; every other byte must match.
    const withoutRuntime = (state) => Object.fromEntries(Object.entries(state).filter(([rel]) => !rel.startsWith("coord/.runtime/")));
    assert.deepStrictEqual(withoutRuntime(treeState(target)), withoutRuntime(before), "the target is byte-identical to before the apply");
    assert.ok(!fs.existsSync(path.join(target, "coord/newdir/a.js")), "the added file under the new directory is removed");
    assert.ok(!fs.existsSync(path.join(target, "coord/newdir/sub/b.js")), "the nested added file is removed");
    assert.ok(!fs.existsSync(path.join(target, "coord/newdir/sub")), "the newly-created nested directory is removed");
    assert.ok(!fs.existsSync(path.join(target, "coord/newdir")), "the newly-created directory is removed");
    assert.ok(!fs.existsSync(path.join(target, "coord/engine-pin.json")), "nothing was pinned");
  } finally {
    cleanup(tmp);
  }
});

// A surface can verify byte-for-byte against its manifest and still be dead: the
// v0.1.16 coord/paths.js had no resolveEngineModule, so every shim and the CLI
// entry threw. The post-apply probe loads the resolver, the CLI entry and the
// shim registry in a fresh process and rolls the upgrade back when they fail.
test("post-apply load smoke check rolls back a workspace whose CLI entry cannot load", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "coord-upgrade-smoke-"));
  try {
    const goodPaths = "module.exports = { resolveEngineModule() {}, verifyShimRegistry: () => [] };\n";
    for (const [name, pathsSource, cliSource, expectedCode] of [
      ["dead", "module.exports = {};\n", "require('../paths.js').resolveEngineModule();\n", 1],
      ["missing-dependency", goodPaths, "require('../project-owned-state.js');\n", 1],
      ["healthy", goodPaths, "module.exports = { main() {} };\n", 0],
    ]) {
      const source = path.join(tmp, name, "source");
      const target = path.join(tmp, name, "target");
      const contents = { "coord/paths.js": pathsSource, "coord/scripts/coord-cli.js": cliSource };
      writeFile(source, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v2", Object.keys(contents), contents));
      for (const [rel, content] of Object.entries(contents)) writeFile(source, rel, content);
      writeFile(target, "coord/project.config.js", "module.exports = { repos: {} };\n");
      writeFile(target, "coord/engine/compatibility-fixture.js", "installed engine tree\n");
      const cap = capture();
      const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp }).run(["--from", source, "--dir", target, "--json"]);
      assert.strictEqual(result.code, expectedCode, `${name}: ${cap.text()}`);
      if (expectedCode === 0) continue;
      const report = JSON.parse(cap.text());
      assert.equal(report.verdict, "rolled-back", name);
      assert.equal(report.error, "upgraded workspace failed the load smoke check", name);
      assert.match(report.problems[0].error, /workspace does not load after apply: .*(resolveEngineModule|project-owned-state)/, name);
      for (const rel of Object.keys(contents)) assert.equal(fs.existsSync(path.join(target, rel)), false, `${name}: ${rel} rolled back`);
    }
  } finally {
    cleanup(tmp);
  }
});

test("mode verification failure rolls bytes and prior modes back exactly", { skip: process.platform === "win32" }, () => {
  const { tmp, source, target } = makeFixture();
  try {
    const alphaPath = path.join(target, "coord/scripts/alpha.js");
    const betaPath = path.join(target, "coord/scripts/beta.js");
    const alphaBefore = fs.readFileSync(alphaPath);
    fs.chmodSync(alphaPath, 0o640);
    fs.chmodSync(betaPath, 0o600);
    fs.chmodSync(path.join(source, "coord/scripts/alpha.js"), 0o755);
    fs.chmodSync(path.join(source, "coord/scripts/beta.js"), 0o755);
    let corruptOnce = true;
    const result = createCoordUpgrade({
      log: () => {},
      cwd: () => tmp,
      checkpoint: (name) => {
        if (corruptOnce && name === "after-write:coord/scripts/alpha.js") {
          corruptOnce = false;
          fs.chmodSync(alphaPath, 0o644);
        }
      },
    }).run(["--from", source, "--dir", target]);

    assert.strictEqual(result.code, 1);
    assert.strictEqual(result.error, "independent target verification failed");
    assert.deepStrictEqual(fs.readFileSync(alphaPath), alphaBefore);
    assert.strictEqual(fs.statSync(alphaPath).mode & 0o777, 0o640);
    assert.strictEqual(fs.statSync(betaPath).mode & 0o777, 0o600);
  } finally {
    cleanup(tmp);
  }
});

test("retired exact-match engine files are removed and listed in the success receipt", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const tracked = ["coord/scripts/alpha.js", "coord/scripts/gamma.js"];
    const contents = Object.fromEntries(tracked.map((rel) => [rel, read(source, rel)]));
    writeFile(source, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v3", tracked, contents));
    // Another exact file retired in the same upgrade was already absent.
    const targetManifest = JSON.parse(read(target, "coord/TEMPLATE_SYNC_MANIFEST.json"));
    targetManifest.items.push({
      path: "coord/scripts/already-absent.js",
      match_policy: "exact",
      checksum: checksum("historical contents"),
    });
    writeFile(target, "coord/TEMPLATE_SYNC_MANIFEST.json", JSON.stringify(targetManifest));
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp })
      .run(["--from", source, "--dir", target]);

    assert.strictEqual(result.code, 0);
    assert.strictEqual(result.removed, 1);
    assert.ok(!fs.existsSync(path.join(target, "coord/scripts/beta.js")));
    assert.strictEqual(read(target, "coord/project.config.js"), "module.exports = { repos: {} }; // LOCAL\n");
    const receiptDir = path.join(target, "coord/.runtime/upgrade-receipts");
    const success = fs.readdirSync(receiptDir)
      .map((name) => JSON.parse(fs.readFileSync(path.join(receiptDir, name), "utf8")))
      .find((receipt) => receipt.outcome === "success");
    assert.deepStrictEqual(success.removed, ["coord/scripts/beta.js"]);
  } finally {
    cleanup(tmp);
  }
});

test("developer-modified retired file is refused before any mutation", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const tracked = ["coord/scripts/alpha.js", "coord/scripts/gamma.js"];
    const contents = Object.fromEntries(tracked.map((rel) => [rel, read(source, rel)]));
    writeFile(source, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v3", tracked, contents));
    writeFile(target, "coord/scripts/beta.js", "developer-owned change\n");
    const alphaBefore = read(target, "coord/scripts/alpha.js");
    const manifestBefore = read(target, "coord/TEMPLATE_SYNC_MANIFEST.json");
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp })
      .run(["--from", source, "--dir", target]);

    assert.strictEqual(result.code, 1);
    assert.strictEqual(result.error, "retired engine file modified");
    assert.deepStrictEqual(result.conflicts, ["coord/scripts/beta.js"]);
    assert.strictEqual(read(target, "coord/scripts/beta.js"), "developer-owned change\n");
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), alphaBefore);
    assert.strictEqual(read(target, "coord/TEMPLATE_SYNC_MANIFEST.json"), manifestBefore);
    assert.ok(!fs.existsSync(path.join(target, "coord/scripts/gamma.js")));
  } finally {
    cleanup(tmp);
  }
});

// COORD-884: COORD-587 made coord/engine/gates/* canonical but kept byte-identical
// copies at coord/gates/* that no manifest tracks. Upgrading the engine copy alone
// left a divergent pair that resolveEngineModule refuses as a collision.
function makeLegacyMirrorFixture(legacyContent) {
  const fixture = makeFixture();
  const engineRel = "coord/engine/gates/affected-targets.json";
  const legacyRel = "coord/gates/affected-targets.json";
  const oldMap = '{"version":1,"targets":["coord/scripts/alpha.js"]}\n';
  const newMap = '{"version":1,"targets":["coord/engine/scripts/alpha.js"]}\n';
  const tracked = [...fixture.tracked, engineRel];
  writeFile(fixture.source, engineRel, newMap);
  writeFile(fixture.source, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v2", tracked, {
    ...Object.fromEntries(fixture.tracked.map((rel) => [rel, read(fixture.source, rel)])),
    [engineRel]: newMap,
  }));
  writeFile(fixture.target, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v1", tracked, {
    "coord/scripts/alpha.js": "module.exports = 1; // v1\n",
    "coord/scripts/beta.js": "module.exports = 'beta';\n",
    "coord/scripts/gamma.js": "",
    [engineRel]: oldMap,
  }));
  writeFile(fixture.target, engineRel, oldMap);
  writeFile(fixture.target, legacyRel, legacyContent === undefined ? oldMap : legacyContent);
  return { ...fixture, engineRel, legacyRel, oldMap, newMap };
}

test("COORD-884: a pristine untracked legacy copy follows its engine copy so the resolver sees no collision", () => {
  const { tmp, source, target, engineRel, legacyRel, newMap } = makeLegacyMirrorFixture();
  try {
    const dry = capture();
    const planned = createCoordUpgrade({ log: dry.log, cwd: () => tmp }).run(["--from", source, "--dir", target, "--dry-run"]);
    assert.strictEqual(planned.code, 0, dry.text());
    assert.match(dry.text(), new RegExp(`update {5}${legacyRel} {2}\\(pristine legacy copy follows ${engineRel}\\)`));
    assert.strictEqual(read(target, legacyRel), read(target, engineRel), "dry run writes nothing");

    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.strictEqual(result.code, 0, JSON.stringify(result));
    assert.strictEqual(read(target, engineRel), newMap);
    assert.strictEqual(read(target, legacyRel), newMap);
    assert.strictEqual(resolveEngineModule(path.join(target, "coord"), "gates/affected-targets.json"),
      path.join(target, "coord", "engine", "gates", "affected-targets.json"));

    const again = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.strictEqual(again.code, 0, "a legacy copy already matching the engine copy needs no action");
    assert.strictEqual(read(target, legacyRel), newMap);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-884: on win32 a pristine legacy copy follows its engine copy without a POSIX mode expectation", () => {
  const { tmp, source, target, engineRel, legacyRel, newMap } = makeLegacyMirrorFixture();
  try {
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp, platform: "win32" })
      .run(["--from", source, "--dir", target]);
    assert.strictEqual(result.code, 0, JSON.stringify(result));
    assert.strictEqual(read(target, engineRel), newMap);
    assert.strictEqual(read(target, legacyRel), newMap);
    assert.strictEqual(result.modeChanged, 0);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-884: an adopter-modified untracked legacy copy is reported and nothing is mutated", () => {
  const edited = '{"version":1,"targets":["adopter-owned"]}\n';
  const { tmp, source, target, engineRel, legacyRel, oldMap } = makeLegacyMirrorFixture(edited);
  try {
    const manifestBefore = read(target, "coord/TEMPLATE_SYNC_MANIFEST.json");
    const cap = capture();
    const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.strictEqual(result.code, 1);
    assert.strictEqual(result.error, "retired engine file modified");
    assert.deepStrictEqual(result.conflicts, [legacyRel]);
    assert.match(cap.text(), new RegExp(`CONFLICT {3}${legacyRel} {2}\\(locally modified legacy copy of ${engineRel}`));
    assert.strictEqual(read(target, legacyRel), edited, "an adopter edit is never overwritten");
    assert.strictEqual(read(target, engineRel), oldMap);
    assert.strictEqual(read(target, "coord/TEMPLATE_SYNC_MANIFEST.json"), manifestBefore);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-884: a manifest-tracked or absent legacy path is left to the existing surface handling", () => {
  const { tmp, source, target, legacyRel } = makeLegacyMirrorFixture();
  try {
    fs.rmSync(path.join(target, legacyRel));
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.strictEqual(result.code, 0, JSON.stringify(result));
    assert.ok(!fs.existsSync(path.join(target, legacyRel)), "an absent legacy copy is not created");
  } finally {
    cleanup(tmp);
  }
  const tracked = makeLegacyMirrorFixture();
  try {
    const oldItems = [...tracked.tracked, tracked.engineRel, tracked.legacyRel];
    writeFile(tracked.target, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v1", oldItems, {
      "coord/scripts/alpha.js": "module.exports = 1; // v1\n",
      "coord/scripts/beta.js": "module.exports = 'beta';\n",
      "coord/scripts/gamma.js": "",
      [tracked.engineRel]: tracked.oldMap,
      [tracked.legacyRel]: tracked.oldMap,
    }));
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tracked.tmp })
      .run(["--from", tracked.source, "--dir", tracked.target]);
    assert.strictEqual(result.code, 0, JSON.stringify(result));
    assert.strictEqual(result.removed, 1, "a legacy copy the old manifest tracked is retired, not mirrored");
    assert.ok(!fs.existsSync(path.join(tracked.target, tracked.legacyRel)));
  } finally {
    cleanup(tracked.tmp);
  }
});

// The legacy-copy set is the explicit COORD-587 list, never "any untracked
// coord/<x> beside a tracked coord/engine/<x>": coord/README.md and a legacy
// script path are unrelated files, so a self-upgrade must stay a no-op.
test("COORD-884: an untracked coord/<x> beside an unrelated coord/engine/<x> is never a legacy copy", () => {
  const { tmp, source, target, tracked, engineRel, newMap } = makeLegacyMirrorFixture();
  try {
    const namesakes = { "coord/engine/README.md": "# engine v2\n", "coord/engine/scripts/delta.js": "module.exports = 'd2';\n" };
    const items = [...tracked, engineRel, ...Object.keys(namesakes)];
    const contents = { ...Object.fromEntries(tracked.map((rel) => [rel, read(source, rel)])), [engineRel]: newMap, ...namesakes };
    for (const root of [source, target]) {
      for (const rel of items) writeFile(root, rel, contents[rel]);
      writeFile(root, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v2", items, contents));
    }
    createEnginePin({ coordDir: path.join(source, "coord") }).pin({ pinnedAt: "2026-11-27T00:00:00.000Z" });
    writeFile(target, "coord/gates/affected-targets.json", newMap);
    writeFile(target, "coord/README.md", "# workspace readme\n");
    writeFile(target, "coord/scripts/delta.js", "require('../engine/scripts/delta.js');\n");
    const repin = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.deepStrictEqual([repin.code, repin.applied], [0, 1], JSON.stringify(repin));
    const cap = capture();
    const noop = createCoordUpgrade({ log: cap.log, cwd: () => tmp }).run(["--from", source, "--dir", target, "--json"]);
    assert.strictEqual(noop.code, 0, cap.text());
    assert.strictEqual(JSON.parse(cap.text()).verdict, "noop");

    writeFile(source, "coord/engine/README.md", "# engine v3\n");
    writeFile(source, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v3", items, { ...contents, "coord/engine/README.md": "# engine v3\n" }));
    createEnginePin({ coordDir: path.join(source, "coord") }).pin({ pinnedAt: "2026-11-28T00:00:00.000Z" });
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.strictEqual(result.code, 0, JSON.stringify(result));
    assert.strictEqual(read(target, "coord/engine/README.md"), "# engine v3\n");
    assert.strictEqual(read(target, "coord/README.md"), "# workspace readme\n", "an unrelated namesake is never rewritten");
    assert.strictEqual(read(target, "coord/scripts/delta.js"), "require('../engine/scripts/delta.js');\n");
  } finally {
    cleanup(tmp);
  }
});

// A pre-COORD-587 target has no engine copy to compare against, and a target an
// older engine upgraded carries a stale legacy copy beside a newer engine copy.
// Either way a copy matching a shipped legacy version is pristine; the shipped
// list must cover the copy this tree ships today.
test("COORD-884: a shipped legacy copy follows the engine copy even when the target has no engine copy", () => {
  for (const name of ["affected-targets.json", "affected-targets.schema.json", "track-evidence-policy.json"]) {
    const shipped = fs.readFileSync(path.join(COORD_ROOT_DIR, "gates", name), "utf8");
    const { tmp, source, target, tracked } = makeLegacyMirrorFixture();
    try {
      const engineRel = `coord/engine/gates/${name}`;
      const legacyRel = `coord/gates/${name}`;
      const newBytes = `${shipped.trimEnd()}\n\n`;
      const items = [...tracked, engineRel];
      writeFile(source, engineRel, newBytes);
      writeFile(source, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v2", items, {
        ...Object.fromEntries(tracked.map((rel) => [rel, read(source, rel)])), [engineRel]: newBytes,
      }));
      fs.rmSync(path.join(target, engineRel), { force: true });
      writeFile(target, legacyRel, shipped);
      const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
      assert.strictEqual(result.code, 0, `${name}: ${JSON.stringify(result)}`);
      assert.strictEqual(read(target, engineRel), newBytes);
      assert.strictEqual(read(target, legacyRel), newBytes, `${name}: the shipped legacy copy follows`);
    } finally {
      cleanup(tmp);
    }
  }
  const edited = '{"version":1,"targets":["adopter-owned"]}\n';
  const { tmp, source, target, legacyRel } = makeLegacyMirrorFixture(edited);
  try {
    fs.rmSync(path.join(target, "coord", "engine", "gates", "affected-targets.json"));
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.strictEqual(result.code, 1);
    assert.deepStrictEqual(result.conflicts, [legacyRel], "an unshipped copy without an engine copy is an adopter edit");
    assert.strictEqual(read(target, legacyRel), edited);
  } finally {
    cleanup(tmp);
  }
});

test("exact-to-advisory transition relinquishes ownership without deleting the file", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const alpha = read(source, "coord/scripts/alpha.js");
    const gamma = read(source, "coord/scripts/gamma.js");
    const advisoryManifest = {
      schema_version: 1,
      manifest_version: "engine-v3",
      items: [
        { path: "coord/scripts/alpha.js", match_policy: "exact", checksum: checksum(alpha) },
        { path: "coord/scripts/beta.js", match_policy: "advisory" },
        { path: "coord/scripts/gamma.js", match_policy: "exact", checksum: checksum(gamma) },
      ],
    };
    writeFile(source, "coord/TEMPLATE_SYNC_MANIFEST.json", JSON.stringify(advisoryManifest, null, 2) + "\n");
    const betaBefore = read(target, "coord/scripts/beta.js");
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp })
      .run(["--from", source, "--dir", target]);
    assert.strictEqual(result.code, 0);
    assert.strictEqual(result.removed, 0);
    assert.strictEqual(read(target, "coord/scripts/beta.js"), betaBefore);
  } finally {
    cleanup(tmp);
  }
});

test("failure after retired-file removal restores its bytes and mode", { skip: process.platform === "win32" }, () => {
  const { tmp, source, target } = makeFixture();
  try {
    const tracked = ["coord/scripts/alpha.js", "coord/scripts/gamma.js"];
    const contents = Object.fromEntries(tracked.map((rel) => [rel, read(source, rel)]));
    writeFile(source, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v3", tracked, contents));
    const betaPath = path.join(target, "coord/scripts/beta.js");
    const betaBefore = fs.readFileSync(betaPath);
    fs.chmodSync(betaPath, 0o750);
    const result = createCoordUpgrade({
      log: () => {},
      cwd: () => tmp,
      checkpoint: (name) => {
        if (name === "after-remove:coord/scripts/beta.js") throw new Error("injected removal failure");
      },
    }).run(["--from", source, "--dir", target]);

    assert.strictEqual(result.code, 1);
    assert.deepStrictEqual(fs.readFileSync(betaPath), betaBefore);
    assert.strictEqual(fs.statSync(betaPath).mode & 0o777, 0o750);
  } finally {
    cleanup(tmp);
  }
});

test("Windows policy skips executable-bit drift and preserves modes for updated files", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const alphaPath = path.join(target, "coord/scripts/alpha.js");
    const betaPath = path.join(target, "coord/scripts/beta.js");
    fs.chmodSync(alphaPath, 0o640);
    fs.chmodSync(betaPath, 0o644);
    fs.chmodSync(path.join(source, "coord/scripts/alpha.js"), 0o755);
    fs.chmodSync(path.join(source, "coord/scripts/beta.js"), 0o755);
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp, platform: "win32" })
      .run(["--from", source, "--dir", target]);

    assert.strictEqual(result.code, 0);
    assert.strictEqual(result.modeChanged, 0);
    assert.strictEqual(fs.statSync(alphaPath).mode & 0o777, 0o640);
    assert.strictEqual(fs.statSync(betaPath).mode & 0o777, 0o644);
  } finally {
    cleanup(tmp);
  }
});

test("--help prints usage and exits 0", () => {
  const cap = capture();
  const result = createCoordUpgrade({ log: cap.log }).run(["--help"]);
  assert.strictEqual(result.code, 0);
  assert.match(cap.text(), /Usage: coord upgrade/);
  assert.match(cap.text(), /EXCLUSIVE CONTROL REQUIRED/);
  assert.match(cap.text(), /NOT\s+prevented/);
});

test("unexpected args → exit 1", () => {
  const cap = capture();
  const result = createCoordUpgrade({ log: cap.log }).run(["--from", "/x", "--bogus"]);
  assert.strictEqual(result.code, 1);
  assert.match(cap.text(), /unexpected argument/);
});

test("malformed source: manifest-tracked file missing from source tree → exit 1, no writes", () => {
  const { tmp, source, target } = makeFixture();
  try {
    // Remove a tracked file from the source so the surface is incomplete.
    fs.rmSync(path.join(source, "coord/scripts/gamma.js"));
    const alphaBefore = read(target, "coord/scripts/alpha.js");
    const cap = capture();
    const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp }).run(["--from", source, "--dir", target]);
    assert.strictEqual(result.code, 1);
    assert.match(cap.text(), /partial surface/);
    // Refused before any write.
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), alphaBefore);
    assert.ok(!fs.existsSync(path.join(target, "coord/engine-pin.json")));
  } finally {
    cleanup(tmp);
  }
});

test("source checksum mismatch is rejected before target mutation", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const before = read(target, "coord/scripts/alpha.js");
    writeFile(source, "coord/scripts/alpha.js", "tampered after manifest generation\n");
    const cap = capture();
    const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp })
      .run(["--from", source, "--dir", target]);
    assert.strictEqual(result.code, 1);
    assert.match(cap.text(), /source checksum mismatch/);
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), before);
    assert.ok(!fs.existsSync(path.join(target, "coord/engine-pin.json")));
  } finally {
    cleanup(tmp);
  }
});

// Every file under root as rel -> { bytes (hex), mode }, so a test can assert a
// workspace is byte-identical (contents, modes and the set of paths) to before.
function treeState(root) {
  const state = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(abs); continue; }
      const rel = path.relative(root, abs).split(path.sep).join("/");
      state[rel] = { bytes: fs.readFileSync(abs).toString("hex"), mode: fs.lstatSync(abs).mode & 0o777 };
    }
  };
  walk(root);
  return state;
}

test("COORD-884: a source exact item without a valid sha256 checksum is refused before target mutation", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const before = treeState(target);
    const good = JSON.parse(read(source, "coord/TEMPLATE_SYNC_MANIFEST.json"));
    const valid = good.items.find((item) => item.path === "coord/scripts/alpha.js").checksum;
    const invalid = [
      undefined,
      { ...valid, algo: "sha1" },
      { ...valid, hex: "not-a-sha256" },
      { ...valid, bytes: -1 },
      { ...valid, bytes: "26" },
    ];
    for (const bad of invalid) {
      const broken = JSON.parse(JSON.stringify(good));
      const item = broken.items.find((candidate) => candidate.path === "coord/scripts/alpha.js");
      if (bad === undefined) delete item.checksum; else item.checksum = bad;
      writeFile(source, "coord/TEMPLATE_SYNC_MANIFEST.json", JSON.stringify(broken, null, 2) + "\n");
      const cap = capture();
      const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp })
        .run(["--from", source, "--dir", target]);
      const label = JSON.stringify(bad === undefined ? "missing" : bad);
      assert.strictEqual(result.code, 1, label);
      assert.match(cap.text(), /source exact manifest item lacks a valid sha256 checksum: coord\/scripts\/alpha\.js/, label);
      assert.deepStrictEqual(treeState(target), before, `${label}: the target is untouched`);
    }
  } finally {
    cleanup(tmp);
  }
});

test("COORD-516 write failure preserves the current file, closes its descriptor and drops staging bytes", (t) => {
  const { tmp, target } = makeFixture();
  t.after(() => cleanup(tmp));
  const dir = path.join(target, "coord/.runtime");
  const file = path.join(dir, "atomic-record");
  const normal = createCoordUpgrade({ log: () => {} });
  normal.writeFileAtomicSync(file, "previous", { targetRoot: target });
  const io = Object.create(fs);
  let closed;
  io.fsyncSync = () => { throw new Error("flush interrupted"); };
  io.closeSync = (fd) => {
    closed = fd;
    fs.closeSync(fd);
    throw new Error("descriptor cleanup also failed");
  };
  assert.throws(() => createCoordUpgrade({ fs: io }).writeFileAtomicSync(file, "replacement", { targetRoot: target }), /flush interrupted/);
  assert.ok(Number.isInteger(closed));
  assert.deepEqual(fs.readdirSync(dir), ["atomic-record"]);
  assert.equal(fs.readFileSync(file, "utf8"), "previous");

  const cleanupFailureFs = Object.create(fs);
  cleanupFailureFs.fsyncSync = () => { throw new Error("flush interrupted"); };
  cleanupFailureFs.rmSync = (candidate, options) => {
    if (candidate !== file) throw Object.assign(new Error("temporary cleanup denied"), { code: "EACCES" });
    return fs.rmSync(candidate, options);
  };
  assert.throws(() => createCoordUpgrade({ fs: cleanupFailureFs }).writeFileAtomicSync(file, "replacement", { targetRoot: target }), /flush interrupted/);
  const leftovers = fs.readdirSync(dir);
  assert.equal(leftovers.includes("atomic-record"), true);
  assert.equal(leftovers.some((name) => name.endsWith(".tmp")), true, "failed staging cleanup remains visible for operator cleanup");
  assert.equal(fs.readFileSync(file, "utf8"), "previous");
});

test("COORD-516 reports both managed-file and upstream pin changes during revalidation", (t) => {
  const { tmp, source, target } = makeFixture();
  t.after(() => cleanup(tmp));
  const command = createCoordUpgrade({ log: () => {} });
  const { actions } = command.plan(source, target);
  const alpha = actions.find((action) => action.rel === "coord/scripts/alpha.js");
  const pin = command.captureUpstreamPinIdentity(target);
  const upstream = path.join(target, "coord/.coord-engine.json");
  fs.writeFileSync(upstream, "other pin");
  const changed = command.revalidateTargetPrestate([{ action: "missing-in-source" }, alpha], target, pin);
  assert.deepEqual(changed.problems.map((row) => row.path), ["coord/.coord-engine.json"]);
  fs.unlinkSync(upstream);
  fs.mkdirSync(upstream);
  fs.unlinkSync(alpha.tgtAbs);
  fs.mkdirSync(alpha.tgtAbs);
  const unreadable = command.revalidateTargetPrestate([alpha], target, pin);
  assert.deepEqual(unreadable.problems.map((row) => row.path), [alpha.rel, "coord/.coord-engine.json"]);
  assert.ok(unreadable.problems.every((row) => typeof row.error === "string"));
  assert.throws(() => command.applyActions([alpha], null, target), /unsupported file type before apply/);
  const treeAction = { action: "update", tree: true, rel: "coord/engine", tgtAbs: path.join(target, "ordinary-file") };
  fs.writeFileSync(treeAction.tgtAbs, "preserve");
  assert.throws(() => command.applyActions([treeAction], null, target), /unsupported type before apply/);
  assert.equal(fs.readFileSync(treeAction.tgtAbs, "utf8"), "preserve");
});

test("COORD-516 rollback handles modeless backups and records failed writes without interrupting restoration", (t) => {
  const { tmp, target } = makeFixture();
  t.after(() => cleanup(tmp));
  const command = createCoordUpgrade({ log: () => {} });
  const clean = path.join(target, "restore-file");
  const blocked = path.join(target, "restore-directory");
  fs.mkdirSync(blocked);
  const recovery = command.rollback([
    { tgtAbs: clean, existed: true, priorBuf: Buffer.from("previous") },
    { tgtAbs: blocked, existed: true, priorBuf: Buffer.from("unwritable") },
  ]);
  assert.equal(recovery.restored, 1);
  assert.deepEqual(recovery.failures.map((f) => f.path), [blocked]);
  assert.equal(fs.readFileSync(clean, "utf8"), "previous");
});

test("COORD-516 interrupted rollback retains its backups when journal or receipt publication fails", (t) => {
  const { tmp, source, target } = makeFixture();
  t.after(() => cleanup(tmp));
  const io = Object.create(fs);
  const command = createCoordUpgrade({ fs: io, log: () => {} });
  const { actions } = command.plan(source, target);
  const tx = command.beginUpgradeTransaction(target, actions, "a".repeat(64));
  const entry = tx.journal.entries.find((row) => row.rel === "coord/scripts/alpha.js");
  const original = fs.readFileSync(path.join(target, entry.rel));
  delete entry.mode; // Older file records may omit the mode.
  fs.writeFileSync(path.join(target, entry.rel), "partial upgrade");
  io.renameSync = (from, to) => {
    if (to === path.join(tx.dir, "transaction.json") || to.includes("upgrade-receipts")) throw new Error("publication interrupted");
    fs.renameSync(from, to);
  };
  const result = command.rollbackTransaction(target, tx, "fixture interruption");
  assert.equal(result.outcome, "incomplete-recovery");
  assert.deepEqual(result.failures.map((row) => row.path),
    ["transaction.json", "coord/.runtime/upgrade-receipts", "transaction.json"]);
  assert.deepEqual(fs.readFileSync(path.join(target, entry.rel)), original);
  assert.ok(fs.existsSync(path.join(tx.dir, entry.backup)));
});

test("COORD-516 incomplete backup records preserve target bytes and remain recoverable", (t) => {
  const { tmp, source, target } = makeFixture();
  t.after(() => cleanup(tmp));
  const command = createCoordUpgrade({ log: () => {} });
  const { actions } = command.plan(source, target);
  const tx = command.beginUpgradeTransaction(target, actions, "b".repeat(64));
  const entry = tx.journal.entries.find((row) => row.rel === "coord/scripts/alpha.js");
  const backup = entry.backup;
  entry.backup = null;
  const result = command.rollbackTransaction(target, tx, new Error("missing backup name"));
  assert.equal(result.outcome, "incomplete-recovery");
  assert.match(result.failures.find((row) => row.path === entry.rel).error, /invalid transaction backup/);
  entry.backup = backup;
  const backupPath = path.join(tx.dir, backup);
  const original = fs.readFileSync(backupPath);
  const managed = path.join(target, entry.rel);
  const added = path.join(target, "coord/scripts/gamma.js");
  fs.writeFileSync(managed, "partial upgrade");
  fs.writeFileSync(added, "added before interruption");
  fs.writeFileSync(backupPath, Buffer.alloc(original.length, 0x41));
  fs.writeFileSync(path.join(tx.dir, "transaction.json"), JSON.stringify(tx.journal));
  assert.throws(() => command.recoverPendingTransactions(target), /manual recovery|incomplete|failed/i);
  assert.equal(fs.readFileSync(managed, "utf8"), "partial upgrade");
  assert.equal(fs.readFileSync(added, "utf8"), "added before interruption");
  const retained = JSON.parse(fs.readFileSync(path.join(tx.dir, "transaction.json")));
  assert.equal(retained.status, "incomplete-recovery");
  assert.match(retained.rollback_failures.find((row) => row.path === entry.rel).error, /file backup digest mismatch/);
  fs.writeFileSync(backupPath, original);
  const saved = entry.backup_sha256;
  delete entry.backup_sha256;
  const unbound = command.rollbackTransaction(target, tx, "legacy journal without file digest");
  assert.equal(unbound.restored, 0);
  assert.match(unbound.failures[0].error, /manual recovery/);
  entry.backup_sha256 = saved;
  assert.equal(command.rollbackTransaction(target, tx, new Error("restored backup name")).ok, true);
  assert.deepEqual(fs.readFileSync(managed), original);
  assert.equal(fs.existsSync(added), false);
  assert.equal(fs.existsSync(tx.dir), false);
});

test("COORD-884: rollback deletes a file the apply added and leaves the target byte-identical", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const before = treeState(target);
    const gamma = path.join(target, "coord/scripts/gamma.js");
    assert.ok(!fs.existsSync(gamma), "gamma is new to the target, in a directory the target already has");
    const command = createCoordUpgrade({ log: () => {}, cwd: () => tmp });
    const { actions } = command.plan(source, target);
    const add = actions.find((action) => action.rel === "coord/scripts/gamma.js");
    assert.strictEqual(add && add.action, "add");
    assert.strictEqual(add.tgtAbs, gamma);

    assert.deepEqual(command.applyActions([]), []);
    const backups = command.applyActions(actions);
    assert.strictEqual(read(target, "coord/scripts/gamma.js"), "module.exports = 'gamma-new';\n", "the apply wrote the added file");
    assert.deepStrictEqual(backups.find((backup) => backup.rel === "coord/scripts/gamma.js"),
      { rel: "coord/scripts/gamma.js", tgtAbs: gamma, existed: false, priorBuf: null, mode: null });
    assert.notDeepStrictEqual(treeState(target), before);

    const recovery = command.rollback(backups);
    assert.deepStrictEqual(recovery, { ok: true, failures: [], restored: backups.length });
    assert.ok(!fs.existsSync(gamma), "rollback removes the file the apply added");
    assert.deepStrictEqual(treeState(target), before, "the target is byte-identical to before the apply");
  } finally {
    cleanup(tmp);
  }
});

test("transaction rollback restores legacy mode-less backups and rejects malformed backup names", () => {
  const { tmp, target } = makeFixture();
  try {
    const alpha = path.join(target, "coord/scripts/alpha.js");
    const command = createCoordUpgrade({ log: () => {}, cwd: () => tmp });
    const action = { action: "update", rel: "coord/scripts/alpha.js", tgtAbs: alpha };
    const transaction = command.beginUpgradeTransaction(target, [action], "a".repeat(64));
    transaction.journal.entries[0].mode = null;
    fs.writeFileSync(alpha, "changed before recovery\n");
    const restored = command.rollbackTransaction(target, transaction, "interrupted after apply");
    assert.equal(restored.ok, true);
    assert.equal(fs.readFileSync(alpha, "utf8"), "module.exports = 1; // v1\n");

    const malformed = command.beginUpgradeTransaction(target, [action], "b".repeat(64));
    malformed.journal.entries[0].backup = "../outside.bin";
    const refused = command.rollbackTransaction(target, malformed, new Error("malformed backup fixture"));
    assert.equal(refused.ok, false);
    assert.match(refused.failures.find((failure) => failure.path === action.rel).error, /invalid transaction backup path/);
  } finally {
    cleanup(tmp);
  }
});

test("direct apply refuses a non-file managed target and legacy rollback restores a mode-less backup", () => {
  const { tmp, target } = makeFixture();
  try {
    const command = createCoordUpgrade({ log: () => {}, cwd: () => tmp });
    const directory = path.join(target, "coord/scripts/managed-directory");
    fs.mkdirSync(directory);
    assert.throws(() => command.applyActions([{
      action: "update", rel: "coord/scripts/managed-directory", tgtAbs: directory,
      srcBuf: Buffer.from("file content"), expected: { mode: 0o644 },
    }]), /unsupported file type before apply/);

    const targetFile = path.join(target, "coord/scripts/legacy-backup.js");
    fs.writeFileSync(targetFile, "new bytes\n");
    const result = command.rollback([{ rel: "legacy-backup.js", tgtAbs: targetFile, existed: true,
      priorBuf: Buffer.from("prior bytes\n"), mode: null }]);
    assert.equal(result.ok, true);
    assert.equal(fs.readFileSync(targetFile, "utf8"), "prior bytes\n");
    if (process.platform !== "win32") assert.equal(fs.statSync(targetFile).mode & 0o777, 0o644);
  } finally {
    cleanup(tmp);
  }
});

test("legacy rollback reports each restore failure and continues to the remaining backups", () => {
  const { tmp, target } = makeFixture();
  try {
    const failedPath = path.join(target, "coord/scripts/alpha.js");
    const succeedingPath = path.join(target, "coord/scripts/beta.js");
    const failingFs = Object.create(fs);
    failingFs.renameSync = (from, to) => {
      if (to === failedPath) throw new Error("injected restore failure");
      return fs.renameSync(from, to);
    };
    const command = createCoordUpgrade({ fs: failingFs, log: () => {} });
    const result = command.rollback([
      { rel: "alpha.js", tgtAbs: failedPath, existed: true, priorBuf: Buffer.from("prior alpha"), mode: 0o644 },
      { rel: "beta.js", tgtAbs: succeedingPath, existed: true, priorBuf: Buffer.from("prior beta"), mode: 0o644 },
    ]);
    assert.equal(result.ok, false);
    assert.deepEqual(result.failures.map((failure) => failure.path), ["alpha.js"]);
    assert.equal(fs.readFileSync(succeedingPath, "utf8"), "prior beta", "later paths are restored after one failure");
  } finally {
    cleanup(tmp);
  }
});

test("legacy rollback reports the absolute target when a backup has no relative path", () => {
  const { tmp, target } = makeFixture();
  try {
    const failedPath = path.join(target, "coord/scripts/alpha.js");
    const failingFs = Object.create(fs);
    failingFs.renameSync = (from, to) => {
      if (to === failedPath) throw new Error("injected restore failure without relative path");
      return fs.renameSync(from, to);
    };
    const command = createCoordUpgrade({ fs: failingFs, log: () => {} });
    const result = command.rollback([
      { tgtAbs: failedPath, existed: true, priorBuf: Buffer.from("prior alpha"), mode: 0o644 },
    ]);

    assert.equal(result.ok, false);
    assert.deepEqual(result.failures.map((failure) => failure.path), [failedPath]);
    assert.match(result.failures[0].error, /injected restore failure without relative path/);
  } finally {
    cleanup(tmp);
  }
});

test("upgrade refuses a symlink as its target root and warns when lock ownership changes before release", { skip: process.platform === "win32" }, () => {
  const { tmp, source, target } = makeFixture();
  const targetLink = path.join(tmp, "target-link");
  try {
    fs.symlinkSync(target, targetLink, "dir");
    const refused = createCoordUpgrade({ log: () => {}, cwd: () => tmp })
      .run(["--from", source, "--dir", targetLink]);
    assert.equal(refused.code, 1);
    assert.match(refused.error, /target root must be a real directory/);

    const logs = [];
    const command = createCoordUpgrade({
      log: (line) => logs.push(String(line)), cwd: () => tmp,
      checkpoint(name) {
        if (name !== "after-transaction-prepared") return;
        const ownerPath = path.join(command.upgradeLockPath(target), "owner.json");
        const owner = JSON.parse(fs.readFileSync(ownerPath, "utf8"));
        owner.lock_id = "f".repeat(32);
        fs.writeFileSync(ownerPath, `${JSON.stringify(owner)}\n`);
      },
    });
    const applied = command.run(["--from", source, "--dir", target]);
    assert.equal(applied.code, 0);
    assert.ok(logs.some((line) => /WARNING — upgrade lock ownership changed before release/.test(line)));
  } finally {
    cleanup(tmp);
  }
});

test("successful upgrade releases its owned target lock without a warning", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const logs = [];
    const command = createCoordUpgrade({ log: (line) => logs.push(String(line)), cwd: () => tmp });
    const result = command.run(["--from", source, "--dir", target]);
    assert.equal(result.code, 0);
    assert.equal(fs.existsSync(command.upgradeLockPath(target)), false);
    assert.equal(logs.some((line) => /upgrade lock ownership changed before release/.test(line)), false);
  } finally {
    cleanup(tmp);
  }
});

test("target inspection failure reaches cleanup with no acquired lock", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coord-upgrade-no-lock-cleanup-"));
  const failingFs = Object.create(fs);
  failingFs.lstatSync = () => { throw new Error("injected target inspection failure"); };
  try {
    const logs = [];
    const result = createCoordUpgrade({ fs: failingFs, log: (line) => logs.push(String(line)), cwd: () => root })
      .run(["--from", root, "--dir", root]);
    assert.equal(result.code, 1);
    assert.match(result.error, /injected target inspection failure/);
    assert.deepEqual(logs, ["coord upgrade: injected target inspection failure"]);
  } finally {
    cleanup(root);
  }
});

test("transaction rollback records receipt and final journal write failures while still attempting recovery", () => {
  const { tmp, target } = makeFixture();
  try {
    const alpha = path.join(target, "coord/scripts/alpha.js");
    const action = { action: "update", rel: "coord/scripts/alpha.js", tgtAbs: alpha };
    const setup = createCoordUpgrade({ log: () => {}, cwd: () => tmp });

    const receiptTransaction = setup.beginUpgradeTransaction(target, [action], "c".repeat(64));
    fs.writeFileSync(alpha, "changed before receipt failure\n");
    const receiptFs = Object.create(fs);
    let receiptFailure = true;
    receiptFs.openSync = (pathname, ...args) => {
      if (receiptFailure && String(pathname).includes("/upgrade-receipts/")) {
        receiptFailure = false;
        throw new Error("injected receipt write failure");
      }
      return fs.openSync(pathname, ...args);
    };
    const receiptResult = createCoordUpgrade({ fs: receiptFs, log: () => {} })
      .rollbackTransaction(target, receiptTransaction, new Error("receipt recovery"));
    assert.equal(receiptResult.ok, false);
    assert.ok(receiptResult.failures.some((failure) => /upgrade-receipts/.test(failure.path)));
    assert.equal(fs.readFileSync(alpha, "utf8"), "module.exports = 1; // v1\n", "a receipt failure does not skip restoring managed files");

    const statusTransaction = setup.beginUpgradeTransaction(target, [action], "d".repeat(64));
    fs.writeFileSync(alpha, "changed before status failure\n");
    const statusFs = Object.create(fs);
    let transactionWrites = 0;
    statusFs.openSync = (pathname, ...args) => {
      if (String(pathname).includes("transaction.json")) {
        transactionWrites += 1;
        if (transactionWrites === 2) throw new Error("injected final journal write failure");
      }
      return fs.openSync(pathname, ...args);
    };
    const statusResult = createCoordUpgrade({ fs: statusFs, log: () => {} })
      .rollbackTransaction(target, statusTransaction, new Error("status recovery"));
    assert.equal(statusResult.ok, false);
    assert.ok(statusResult.failures.some((failure) => failure.path === "transaction.json"));
    assert.equal(fs.readFileSync(alpha, "utf8"), "module.exports = 1; // v1\n", "a journal update failure does not skip restoring managed files");

    const firstStatusTransaction = setup.beginUpgradeTransaction(target, [action], "e".repeat(64));
    fs.writeFileSync(alpha, "changed before initial status failure\n");
    const firstStatusFs = Object.create(fs);
    let failInitialStatus = true;
    firstStatusFs.openSync = (pathname, ...args) => {
      if (failInitialStatus && String(pathname).includes("transaction.json")) {
        failInitialStatus = false;
        throw new Error("injected rolling-back journal failure");
      }
      return fs.openSync(pathname, ...args);
    };
    const firstStatusResult = createCoordUpgrade({ fs: firstStatusFs, log: () => {} })
      .rollbackTransaction(target, firstStatusTransaction, null);
    assert.equal(firstStatusResult.ok, false);
    assert.ok(firstStatusResult.failures.some((failure) => failure.path === "transaction.json"));
    assert.equal(fs.readFileSync(alpha, "utf8"), "module.exports = 1; // v1\n", "an initial status failure still attempts managed file restoration");
  } finally {
    cleanup(tmp);
  }
});

test("manifest traversal and case-ambiguous duplicate paths are rejected", () => {
  const command = createCoordUpgrade({ log: () => {} });
  assert.throws(
    () => command.surfacePaths({ items: [{ path: "../outside", match_policy: "exact" }] }),
    /unsafe engine manifest path/
  );
  assert.throws(
    () => command.surfacePaths({ items: [{ path: "../outside", match_policy: "advisory" }] }),
    /unsafe engine manifest path/
  );
  assert.throws(
    () => command.surfacePaths({
      items: [
        { path: "coord/scripts/A.js", match_policy: "exact" },
        { path: "coord/scripts/a.js", match_policy: "exact" },
      ],
    }),
    /duplicate or case-ambiguous/
  );
  assert.throws(
    () => command.surfacePaths({ items: [{ path: "coord/scripts/future.js", match_policy: "future-policy" }] }),
    /unsupported engine manifest match_policy/
  );
});

test("target symlink is refused without modifying its destination", { skip: process.platform === "win32" }, () => {
  const { tmp, source, target } = makeFixture();
  try {
    const targetFile = path.join(target, "coord/scripts/alpha.js");
    const victim = path.join(tmp, "victim.txt");
    fs.writeFileSync(victim, "victim-bytes\n");
    fs.rmSync(targetFile);
    fs.symlinkSync(victim, targetFile);
    const cap = capture();
    const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp })
      .run(["--from", source, "--dir", target]);
    assert.strictEqual(result.code, 1);
    assert.match(cap.text(), /target engine path contains a symbolic link/);
    assert.strictEqual(fs.readFileSync(victim, "utf8"), "victim-bytes\n");
  } finally {
    cleanup(tmp);
  }
});

test("target directory at a managed file path is refused before apply", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const targetFile = path.join(target, "coord/scripts/alpha.js");
    fs.rmSync(targetFile);
    fs.mkdirSync(targetFile);
    const before = treeState(target);
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp })
      .run(["--from", source, "--dir", target]);
    assert.equal(result.code, 1);
    assert.match(result.error, /unsupported file type/);
    assert.deepEqual(treeState(target), before, "unsupported managed path types are refused before writes");
  } finally {
    cleanup(tmp);
  }
});

test("source symlink is refused before target mutation", { skip: process.platform === "win32" }, () => {
  const { tmp, source, target } = makeFixture();
  try {
    const sourceFile = path.join(source, "coord/scripts/alpha.js");
    const outside = path.join(tmp, "outside-source.txt");
    fs.writeFileSync(outside, "module.exports = 2; // v2\n");
    fs.rmSync(sourceFile);
    fs.symlinkSync(outside, sourceFile);
    const before = read(target, "coord/scripts/alpha.js");
    const cap = capture();
    const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp })
      .run(["--from", source, "--dir", target]);
    assert.strictEqual(result.code, 1);
    assert.match(cap.text(), /source engine path contains a symbolic link/);
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), before);
  } finally {
    cleanup(tmp);
  }
});

test("independent post-write verification catches corruption and rolls back before pinning", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const alphaPath = path.join(target, "coord/scripts/alpha.js");
    const before = fs.readFileSync(alphaPath);
    let corruptNextAlphaWrite = true;
    const corruptingFs = Object.create(fs);
    corruptingFs.renameSync = (from, to) => {
      if (corruptNextAlphaWrite && to === alphaPath) {
        corruptNextAlphaWrite = false;
        const staged = fs.readFileSync(from);
        fs.writeFileSync(from, staged.subarray(0, 8));
      }
      return fs.renameSync(from, to);
    };
    const cap = capture();
    const result = createCoordUpgrade({ fs: corruptingFs, log: cap.log, cwd: () => tmp })
      .run(["--from", source, "--dir", target]);
    assert.strictEqual(result.code, 1);
    assert.strictEqual(result.error, "independent target verification failed");
    assert.match(cap.text(), /independent target verification failed/);
    assert.deepStrictEqual(fs.readFileSync(alphaPath), before);
    assert.ok(!fs.existsSync(path.join(target, "coord/engine-pin.json")));
  } finally {
    cleanup(tmp);
  }
});

// COORD-886: verifyTargetAgainstPlan turns a read that throws during the
// post-apply check into a { path, error } problem instead of letting it escape.
// Fail exactly one verification read (armed at the verifying checkpoint, so the
// apply itself reads normally) and prove the problem is reported and the whole
// surface rolls back before anything is pinned.
test("COORD-886: a post-apply verification read that throws is reported with its path and message and rolls back", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const alphaPath = path.join(target, "coord/scripts/alpha.js");
    const gammaPath = path.join(target, "coord/scripts/gamma.js");
    const manifestBefore = read(target, "coord/TEMPLATE_SYNC_MANIFEST.json");
    const alphaBefore = fs.readFileSync(alphaPath);
    const betaBefore = fs.readFileSync(path.join(target, "coord/scripts/beta.js"));
    const message = "EIO: simulated read failure during post-apply verification";
    let armed = false;
    let thrown = 0;
    const failingFs = Object.create(fs);
    failingFs.readFileSync = (file, ...rest) => {
      if (armed && path.resolve(String(file)) === alphaPath) {
        armed = false;
        thrown += 1;
        throw Object.assign(new Error(message), { code: "EIO" });
      }
      return fs.readFileSync(file, ...rest);
    };
    const cap = capture();
    const result = createCoordUpgrade({
      fs: failingFs,
      log: cap.log,
      cwd: () => tmp,
      checkpoint: (name) => {
        if (name === "after-transaction-verifying") {
          // The apply really happened: alpha holds the new bytes before the check.
          assert.strictEqual(read(target, "coord/scripts/alpha.js"), "module.exports = 2; // v2\n");
          armed = true;
        }
      },
    }).run(["--from", source, "--dir", target, "--json"]);

    assert.strictEqual(thrown, 1, "exactly one verification read failed");
    assert.strictEqual(result.code, 1);
    assert.strictEqual(result.error, "independent target verification failed");
    const report = JSON.parse(cap.text());
    assert.strictEqual(report.verdict, "rolled-back");
    assert.strictEqual(report.error, "independent target verification failed");
    assert.deepStrictEqual(report.problems, [{ path: "coord/scripts/alpha.js", error: message }]);
    assert.deepStrictEqual(report.rollback_failures, []);
    assert.ok(report.rolled_back > 0, "managed paths were restored");
    assert.strictEqual(result.rolledBack, report.rolled_back);
    // Rolled back to the exact pre-upgrade state, and nothing was pinned.
    assert.deepStrictEqual(fs.readFileSync(alphaPath), alphaBefore);
    assert.deepStrictEqual(fs.readFileSync(path.join(target, "coord/scripts/beta.js")), betaBefore);
    assert.ok(!fs.existsSync(gammaPath), "the added file is removed");
    assert.strictEqual(read(target, "coord/TEMPLATE_SYNC_MANIFEST.json"), manifestBefore);
    assert.ok(!fs.existsSync(path.join(target, "coord/engine-pin.json")));
  } finally {
    cleanup(tmp);
  }
});

test("write-time failure restores the full surface and records a redacted rollback receipt", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const alphaBefore = read(target, "coord/scripts/alpha.js");
    const manifestBefore = read(target, "coord/TEMPLATE_SYNC_MANIFEST.json");
    const result = createCoordUpgrade({
      log: () => {},
      cwd: () => tmp,
      checkpoint: (name) => {
        if (name === "after-write:coord/scripts/alpha.js") throw new Error(`injected write interruption at ${target}`);
      },
    }).run(["--from", source, "--dir", target]);

    assert.strictEqual(result.code, 1);
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), alphaBefore);
    assert.strictEqual(read(target, "coord/TEMPLATE_SYNC_MANIFEST.json"), manifestBefore);
    assert.ok(!fs.existsSync(path.join(target, "coord/scripts/gamma.js")));
    assert.deepStrictEqual(
      fs.readdirSync(path.join(target, "coord/.runtime/upgrade-transactions")),
      [],
      "completed rollback must remove durable backup state"
    );
    const receiptsDir = path.join(target, "coord/.runtime/upgrade-receipts");
    const receipts = fs.readdirSync(receiptsDir);
    assert.strictEqual(receipts.length, 1);
    const receipt = JSON.parse(fs.readFileSync(path.join(receiptsDir, receipts[0]), "utf8"));
    assert.strictEqual(receipt.outcome, "rolled-back");
    assert.match(receipt.original_error, /injected write interruption at \[REDACTED\]/);
    assert.ok(!receipt.original_error.includes(target));
    assert.strictEqual(fs.statSync(path.join(receiptsDir, receipts[0])).mode & 0o777, 0o600);
  } finally {
    cleanup(tmp);
  }
});

test("post-pin failure restores the prior integrity and upstream pins byte-for-byte", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const oldIntegrityPin = "{\"old_integrity\":true}\n";
    const oldUpstreamPin = "{\"old_upstream\":true}\n";
    writeFile(target, "coord/engine-pin.json", oldIntegrityPin);
    writeFile(target, "coord/.coord-engine.json", oldUpstreamPin);
    const alphaBefore = read(target, "coord/scripts/alpha.js");
    const result = createCoordUpgrade({
      log: () => {},
      cwd: () => tmp,
      checkpoint: (name) => {
        if (name === "after-integrity-pin") throw new Error("injected post-pin failure");
      },
    }).run(["--from", source, "--dir", target]);

    assert.strictEqual(result.code, 1);
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), alphaBefore);
    assert.strictEqual(read(target, "coord/engine-pin.json"), oldIntegrityPin);
    assert.strictEqual(read(target, "coord/.coord-engine.json"), oldUpstreamPin);
  } finally {
    cleanup(tmp);
  }
});

test("every apply mutation boundary restores exact pre-state and redacts entitlement material", async (t) => {
  const boundaries = [
    "after-transaction-prepared",
    "after-transaction-applying",
    "after-write:coord/TEMPLATE_SYNC_MANIFEST.json",
    "after-write:coord/scripts/alpha.js",
    "after-write:coord/scripts/gamma.js",
    "after-transaction-verifying",
    "after-independent-verification",
    "after-integrity-pin",
    "after-transaction-committing",
    "after-upstream-pin",
    "after-success-receipt",
  ];
  for (const boundary of boundaries) {
    await t.test(boundary, () => {
      const { tmp, source, target } = makeFixture();
      try {
        const secret = "tok-507-secret";
        const oldIntegrityPin = "{\"old_integrity\":true}\n";
        const oldUpstreamPin = "{\"old_upstream\":true}\n";
        writeFile(target, "coord/engine-pin.json", oldIntegrityPin);
        writeFile(target, "coord/.coord-engine.json", oldUpstreamPin);
        const alphaBefore = read(target, "coord/scripts/alpha.js");
        const manifestBefore = read(target, "coord/TEMPLATE_SYNC_MANIFEST.json");
        const cap = capture();
        const result = createCoordUpgrade({
          log: cap.log,
          cwd: () => tmp,
          checkpoint: (name) => {
            if (name === boundary) throw new Error(`injected ${secret} at ${boundary}`);
          },
        }).run([
          "--from", source, "--dir", target,
          "--channel", "enterprise", "--entitlement", secret,
        ]);

        assert.strictEqual(result.code, 1);
        assert.strictEqual(read(target, "coord/scripts/alpha.js"), alphaBefore);
        assert.strictEqual(read(target, "coord/TEMPLATE_SYNC_MANIFEST.json"), manifestBefore);
        assert.ok(!fs.existsSync(path.join(target, "coord/scripts/gamma.js")));
        assert.strictEqual(read(target, "coord/engine-pin.json"), oldIntegrityPin);
        assert.strictEqual(read(target, "coord/.coord-engine.json"), oldUpstreamPin);
        assert.ok(!cap.text().includes(secret));
        assert.ok(!JSON.stringify(result).includes(secret));
        const transactionRoot = path.join(target, "coord/.runtime/upgrade-transactions");
        if (fs.existsSync(transactionRoot)) assert.deepStrictEqual(fs.readdirSync(transactionRoot), []);
        const runtime = path.join(target, "coord/.runtime");
        if (fs.existsSync(runtime)) {
          const json = fs.readdirSync(runtime, { recursive: true })
            .filter((name) => String(name).endsWith(".json"))
            .map((name) => fs.readFileSync(path.join(runtime, name), "utf8"))
            .join("\n");
          assert.ok(!json.includes(secret));
        }
      } finally {
        cleanup(tmp);
      }
    });
  }
});

test("rollback attempts every path and retains the journal when one restore fails", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const alphaPath = path.join(target, "coord/scripts/alpha.js");
    const alphaBefore = fs.readFileSync(alphaPath);
    const manifestBefore = read(target, "coord/TEMPLATE_SYNC_MANIFEST.json");
    let failRestore = false;
    const failingFs = Object.create(fs);
    failingFs.renameSync = (from, to) => {
      if (failRestore && to === alphaPath && fs.readFileSync(from).equals(alphaBefore)) {
        throw new Error("injected alpha restore failure");
      }
      return fs.renameSync(from, to);
    };
    const result = createCoordUpgrade({
      fs: failingFs,
      log: () => {},
      cwd: () => tmp,
      checkpoint: (name) => {
        if (name === "after-independent-verification") {
          failRestore = true;
          throw new Error("injected apply failure");
        }
      },
    }).run(["--from", source, "--dir", target]);

    assert.strictEqual(result.code, 1);
    assert.ok(result.rollbackFailures.some((failure) => failure.path === "coord/scripts/alpha.js"));
    assert.strictEqual(read(target, "coord/TEMPLATE_SYNC_MANIFEST.json"), manifestBefore);
    assert.ok(!fs.existsSync(path.join(target, "coord/scripts/gamma.js")), "other paths must still restore");
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), "module.exports = 2; // v2\n");
    const txDirs = fs.readdirSync(path.join(target, "coord/.runtime/upgrade-transactions"));
    assert.strictEqual(txDirs.length, 1, "failed recovery must retain its durable backups");
    const journal = JSON.parse(read(target, `coord/.runtime/upgrade-transactions/${txDirs[0]}/transaction.json`));
    assert.strictEqual(journal.status, "incomplete-recovery");
    assert.ok(journal.rollback_failures.some((failure) => failure.path === "coord/scripts/alpha.js"));
  } finally {
    cleanup(tmp);
  }
});

test("SIGKILL leaves a detectable transaction that the next run can recover", { skip: process.platform === "win32" }, () => {
  const { tmp, source, target } = makeFixture();
  try {
    const alphaBefore = read(target, "coord/scripts/alpha.js");
    const manifestBefore = read(target, "coord/TEMPLATE_SYNC_MANIFEST.json");
    const modulePath = path.resolve(__dirname, "coord-upgrade.js");
    const script = [
      "const create = require(process.argv[1]);",
      "const command = create({ log: () => {}, checkpoint(name) {",
      "  if (name === 'after-write:coord/scripts/alpha.js') process.kill(process.pid, 'SIGKILL');",
      "} });",
      "command.run(['--from', process.argv[2], '--dir', process.argv[3]]);",
    ].join("\n");
    const child = spawnSync(process.execPath, ["-e", script, modulePath, source, target]);
    assert.strictEqual(child.signal, "SIGKILL");
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), "module.exports = 2; // v2\n");

    const cap = capture();
    const command = createCoordUpgrade({ log: cap.log });
    const check = command.run(["--check", "--dir", target]);
    assert.strictEqual(check.code, 1);
    assert.match(check.error, /incomplete upgrade transaction/);
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), "module.exports = 2; // v2\n", "check must be read-only");

    const interrupted = treeState(target);
    const pending = command.pendingTransactionDirs(target);
    const dryRun = command.run(["--from", source, "--dir", target, "--dry-run"]);
    assert.equal(dryRun.code, 1);
    assert.match(dryRun.error, /dry-run refused while interrupted upgrade transaction/);
    assert.deepStrictEqual(dryRun.pendingTransactions, pending.map((dir) => path.basename(dir)));
    // Dry-run may recover the dead lock and record that recovery receipt.
    const lock = path.relative(target, command.upgradeLockPath(target)).split(path.sep).join("/") + "/";
    const transactionState = (state) => Object.fromEntries(Object.entries(state)
      .filter(([file]) => !file.startsWith(lock) && !file.startsWith("coord/.runtime/upgrade-receipts/lock-recovery-")));
    assert.deepStrictEqual(transactionState(treeState(target)), transactionState(interrupted));

    const recoveryRun = createCoordUpgrade({
      log: cap.log,
      checkpoint: (name) => {
        if (name === "after-interrupted-recovery") throw new Error("stop after recovery proof");
      },
    }).run(["--from", source, "--dir", target]);
    assert.strictEqual(recoveryRun.code, 1);
    assert.strictEqual(recoveryRun.error, "stop after recovery proof");
    assert.match(cap.text(), /recovered 1 interrupted transaction/);
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), alphaBefore);
    assert.strictEqual(read(target, "coord/TEMPLATE_SYNC_MANIFEST.json"), manifestBefore);
    assert.ok(!fs.existsSync(path.join(target, "coord/scripts/gamma.js")));
    assert.deepStrictEqual(command.pendingTransactionDirs(target), []);
    const receipts = fs.readdirSync(path.join(target, "coord/.runtime/upgrade-receipts"));
    assert.ok(receipts.some((name) => name.startsWith("rolled-back-")));
  } finally {
    cleanup(tmp);
  }
});

test("--json emits a machine-readable pass result", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const out = [];
    const result = createCoordUpgrade({ log: (l) => out.push(String(l)), cwd: () => tmp }).run([
      "--from", source, "--dir", target, "--json",
    ]);
    assert.strictEqual(result.code, 0);
    const parsed = JSON.parse(out.join("\n"));
    assert.strictEqual(parsed.verdict, "pass");
    assert.strictEqual(parsed.added, 1); // gamma.js
    // alpha.js + the manifest both change v1→v2.
    assert.strictEqual(parsed.updated, 2);
  } finally {
    cleanup(tmp);
  }
});

test("upgrade and check resolve the working directory when --dir is omitted", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const check = createCoordUpgrade({ log: () => {}, cwd: () => target }).run(["--check"]);
    assert.equal(typeof check.code, "number", "check runs against cwd without requiring --dir");
    const before = read(target, "coord/scripts/alpha.js");
    assert.equal(before, "module.exports = 1; // v1\n");
    const applied = createCoordUpgrade({ log: () => {}, cwd: () => target }).run(["--from", source]);
    assert.equal(applied.code, 0);
    assert.equal(read(target, "coord/scripts/alpha.js"), "module.exports = 2; // v2\n");
  } finally {
    cleanup(tmp);
  }
});

// ---------------------------------------------------------------------------
// dispatcher: registry now routes upgrade
// ---------------------------------------------------------------------------

test("buildRegistry registers upgrade alongside init + conformance", () => {
  const registry = buildRegistry({ log: () => {} });
  assert.ok(registry.init, "init still registered");
  assert.ok(registry.conformance, "conformance still registered");
  assert.ok(registry.upgrade, "upgrade registered");
  assert.strictEqual(typeof registry.upgrade.run, "function");
});

test("dispatch routes upgrade to its run()", () => {
  let routedArgs = null;
  const registry = {
    upgrade: { summary: "x", run: (args) => { routedArgs = args; return { code: 0 }; } },
  };
  const result = dispatch(["upgrade", "--from", "/x"], { log: () => {}, registry });
  assert.strictEqual(result.code, 0);
  assert.deepStrictEqual(routedArgs, ["--from", "/x"]);
});

// ---------------------------------------------------------------------------
// COORD-451: .coord-engine.json upstream pin, --channel/--entitlement, --check
// ---------------------------------------------------------------------------

const FIXED_NOW = "2026-07-03T00:00:00.000Z";

function readPin(target) {
  return JSON.parse(read(target, "coord/.coord-engine.json"));
}

test("COORD-451 apply records .coord-engine.json (version from manifest, default channel community)", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const cap = capture();
    const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp, now: FIXED_NOW })
      .run(["--from", source, "--dir", target]);
    assert.strictEqual(result.code, 0);
    const pin = readPin(target);
    assert.strictEqual(pin.schema, 1);
    assert.strictEqual(pin.engine_version, "engine-v2");
    assert.strictEqual(pin.source.channel, "community");
    assert.strictEqual(pin.applied_at, FIXED_NOW);
    assert.match(cap.text(), /Pinned upstream: version engine-v2, channel community/);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-451 --channel enterprise WITHOUT entitlement is fail-closed (exit 1, no writes)", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const before = read(target, "coord/scripts/alpha.js");
    const cap = capture();
    const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp })
      .run(["--from", source, "--dir", target, "--channel", "enterprise"]);
    assert.strictEqual(result.code, 1);
    assert.strictEqual(result.error, "entitlement required");
    // Fail-closed BEFORE any apply: the surface is untouched, no pin written.
    assert.strictEqual(read(target, "coord/scripts/alpha.js"), before);
    assert.ok(!fs.existsSync(path.join(target, "coord", ".coord-engine.json")));
    assert.match(cap.text(), /requires an entitlement token/);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-451 --channel enterprise WITH entitlement flips the pinned channel", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp, now: FIXED_NOW })
      .run(["--from", source, "--dir", target, "--channel", "enterprise", "--entitlement", "tok-123"]);
    assert.strictEqual(result.code, 0);
    assert.strictEqual(readPin(target).source.channel, "enterprise");
  } finally {
    cleanup(tmp);
  }
});

test("COORD-451 entitlement can come from CONCORD_ENTITLEMENT env", () => {
  const { tmp, source, target } = makeFixture();
  const prior = process.env.CONCORD_ENTITLEMENT;
  process.env.CONCORD_ENTITLEMENT = "env-tok";
  try {
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp })
      .run(["--from", source, "--dir", target, "--channel", "enterprise"]);
    assert.strictEqual(result.code, 0);
    assert.strictEqual(readPin(target).source.channel, "enterprise");
  } finally {
    if (prior === undefined) delete process.env.CONCORD_ENTITLEMENT;
    else process.env.CONCORD_ENTITLEMENT = prior;
    cleanup(tmp);
  }
});

test("COORD-451 unknown --channel is rejected", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const cap = capture();
    const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp })
      .run(["--from", source, "--dir", target, "--channel", "premium"]);
    assert.strictEqual(result.code, 1);
    assert.match(cap.text(), /unknown --channel/);
  } finally {
    cleanup(tmp);
  }
});

// COORD-516 run/check CLI edge coverage. Keep these beside the existing
// --check contract tests so each user-visible refusal is exercised through
// the normal command entry, using only disposable adopter fixtures.
test("COORD-516 --check reports interrupted recovery as JSON without recovering it", { skip: process.platform === "win32" }, () => {
  const { tmp, source, target } = makeFixture();
  try {
    const modulePath = path.resolve(__dirname, "coord-upgrade.js");
    const script = [
      "const create = require(process.argv[1]);",
      "create({ log: () => {}, checkpoint(name) {",
      "  if (name === 'after-write:coord/scripts/alpha.js') process.kill(process.pid, 'SIGKILL');",
      "} }).run(['--from', process.argv[2], '--dir', process.argv[3]]);",
    ].join("\n");
    const child = spawnSync(process.execPath, ["-e", script, modulePath, source, target]);
    assert.equal(child.signal, "SIGKILL");

    const before = treeState(target);
    const cap = capture();
    const result = createCoordUpgrade({ log: cap.log }).run(["--check", "--dir", target, "--json"]);
    assert.equal(result.code, 1);
    const report = JSON.parse(cap.text());
    assert.equal(report.verdict, "incomplete-recovery");
    assert.deepEqual(report.transactions, result.pendingTransactions);
    assert.deepEqual(treeState(target), before, "read-only check must leave recovery for the next upgrade command");
  } finally {
    cleanup(tmp);
  }
});

test("COORD-516 --check identifies an abandoned same-host lock and emits JSON ownership", () => {
  const { tmp, target } = makeFixture();
  try {
    const lockDir = path.join(target, "coord/.runtime/upgrade-lock");
    fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    writeFile(lockDir, "owner.json", JSON.stringify({
      schema: 1,
      lock_id: "d".repeat(32),
      pid: 900001,
      host: "test-host",
      acquired_at: "2026-11-27T00:00:00.000Z",
    }) + "\n");
    const cap = capture();
    const result = createCoordUpgrade({
      log: cap.log,
      hostname: () => "test-host",
      signalProcess(pid) {
        assert.equal(pid, 900001);
        const error = new Error("not running");
        error.code = "ESRCH";
        throw error;
      },
    }).run(["--check", "--dir", target, "--json"]);
    assert.equal(result.code, 1);
    assert.equal(result.staleLock, true);
    assert.equal(JSON.parse(cap.text()).verdict, "stale-upgrade-lock");
    assert.ok(fs.existsSync(lockDir), "--check must not recover or remove the stale lock");
  } finally {
    cleanup(tmp);
  }
});

test("COORD-516 --check reports a corrupt upstream pin in JSON and human form", () => {
  const { tmp, target } = makeFixture();
  try {
    writeFile(target, "coord/.coord-engine.json", "{broken\n");
    const json = capture();
    const jsonResult = createCoordUpgrade({ log: json.log, cwd: () => tmp }).run(["--check", "--dir", target, "--json"]);
    assert.equal(jsonResult.code, 1);
    assert.match(jsonResult.error, /engine pin is not valid JSON/);
    assert.equal(JSON.parse(json.text()).verdict, "fail");

    const human = capture();
    const humanResult = createCoordUpgrade({ log: human.log, cwd: () => tmp }).run(["--check", "--dir", target]);
    assert.equal(humanResult.code, 1);
    assert.match(human.text(), /engine pin is not valid JSON/);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-516 --check keeps legacy string diagnostics readable without manifest verification support", () => {
  const { tmp, target } = makeFixture();
  try {
    const cap = capture();
    let liveVersion = "legacy-v1";
    const command = createCoordUpgrade({
      log: cap.log,
      cwd: () => target,
      createEnginePin: () => ({ verify: () => ({ ok: false, live_version: liveVersion, problems: ["legacy pin is absent"] }) }),
    });
    const result = command.run(["--check"]);
    assert.equal(result.code, 1);
    assert.equal(result.engineDrift, 1);
    assert.match(cap.text(), /engine version\s+: legacy-v1/);
    assert.match(cap.text(), /- legacy pin is absent/);
    assert.match(cap.text(), /no \.coord-engine\.json/);
    liveVersion = null;
    command.run(["--check"]);
    assert.match(cap.text(), /engine version\s+: unknown/);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-516 a broken output sink releases the default target upgrade lock", (t) => {
  const { tmp, source, target } = makeFixture();
  t.after(() => cleanup(tmp));
  fs.unlinkSync(path.join(source, "coord/TEMPLATE_SYNC_MANIFEST.json"));
  const command = createCoordUpgrade({ cwd: () => target, log: () => { throw new Error("output stream closed"); } });
  assert.throws(() => command.run(["--from", source]), /output stream closed/);
  assert.equal(fs.existsSync(command.upgradeLockPath(target)), false);
});

test("COORD-516 reports a lock release I/O failure through the upgrade command", (t) => {
  const { tmp, source, target } = makeFixture();
  t.after(() => cleanup(tmp));
  const io = Object.create(fs);
  const command = createCoordUpgrade({ fs: io, cwd: () => target, log: () => {} });
  const lock = command.upgradeLockPath(target);
  io.rmSync = (file, options) => {
    if (file === lock) throw new Error("upgrade lock removal failed");
    fs.rmSync(file, options);
  };
  const result = command.run(["--from", source, "--dry-run"]);
  assert.equal(result.code, 1);
  assert.match(result.error, /upgrade lock removal failed/);
  assert.ok(fs.existsSync(lock));
});

test("COORD-516 upgrade refuses symlink and non-directory target roots with JSON refusal", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "coord516-root-link-"));
  const source = path.join(tmp, "source");
  const target = path.join(tmp, "target");
  const linkedTarget = path.join(tmp, "linked-target");
  const fileTarget = path.join(tmp, "file-target");
  try {
    fs.mkdirSync(target);
    fs.symlinkSync(target, linkedTarget, "dir");
    fs.writeFileSync(fileTarget, "not a directory\n");
    for (const invalidRoot of [linkedTarget, fileTarget]) {
      const cap = capture();
      const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp })
        .run(["--from", source, "--dir", invalidRoot, "--json"]);
      assert.equal(result.code, 1);
      assert.match(result.error, /target root must be a real directory/);
      assert.equal(JSON.parse(cap.text()).verdict, "refused");
    }
    assert.equal(fs.existsSync(path.join(target, "coord/.runtime/upgrade-lock")), false);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-516-F1: an unsafe coord root is rejected before source reads, locks, or check recovery", () => {
  const { tmp, source, target } = makeFixture();
  const coordRoot = path.join(target, "coord");
  const writeCalls = [];
  let sourceInspections = 0;
  let coordIsSymlink = true;
  const writeMethods = new Set(["mkdirSync", "openSync", "writeFileSync", "renameSync", "rmSync", "chmodSync", "cpSync"]);
  const rejectedStat = (symbolic) => ({
    isSymbolicLink: () => symbolic,
    isDirectory: () => false,
    isFile: () => false,
  });
  const io = new Proxy(fs, {
    get(targetFs, property) {
      if (property === "lstatSync") return (candidate, ...args) =>
        path.resolve(candidate) === coordRoot ? rejectedStat(coordIsSymlink) : (() => {
          if (typeof candidate === "string" && path.resolve(candidate).startsWith(`${source}${path.sep}`)) sourceInspections += 1;
          return fs.lstatSync(candidate, ...args);
        })();
      if (property === "existsSync") return (candidate) => {
        if (typeof candidate === "string" && path.resolve(candidate).startsWith(`${source}${path.sep}`)) sourceInspections += 1;
        return fs.existsSync(candidate);
      };
      if (property === "readFileSync") return (candidate, ...args) => {
        if (typeof candidate === "string" && path.resolve(candidate).startsWith(`${source}${path.sep}`)) sourceInspections += 1;
        return fs.readFileSync(candidate, ...args);
      };
      const value = targetFs[property];
      if (writeMethods.has(property)) return (...args) => {
        writeCalls.push(property);
        return fs[property](...args);
      };
      return typeof value === "function" ? value.bind(targetFs) : value;
    },
  });
  try {
    for (const symbolic of [true, false]) {
      coordIsSymlink = symbolic;
      for (const args of [
        ["--from", source, "--dir", target, "--json"], ["--check", "--dir", target, "--json"],
        ["--from", source, "--dir", target], ["--check", "--dir", target],
      ]) {
        const cap = capture();
        const result = createCoordUpgrade({ fs: io, log: cap.log, cwd: () => tmp }).run(args);
        assert.equal(result.code, 1);
        assert.match(result.error, symbolic ? /symbolic link: coord/ : /unsupported file type: coord/);
        if (args.includes("--json")) assert.equal(JSON.parse(cap.text()).verdict, "refused");
        else assert.match(cap.text(), /coord upgrade(?:(?: --check)?): /);
      }
    }
    assert.deepEqual(writeCalls, []);
    assert.equal(sourceInspections, 0);
    assert.equal(fs.existsSync(path.join(target, "coord/.runtime/upgrade-lock")), false);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-516-F1: write, transaction, apply, recovery, and restore boundaries revalidate coord root", () => {
  const { tmp, target } = makeFixture();
  const coordRoot = path.join(target, "coord");
  const writes = [];
  const io = new Proxy(fs, {
    get(targetFs, property) {
      if (property === "lstatSync") return (candidate, ...args) => path.resolve(candidate) === coordRoot
        ? { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false }
        : fs.lstatSync(candidate, ...args);
      if (["mkdirSync", "openSync", "writeFileSync", "renameSync", "rmSync", "chmodSync", "cpSync"].includes(property)) {
        return (...args) => { writes.push(property); return fs[property](...args); };
      }
      const value = targetFs[property];
      return typeof value === "function" ? value.bind(targetFs) : value;
    },
  });
  const command = createCoordUpgrade({ fs: io, log: () => {}, cwd: () => tmp });
  const transaction = { dir: path.join(target, "coord/.runtime/upgrade-transactions/example"), journal: { entries: [] } };
  try {
    const operations = [
      () => command.writeFileAtomicSync(path.join(target, "coord/.runtime/test.json"), "{}", { targetRoot: target }),
      () => command.beginUpgradeTransaction(target, [], "a".repeat(64)),
      () => command.applyActions([], transaction.dir, target),
      () => command.recoverPendingTransactions(target),
      () => command.rollbackTransaction(target, transaction, new Error("fixture")),
    ];
    for (const operation of operations) assert.throws(operation, /symbolic link: coord/);
    assert.deepEqual(writes, []);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-516-F1: a missing coord root remains eligible for read-only legacy check", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "coord516-missing-coord-"));
  const target = path.join(tmp, "target");
  fs.mkdirSync(target);
  try {
    const result = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).run(["--check", "--dir", target]);
    assert.ok(result.code === 0 || result.code === 1);
    assert.doesNotMatch(result.error || "", /coord root must be a real directory/);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-451 --check on a pristine upgraded target reports no engine drift (exit 0)", () => {
  const { tmp, source, target } = makeFixture();
  try {
    createCoordUpgrade({ log: () => {}, cwd: () => tmp, now: FIXED_NOW })
      .run(["--from", source, "--dir", target]);
    const cap = capture();
    const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp }).run(["--check", "--dir", target]);
    assert.strictEqual(result.code, 0);
    assert.match(cap.text(), /engine drift\s+: none/);
    assert.match(cap.text(), /channel\s+: community/);
    assert.match(cap.text(), /engine version\s+: engine-v2/);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-451 --check flags ENGINE drift when a vendored surface file is hand-edited (exit 1)", () => {
  const { tmp, source, target } = makeFixture();
  try {
    createCoordUpgrade({ log: () => {}, cwd: () => tmp, now: FIXED_NOW })
      .run(["--from", source, "--dir", target]);
    // Hand-edit a manifest-tracked (vendored) engine file → integrity drift.
    writeFile(target, "coord/scripts/alpha.js", "module.exports = 999; // tampered\n");
    const cap = capture();
    const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp }).run(["--check", "--dir", target, "--json"]);
    assert.strictEqual(result.code, 1);
    const out = JSON.parse(cap.text());
    assert.strictEqual(out.verdict, "engine-drift");
    assert.ok(out.engine_drift >= 1);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-451 --check tolerates a pre-COORD-451 scaffold with no .coord-engine.json", () => {
  const { tmp, source, target } = makeFixture();
  try {
    // Land a valid upgraded surface, then remove .coord-engine.json to mimic a
    // pre-COORD-451 scaffold whose engine surface is still pinned/clean.
    createCoordUpgrade({ log: () => {}, cwd: () => tmp, now: FIXED_NOW })
      .run(["--from", source, "--dir", target]);
    fs.rmSync(path.join(target, "coord", ".coord-engine.json"));
    const cap = capture();
    const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp }).run(["--check", "--dir", target]);
    assert.strictEqual(result.code, 0);
    assert.match(cap.text(), /no \.coord-engine\.json/);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-502 --check reports no_pin as unpinned, not engine-file drift", () => {
  const { tmp, target } = makeFixture();
  try {
    const out = [];
    const command = createCoordUpgrade({
      log: (line) => out.push(String(line)),
      cwd: () => tmp,
      createEnginePin: () => ({ verify: () => ({ ok: false, problems: [{ code: "no_pin" }], live_version: "legacy" }) }),
    });
    const result = command.run(["--check", "--dir", target, "--json"]);
    assert.strictEqual(result.code, 1);
    assert.strictEqual(result.unpinned, true, JSON.stringify(result));
    const parsed = JSON.parse(out.join("\n"));
    assert.strictEqual(parsed.verdict, "unpinned");
    assert.strictEqual(parsed.engine_drift, 0);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-451 surface-unchanged + --channel switch reconciles the pin (repin, exit 0)", () => {
  const { tmp, source, target } = makeFixture();
  try {
    // First: land the surface on community.
    createCoordUpgrade({ log: () => {}, cwd: () => tmp, now: FIXED_NOW })
      .run(["--from", source, "--dir", target]);
    // Second: same source (surface unchanged) but switch channel → metadata-only re-pin.
    const cap = capture();
    const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp, now: FIXED_NOW })
      .run(["--from", source, "--dir", target, "--channel", "enterprise", "--entitlement", "tok",
        "--ref", "refs/tags/v2", "--sha", "2".repeat(40)]);
    assert.strictEqual(result.code, 0);
    assert.strictEqual(result.applied, 0);
    const pin = readPin(target);
    assert.strictEqual(pin.source.channel, "enterprise");
    assert.strictEqual(pin.source.ref, "refs/tags/v2");
    assert.strictEqual(pin.source.sha, "2".repeat(40));
    assert.match(cap.text(), /reconciled pin/);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-516 unchanged surface restores a missing upstream pin without invented ref or sha", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const command = createCoordUpgrade({ log: () => {}, cwd: () => tmp, now: FIXED_NOW });
    const applied = command.run(["--from", source, "--dir", target]);
    assert.equal(applied.code, 0);
    fs.rmSync(path.join(target, "coord/.coord-engine.json"));

    const cap = capture();
    const result = createCoordUpgrade({ log: cap.log, cwd: () => tmp, now: FIXED_NOW })
      .run(["--from", source, "--dir", target]);
    assert.equal(result.code, 0);
    assert.equal(result.applied, 0);
    assert.equal(readPin(target).engine_version, "engine-v2");
    assert.deepEqual(readPin(target).source, {
      repo: "https://github.com/Softsensor-org/concord",
      channel: "community",
      ref: null,
      sha: null,
    });
    assert.match(cap.text(), /reconciled pin/);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-516 writeEnginePin applies legacy defaults and preserves prior upstream values", () => {
  const { tmp, target } = makeFixture();
  try {
    const command = createCoordUpgrade({ log: () => {}, cwd: () => tmp, now: FIXED_NOW });
    const fresh = command.writeEnginePin(target, {}, FIXED_NOW);
    assert.equal(fresh.engine_version, "0.0.0");
    assert.deepEqual(fresh.source, {
      repo: "https://github.com/Softsensor-org/concord",
      channel: "community",
      ref: null,
      sha: null,
    });

    writeFile(target, "coord/.coord-engine.json", JSON.stringify({
      schema: 1,
      engine_version: "legacy-v4",
      source: { repo: "https://example.test/template.git", channel: "enterprise", ref: "refs/tags/v4", sha: "4".repeat(40) },
      applied_at: "prior",
    }));
    const preserved = command.writeEnginePin(target, { engineVersion: null, channel: null }, FIXED_NOW);
    assert.equal(preserved.engine_version, "legacy-v4");
    assert.deepEqual(preserved.source, {
      repo: "https://example.test/template.git",
      channel: "enterprise",
      ref: "refs/tags/v4",
      sha: "4".repeat(40),
    });
  } finally {
    cleanup(tmp);
  }
});

test("COORD-451 --ref/--sha are recorded in the pin", () => {
  const { tmp, source, target } = makeFixture();
  try {
    createCoordUpgrade({ log: () => {}, cwd: () => tmp, now: FIXED_NOW })
      .run(["--from", source, "--dir", target, "--ref", "v0.2.0", "--sha", "abc1234"]);
    const pin = readPin(target);
    assert.strictEqual(pin.source.ref, "v0.2.0");
    assert.strictEqual(pin.source.sha, "abc1234");
  } finally {
    cleanup(tmp);
  }
});

// ---------------------------------------------------------------------------
// COORD-624: upgrades operate ONLY on the workspace governance surface. Concord
// is a SIBLING of the product repositories it governs, and those repositories
// are read-only for every install / upgrade / recovery path. This is a
// STRUCTURAL confinement: a manifest path outside coord/ or .claude/ is
// rejected before it is ever resolved to an absolute location, so no runtime
// barrier is needed to keep an upgrade out of a product repo.
// ---------------------------------------------------------------------------

test("COORD-624: an engine manifest path outside the workspace governance surface is refused", () => {
  const upgrade = createCoordUpgrade({});
  const validate = upgrade.validateManagedRelPath;
  // Allowed: the workspace governance surface.
  assert.equal(validate("coord/scripts/governance.js"), "coord/scripts/governance.js");
  assert.equal(validate(".claude/settings.json"), ".claude/settings.json");
  // RED: anything that could reach a sibling product repository.
  for (const rel of ["backend/src/app.js", "frontend/package.json", "repo-one/AGENTS.md", "package.json", "AGENTS.md"]) {
    assert.throws(
      () => validate(rel),
      /outside the workspace governance surface[\s\S]*Product repositories are\n?\s*read-only/,
      `${rel} must be refused`,
    );
  }
});

test("upgrade accepts equals-form options and refuses a malformed source manifest without target writes", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const before = treeState(target);
    const withoutTarget = createCoordUpgrade({ cwd: () => tmp, log: () => {} });
    const omitted = createCoordUpgrade({ cwd: () => tmp, log: () => {} });
    assert.deepEqual(withoutTarget.run(["--dir=", "--help"]), omitted.run(["--help"]));
    assert.deepStrictEqual(treeState(target), before);
    for (const [input, expected] of [
      ["{broken", /engine manifest is not valid JSON/],
      ["{}", /engine manifest items must be an array/],
      ['{"items":null}', /engine manifest items must be an array/],
      ['{"items":{}}', /engine manifest items must be an array/],
    ]) {
      writeFile(source, "coord/TEMPLATE_SYNC_MANIFEST.json", input);
      const cap = capture();
      const command = createCoordUpgrade({ cwd: () => tmp, log: cap.log });
      const result = command.run([`--from=${source}`, `--dir=${target}`, "--json"]);
      assert.equal(result.code, 1);
      assert.match(result.error, expected);
      assert.deepStrictEqual(JSON.parse(cap.text()), { verdict: "fail", error: result.error });
      assert.deepStrictEqual(treeState(target), before);
    }
  } finally {
    cleanup(tmp);
  }
});

test("upgrade refuses a case-only manifest transition before writing", () => {
  const { tmp, source, target, tracked } = makeFixture();
  try {
    const oldPath = "coord/scripts/alpha.js";
    const newPath = "coord/scripts/Alpha.js";
    fs.renameSync(path.join(source, oldPath), path.join(source, newPath));
    const sourcePaths = tracked.map((rel) => rel === oldPath ? newPath : rel);
    const contents = Object.fromEntries(sourcePaths.map((rel) => [rel, read(source, rel)]));
    writeFile(source, "coord/TEMPLATE_SYNC_MANIFEST.json", manifest("engine-v2", sourcePaths, contents));
    const before = treeState(target);

    const result = createCoordUpgrade({ log: () => {} }).run(["--from", source, "--dir", target]);
    assert.equal(result.code, 1);
    assert.equal(result.error, `case-ambiguous engine manifest transition: ${oldPath} -> ${newPath}`);
    assert.deepStrictEqual(treeState(target), before);
  } finally {
    cleanup(tmp);
  }
});

test("upgrade refuses a source file removed during planning", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const sourceFile = path.join(source, "coord/scripts/alpha.js");
    const targetFile = path.join(target, "coord/scripts/alpha.js");
    const before = treeState(target);
    const cap = capture();
    const command = createCoordUpgrade({
      log: cap.log,
      fs: {
        ...fs,
        lstatSync(file, ...options) {
          const stat = fs.lstatSync(file, ...options);
          // The source has been inspected when planning inspects the target file.
          if (file === targetFile) fs.unlinkSync(sourceFile);
          return stat;
        },
      },
    });

    const result = command.run(["--from", source, "--dir", target]);
    assert.equal(result.code, 1);
    assert.match(cap.text(), /missing.*coord\/scripts\/alpha\.js/i);
    assert.deepStrictEqual(treeState(target), before);
  } finally {
    cleanup(tmp);
  }
});

test("automatic upgrade refuses corrupt pins and release lookup failures before writing", () => {
  const { tmp, target } = makeFixture();
  try {
    const pinPath = "coord/.coord-engine.json";
    writeFile(target, pinPath, "{broken");
    const cap = capture();
    let releaseLookups = 0;
    const command = createCoordUpgrade({
      log: cap.log,
      releaseSource: {
        resolveLatest() {
          releaseLookups += 1;
          throw new Error("release service unavailable");
        },
      },
    });

    const withCorruptPin = treeState(target);
    const pinFailure = command.run(["--dir", target]);
    assert.equal(pinFailure.code, 1);
    assert.match(pinFailure.error, /engine pin is not valid JSON/);
    assert.equal(releaseLookups, 0);
    assert.deepStrictEqual(treeState(target), withCorruptPin);

    fs.unlinkSync(path.join(target, pinPath));
    const withoutPin = treeState(target);
    const lookupFailure = command.run(["--dir", target]);
    assert.deepStrictEqual(lookupFailure, { code: 1, error: "release service unavailable" });
    assert.match(cap.text(), /unable to resolve latest community release: release service unavailable/);
    assert.equal(releaseLookups, 1);
    assert.deepStrictEqual(treeState(target), withoutPin);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-516 planned conflicts with prior state do not trigger target verification reads", () => {
  const tree = require("./upgrade-engine-tree.js")({ fs, path });
  const refusal = () => assert.fail("unapplied conflicts must not read target files");
  const actions = ["missing-in-source", "retire-conflict"].map((action) => ({
    rel: "coord/old-file", action, expected: { exists: true },
  }));
  assert.deepEqual(tree.verifyTargetAgainstPlan(actions, "unused", refusal, refusal, refusal, refusal),
    { ok: true, problems: [] });
});

test("COORD-1002 recovery accepts legacy journals and refuses malformed created-directory lists", () => {
  const { tmp, target } = makeFixture();
  try {
    const command = createCoordUpgrade({ log: () => {}, cwd: () => tmp });
    const legacy = command.beginUpgradeTransaction(target, [], "a".repeat(64));
    const legacyPath = path.join(legacy.dir, "transaction.json");
    const legacyJournal = JSON.parse(fs.readFileSync(legacyPath, "utf8"));
    delete legacyJournal.created_directories;
    fs.writeFileSync(legacyPath, JSON.stringify(legacyJournal));
    assert.deepEqual(command.recoverPendingTransactions(target), { recovered: 1, pending: [] });

    const malformed = command.beginUpgradeTransaction(target, [], "b".repeat(64));
    const malformedPath = path.join(malformed.dir, "transaction.json");
    const malformedJournal = JSON.parse(fs.readFileSync(malformedPath, "utf8"));
    malformedJournal.created_directories = "coord/scripts/new";
    fs.writeFileSync(malformedPath, JSON.stringify(malformedJournal));
    assert.throws(() => command.recoverPendingTransactions(target), /invalid upgrade transaction journal/);
    assert.equal(fs.existsSync(malformedPath), true, "invalid journal remains available for operator recovery");
  } finally {
    cleanup(tmp);
  }
});

test("COORD-1002 failed created-directory rollback remains actionable and normal recovery completes it", () => {
  const { tmp, source, target } = makeFixture();
  try {
    const createdFile = path.join(target, "coord/scripts/new-child/file.js");
    const action = { action: "add", rel: "coord/scripts/new-child/file.js", tgtAbs: createdFile };
    const failingFs = Object.create(fs);
    let failOnce = true;
    failingFs.rmdirSync = (targetPath) => {
      if (failOnce && targetPath === path.dirname(createdFile)) {
        failOnce = false;
        throw Object.assign(new Error("permission denied during cleanup"), { code: "EACCES" });
      }
      return fs.rmdirSync(targetPath);
    };
    const interrupted = createCoordUpgrade({ fs: failingFs, log: () => {}, cwd: () => tmp });
    const transaction = interrupted.beginUpgradeTransaction(target, [action], "c".repeat(64));
    fs.mkdirSync(path.dirname(createdFile), { recursive: true });
    fs.writeFileSync(createdFile, "new\n");

    const failed = interrupted.rollbackTransaction(target, transaction, new Error("injected apply failure"));
    assert.equal(failed.ok, false);
    assert.equal(failed.outcome, "incomplete-recovery");
    assert.ok(failed.failures.some((item) => item.path === "coord/scripts/new-child" && /permission denied/.test(item.error)));
    assert.equal(fs.existsSync(path.join(transaction.dir, "transaction.json")), true);

    const recovered = createCoordUpgrade({ log: () => {}, cwd: () => tmp }).recoverPendingTransactions(target);
    assert.deepEqual(recovered, { recovered: 1, pending: [] });
    assert.equal(fs.existsSync(path.dirname(createdFile)), false);
    assert.equal(fs.existsSync(transaction.dir), false);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-516 recovery removes orphaned journals and committed or rolled-back transactions", () => {
  const { tmp, target } = makeFixture();
  try {
    const command = createCoordUpgrade({ log: () => {}, cwd: () => tmp });
    const transactionRoot = path.join(target, "coord/.runtime/upgrade-transactions");
    const orphan = path.join(transactionRoot, "orphan-without-journal");
    fs.mkdirSync(orphan, { recursive: true });
    assert.deepEqual(command.recoverPendingTransactions(target), { recovered: 0, pending: [] });
    assert.equal(fs.existsSync(orphan), false);

    for (const [status, digest] of [["committed", "d"], ["rolled-back", "e"]]) {
      const transaction = command.beginUpgradeTransaction(target, [], digest.repeat(64));
      const journalPath = path.join(transaction.dir, "transaction.json");
      const journal = JSON.parse(fs.readFileSync(journalPath, "utf8"));
      journal.status = status;
      fs.writeFileSync(journalPath, JSON.stringify(journal));
      assert.deepEqual(command.recoverPendingTransactions(target), { recovered: 0, pending: [] });
      assert.equal(fs.existsSync(transaction.dir), false, `${status} transaction is removed`);
    }
  } finally {
    cleanup(tmp);
  }
});

test("COORD-516 recovery preserves an actionable transaction when rollback cleanup fails", () => {
  const { tmp, target } = makeFixture();
  const createdDirectory = path.join(target, "coord/scripts/recovery-child");
  const failingFs = Object.create(fs);
  failingFs.rmdirSync = (candidate) => {
    if (candidate === createdDirectory) throw Object.assign(new Error("cleanup permission denied"), { code: "EACCES" });
    return fs.rmdirSync(candidate);
  };
  try {
    const command = createCoordUpgrade({ fs: failingFs, log: () => {}, cwd: () => tmp });
    const file = path.join(createdDirectory, "file.js");
    const transaction = command.beginUpgradeTransaction(target, [
      { action: "add", rel: "coord/scripts/recovery-child/file.js", tgtAbs: file },
    ], "f".repeat(64));
    fs.mkdirSync(createdDirectory, { recursive: true });
    fs.writeFileSync(file, "apply-created\n");
    assert.throws(
      () => command.recoverPendingTransactions(target),
      /manual recovery required.*cleanup permission denied/
    );
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(path.join(transaction.dir, "transaction.json")), true);
  } finally {
    cleanup(tmp);
  }
});

test("COORD-516 release staging cleanup preserves a committed apply result and receipt", (t) => {
  const { tmp, source, target, rel } = makeTreeFixture();
  t.after(() => cleanup(tmp));
  const warnings = [];
  let cleanupCount = 0;
  const resolver = { resolveLatest() {
    return { ...fixedReleaseSource(source).resolveLatest(), cleanup() {
      if (++cleanupCount === 2) throw new Error("release scratch cleanup fixture");
    } };
  } };
  const command = createCoordUpgrade({ releaseSource: resolver, log: () => {}, warn: (message) => warnings.push(message) });
  const plan = command.run(["--dir", target]);
  const result = command.run(["--dir", target, "--apply-plan", plan.planDigest]);
  assert.equal(result.code, 0);
  assert.equal(result.sourceCleanupWarning, "release scratch cleanup fixture");
  assert.equal(warnings.length, 1);
  assert.equal(read(target, rel), read(source, rel));
  assert.equal(fs.readdirSync(path.join(target, "coord/.runtime/upgrade-receipts")).length, 1);
});

test("COORD-516 transaction capture refuses a managed target that became a special file", { skip: process.platform === "win32" }, (t) => {
  const { tmp, source, target } = makeFixture();
  t.after(() => cleanup(tmp));
  const command = createCoordUpgrade({ log: () => {} });
  const { actions } = command.plan(source, target);
  const alpha = path.join(target, "coord/scripts/alpha.js");
  fs.rmSync(alpha);
  require("node:child_process").execFileSync("mkfifo", [alpha]);
  assert.throws(() => command.beginUpgradeTransaction(target, actions, "c".repeat(64)), /transaction target has unsupported file type: coord\/scripts\/alpha\.js/);
  assert.equal(command.pendingTransactionDirs(target).length, 0, "the incomplete transaction is not left behind");
});

test("COORD-516 a tree backup with an unsafe backup name is refused instead of restored", (t) => {
  const { tmp, source, target } = makeTreeFixture();
  t.after(() => cleanup(tmp));
  const command = createCoordUpgrade({ log: () => {}, cwd: () => tmp });
  const { actions } = command.plan(source, target);
  const tx = command.beginUpgradeTransaction(target, actions, "d".repeat(64));
  const entry = tx.journal.entries.find((row) => row.kind === "directory");
  assert.ok(entry, "the engine directory is captured as a tree backup");
  const good = entry.backup;
  entry.backup = "../escape.tree";
  const result = command.rollbackTransaction(target, tx, new Error("unsafe tree backup name"));
  assert.equal(result.outcome, "incomplete-recovery");
  assert.match(result.failures.find((row) => row.path === entry.rel).error, /invalid transaction backup path/);
  entry.backup = good;
});

test("COORD-1113 without an injected warn, a release staging cleanup failure goes to console.warn and the upgrade still commits", (t) => {
  const { tmp, source, target, rel } = makeTreeFixture();
  t.after(() => cleanup(tmp));
  const warnings = [];
  t.mock.method(console, "warn", (message) => warnings.push(message));
  let cleanupCount = 0;
  const resolver = { resolveLatest() {
    return { ...fixedReleaseSource(source).resolveLatest(), cleanup() {
      if (++cleanupCount === 2) throw new Error("release scratch cleanup fixture");
    } };
  } };
  const command = createCoordUpgrade({ releaseSource: resolver, log: () => {} });
  const plan = command.run(["--dir", target]);
  const result = command.run(["--dir", target, "--apply-plan", plan.planDigest]);
  assert.equal(result.code, 0);
  assert.deepEqual(warnings, ["coord upgrade: release staging cleanup requires attention: release scratch cleanup fixture"]);
  assert.equal(read(target, rel), read(source, rel));
});

test("COORD-1113 without an injected warn, unverifiable session evidence is written to stderr and the upgrade proceeds", (t) => {
  const { tmp, source, target, rel } = makeTreeFixture();
  t.after(() => cleanup(tmp));
  writeFile(target, "coord/.runtime/agent_sessions.json", "{corrupt");
  const written = [];
  t.mock.method(process.stderr, "write", (chunk) => { written.push(String(chunk)); return true; });
  const command = createCoordUpgrade({ releaseSource: fixedReleaseSource(source), log: () => {} });
  const plan = command.run(["--dir", target]);
  const result = command.run(["--dir", target, "--apply-plan", plan.planDigest]);
  assert.equal(result.code, 0);
  const warnings = written.filter((line) => line.includes("could not verify that no other session is live"));
  assert.ok(warnings.length >= 1);
  assert.match(warnings[0], /^coord upgrade: WARNING - .*coord\/\.runtime\/agent_sessions\.json.*\n$/);
  assert.equal(read(target, rel), read(source, rel));
});
