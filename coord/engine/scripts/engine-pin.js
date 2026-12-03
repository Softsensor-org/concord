"use strict";

// ENT-011: engine version-pin + drift-check (COMMUNITY per-team half of ENT-008,
// the signing/registry authority being the Enterprise half and OUT OF SCOPE here).
//
// A project PINS its engine surface to a known-good version and is then alerted
// when the local engine files drift from that pinned snapshot — WITHOUT any
// signing. The pinned snapshot is a small committed file (coord/engine-pin.json)
// recording:
//   - the pinned engine version (the TEMPLATE_SYNC_MANIFEST manifest_version),
//   - the sha256 fingerprint of TEMPLATE_SYNC_MANIFEST.json (reusing ENT-010's
//     conformance-attestation fingerprint computation so the two AGREE), and
//   - schema-2 digest of the complete coord/engine tree. The deterministic tree
//     fingerprint binds raw path order, file bytes and normalized Git modes.
//     Version-1 per-file pins remain readable for existing adopters but are never
//     written again.
//
// `gov verify-engine --pin` (re)pins to the CURRENT surface — the ONLY mutation.
// `gov verify-engine` is READ-ONLY: it re-derives the live surface and compares
// it against the pin, reporting either in-sync or DRIFTED. The manifest remains
// the path-level diagnostic source for files whose declared checksums changed.
//
// RELATIONSHIP to check-template-sync (GOV-013): they are COMPLEMENTARY.
//   - check-template-sync verifies INTERNAL CONSISTENCY: do the live files still
//     match the checksums the CURRENT manifest declares? (manifest vs files).
//   - verify-engine verifies DRIFT FROM A FROZEN VERSION: do the manifest
//     fingerprint and complete engine-tree digest still match the known-good pin?
//     Re-pinning is expected after an intentional engine bump.
// A schema-2 pin does not bind the bytes of managed files outside coord/engine, as
// a version-1 pin did. Manifest verification (check-template-sync, coord upgrade
// --check, the closeout and release checks) detects an edit to one of those.
// A surface can be self-consistent (check-template-sync clean) yet drifted from
// the pin (an intentional engine upgrade not yet re-pinned), and vice versa.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { sha256Hex } = require("./lifecycle-utils.js");

// COORD-981: gitFileMode (Git 100644/100755 from the owner execute bit, umask
// excluded) lives in file-mode.js; this module uses the shared copy.
const { gitFileMode } = require("./file-mode.js");
const { treeFingerprint, TREE_ALGO } = require("./tree-fingerprint.js");

module.exports = function createEnginePin(deps = {}) {
  const { coordDir, fail } = deps;
  const supportsPosixModes = (deps.platform || process.platform) !== "win32";

  const failFn =
    fail ||
    ((m) => {
      throw new Error(m);
    });

  const MANIFEST_PATH = path.join(coordDir, "TEMPLATE_SYNC_MANIFEST.json");
  const PIN_PATH = path.join(coordDir, "engine-pin.json");
  const PIN_SCHEMA_VERSION = 2;

  function readManifest() {
    if (!fs.existsSync(MANIFEST_PATH)) {
      failFn(`Engine manifest not found: ${MANIFEST_PATH}`);
    }
    const buf = fs.readFileSync(MANIFEST_PATH);
    let manifest = null;
    try {
      manifest = JSON.parse(buf.toString("utf8"));
    } catch (error) {
      failFn(`Engine manifest is not valid JSON: ${MANIFEST_PATH} (${error.message})`);
    }
    return { buf, manifest };
  }

  // Manifest fingerprint: byte sha256 of TEMPLATE_SYNC_MANIFEST.json. This is
  // identical to ENT-010's conformance-attestation deriveManifestFingerprint so
  // an attestation and a pin agree on the same surface fingerprint.
  function deriveManifestFingerprint() {
    const { buf, manifest } = readManifest();
    return {
      present: true,
      sha256: sha256Hex(buf),
      bytes: buf.length,
      manifest_version: manifest.manifest_version || null,
      manifest,
    };
  }

  function deriveSurface(includeEngineTree = true) {
    const fingerprint = deriveManifestFingerprint();
    const surface = {
      manifest_version: fingerprint.manifest_version,
      manifest_fingerprint: {
        sha256: fingerprint.sha256,
        bytes: fingerprint.bytes,
      },
    };
    if (includeEngineTree) {
      const tree = treeFingerprint(path.join(coordDir, "engine"), { modes: supportsPosixModes, includeContentDigest: true });
      surface.engine_tree = { path: "coord/engine", algo: tree.algo, sha256: tree.digest, content_sha256: tree.contentDigest, entries: tree.entries.length };
    }
    return surface;
  }

  // PIN: snapshot the current surface and write coord/engine-pin.json. This is
  // the ONLY mutation in this module.
  function pin(options = {}) {
    const surface = deriveSurface();
    const pinRecord = {
      schema_version: PIN_SCHEMA_VERSION,
      pinned_at: options.pinnedAt || new Date().toISOString(),
      manifest_version: surface.manifest_version,
      manifest_fingerprint: surface.manifest_fingerprint,
      engine_tree: surface.engine_tree,
    };
    const outPath = options.pinPath || PIN_PATH;
    fs.writeFileSync(outPath, JSON.stringify(pinRecord, null, 2) + "\n");
    return { path: outPath, pin: pinRecord };
  }

  // MANIFEST VERIFY (COORD-591): manifest-vs-files internal consistency — the
  // same surface check-template-sync.sh performs, exposed programmatically so
  // the Repo-X closeout gate can consult it without shelling out. READ-ONLY.
  // Compares each exact-match item's declared checksum against the live file.
  function verifyManifest() {
    const { manifest } = readManifest();
    const repoRoot = path.join(coordDir, "..");
    const failures = [];
    for (const item of manifest.items || []) {
      if (!item || typeof item.path !== "string") continue;
      if (item.match_policy !== "exact") continue;
      const absPath = path.join(repoRoot, item.path);
      if (!fs.existsSync(absPath)) {
        failures.push({ path: item.path, kind: "missing", detail: "tracked file is missing on disk" });
        continue;
      }
      const buf = fs.readFileSync(absPath);
      const liveSha = sha256Hex(buf);
      const expected = item.checksum || {};
      if (expected.hex !== liveSha || (expected.bytes != null && expected.bytes !== buf.length)) {
        failures.push({
          path: item.path,
          kind: "checksum-drift",
          detail:
            `expected sha256=${expected.hex} bytes=${expected.bytes}, ` +
            `got sha256=${liveSha} bytes=${buf.length}`,
        });
      }
    }
    return { ok: failures.length === 0, failures };
  }

  // VERIFY: re-derive the live surface and compare it against the pin. READ-ONLY.
  // Reports in-sync, or DRIFTED with the offending paths and whether the manifest
  // fingerprint changed.
  function verify(options = {}) {
    const pinPath = options.pinPath || PIN_PATH;
    if (!fs.existsSync(pinPath)) {
      return {
        ok: false,
        pinned: false,
        path: pinPath,
        problems: [
          {
            code: "no_pin",
            detail:
              "No engine pin recorded. Run `gov verify-engine --pin` to pin the current engine surface.",
          },
        ],
      };
    }
    let pinRecord = null;
    try {
      pinRecord = JSON.parse(fs.readFileSync(pinPath, "utf8"));
    } catch (error) {
      failFn(`Engine pin file is not valid JSON: ${pinPath} (${error.message})`);
    }

    const live = deriveSurface(pinRecord.schema_version === PIN_SCHEMA_VERSION);
    const problems = [];

    // (1) Manifest fingerprint drift.
    const pinnedFp = pinRecord.manifest_fingerprint || {};
    const fingerprintDrifted =
      pinnedFp.sha256 !== live.manifest_fingerprint.sha256 ||
      pinnedFp.bytes !== live.manifest_fingerprint.bytes;
    if (fingerprintDrifted) {
      problems.push({
        code: "manifest_fingerprint_drift",
        detail:
          `TEMPLATE_SYNC_MANIFEST.json fingerprint changed: pinned sha256=${pinnedFp.sha256} ` +
          `bytes=${pinnedFp.bytes}, live sha256=${live.manifest_fingerprint.sha256} ` +
          `bytes=${live.manifest_fingerprint.bytes}`,
        pinned: pinnedFp,
        live: live.manifest_fingerprint,
      });
    }

    // (2) New pins bind the complete engine directory with one deterministic
    // tree digest. Version-1 pins remain readable so existing adopters can
    // verify their current install while upgrading.
    let driftedFiles = [];
    if (pinRecord.schema_version === 1) {
      // As before COORD-516, a version-1 pin without a files object compares as empty.
      const legacy = verifyLegacyFiles(pinRecord.files || {});
      driftedFiles.push(...legacy);
      if (legacy.length) problems.push({ code: "engine_file_drift", detail: `${legacy.length} engine file(s) drifted from the pin`, files: legacy });
    } else if (pinRecord.schema_version === PIN_SCHEMA_VERSION && pinRecord.engine_tree) {
      const pinnedTree = pinRecord.engine_tree;
      const hasContentDigest = Object.hasOwn(pinnedTree, "content_sha256");
      const expected = !supportsPosixModes && hasContentDigest ? pinnedTree.content_sha256 : pinnedTree.sha256;
      const contentMismatch = hasContentDigest && pinnedTree.content_sha256 !== live.engine_tree.content_sha256;
      if (pinnedTree.path !== live.engine_tree.path || pinnedTree.algo !== TREE_ALGO ||
          !/^[a-f0-9]{64}$/.test(pinnedTree.sha256 || "") || expected !== live.engine_tree.sha256 ||
          contentMismatch) {
        driftedFiles = verifyManifest().failures
          .filter((failure) => failure.path.startsWith("coord/engine/"))
          .map((failure) => ({ path: failure.path, kind: failure.kind, detail: failure.detail }));
        problems.push({
          code: "engine_tree_drift",
          detail: contentMismatch
            ? `coord/engine content fingerprint changed: pinned ${pinnedTree.content_sha256 || "missing"}, live ${live.engine_tree.content_sha256}`
            : `coord/engine tree fingerprint changed: pinned ${expected || "missing"}, live ${live.engine_tree.sha256}`,
          files: driftedFiles,
          pinned: pinnedTree,
          live: live.engine_tree,
        });
      }
    } else {
      problems.push({ code: "invalid_engine_pin", detail: `unsupported or incomplete engine pin schema: ${String(pinRecord.schema_version)}` });
    }

    const ok = problems.length === 0;
    return {
      ok,
      pinned: true,
      path: pinPath,
      schema_version: pinRecord.schema_version,
      engine_tree: live.engine_tree,
      pinned_version: pinRecord.manifest_version || null,
      live_version: live.manifest_version,
      manifest_fingerprint_drift: fingerprintDrifted,
      drifted_files: driftedFiles,
      problems,
    };
  }

  function verifyLegacyFiles(pinnedFiles) {
    // The compatibility path derives the old manifest-selected file view on
    // demand. It is never serialized by schema version 2.
    const { manifest } = readManifest();
    const repoRoot = path.join(coordDir, "..");
    const liveFiles = {};
    for (const item of manifest.items || []) {
      if (!item || typeof item.path !== "string" || item.match_policy === "advisory") continue;
      const absolute = path.join(repoRoot, item.path);
      if (!fs.existsSync(absolute)) { liveFiles[item.path] = { missing: true }; continue; }
      const bytes = fs.readFileSync(absolute);
      liveFiles[item.path] = { sha256: sha256Hex(bytes), bytes: bytes.length, ...(supportsPosixModes ? { mode: gitFileMode(fs.statSync(absolute).mode) } : {}) };
    }
    const drift = [];
    const paths = new Set([...Object.keys(pinnedFiles), ...Object.keys(liveFiles)]);
    for (const filePath of [...paths].sort()) {
      const before = pinnedFiles[filePath], after = liveFiles[filePath];
      if (!before) drift.push({ path: filePath, kind: "added", detail: "file not in pin (added to surface)" });
      else if (!after) drift.push({ path: filePath, kind: "removed", detail: "file in pin no longer tracked by manifest" });
      else if (after.missing) drift.push({ path: filePath, kind: "missing", detail: "tracked file is missing on disk" });
      else if (before.missing) drift.push({ path: filePath, kind: "appeared", detail: "file was missing at pin time, now present" });
      else if (before.sha256 !== after.sha256 || before.bytes !== after.bytes) {
        drift.push({
          path: filePath,
          kind: "changed",
          detail: `pinned sha256=${before.sha256} bytes=${before.bytes}, live sha256=${after.sha256} bytes=${after.bytes}`,
        });
      } else if (supportsPosixModes && (before.mode == null || gitFileMode(before.mode) !== gitFileMode(after.mode))) {
        drift.push({
          path: filePath,
          kind: "mode-changed",
          detail: `pinned Git mode=${before.mode == null ? "missing" : gitFileMode(before.mode).toString(8)}, live Git mode=${gitFileMode(after.mode).toString(8)}`,
        });
      }
    }
    return drift;
  }

  return {
    pin,
    verify,
    verifyManifest,
    // Exposed for tests + reuse.
    deriveSurface,
    deriveManifestFingerprint,
    paths: { MANIFEST_PATH, PIN_PATH },
  };
};

module.exports.__internals = { sha256Hex };
