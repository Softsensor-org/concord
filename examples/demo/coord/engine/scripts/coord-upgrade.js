"use strict";

// COORD-118: `coord upgrade` — managed engine-upgrade automation.
//
// Applies a NEW engine version into an adopter repo's coord surface, then
// re-pins and verifies. This is PRODUCT-facing automation built ON the existing engine-pin /
// verify-engine foundation (ENT-011): there is ZERO reimplementation of the
// fingerprint / drift / verify logic — every pin + verify verdict comes from
// `engine-pin.js` (createEnginePin(...).pin()/verify()).
//
// Model
// -----
//   Source engine  (--from <dir|bundle>): a directory tree with a NEW
//                  `coord/engine` tree + `coord/TEMPLATE_SYNC_MANIFEST.json`.
//                  The engine directory is replaced as one unit; exact-match
//                  manifest paths outside it remain individually managed.
//   Target         (--dir <path>, default cwd repo): the adopter repo to upgrade.
//
// Plan: bind the source engine tree and diff remaining manifest-managed paths.
//   The board, project.config.js, and product specs are never changed.
//   Operational locks, recovery journals, and receipts live under coord/.runtime.
//
// Serialization: one target-local lock spans source resolution, planning,
//   revalidation, apply, pinning, and receipt publication. Automatic plan
//   digests bind both surface pre-state and upstream-pin bytes.
//
// Apply: persist a durable recovery journal with exact pre-state before the
//   first managed mutation, stage and fingerprint the source engine, then swap
//   the complete tree. The transaction also covers manifests, pins, and receipts.
//
// Verify + rollback: compare the target tree and remaining paths with the source
//   before pinning, then run engine-pin verification. Failures attempt every pre-state
//   restore; unresolved paths remain in an explicit incomplete-recovery journal.
//   A later upgrade run reconciles an interrupted transaction before planning.
//
// Idempotent: upgrading to the same version => tree and managed files unchanged => no writes,
//   exit 0.
//
// DI-factory convention (matches coord-init.js / coord-conformance.js):
//   module.exports = function createCoordUpgrade(deps = {}) { ... }
// so tests inject fs / log / cwd / createEnginePin and never touch real global
// state. The wrapper returns { code, ... } and never calls process.exit.

const { cliUsageResult } = require("./flag-tables.js");
const nodeFs = require("node:fs");
const nodePath = require("node:path");
const { isProjectOwnedPath } = require("../../project-owned-state.js");
const nodeOs = require("node:os");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const defaultCreateEnginePin = require("./engine-pin.js");
const modeFile = require("./file-mode.js");
const createUpgradeReleaseSource = require("./upgrade-release-source.js");
const createUpgradeLock = require("./upgrade-lock.js");
const createUpgradeEngineTree = require("./upgrade-engine-tree.js");
const { createUpgradeLiveSessions } = require("./upgrade-live-sessions.js");

const MANIFEST_REL = "coord/TEMPLATE_SYNC_MANIFEST.json";
// COORD-624: the only path prefixes an upgrade may manage. Everything Concord
// owns lives in the workspace governance surface; product repositories are
// siblings and are never written by install, upgrade or recovery.
const MANAGED_PREFIXES = ["coord", ".claude"];
// GCV-4 upstream pin (COORD-451): records WHERE this engine came from
// (version/channel/ref/sha) so `gov upgrade` knows what "latest" means and which
// distribution channel the repo is on. This is DISTINCT from engine-pin.json,
// which fingerprints the in-tree surface for DRIFT detection. Two roles, two
// files: .coord-engine.json = upstream identity; engine-pin.json = local integrity.
const ENGINE_PIN_REL = "coord/.coord-engine.json";
const INTEGRITY_PIN_REL = "coord/engine-pin.json";
const TRANSACTIONS_REL = "coord/.runtime/upgrade-transactions";
const RECEIPTS_REL = "coord/.runtime/upgrade-receipts";
const UPGRADE_LOCK_REL = "coord/.runtime/upgrade-lock";
const DEFAULT_REPO = "https://github.com/Softsensor-org/concord";
const CHANNELS = new Set(["community", "enterprise"]);
const DEFAULT_UNVERIFIABLE_LOCK_STALE_MS = 60 * 60 * 1000;

module.exports = function createCoordUpgrade(deps = {}) {
  const fs = deps.fs || nodeFs;
  const log = deps.log || ((line) => console.log(line));
  const cwd = deps.cwd || (() => process.cwd());
  // Injected for tests; defaults to the real engine-pin module. We compose it
  // per-target (coordDir = <target>/coord) so the pin/verify run against the
  // upgraded surface, not this repo's.
  const createEnginePin = deps.createEnginePin || defaultCreateEnginePin;
  const releaseSource = deps.releaseSource || createUpgradeReleaseSource(deps);
  const checkpoint = deps.checkpoint || (() => {});
  const hostname = deps.hostname || (() => nodeOs.hostname());
  const nowMs = deps.nowMs || (() => Date.now());
  const signalProcess = deps.signalProcess || ((pid) => process.kill(pid, 0));
  const unverifiableLockStaleMs = deps.unverifiableLockStaleMs ?? DEFAULT_UNVERIFIABLE_LOCK_STALE_MS;
  const warn = deps.warn || ((line) => process.stderr.write(`${line}\n`));
  const liveSessions = deps.liveSessions || createUpgradeLiveSessions({ env: deps.env || process.env, nowMs });
  const platform = deps.platform || process.platform;
  const supportsPosixModes = platform !== "win32";
  const engineTree = createUpgradeEngineTree({
    fs, path: nodePath, integrityPinRel: INTEGRITY_PIN_REL, supportsPosixModes,
    inspectManagedPath,
    treeFingerprint: require("./tree-fingerprint.js").treeFingerprint,
    fsyncBestEffort: (pathname) => modeFile.fsyncBestEffort(fs, pathname), checkpoint,
    validateTargetCoordRoot, writeFileAtomicSync,
  });

  const { sha256State, sameFileState, digestPlan } = engineTree;

  // Fsyncs a file or a directory. Some platforms do not support directory fsync;
  // file fsync + rename still prevents readers from observing a partial write.
  function writeFileAtomicSync(file, data, options = {}) {
    const dir = nodePath.dirname(file);
    if (options.targetRoot) validateTargetCoordRoot(options.targetRoot);
    fs.mkdirSync(dir, { recursive: true, mode: options.dirMode || 0o700 });
    const temp = nodePath.join(dir, `.${nodePath.basename(file)}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`);
    let fd = null;
    try {
      if (options.targetRoot) validateTargetCoordRoot(options.targetRoot);
      fd = fs.openSync(temp, "wx", options.mode == null ? 0o600 : options.mode);
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      if (options.targetRoot) validateTargetCoordRoot(options.targetRoot);
      fs.renameSync(temp, file);
      if (options.mode != null) {
        if (options.targetRoot) validateTargetCoordRoot(options.targetRoot);
        fs.chmodSync(file, options.mode);
      }
      modeFile.fsyncBestEffort(fs, dir);
    } catch (error) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* preserve the original failure */ }
      }
      try {
        if (options.targetRoot) validateTargetCoordRoot(options.targetRoot);
        fs.rmSync(temp, { force: true });
      } catch { /* do not follow a changed coord root during cleanup */ }
      throw error;
    }
  }

  function writeJsonAtomicSync(file, value, options = {}) {
    writeFileAtomicSync(file, `${JSON.stringify(value, null, 2)}\n`, options);
  }

  function redactSensitive(value, secrets = []) {
    let redacted = String(value == null ? "" : value);
    for (const secret of secrets) {
      if (typeof secret === "string" && secret.length >= 4) redacted = redacted.split(secret).join("[REDACTED]");
    }
    return redacted;
  }

  const { upgradeLockPath, classifyExistingLock, releaseUpgradeLock, acquireUpgradeLock, createdDirectoriesForActions, validCreatedDirectories, removeEmptyDirectories } = createUpgradeLock({
    fs, UPGRADE_LOCK_REL, hostname, nowMs, signalProcess, unverifiableLockStaleMs,
    writeJsonAtomicSync, writeUpgradeReceipt, fsyncDirectoryBestEffort: (dir) => modeFile.fsyncBestEffort(fs, dir), checkpoint,
    validateTargetCoordRoot,
  });

  function parseArgs(args = []) {
    const parsed = {
      from: null, dir: null, dryRun: false, json: false, help: false,
      check: false, channel: null, entitlement: null, ref: null, sha: null, applyPlan: null, unknown: [],
    };
    // Options that take a value: support both `--opt val` and `--opt=val`.
    const valued = { "--from": "from", "--dir": "dir", "--channel": "channel", "--entitlement": "entitlement", "--ref": "ref", "--sha": "sha", "--apply-plan": "applyPlan" };
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === "--dry-run") {
        parsed.dryRun = true;
      } else if (arg === "--json") {
        parsed.json = true;
      } else if (arg === "--check") {
        parsed.check = true;
      } else if (arg === "-h" || arg === "--help") {
        parsed.help = true;
      } else if (valued[arg]) {
        parsed[valued[arg]] = args[i + 1] || null;
        i += 1;
      } else if (arg.includes("=") && valued[arg.slice(0, arg.indexOf("="))]) {
        parsed[valued[arg.slice(0, arg.indexOf("="))]] = arg.slice(arg.indexOf("=") + 1) || null;
      } else {
        parsed.unknown.push(arg);
      }
    }
    return parsed;
  }

  function readManifest(root) {
    const abs = nodePath.join(root, MANIFEST_REL);
    if (!fs.existsSync(abs)) {
      throw new Error(`engine manifest not found: ${abs}`);
    }
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(abs, "utf8"));
    } catch (error) {
      throw new Error(`engine manifest is not valid JSON: ${abs} (${error.message})`);
    }
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
      throw new Error(`engine manifest must be a JSON object: ${abs}`);
    }
    if (!Array.isArray(manifest.items)) {
      throw new Error(`engine manifest items must be an array: ${abs}`);
    }
    return manifest;
  }

  // Read the target's GCV-4 upstream pin (.coord-engine.json), or null if the
  // repo predates it (older scaffolds / pre-COORD-451). Malformed JSON is a hard
  // error — a corrupt pin must not be silently overwritten.
  function readEnginePin(targetRoot) {
    const abs = nodePath.join(targetRoot, ENGINE_PIN_REL);
    if (!fs.existsSync(abs)) return null;
    try {
      return JSON.parse(fs.readFileSync(abs, "utf8"));
    } catch (error) {
      throw new Error(`engine pin is not valid JSON: ${abs} (${error.message})`);
    }
  }

  // Rewrite the upstream pin after a successful apply. Preserves the repo field
  // and any prior channel unless explicitly changed; bumps version/ref/sha and
  // stamps applied_at. `now` is injected for deterministic tests.
  function writeEnginePin(targetRoot, patch = {}, now) {
    const prior = readEnginePin(targetRoot) || {};
    const priorSource = prior.source || {};
    const pin = {
      schema: 1,
      engine_version: patch.engineVersion != null ? patch.engineVersion : prior.engine_version || "0.0.0",
      source: {
        repo: priorSource.repo || DEFAULT_REPO,
        channel: patch.channel || priorSource.channel || "community",
        ref: patch.ref !== undefined ? patch.ref : priorSource.ref != null ? priorSource.ref : null,
        sha: patch.sha !== undefined ? patch.sha : priorSource.sha != null ? priorSource.sha : null,
      },
      applied_at: now || new Date().toISOString(),
    };
    const abs = nodePath.join(targetRoot, ENGINE_PIN_REL);
    writeJsonAtomicSync(abs, pin, { mode: 0o600, targetRoot });
    return pin;
  }

  // The engine version a SOURCE tree ships: coord/package.json version, falling
  // back to the manifest_version so a bundle without a package.json still pins.
  function sourceEngineVersion(sourceRoot, manifest) {
    try {
      const pkg = JSON.parse(fs.readFileSync(nodePath.join(sourceRoot, "coord", "package.json"), "utf8"));
      if (pkg && pkg.version) return String(pkg.version);
    } catch {
      /* fall through to manifest */
    }
    return (manifest && manifest.manifest_version != null) ? String(manifest.manifest_version) : "0.0.0";
  }

  // The reusable engine surface the SOURCE manifest declares: the exact-match,
  // manifest-tracked file paths PLUS the manifest itself (so the target's
  // surface definition matches what we apply). Returns a sorted, de-duped list
  // of repo-root-relative paths. Advisory entries are intentionally excluded —
  // they mirror the same surface engine-pin tracks.
  function validateManagedRelPath(value) {
    const rel = String(value || "");
    if (!rel || rel.trim() !== rel || rel.includes("\\") || rel.includes("\0")) {
      throw new Error(`unsafe engine manifest path: ${JSON.stringify(value)}`);
    }
    if (nodePath.posix.isAbsolute(rel) || nodePath.win32.isAbsolute(rel)) {
      throw new Error(`unsafe engine manifest path: ${rel}`);
    }
    const parts = rel.split("/");
    if (parts.some((part) => !part || part === "." || part === "..")) {
      throw new Error(`unsafe engine manifest path: ${rel}`);
    }
    if (nodePath.posix.normalize(rel) !== rel) {
      throw new Error(`ambiguous engine manifest path: ${rel}`);
    }
    // COORD-624: an upgrade may only touch the WORKSPACE GOVERNANCE SURFACE.
    // Concord lives as a SIBLING of the product repositories it governs, and
    // those repositories are read-only for every install/upgrade/recovery path.
    // This is a STRUCTURAL confinement rather than a runtime barrier: a manifest
    // that named `backend/...` could not reach a product repo even if something
    // upstream mis-declared it, because every managed path is rejected here
    // before it is ever resolved to an absolute location.
    if (!MANAGED_PREFIXES.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`))) {
      throw new Error(
        `engine manifest path outside the workspace governance surface: ${rel}\n` +
        `  Upgrades may only manage ${MANAGED_PREFIXES.map((prefix) => `${prefix}/`).join(" and ")}. Product repositories are\n` +
        "  read-only for every Concord install, upgrade and recovery path (COORD-624)."
      );
    }
    return rel;
  }

  function surfacePaths(manifest, options = {}) {
    return engineTree.surfacePaths(manifest, MANIFEST_REL, validateManagedRelPath, isProjectOwnedPath, options);
  }

  function inspectManagedPath(root, rel, role, options = {}) {
    const rootAbs = nodePath.resolve(root);
    const rootStat = fs.lstatSync(rootAbs);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error(`${role} root must be a real directory: ${rootAbs}`);
    }
    const parts = validateManagedRelPath(rel).split("/");
    let current = rootAbs;
    for (let index = 0; index < parts.length; index += 1) {
      current = nodePath.join(current, parts[index]);
      const stat = fs.lstatSync(current, { throwIfNoEntry: false });
      if (!stat) {
        // Every existing prefix was checked as a real directory above; the rest is created on write.
        if (options.allowMissing) return nodePath.join(current, ...parts.slice(index + 1));
        throw new Error(`${role} engine path is missing: ${rel}`);
      }
      if (stat.isSymbolicLink()) {
        throw new Error(`${role} engine path contains a symbolic link: ${rel}`);
      }
      const final = index === parts.length - 1;
      const expectedType = final ? (options.finalType || "file") : "directory";
      if (expectedType === "directory" ? !stat.isDirectory() : !stat.isFile()) {
        throw new Error(`${role} engine path has unsupported file type: ${rel}`);
      }
    }
    return current;
  }

  // Upgrade lock and recovery paths live beneath coord/. Validate that root
  // through the same no-symlink managed-path walk used by normal target reads.
  // A missing coord/ is valid for legacy scaffolds until a caller needs it.
  function validateTargetCoordRoot(targetRoot) {
    return inspectManagedPath(targetRoot, "coord", "target", {
      allowMissing: true,
      finalType: "directory",
    });
  }

  function expectedSourceChecksum(manifest, rel, srcBuf, legacyPin) {
    const actual = { sha256: crypto.createHash("sha256").update(srcBuf).digest("hex"), bytes: srcBuf.length };
    if (rel === MANIFEST_REL || legacyPin) return actual;
    const declared = declaredExactChecksum(manifest, rel, "source");
    if (actual.sha256 !== declared.sha256 || actual.bytes !== declared.bytes) {
      throw new Error(`source checksum mismatch for ${rel}`);
    }
    return actual;
  }

  function declaredExactChecksum(manifest, rel, role) {
    const item = manifest.items.find((candidate) => candidate && candidate.path === rel);
    const checksum = item && item.checksum;
    if (
      !checksum || checksum.algo !== "sha256" ||
      !/^[0-9a-f]{64}$/i.test(String(checksum.hex || "")) ||
      !Number.isInteger(checksum.bytes) || checksum.bytes < 0
    ) {
      throw new Error(`${role} exact manifest item lacks a valid sha256 checksum: ${rel}`);
    }
    return { sha256: String(checksum.hex).toLowerCase(), bytes: checksum.bytes };
  }

  function captureUpstreamPinIdentity(targetRoot) {
    const absolute = nodePath.join(targetRoot, ENGINE_PIN_REL);
    if (!fs.existsSync(absolute)) return { exists: false, sha256: null, bytes: 0 };
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`upstream engine pin has unsupported file type: ${ENGINE_PIN_REL}`);
    }
    return sha256State(fs.readFileSync(absolute));
  }

  // Diff source vs target for each surface path: add (absent in target),
  // update (present + bytes differ), unchanged (present + identical bytes),
  // missing-in-source (tracked by manifest but the source tree lacks the file —
  // a malformed source; reported and skipped, never applied).
  function plan(sourceRoot, targetRoot) {
    validateTargetCoordRoot(targetRoot);
    const manifest = readManifest(sourceRoot);
    const actions = [];
    const { wholeEngineTree, pinVersion, paths: sourcePaths, declaredPaths: sourceDeclaredPaths } =
      engineTree.sourceSurface(sourceRoot, manifest, MANIFEST_REL, validateManagedRelPath, isProjectOwnedPath);
    for (const rel of sourcePaths) {
      if (rel === "coord/engine") {
        actions.push(engineTree.plan(sourceRoot, targetRoot));
        continue;
      }
      let srcAbs;
      try {
        srcAbs = inspectManagedPath(sourceRoot, rel, "source");
      } catch (error) {
        if (/ is missing:/.test(error.message)) {
          const tgtAbs = nodePath.join(nodePath.resolve(targetRoot), ...rel.split("/"));
          actions.push({ rel, action: "missing-in-source", srcAbs: nodePath.join(sourceRoot, rel), tgtAbs });
          continue;
        }
        throw error;
      }
      const tgtAbs = inspectManagedPath(targetRoot, rel, "target", { allowMissing: true });
      if (!fs.existsSync(srcAbs)) {
        actions.push({ rel, action: "missing-in-source", srcAbs, tgtAbs });
        continue;
      }
      const srcBuf = fs.readFileSync(srcAbs);
      const legacyPin = pinVersion === 1 && rel === INTEGRITY_PIN_REL;
      const sourceMode = legacyPin ? 0o600 : fs.lstatSync(srcAbs).mode & 0o777;
      const expected = {
        ...expectedSourceChecksum(manifest, rel, srcBuf, legacyPin),
        ...(supportsPosixModes ? { mode: sourceMode } : {}),
      };
      if (!fs.existsSync(tgtAbs)) {
        actions.push({ rel, action: "add", srcAbs, tgtAbs, srcBuf, expected, before: { exists: false, sha256: null, bytes: 0 } });
        continue;
      }
      const tgtBuf = fs.readFileSync(tgtAbs);
      const before = sha256State(tgtBuf, fs.lstatSync(tgtAbs).mode);
      if (Buffer.compare(srcBuf, tgtBuf) === 0) {
        const action = supportsPosixModes && before.mode !== expected.mode ? "chmod" : "unchanged";
        // COORD-938: a group-write-only mode difference under a group-writable umask is explained, not an engine change.
        const umaskExplained = action === "chmod" && modeFile.modeDifferenceIsUmask(before.mode, expected.mode, process.umask());
        actions.push({ rel, action, srcAbs, tgtAbs, srcBuf, expected, before, ...(umaskExplained ? { umask_note: modeFile.umaskNote(process.umask()) } : {}) });
      } else {
        actions.push({ rel, action: "update", srcAbs, tgtAbs, srcBuf, expected, before });
      }
    }

    const targetManifestPath = nodePath.join(targetRoot, MANIFEST_REL);
    const targetSurface = new Set();
    if (fs.existsSync(targetManifestPath)) {
      const targetManifest = readManifest(targetRoot);
      const sourcePathSet = new Set(sourcePaths);
      const sourcePathByCaseFold = new Map([...sourceDeclaredPaths].map((rel) => [rel.toLowerCase(), rel]));
      for (const rel of engineTree.surfacePaths(targetManifest, MANIFEST_REL, validateManagedRelPath, isProjectOwnedPath)) {
        targetSurface.add(rel);
        if (wholeEngineTree && rel.startsWith("coord/engine/")) continue;
        if (rel === MANIFEST_REL || sourcePathSet.has(rel) || sourceDeclaredPaths.has(rel)) continue;
        const caseFoldMatch = sourcePathByCaseFold.get(rel.toLowerCase());
        if (caseFoldMatch) {
          throw new Error(`case-ambiguous engine manifest transition: ${rel} -> ${caseFoldMatch}`);
        }
        const tgtAbs = inspectManagedPath(targetRoot, rel, "retired target", { allowMissing: true });
        if (!fs.existsSync(tgtAbs)) continue;
        const tgtBuf = fs.readFileSync(tgtAbs);
        const before = sha256State(tgtBuf, fs.lstatSync(tgtAbs).mode);
        const declared = declaredExactChecksum(targetManifest, rel, "target");
        const matchesOldManifest = before.sha256 === declared.sha256 && before.bytes === declared.bytes;
        actions.push({
          rel,
          action: matchesOldManifest ? "remove" : "retire-conflict",
          srcAbs: null,
          tgtAbs,
          srcBuf: null,
          expected: null,
          before,
          retiredExpected: declared,
        });
      }
    }
    actions.push(...engineTree.planLegacyMirrors(targetRoot, actions, sourceDeclaredPaths, targetSurface));
    return { manifest, actions, pinVersion };
  }

  // A surface can match its manifest and still be dead: v0.1.16 kept an unmanaged
  // ../paths.js without resolveEngineModule, so every shim and coord-cli.js threw.
  // Load the resolver, the CLI entry and the shim registry in a FRESH process (this
  // one caches the pre-upgrade modules). Shims are not required here: some engine
  // modules act on load. Fixture surfaces without the CLI entry skip the probe.
  function smokeLoadTarget(actions, targetRoot) {
    if (!actions.some((action) => action.rel === "coord/scripts/coord-cli.js")) return [];
    const probe = "const d=process.argv[1],j=(r)=>require('node:path').join(d,r),p=require(j('paths.js'));" +
      "if(typeof p.resolveEngineModule!=='function')throw new Error('coord/paths.js lacks resolveEngineModule');" +
      "require(j('scripts/coord-cli.js'));const e=p.verifyShimRegistry(d);if(e.length)throw new Error(e.join('; '))";
    const env = { ...process.env, COORD_PROJECT_CONFIG: "" }; // empty = the target's own project.config.js
    const result = spawnSync(process.execPath, ["-e", probe, nodePath.join(targetRoot, "coord")], { cwd: targetRoot, env, encoding: "utf8", timeout: 60000 });
    if (result.status === 0) return [];
    const detail = (String(result.stderr || "").match(/^\w*Error: .*$/m) || [result.error?.message || `exit ${result.status}`])[0];
    return [{ path: "coord/scripts/coord-cli.js", error: `workspace does not load after apply: ${detail}` }];
  }

  function revalidateTargetPrestate(actions, targetRoot, upstreamPinIdentity) {
    const problems = [];
    for (const action of actions) {
      if (!action.before || action.action === "missing-in-source") continue;
      try {
        const current = engineTree.captureTargetActionState(targetRoot, action.rel);
        if (!(action.tree ? engineTree.sameState(action.before, current) : sameFileState(action.before, current))) {
          problems.push({ path: action.rel, expected: action.before, actual: current });
        }
      } catch (error) {
        problems.push({ path: action.rel, error: error.message });
      }
    }
    try {
      const currentPin = captureUpstreamPinIdentity(targetRoot);
      if (!sameFileState(upstreamPinIdentity, currentPin)) {
        problems.push({ path: ENGINE_PIN_REL, expected: upstreamPinIdentity, actual: currentPin });
      }
    } catch (error) {
      problems.push({ path: ENGINE_PIN_REL, error: error.message });
    }
    return { ok: problems.length === 0, problems };
  }

  function receiptPath(targetRoot, receiptId) {
    return nodePath.join(targetRoot, RECEIPTS_REL, `${receiptId}.json`);
  }

  function writeUpgradeReceipt(targetRoot, receipt, receiptId = receipt.plan_digest) {
    writeJsonAtomicSync(receiptPath(targetRoot, receiptId), receipt, { mode: 0o600, targetRoot });
  }

  // Apply add/update actions, capturing an exact pre-write backup of every file
  // touched so rollback is byte-exact. Backup entry: { rel, tgtAbs, existed,
  // priorBuf }. priorBuf is the exact prior bytes (existed) or null (did not
  // exist → rollback deletes the written file).
  function applyActions(actions, transactionDir, targetRoot) {
    if (targetRoot == null) {
      if (!actions.length) return [];
      // Older callers pass the action list returned by plan() without its root.
      targetRoot = actions[0].tgtAbs;
      for (const part of validateManagedRelPath(actions[0].rel).split("/")) targetRoot = nodePath.dirname(targetRoot);
    }
    validateTargetCoordRoot(targetRoot);
    const backups = [];
    for (const a of actions) {
      if (!["add", "update", "chmod", "remove"].includes(a.action)) continue;
      validateTargetCoordRoot(targetRoot);
      const existed = fs.existsSync(a.tgtAbs);
      const stat = existed ? fs.lstatSync(a.tgtAbs) : null;
      if (a.tree) {
        if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) throw new Error("target coord/engine changed to unsupported type before apply");
        backups.push({ rel: a.rel, tgtAbs: a.tgtAbs, existed, directory: true, mode: stat ? stat.mode & 0o777 : null });
        engineTree.apply(a, transactionDir, targetRoot);
        continue;
      }
      if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
        throw new Error(`target engine path changed to unsupported file type before apply: ${a.rel}`);
      }
      const priorBuf = existed ? fs.readFileSync(a.tgtAbs) : null;
      const mode = stat ? stat.mode & 0o777 : null;
      backups.push({ rel: a.rel, tgtAbs: a.tgtAbs, existed, priorBuf, mode });
      if (a.action === "remove") {
        validateTargetCoordRoot(targetRoot);
        fs.rmSync(a.tgtAbs, { force: true });
        modeFile.fsyncBestEffort(fs, nodePath.dirname(a.tgtAbs));
        checkpoint(`after-remove:${a.rel}`);
      } else if (a.action === "chmod") {
        validateTargetCoordRoot(targetRoot);
        fs.chmodSync(a.tgtAbs, a.expected.mode);
        modeFile.fsyncBestEffort(fs, a.tgtAbs);
        checkpoint(`after-chmod:${a.rel}`);
      } else {
        const nextMode = supportsPosixModes
          ? a.expected.mode
          : mode == null ? 0o666 : mode;
        writeFileAtomicSync(a.tgtAbs, a.srcBuf, { mode: nextMode, dirMode: 0o755, targetRoot });
        checkpoint(`after-write:${a.rel}`);
      }
    }
    return backups;
  }

  // Exact byte-restore: rewrite each backed-up file to its prior bytes, and
  // delete files that did not exist before the apply.
  function rollback(backups) {
    const failures = [];
    for (const b of [...backups].reverse()) {
      try {
        if (b.existed) {
          writeFileAtomicSync(b.tgtAbs, b.priorBuf, { mode: b.mode == null ? 0o644 : b.mode });
        } else if (fs.existsSync(b.tgtAbs)) {
          fs.rmSync(b.tgtAbs, { force: true });
          modeFile.fsyncBestEffort(fs, nodePath.dirname(b.tgtAbs));
        }
      } catch (error) {
        failures.push({ path: b.rel || b.tgtAbs, error: error.message });
      }
    }
    return { ok: failures.length === 0, failures, restored: backups.length - failures.length };
  }

  function transactionRoot(targetRoot) {
    return nodePath.join(targetRoot, TRANSACTIONS_REL);
  }

  function transactionJournalPath(transactionDir) {
    return nodePath.join(transactionDir, "transaction.json");
  }

  function targetRelativePath(targetRoot, absolute) {
    const rel = nodePath.relative(nodePath.resolve(targetRoot), nodePath.resolve(absolute));
    if (!rel || rel === ".." || rel.startsWith(`..${nodePath.sep}`) || nodePath.isAbsolute(rel)) {
      throw new Error(`transaction target escapes workspace: ${absolute}`);
    }
    return rel.split(nodePath.sep).join("/");
  }

  function captureTransactionEntry(targetRoot, transactionDir, absolute, index) {
    validateTargetCoordRoot(targetRoot);
    const rel = targetRelativePath(targetRoot, absolute);
    if (!fs.existsSync(absolute)) return { rel, existed: false, mode: null, backup: null };
    return { rel, existed: true, ...engineTree.captureBackup(transactionDir, absolute, index, rel, targetRoot) };
  }

  function writeTransactionJournal(transaction) {
    validateTargetCoordRoot(transaction.targetRoot);
    writeJsonAtomicSync(transactionJournalPath(transaction.dir), transaction.journal, { mode: 0o600, targetRoot: transaction.targetRoot });
  }

  function updateTransactionStatus(transaction, status, patch = {}) {
    transaction.journal = { ...transaction.journal, ...patch, status, updated_at: new Date().toISOString() };
    writeTransactionJournal(transaction);
  }

  function beginUpgradeTransaction(targetRoot, actions, operationDigest) {
    validateTargetCoordRoot(targetRoot);
    const id = `${Date.now()}-${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
    const dir = nodePath.join(transactionRoot(targetRoot), id);
    validateTargetCoordRoot(targetRoot);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const successReceipt = receiptPath(targetRoot, operationDigest);
    const managed = [
      ...actions.filter((action) => ["add", "update", "chmod", "remove"].includes(action.action)).map((action) => action.tgtAbs),
      nodePath.join(targetRoot, INTEGRITY_PIN_REL),
      nodePath.join(targetRoot, ENGINE_PIN_REL),
      successReceipt,
    ];
    const unique = [...new Set(managed.map((value) => nodePath.resolve(value)))];
    try {
      const entries = unique.map((absolute, index) => captureTransactionEntry(targetRoot, dir, absolute, index));
      const transaction = {
        dir,
        targetRoot,
        journal: {
          schema: 1,
          transaction_id: id,
          operation_digest: operationDigest,
          status: "prepared",
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          entries, created_directories: createdDirectoriesForActions(targetRoot, actions, resolveTransactionTarget),
        },
      };
      writeTransactionJournal(transaction);
      checkpoint("after-transaction-prepared");
      return transaction;
    } catch (error) {
      validateTargetCoordRoot(targetRoot);
      fs.rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  function loadTransaction(targetRoot, transactionDir) {
    const journal = JSON.parse(fs.readFileSync(transactionJournalPath(transactionDir), "utf8"));
    if (
      !journal || journal.schema !== 1 ||
      typeof journal.transaction_id !== "string" || !/^\d{10,}-\d+-[0-9a-f]{16}$/.test(journal.transaction_id) ||
      typeof journal.operation_digest !== "string" || !/^[0-9a-f]{64}$/.test(journal.operation_digest) ||
      !Array.isArray(journal.entries) || !validCreatedDirectories(journal.created_directories)
    ) {
      throw new Error(`invalid upgrade transaction journal: ${transactionDir}`);
    }
    return { dir: transactionDir, journal, targetRoot };
  }

  function resolveTransactionTarget(targetRoot, rel) {
    if (
      typeof rel !== "string" || !rel || rel.includes("\\") || nodePath.posix.isAbsolute(rel) ||
      rel.split("/").some((part) => !part || part === "." || part === "..")
    ) {
      throw new Error(`invalid transaction target path: ${String(rel)}`);
    }
    const absolute = nodePath.resolve(targetRoot, ...rel.split("/"));
    targetRelativePath(targetRoot, absolute);
    return absolute;
  }

  function rollbackTransaction(targetRoot, transaction, originalError) {
    validateTargetCoordRoot(targetRoot);
    const invalidBackups = engineTree.preflightFileBackups(transaction);
    const failures = invalidBackups.map(({ rel, error }) => ({ path: rel, error: redactSensitive(error, [targetRoot, transaction.dir]) }));
    let restored = 0;
    try {
      validateTargetCoordRoot(targetRoot);
      updateTransactionStatus(transaction, "rolling-back", {
        original_error: String(originalError && originalError.message || originalError),
      });
    } catch (error) {
      failures.push({ path: "transaction.json", error: redactSensitive(error.message, [targetRoot, transaction.dir]) });
    }
    for (const entry of invalidBackups.length ? [] : [...transaction.journal.entries].reverse()) {
      try {
        validateTargetCoordRoot(targetRoot);
        const absolute = resolveTransactionTarget(targetRoot, entry.rel);
        if (entry.existed) {
          engineTree.restoreBackup(entry, absolute, transaction.dir, targetRoot);
        } else if (fs.existsSync(absolute)) {
          // An addition has no backup kind in schema 1. Only the managed engine
          // tree can be a directory that was absent before this transaction.
          validateTargetCoordRoot(targetRoot);
          fs.rmSync(absolute, { recursive: entry.rel === "coord/engine", force: true });
          modeFile.fsyncBestEffort(fs, nodePath.dirname(absolute));
        }
        restored += 1;
      } catch (error) {
        failures.push({ path: entry.rel, error: redactSensitive(error.message, [targetRoot, transaction.dir]) });
      }
    }
    const cleanupFailures = invalidBackups.length ? [] : removeEmptyDirectories(targetRoot, transaction.journal.created_directories || [],
      (root, rel) => inspectManagedPath(root, rel, "target", { allowMissing: true, finalType: "directory" }));
    for (const { path: rel, error } of cleanupFailures) {
      failures.push({ path: rel, error: redactSensitive(error.message, [targetRoot, transaction.dir]) });
    }
    let outcome = failures.length === 0 ? "rolled-back" : "incomplete-recovery";
    const receipt = {
      schema: 1,
      outcome,
      transaction_id: transaction.journal.transaction_id,
      plan_digest: transaction.journal.operation_digest,
      original_error: String(originalError && originalError.message || originalError),
      rollback_failures: failures,
      completed_at: new Date().toISOString(),
    };
    try {
      writeUpgradeReceipt(targetRoot, receipt, `${outcome}-${transaction.journal.transaction_id}`);
    } catch (error) {
      failures.push({ path: RECEIPTS_REL, error: redactSensitive(error.message, [targetRoot, transaction.dir]) });
      outcome = "incomplete-recovery";
    }
    try {
      updateTransactionStatus(transaction, outcome, { rollback_failures: failures });
    } catch (error) {
      failures.push({ path: "transaction.json", error: redactSensitive(error.message, [targetRoot, transaction.dir]) });
      outcome = "incomplete-recovery";
    }
    if (failures.length === 0) {
      validateTargetCoordRoot(targetRoot);
      fs.rmSync(transaction.dir, { recursive: true, force: true });
    }
    return { ok: failures.length === 0, failures, restored, outcome };
  }

  function pendingTransactionDirs(targetRoot) {
    const root = transactionRoot(targetRoot);
    if (!fs.existsSync(root)) return [];
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => nodePath.join(root, entry.name));
  }

  function recoverPendingTransactions(targetRoot, options = {}) {
    validateTargetCoordRoot(targetRoot);
    const dirs = pendingTransactionDirs(targetRoot);
    if (dirs.length === 0) return { recovered: 0, pending: [] };
    if (options.readOnly) {
      return { recovered: 0, pending: dirs.map((dir) => nodePath.basename(dir)) };
    }
    let recovered = 0;
    for (const dir of dirs) {
      const journalFile = transactionJournalPath(dir);
      if (!fs.existsSync(journalFile)) {
        validateTargetCoordRoot(targetRoot);
        fs.rmSync(dir, { recursive: true, force: true });
        continue;
      }
      const transaction = loadTransaction(targetRoot, dir);
      if (transaction.journal.status === "committed" || transaction.journal.status === "rolled-back") {
        validateTargetCoordRoot(targetRoot);
        fs.rmSync(dir, { recursive: true, force: true });
        continue;
      }
      const result = rollbackTransaction(targetRoot, transaction, new Error("interrupted upgrade recovered on next run"));
      if (!result.ok) {
        throw new Error(`manual recovery required for ${transaction.journal.transaction_id}: ${JSON.stringify(result.failures)}`);
      }
      recovered += 1;
    }
    return { recovered, pending: [] };
  }

  function printUsage() {
    log("Usage: coord upgrade [--dir <target>] [--channel <c>] [--json]");
    log("       coord upgrade --apply-plan <digest> [--dir <target>] [--json]");
    log("       coord upgrade --from <dir|bundle> [--dir <target>] [--channel <c>] [--dry-run] [--json]");
    log("       coord upgrade --check [--dir <target>] [--json]");
    log("");
    log("Without --from, resolve the pinned channel's latest immutable commit and");
    log("print a managed-write-free plan. Apply it only with --apply-plan <digest>.");
    log("The digest binds both target surface hashes and the upstream-pin bytes;");
    // guard:upgrade-apply-safety
    log("any intervening edit is refused and requires a newly reviewed plan.");
    log("Apply a new engine version into a repo's coord surface, re-pin, then");
    log("verify. Idempotent; fail-closed: a verify failure rolls the applied files");
    log("back to their exact pre-upgrade bytes and exits non-zero. On success it");
    log("also records the upstream pin (coord/.coord-engine.json: version/channel).");
    log("One exclusive target lock is held through planning, verification, pins,");
    log("and receipt publication. Dead same-host locks are recovered with a receipt;");
    log("live or foreign-host lock ownership is refused fail-closed.");
    log("EXCLUSIVE CONTROL REQUIRED: upgrade and recovery of an interrupted upgrade");
    log("are supported only while the operator guarantees that nothing else writes the");
    log("installation root, the managed paths, the transaction and lock files under");
    log("coord/.runtime, or the parent directory entries of any of them, from start to");
    log("exit. Concurrent writers are unsupported. Static symlink refusals reject links");
    log("that exist when checked; a symlink or rename race on those paths is NOT");
    log("prevented, and the upgrade lock only excludes other upgrade commands.");
    log("Before it takes the lock or recovers, coord upgrade refuses while another Coord");
    log("session is live now (a session record or identity instance with a heartbeat in the");
    log("last 15 minutes, or a running registered gate process). An agent that edits for more");
    log("than 15 minutes without a gov command does not count as live, and recovering an");
    log("interrupted upgrade within 15 minutes of its crash may be refused until the window");
    log("passes (check with coord upgrade --dry-run). That check cannot see writers outside Coord and cannot stop one");
    log("that starts after it, so it does not fix the race above (COORD-516-F2). The first");
    log("upgrade onto a version with this check runs the engine already installed, which");
    log("does not have it, so that upgrade is unprotected.");
    log("The engine tree is replaced wholesale and verified against its tree pin.");
    log("On POSIX, executable modes are copied and verified. Windows skips POSIX");
    log("execute-bit enforcement and preserves existing modes on updated files.");
    log("Files retired from the new exact-match manifest are removed only when");
    log("their bytes still match the old manifest; locally changed paths are refused.");
    log("");
    log("Options:");
    log("  --from <dir|bundle>   Source engine to upgrade FROM: a directory tree");
    log("                        containing the new coord/engine tree +");
    log("                        coord/TEMPLATE_SYNC_MANIFEST.json. (required unless --check)");
    log("  --dir <target>        Target repo root. Defaults to the current directory.");
    log("  --apply-plan <digest> Re-resolve and apply only the exact reviewed automatic plan.");
    log("  --channel <c>         Distribution channel to pin: community | enterprise.");
    log("                        Switching to enterprise requires --entitlement (licensed).");
    log("  --entitlement <tok>   Entitlement token for the enterprise channel (or set");
    log("                        CONCORD_ENTITLEMENT). Gates access to the private source.");
    log("  --ref <ref> / --sha <sha>  Upstream ref/sha to record in the pin.");
    log("  --check               Read-only: report engine drift (hand-edited vendored");
    log("                        surface) vs the upstream pin; exit 1 on drift. No --from.");
    log("  --dry-run             Print the plan; do not change engine or pin files.");
    log("  --json                Machine-readable JSON result.");
    log("  -h, --help            Show this help text.");
  }

  function emit(opts, human, jsonObj) {
    if (opts.json) {
      log(JSON.stringify(jsonObj, null, 2));
    } else {
      for (const line of human) log(line);
    }
  }

  // Read-only drift report. Verifies the in-tree engine surface against its
  // engine-pin fingerprint and surfaces the upstream pin. Exit 0 = pristine,
  // exit 1 = ENGINE drift (vendored files edited — re-run `gov upgrade` or revert).
  function runCheck(opts, targetRoot) {
    try {
      validateTargetCoordRoot(targetRoot);
    } catch (error) {
      const safeMessage = redactSensitive(error.message, [process.env.CONCORD_ENTITLEMENT]);
      if (opts.json) log(JSON.stringify({ verdict: "refused", error: safeMessage }, null, 2));
      else log(`coord upgrade --check: ${safeMessage}`);
      return { code: 1, error: safeMessage };
    }
    const recovery = recoverPendingTransactions(targetRoot, { readOnly: true });
    if (recovery.pending.length > 0) {
      const error = `incomplete upgrade transaction(s) require recovery: ${recovery.pending.join(", ")}`;
      if (opts.json) log(JSON.stringify({ verdict: "incomplete-recovery", error, transactions: recovery.pending }, null, 2));
      else log(`coord upgrade --check: ${error}. Run coord upgrade again to recover before checking drift.`);
      return { code: 1, error, pendingTransactions: recovery.pending };
    }
    const lockDir = upgradeLockPath(targetRoot);
    if (fs.existsSync(lockDir)) {
      validateTargetCoordRoot(targetRoot);
      const classification = classifyExistingLock(lockDir);
      const verdict = classification.stale ? "stale-upgrade-lock" : "upgrade-in-progress";
      const error = classification.stale
        ? `stale upgrade lock requires audited recovery (${classification.reason})`
        : `upgrade currently owns the target lock (${classification.reason})`;
      if (opts.json) log(JSON.stringify({ verdict, error, holder: classification.owner }, null, 2));
      else log(`coord upgrade --check: ${error}.`);
      return { code: 1, error, lockOwner: classification.owner, staleLock: classification.stale };
    }
    let pin = null;
    try {
      pin = readEnginePin(targetRoot);
    } catch (error) {
      if (opts.json) log(JSON.stringify({ verdict: "fail", error: error.message }, null, 2));
      else log(`coord upgrade --check: ${error.message}`);
      return { code: 1, error: error.message };
    }

    const enginePin = createEnginePin({
      coordDir: nodePath.join(targetRoot, "coord"),
      platform,
      fail: (m) => { throw new Error(m); },
    });
    let report;
    try {
      report = enginePin.verify();
      const manifestReport = typeof enginePin.verifyManifest === "function"
        ? enginePin.verifyManifest()
        : { ok: true, failures: [] };
      if (!manifestReport.ok) {
        report = {
          ...report,
          ok: false,
          problems: [...report.problems, { code: "template_manifest_drift", detail: "template manifest checksums do not match managed files", files: manifestReport.failures }],
        };
      }
    } catch (error) {
      if (opts.json) log(JSON.stringify({ verdict: "fail", error: error.message }, null, 2));
      else log(`coord upgrade --check: engine verify errored: ${error.message}`);
      return { code: 1, error: error.message };
    }

    const version = pin ? pin.engine_version : (report.live_version || "unknown");
    const channel = pin && pin.source ? pin.source.channel : "community";
    const engineDrift = !report.ok ? report.problems.length : 0;
    const unpinned = !report.ok && report.problems.length > 0 && report.problems.every((problem) => (problem && problem.code) === "no_pin");
    const human = [
      `coord upgrade --check — ${targetRoot}`,
      `  engine version : ${version}`,
      `  channel        : ${channel}`,
      pin ? "" : "  (no .coord-engine.json — pre-COORD-451 scaffold; run `gov upgrade` to pin)",
      unpinned
        ? "  engine pin     : absent — legacy installation, not engine-file drift"
        : report.ok
        ? "  engine drift   : none — vendored surface matches its pin"
        : `  engine drift   : ${engineDrift} file(s) hand-edited vs the pinned surface`,
      "  project drift  : not checked — your board/config/product files remain outside engine drift",
      "  runtime state  : active upgrade locks and recovery journals are checked separately",
    ].filter((l) => l !== "");
    if (!report.ok) {
      for (const p of report.problems) human.push(`      - ${typeof p === "string" ? p : JSON.stringify(p)}`);
    }
    emit(opts, human, {
      verdict: report.ok ? "clean" : unpinned ? "unpinned" : "engine-drift",
      engine_version: version,
      channel,
      pinned: Boolean(pin),
      engine_drift: unpinned ? 0 : engineDrift,
      problems: report.ok ? [] : report.problems,
    });
    return { code: report.ok ? 0 : 1, engineDrift: unpinned ? 0 : engineDrift, unpinned };
  }

  function run(args = []) {
    const opts = parseArgs(args);
    const usage = cliUsageResult(opts, "coord upgrade", printUsage, log, false);
    if (usage) return usage;
    if (opts.channel && !CHANNELS.has(opts.channel)) {
      log(`coord upgrade: unknown --channel "${opts.channel}" (expected: community | enterprise).`);
      return { code: 1 };
    }

    // --check: read-only status. Does NOT need --from. Runs engine-pin verify to
    // detect ENGINE drift (a manifest-tracked vendored file was hand-edited) and
    // reports the upstream pin (version/channel). Project drift — changes to the
    // repo's OWN files (board, project.config, product) is expected and
    // intentionally not flagged here. Upgrade locks and recovery journals under
    // .runtime are checked separately before the engine surface is inspected.
    const targetRoot = nodePath.resolve(cwd(), opts.dir || ".");
    if (opts.check) return runCheck(opts, targetRoot);
    let result;
    try {
      validateTargetCoordRoot(targetRoot);
      const blockedByLiveSession = reportLiveSessions(opts, targetRoot);
      if (blockedByLiveSession) return blockedByLiveSession;
      const upgradeLock = acquireUpgradeLock(targetRoot);
      try {
        result = runLocked(opts, targetRoot);
      } finally {
        const released = releaseUpgradeLock(upgradeLock);
        if (!released.released) log(`coord upgrade: WARNING — ${released.error}`);
      }
    } catch (error) {
      const safeMessage = redactSensitive(error.message, [opts.entitlement, process.env.CONCORD_ENTITLEMENT]);
      if (opts.json) log(JSON.stringify({ verdict: "refused", error: safeMessage }, null, 2));
      else log(`coord upgrade: ${safeMessage}`);
      result = { code: 1, error: safeMessage };
    }
    return result;
  }

  // COORD-1100: before the upgrade lock or any recovery, only a session that is live now blocks.
  function reportLiveSessions(opts, targetRoot) {
    const { live, unverified } = liveSessions.check(targetRoot);
    for (const line of liveSessions.unverifiedLines(unverified)) warn(line);
    if (live.length === 0) return null;
    const error = liveSessions.refusalMessage(live);
    if (opts.json) log(JSON.stringify({ verdict: "live-session", error, live_total: live.length, live_sessions: live.slice(0, 10) }, null, 2));
    else log(`coord upgrade: ${error}`);
    return { code: 1, error, liveSessions: live };
  }

  function runLocked(opts, targetRoot) {

    validateTargetCoordRoot(targetRoot);

    // Enterprise is a licensed channel: switching to (or upgrading on) it requires
    // an entitlement token — fail-closed so a Community repo can't silently pull
    // the private enterprise surface. The token gates ACCESS to the private source
    // (supplied out-of-band as --from); we record only that it was present.
    try {
      const pending = recoverPendingTransactions(targetRoot, { readOnly: true });
      if (opts.dryRun && pending.pending.length > 0) {
        const error = `dry-run refused while interrupted upgrade transaction(s) require recovery: ${pending.pending.join(", ")}`;
        log(`coord upgrade: ${error}. Run the apply command without --dry-run to recover first.`);
        return { code: 1, error, pendingTransactions: pending.pending };
      }
      const recovery = recoverPendingTransactions(targetRoot);
      if (recovery.recovered > 0) {
        log(`coord upgrade: recovered ${recovery.recovered} interrupted transaction(s) before planning.`);
        checkpoint("after-interrupted-recovery");
      }
    } catch (error) {
      log(`coord upgrade: ${error.message}`);
      return { code: 1, error: error.message };
    }
    let priorPin;
    let plannedPinIdentity;
    try {
      priorPin = readEnginePin(targetRoot);
      plannedPinIdentity = captureUpstreamPinIdentity(targetRoot);
    } catch (error) {
      log(`coord upgrade: ${error.message}`);
      return { code: 1, error: error.message };
    }
    const effectiveChannel = opts.channel || priorPin?.source?.channel || "community";
    if (effectiveChannel === "enterprise") {
      const token = opts.entitlement || process.env.CONCORD_ENTITLEMENT || "";
      if (!token.trim()) {
        log("coord upgrade: --channel enterprise requires an entitlement token.");
        log("Provide --entitlement <token> or set CONCORD_ENTITLEMENT. Enterprise is a licensed channel.");
        return { code: 1, error: "entitlement required" };
      }
    }

    let resolved = null;
    let sourceRoot;
    if (opts.from) {
      sourceRoot = nodePath.resolve(cwd(), opts.from);
    } else {
      try {
        resolved = releaseSource.resolveLatest({
          repo: priorPin?.source?.repo || DEFAULT_REPO,
          channel: effectiveChannel,
          entitlement: opts.entitlement || process.env.CONCORD_ENTITLEMENT || "",
        });
        sourceRoot = resolved.sourceRoot;
        opts.ref = resolved.ref;
        opts.sha = resolved.sha;
      } catch (error) {
        log(`coord upgrade: unable to resolve latest ${effectiveChannel} release: ${error.message}`);
        return { code: 1, error: error.message };
      }
    }

    let outcome;
    try {
      outcome = runWithSource(opts, targetRoot, effectiveChannel, sourceRoot, resolved, plannedPinIdentity);
    } finally {
      try { resolved?.cleanup?.(); }
      catch (error) {
        const warning = redactSensitive(error.message, [opts.entitlement, process.env.CONCORD_ENTITLEMENT]);
        if (outcome) outcome.sourceCleanupWarning = warning;
        (deps.warn || console.warn)(`coord upgrade: release staging cleanup requires attention: ${warning}`);
      }
    }
    return outcome;
  }

  function runWithSource(opts, targetRoot, effectiveChannel, sourceRoot, resolved, plannedPinIdentity) {
    let planned;
    let resolvedVersion = null;
    try {
      planned = plan(sourceRoot, targetRoot);
      resolvedVersion = resolved ? sourceEngineVersion(sourceRoot, planned.manifest) : null;
    } catch (error) {
      const msg = `coord upgrade: ${error.message}`;
      if (opts.json) {
        log(JSON.stringify({ verdict: "fail", error: error.message }, null, 2));
      } else {
        log(msg);
      }
      return { code: 1, error: error.message };
    }

    const sourceIdentity = resolved ? { channel: effectiveChannel, ref: resolved.ref, sha: resolved.sha, archive_sha256: resolved.archiveSha256 } : null;
    const targetIdentity = { upstream_pin: plannedPinIdentity };
    const planDigest = resolved ? digestPlan(planned.actions, sourceIdentity, targetIdentity) : null;
    const { actions } = planned;
    const adds = actions.filter((a) => a.action === "add");
    const updates = actions.filter((a) => a.action === "update");
    const modeChanges = actions.filter((a) => a.action === "chmod");
    const removes = actions.filter((a) => a.action === "remove");
    const unchanged = actions.filter((a) => a.action === "unchanged");
    const missingInSource = actions.filter((a) => a.action === "missing-in-source");
    const retireConflicts = actions.filter((a) => a.action === "retire-conflict");
    const changeCount = adds.length + updates.length + modeChanges.length + removes.length;

    const human = [];
    human.push(`coord upgrade — from: ${sourceRoot}`);
    human.push(`               target: ${targetRoot}`);
    if (resolved) human.push(`               source: ${effectiveChannel} ${resolved.sha}`);
    if (opts.dryRun) human.push("(dry run — engine and pin files will not be changed)");
    human.push("");

    if (resolved && opts.applyPlan && opts.applyPlan !== planDigest) {
      human.push(`coord upgrade: REFUSED — plan digest changed (expected ${opts.applyPlan}, current ${planDigest}).`);
      human.push("Re-run `npm run concord -- upgrade`, review the new plan, and apply its digest.");
      emit(opts, human, { verdict: "refused", expected_plan_digest: opts.applyPlan, current_plan_digest: planDigest });
      return { code: 1, error: "plan digest mismatch", planDigest };
    }
    for (const a of actions) {
      if (a.action === "add") human.push(`  add        ${a.rel}`);
      else if (a.action === "update") human.push(a.mirrorOf ? `  update     ${a.rel}  (pristine legacy copy follows ${a.mirrorOf})` : `  update     ${a.rel}`);
      else if (a.action === "chmod") {
        human.push(`  mode       ${a.rel}  (${a.before.mode.toString(8)} -> ${a.expected.mode.toString(8)})`);
        if (a.umask_note) human.push(`             note: ${a.umask_note}`);
      }
      else if (a.action === "remove") human.push(`  remove     ${a.rel}  (retired exact-match engine file)`);
      else if (a.action === "retire-conflict") human.push(a.mirrorOf
        ? `  CONFLICT   ${a.rel}  (locally modified legacy copy of ${a.mirrorOf}; the engine resolver refuses divergent copies)`
        : `  CONFLICT   ${a.rel}  (retired path differs from old manifest checksum)`);
      else if (a.action === "unchanged") human.push(`  unchanged  ${a.rel}`);
      else human.push(`  MISSING    ${a.rel}  (declared by source manifest but absent in source)`);
    }
    human.push("");

    // Malformed source: a manifest-tracked file is missing from the source tree.
    // Refuse to apply a partial surface.
    if (missingInSource.length > 0) {
      human.push(
        `coord upgrade: FAIL — ${missingInSource.length} surface file(s) declared by the ` +
          `source manifest are missing from the source tree; refusing to apply a partial surface.`
      );
      emit(opts, human, {
        verdict: "fail",
        error: "source surface incomplete",
        missing: missingInSource.map((a) => a.rel),
      });
      return { code: 1, error: "source surface incomplete" };
    }

    if (retireConflicts.length > 0) {
      human.push(
        `coord upgrade: REFUSED — ${retireConflicts.length} retired engine file(s) or legacy engine-file copies differ from ` +
          "the old exact-match manifest or the installed engine copy. Move or resolve those local changes before re-planning."
      );
      emit(opts, human, {
        verdict: "refused",
        error: "retired engine file modified",
        conflicts: retireConflicts.map((action) => action.rel),
      });
      return {
        code: 1,
        error: "retired engine file modified",
        conflicts: retireConflicts.map((action) => action.rel),
      };
    }

    if (resolved && !opts.applyPlan) {
      human.push(`Plan digest: ${planDigest}`);
      human.push(`Review this plan, then run: npm run concord -- upgrade --apply-plan ${planDigest}`);
      emit(opts, human, {
        verdict: "plan",
        plan_digest: planDigest,
        source: sourceIdentity,
        would_apply: changeCount,
        added: adds.length,
        updated: updates.length,
        mode_changed: modeChanges.length,
        removed: removes.map((action) => action.rel),
        unchanged: unchanged.length,
      });
      return { code: 0, planned: true, planDigest, wouldApply: changeCount };
    }

    if (!opts.dryRun && (!resolved || opts.applyPlan)) {
      checkpoint("before-preapply-revalidation");
      const preflight = revalidateTargetPrestate(actions, targetRoot, plannedPinIdentity);
      if (!preflight.ok) {
        human.push("coord upgrade: REFUSED — target state changed after planning; review a new plan before applying.");
        emit(opts, human, {
          verdict: "refused",
          error: "target changed after planning",
          problems: preflight.problems,
        });
        return { code: 1, error: "target changed after planning", problems: preflight.problems };
      }
    }

    // Idempotent no-op: the engine surface already matches the source. Even so,
    // reconcile the upstream pin when the requested channel/version differs from
    // what's recorded — so a metadata-only re-pin (e.g. flipping channel with an
    // unchanged surface) still takes effect — but write nothing on a true no-op.
    if (changeCount === 0 && !opts.dryRun) {
      const newVersion = resolvedVersion || sourceEngineVersion(sourceRoot, planned.manifest);
      const prior = readEnginePin(targetRoot);
      const priorChannel = prior && prior.source ? prior.source.channel : null;
      const priorVersion = prior ? prior.engine_version : null;
      const wantChannel = opts.channel || priorChannel;
      const needsPin = !prior || priorVersion !== newVersion || (opts.channel && priorChannel !== opts.channel);
      if (needsPin) {
        const upstream = writeEnginePin(
          targetRoot,
          { engineVersion: newVersion, channel: opts.channel || undefined, ...(opts.ref != null ? { ref: opts.ref } : {}), ...(opts.sha != null ? { sha: opts.sha } : {}) },
          deps.now
        );
        human.push(`Surface already up to date; reconciled pin: version ${upstream.engine_version}, channel ${upstream.source.channel}.`);
        emit(opts, human, { verdict: "repin", applied: 0, unchanged: unchanged.length, engine_version: upstream.engine_version, channel: upstream.source.channel });
        return { code: 0, applied: 0, unchanged: unchanged.length, channel: upstream.source.channel, engineVersion: upstream.engine_version };
      }
      human.push("Already up to date — nothing to apply.");
      emit(opts, human, { verdict: "noop", applied: 0, added: 0, updated: 0, unchanged: unchanged.length, channel: wantChannel });
      return { code: 0, applied: 0, unchanged: unchanged.length };
    }
    if (changeCount === 0) {
      human.push("Already up to date — nothing to apply.");
      emit(opts, human, { verdict: "noop", applied: 0, added: 0, updated: 0, unchanged: unchanged.length });
      return { code: 0, applied: 0, unchanged: unchanged.length };
    }

    // Dry run: report the plan, write nothing.
    if (opts.dryRun) {
      human.push(`Would apply ${changeCount} change(s) (add ${adds.length}, update ${updates.length}, ` +
        `chmod ${modeChanges.length}, remove ${removes.length}), ` +
        `${unchanged.length} unchanged, then re-pin + verify.`);
      emit(opts, human, {
        verdict: "dry-run",
        would_apply: changeCount,
        added: adds.length,
        updated: updates.length,
        mode_changed: modeChanges.length,
        removed: removes.map((action) => action.rel),
        unchanged: unchanged.length,
      });
      return { code: 0, dryRun: true, wouldApply: changeCount };
    }

    const operationDigest = planDigest || digestPlan(
      actions,
      { channel: effectiveChannel, source: "local" },
      targetIdentity
    );
    let transaction;
    let verifyReport;
    let upstream;
    const newVersion = resolvedVersion || sourceEngineVersion(sourceRoot, planned.manifest);
    try {
      transaction = beginUpgradeTransaction(targetRoot, actions, operationDigest);
      updateTransactionStatus(transaction, "applying");
      checkpoint("after-transaction-applying");
      applyActions(actions, transaction.dir, targetRoot);

      updateTransactionStatus(transaction, "verifying");
      checkpoint("after-transaction-verifying");
      const independentReport = engineTree.verifyTargetAgainstPlan(actions, targetRoot);
      if (!independentReport.ok) {
        const error = new Error("independent target verification failed");
        error.problems = independentReport.problems;
        throw error;
      }
      const loadProblems = smokeLoadTarget(actions, targetRoot);
      if (loadProblems.length) throw Object.assign(new Error("upgraded workspace failed the load smoke check"), { problems: loadProblems });
      checkpoint("after-independent-verification");

      const enginePin = createEnginePin({
        coordDir: nodePath.join(targetRoot, "coord"),
        platform,
        fail: (m) => { throw new Error(m); },
      });
      if (planned.pinVersion !== 1) {
        const pinStage = nodePath.join(transaction.dir, "next-engine-pin.json");
        enginePin.pin({ pinPath: pinStage });
        writeFileAtomicSync(
          nodePath.join(targetRoot, INTEGRITY_PIN_REL),
          fs.readFileSync(pinStage),
          { mode: 0o600, targetRoot }
        );
      }
      verifyReport = enginePin.verify();
      if (!verifyReport.ok) {
        const error = new Error("engine verify failed after apply");
        error.problems = verifyReport.problems;
        throw error;
      }
      checkpoint("after-integrity-pin");

      updateTransactionStatus(transaction, "committing");
      checkpoint("after-transaction-committing");
      upstream = writeEnginePin(
        targetRoot,
        {
          engineVersion: newVersion,
          channel: opts.channel || undefined,
          ...(opts.ref != null ? { ref: opts.ref } : {}),
          ...(opts.sha != null ? { sha: opts.sha } : {}),
        },
        deps.now
      );
      checkpoint("after-upstream-pin");

      writeUpgradeReceipt(targetRoot, {
        schema: 1,
        outcome: "success",
        transaction_id: transaction.journal.transaction_id,
        plan_digest: operationDigest,
        source: sourceIdentity || { channel: effectiveChannel, local: true },
        engine_version: newVersion,
        applied: changeCount,
        added: adds.map((action) => action.rel),
        updated: updates.map((action) => action.rel),
        mode_changed: modeChanges.map((action) => action.rel),
        removed: removes.map((action) => action.rel),
        completed_at: deps.now || new Date().toISOString(),
      }, operationDigest);
      checkpoint("after-success-receipt");
      updateTransactionStatus(transaction, "committed");
      validateTargetCoordRoot(targetRoot);
      fs.rmSync(transaction.dir, { recursive: true, force: true });
    } catch (error) {
      if (!transaction) {
        const safeMessage = redactSensitive(error.message, [opts.entitlement, process.env.CONCORD_ENTITLEMENT]);
        human.push(`coord upgrade: FAIL — transaction preparation failed: ${safeMessage}`);
        emit(opts, human, { verdict: "fail", error: safeMessage, rolled_back: 0 });
        return { code: 1, error: safeMessage, rolledBack: 0 };
      }
      const safeMessage = redactSensitive(error.message, [opts.entitlement, process.env.CONCORD_ENTITLEMENT]);
      const receiptMessage = redactSensitive(safeMessage, [targetRoot, sourceRoot]);
      const recovery = rollbackTransaction(targetRoot, transaction, new Error(receiptMessage));
      const problems = error.problems || [];
      human.push(`coord upgrade: FAIL — ${safeMessage}.`);
      if (recovery.ok) {
        human.push(`Rolled back ${recovery.restored} managed path(s) to their pre-upgrade state.`);
      } else {
        human.push(`MANUAL RECOVERY REQUIRED — ${recovery.failures.length} path(s) could not be restored.`);
      }
      emit(opts, human, {
        verdict: recovery.ok ? "rolled-back" : "incomplete-recovery",
        error: safeMessage,
        problems,
        rolled_back: recovery.restored,
        rollback_failures: recovery.failures,
        transaction_id: transaction.journal.transaction_id,
      });
      return {
        code: 1,
        error: safeMessage,
        rolledBack: recovery.restored,
        rollbackFailures: recovery.failures,
        transactionId: transaction.journal.transaction_id,
      };
    }

    human.push(
      `Applied ${changeCount} change(s) (add ${adds.length}, update ${updates.length}, ` +
        `chmod ${modeChanges.length}, remove ${removes.length}), ` +
        `${unchanged.length} unchanged. Re-pinned engine-pin.json; engine verify PASS.`
    );
    human.push(`Pinned upstream: version ${upstream.engine_version}, channel ${upstream.source.channel}.`);
    emit(opts, human, {
      verdict: "pass",
      applied: changeCount,
      added: adds.length,
      updated: updates.length,
      mode_changed: modeChanges.length,
      removed: removes.length,
      unchanged: unchanged.length,
      pinned_version: verifyReport.live_version,
      engine_version: upstream.engine_version,
      channel: upstream.source.channel,
    });
    return {
      code: 0,
      applied: changeCount,
      added: adds.length,
      updated: updates.length,
      modeChanged: modeChanges.length,
      removed: removes.length,
      unchanged: unchanged.length,
      channel: upstream.source.channel,
      engineVersion: upstream.engine_version,
    };
  }

  return {
    parseArgs, plan, digestPlan, surfacePaths, applyActions, rollback, run, printUsage,
    readEnginePin, writeEnginePin, sourceEngineVersion, runCheck,
    validateManagedRelPath, inspectManagedPath, expectedSourceChecksum,
    verifyTargetAgainstPlan: engineTree.verifyTargetAgainstPlan,
    beginUpgradeTransaction, rollbackTransaction, recoverPendingTransactions, pendingTransactionDirs,
    writeFileAtomicSync, receiptPath, redactSensitive,
    acquireUpgradeLock, releaseUpgradeLock, upgradeLockPath, captureUpstreamPinIdentity,
    revalidateTargetPrestate,
  };
};
