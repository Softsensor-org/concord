"use strict";

const defaultCreateEnginePin = require("./engine-pin.js");
const crypto = require("node:crypto");

// COORD-884: the only engine files with a legacy coord/<path> copy that no
// manifest tracks (COORD-587 moved them under coord/engine/gates/ and kept
// byte-identical coord/gates/ copies). Each value lists the sha256 of every
// legacy copy the template has shipped, so a copy is provably pristine even when
// the target has no engine copy (pre-COORD-587) or an older engine upgraded only
// the engine copy. Never infer this set from path prefixes: most coord/<x> files
// with a coord/engine/<x> namesake (coord/README.md) are unrelated.
const LEGACY_ENGINE_COPIES = Object.freeze({
  "gates/affected-targets.json": [
    "2534acfca958934a05330def8dcb208c627ea96574b1c1d52d0bfdf098764699",
    "8bd719a7f3a892836777d729cc5bc065f89d2fc90555da2bade54e82bb4c5cf0",
    "70a482153e79ee40bcebf84b6444228a7d0f533bd74ec82f6df39025e8dcf45c",
    "f5f141be5dda4a80050fae90d6aebc36820f43939c4dfc8ecda040da6b29769d",
    "3339a4428e8ed146dd36a11cbf1596500235797c06727baa33b0b3f0afad0c1c",
    "fd2809b0594ee1cd1c3d09c23d6e3fbe6826b146202e2ee5ee8e9c40a98734e7",
  ],
  "gates/affected-targets.schema.json": ["8ee746a1fd27033b007ad56eae16a9dba79732d75e73c2dd4d5f94f4f33610fe"],
  "gates/track-evidence-policy.json": ["6eb7d730bff2629721b37edcde1941109e7307bd7b507f81b323f33d39675ddd"],
});

function createUpgradeEngineTree({
  fs,
  path,
  treeFingerprint,
  integrityPinRel,
  inspectManagedPath,
  supportsPosixModes,
  fsyncBestEffort,
  checkpoint,
  validateTargetCoordRoot,
  writeFileAtomicSync,
}) {
  function sha256State(bytes, mode = null) {
    return {
      exists: true,
      sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
      ...(supportsPosixModes && Number.isInteger(mode) ? { mode: mode & 0o777 } : {}),
    };
  }

  function sameFileState(expected, actual) {
    return Boolean(expected?.exists) === Boolean(actual?.exists) &&
      (!expected?.exists || (
        expected.sha256 === actual.sha256 && expected.bytes === actual.bytes &&
        (!supportsPosixModes || expected.mode === actual.mode)
      ));
  }

  function digestPlan(actions, source = {}, target = {}) {
    const files = actions.map((action) => ({
      path: action.rel,
      action: action.action,
      before: action.before?.exists ? (action.tree ? action.before.digest : action.before.sha256) : null,
      before_bytes: action.before?.exists ? action.before.bytes : 0,
      before_mode: action.before?.exists && supportsPosixModes ? action.before.mode : null,
      after: action.expected ? (action.tree ? action.expected.digest : action.expected.sha256) : null,
      after_mode: action.expected && supportsPosixModes ? action.expected.mode : null,
    }));
    return crypto.createHash("sha256").update(JSON.stringify({ schema: 2, source, target, files })).digest("hex");
  }

  function verifiedSourcePinVersion(sourceRoot) {
    const pinPath = path.join(sourceRoot, integrityPinRel);
    if (!fs.existsSync(pinPath)) return null;
    inspectManagedPath(sourceRoot, integrityPinRel, "source");
    let record;
    try {
      record = JSON.parse(fs.readFileSync(pinPath, "utf8"));
    } catch (error) {
      throw new Error(`source engine pin is not valid JSON: ${error.message}`);
    }
    const sourcePin = defaultCreateEnginePin({ coordDir: path.join(sourceRoot, "coord"), fail: (message) => { throw new Error(message); } });
    const report = sourcePin.verify();
    if (!report.ok) {
      throw new Error(`source engine pin verification failed: ${report.problems.map((problem) => `${problem.code}: ${problem.detail}`).join("; ")}`);
    }
    const manifest = sourcePin.verifyManifest();
    if (!manifest.ok) {
      throw new Error(`source engine tree does not match its template manifest: ${manifest.failures.map((failure) => failure.path).join(", ")}`);
    }
    return record.schema_version;
  }

  function state(absolute, role = "target") {
    if (!fs.existsSync(absolute)) return { exists: false, digest: null, entries: 0 };
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${role} coord/engine must be a real directory`);
    const tree = treeFingerprint(absolute, { modes: supportsPosixModes });
    return { exists: true, digest: tree.digest, entries: tree.entries.length };
  }

  function sameState(expected, actual) {
    return Boolean(expected?.exists) === Boolean(actual?.exists) &&
      (!expected?.exists || (expected.digest === actual.digest && expected.entries === actual.entries));
  }

  function surfacePaths(manifest, manifestRel, validateManagedRelPath, isProjectOwnedPath, options = {}) {
    const paths = [manifestRel];
    const seen = new Set([manifestRel.toLowerCase()]);
    const wholeEngineTree = Boolean(options.wholeEngineTree);
    if (wholeEngineTree) { paths.push("coord/engine"); seen.add("coord/engine"); }
    for (const item of manifest.items || []) {
      if (!item || typeof item.path !== "string") continue;
      const rel = validateManagedRelPath(item.path);
      if (isProjectOwnedPath(rel)) throw new Error(`engine manifest may not manage project-owned path: ${rel}`);
      const key = rel.toLowerCase();
      if (wholeEngineTree && rel.startsWith("coord/engine/")) continue;
      if (seen.has(key)) throw new Error(`duplicate or case-ambiguous engine manifest path: ${rel}`);
      seen.add(key);
      if (item.match_policy === "advisory") continue;
      if (item.match_policy !== "exact") {
        throw new Error(`unsupported engine manifest match_policy for ${item.path}: ${item.match_policy || "missing"}`);
      }
      paths.push(rel);
    }
    return paths.sort();
  }

  function sourceSurface(sourceRoot, manifest, manifestRel, validateManagedRelPath, isProjectOwnedPath) {
    const pinVersion = verifiedSourcePinVersion(sourceRoot);
    const wholeEngineTree = pinVersion === 2;
    const paths = surfacePaths(manifest, manifestRel, validateManagedRelPath, isProjectOwnedPath, { wholeEngineTree });
    const declaredPaths = new Set(manifest.items
      .filter((item) => item && typeof item.path === "string")
      .map((item) => validateManagedRelPath(item.path)));
    // A v1 release ships a file-index pin read by its own installed CLI.
    // Include that receipt in plan authorization, repair, verification and rollback.
    if (pinVersion === 1 && !paths.includes(integrityPinRel)) paths.push(integrityPinRel);
    return { wholeEngineTree, pinVersion, paths, declaredPaths };
  }

  function captureTargetActionState(targetRoot, rel) {
    if (rel === "coord/engine") return state(path.join(targetRoot, "coord", "engine"));
    const absolute = inspectManagedPath(targetRoot, rel, "target", { allowMissing: true });
    if (!fs.existsSync(absolute)) return { exists: false, sha256: null, bytes: 0 };
    const stat = fs.lstatSync(absolute);
    return sha256State(fs.readFileSync(absolute), stat.mode);
  }

  function verifyTargetAgainstPlan(actions, targetRoot) {
    const problems = [];
    for (const action of actions) {
      if (action.action === "remove") {
        if (fs.existsSync(action.tgtAbs)) problems.push({ path: action.rel, error: "retired engine file still exists" });
        continue;
      }
      if (!action.expected || ["missing-in-source", "retire-conflict"].includes(action.action)) continue;
      try {
        if (action.tree) {
          const actual = captureTargetActionState(targetRoot, action.rel);
          if (!sameState(action.expected, actual)) problems.push({ path: action.rel, expected: action.expected, actual });
          continue;
        }
        const targetAbs = inspectManagedPath(targetRoot, action.rel, "target");
        const { exists, ...actual } = sha256State(fs.readFileSync(targetAbs), fs.lstatSync(targetAbs).mode);
        if (!sameFileState({ ...action.expected, exists }, { ...actual, exists })) {
          problems.push({ path: action.rel, expected: action.expected, actual });
        }
      } catch (error) {
        problems.push({ path: action.rel, error: error.message });
      }
    }
    return { ok: problems.length === 0, problems };
  }

  function plan(sourceRoot, targetRoot) {
    const srcAbs = path.join(sourceRoot, "coord", "engine");
    const tgtAbs = path.join(targetRoot, "coord", "engine");
    const expected = state(srcAbs, "source");
    const before = state(tgtAbs);
    return {
      rel: "coord/engine",
      action: !before.exists ? "add" : before.digest === expected.digest ? "unchanged" : "update",
      srcAbs,
      tgtAbs,
      expected,
      before,
      tree: true,
    };
  }

  function mirrorFileAction(treeAction, targetRoot, engineRel) {
    const srcAbs = path.join(treeAction.srcAbs, ...engineRel.split("/"));
    if (!fs.existsSync(srcAbs)) return null;
    const srcBuf = fs.readFileSync(srcAbs);
    const targetEnginePath = path.join(targetRoot, "coord", "engine", ...engineRel.split("/"));
    const before = fs.existsSync(targetEnginePath)
      ? sha256State(fs.readFileSync(targetEnginePath), fs.lstatSync(targetEnginePath).mode)
      : { exists: false, sha256: null, bytes: 0 };
    const expected = {
      sha256: crypto.createHash("sha256").update(srcBuf).digest("hex"),
      bytes: srcBuf.length,
      ...(supportsPosixModes ? { mode: fs.lstatSync(srcAbs).mode & 0o777 } : {}),
    };
    return { srcAbs, srcBuf, before, expected, rel: `coord/engine/${engineRel}`, tgtAbs: targetEnginePath };
  }

  // COORD-884: when a managed engine update changes a shipped legacy copy,
  // follow it only if the target copy still matches a known shipped digest or
  // the target's prior engine bytes. Treat other bytes as adopter edits.
  function planLegacyMirrors(targetRoot, actions, sourceDeclaredPaths, targetSurface) {
    const mirrors = [];
    for (const [engineRel, shippedDigests] of Object.entries(LEGACY_ENGINE_COPIES)) {
      const rel = `coord/${engineRel}`;
      let engineAction = actions.find((action) => action.rel === `coord/engine/${engineRel}` && action.srcBuf);
      const treeAction = actions.find((action) => action.rel === "coord/engine" && action.tree);
      if (!engineAction && treeAction) engineAction = mirrorFileAction(treeAction, targetRoot, engineRel);
      if (!engineAction || sourceDeclaredPaths.has(rel) || targetSurface.has(rel)) continue;
      const tgtAbs = inspectManagedPath(targetRoot, rel, "legacy mirror", { allowMissing: true });
      if (!fs.existsSync(tgtAbs)) continue;
      const legacyBuf = fs.readFileSync(tgtAbs);
      if (Buffer.compare(legacyBuf, engineAction.srcBuf) === 0) continue;
      const before = sha256State(legacyBuf, fs.lstatSync(tgtAbs).mode);
      const pristine = shippedDigests.includes(before.sha256) ||
        (engineAction.before.exists && Buffer.compare(legacyBuf, fs.readFileSync(engineAction.tgtAbs)) === 0);
      mirrors.push(pristine
        ? {
          rel, action: "update", srcAbs: engineAction.srcAbs, tgtAbs, srcBuf: engineAction.srcBuf, before,
          expected: { ...engineAction.expected, ...(supportsPosixModes ? { mode: before.mode } : {}) },
          mirrorOf: engineAction.rel,
        }
        : { rel, action: "retire-conflict", srcAbs: null, tgtAbs, srcBuf: null, expected: null, before, mirrorOf: engineAction.rel });
    }
    return mirrors;
  }

  function apply(action, transactionDir, targetRoot) {
    validateTargetCoordRoot(targetRoot);
    const staged = path.join(transactionDir, "next-engine-tree");
    fs.cpSync(action.srcAbs, staged, { recursive: true, preserveTimestamps: true, errorOnExist: false, force: true });
    const stagedTree = treeFingerprint(staged, { modes: supportsPosixModes });
    if (stagedTree.digest !== action.expected.digest) throw new Error("staged engine tree fingerprint does not match reviewed source");
    validateTargetCoordRoot(targetRoot);
    if (fs.existsSync(action.tgtAbs)) fs.rmSync(action.tgtAbs, { recursive: true, force: true });
    validateTargetCoordRoot(targetRoot);
    fs.renameSync(staged, action.tgtAbs);
    fsyncBestEffort(path.dirname(action.tgtAbs));
    checkpoint("after-engine-tree-replace");
  }

  function captureBackup(transactionDir, absolute, index, rel, targetRoot) {
    validateTargetCoordRoot(targetRoot);
    if (!fs.existsSync(absolute)) throw new Error("transaction target has unsupported file type: " + rel);
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink()) throw new Error(`transaction target has unsupported file type: ${rel}`);
    if (stat.isFile()) {
      const backup = String(index).padStart(4, "0") + ".bin";
      const content = fs.readFileSync(absolute);
      const backup_sha256 = sha256State(content).sha256;
      const entry = { rel, kind: "file", mode: stat.mode & 0o777, backup, backup_sha256 };
      writeFileAtomicSync(path.join(transactionDir, backup), content, { mode: 0o600, targetRoot });
      readVerifiedFileBackup(entry, transactionDir);
      return entry;
    }
    if (!stat.isDirectory()) throw new Error("transaction target has unsupported file type: " + rel);
    const backup = `${String(index).padStart(4, "0")}.tree`;
    const backupPath = path.join(transactionDir, backup);
    const before = treeFingerprint(absolute, { modes: supportsPosixModes });
    validateTargetCoordRoot(targetRoot);
    fs.cpSync(absolute, backupPath, { recursive: true, preserveTimestamps: true, errorOnExist: true });
    const copied = treeFingerprint(backupPath, { modes: supportsPosixModes });
    if (before.digest !== copied.digest) throw new Error(`transaction tree backup did not verify: ${rel}`);
    return { kind: "directory", mode: stat.mode & 0o777, backup, backup_tree_sha256: copied.digest };
  }

  function readVerifiedFileBackup(entry, transactionDir) {
    if (typeof entry.backup !== "string" || !/^\d{4,}\.bin$/.test(entry.backup)) {
      throw new Error("invalid transaction backup path: " + entry.backup);
    }
    if (typeof entry.backup_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.backup_sha256)) {
      throw new Error("manual recovery required: missing or invalid file backup digest for " + entry.rel);
    }
    const bytes = fs.readFileSync(path.join(transactionDir, entry.backup));
    if (sha256State(bytes).sha256 !== entry.backup_sha256) throw new Error("file backup digest mismatch: " + entry.rel);
    return bytes;
  }

  function preflightFileBackups(transaction) {
    const invalid = [];
    for (const entry of transaction.journal.entries) {
      if (!entry.existed || entry.kind === "directory") continue;
      try { readVerifiedFileBackup(entry, transaction.dir); }
      catch (error) { invalid.push({ rel: entry.rel, error: error.message }); }
    }
    return invalid;
  }

  function restoreBackup(entry, absolute, transactionDir, targetRoot) {
    if (entry.kind !== "directory") {
      const bytes = readVerifiedFileBackup(entry, transactionDir);
      writeFileAtomicSync(absolute, bytes, { mode: entry.mode == null ? 0o644 : entry.mode, targetRoot });
      return;
    }
    if (typeof entry.backup !== "string" || !/^\d{4,}\.tree$/.test(entry.backup)) throw new Error("invalid transaction backup path: " + entry.backup);
    const backup = path.join(transactionDir, entry.backup);
    validateTargetCoordRoot(targetRoot);
    const backupTree = treeFingerprint(backup, { modes: supportsPosixModes });
    if (backupTree.digest !== entry.backup_tree_sha256) throw new Error(`transaction tree backup fingerprint mismatch: ${entry.rel}`);
    validateTargetCoordRoot(targetRoot);
    if (fs.existsSync(absolute)) fs.rmSync(absolute, { recursive: true, force: true });
    validateTargetCoordRoot(targetRoot);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    validateTargetCoordRoot(targetRoot);
    fs.cpSync(backup, absolute, { recursive: true, preserveTimestamps: true });
    return true;
  }

  return {
    sha256State, sameFileState, digestPlan, state, sameState, surfacePaths, sourceSurface, captureTargetActionState,
    verifyTargetAgainstPlan, plan, mirrorFileAction, planLegacyMirrors, apply, captureBackup, preflightFileBackups, restoreBackup,
  };
}

module.exports = createUpgradeEngineTree;
