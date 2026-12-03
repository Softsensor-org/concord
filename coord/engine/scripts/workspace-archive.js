"use strict";

// COORD-1078: evidence collection and archiving for analysis-outcome worktrees.
//
// This module only COLLECTS facts (a read-only scan) and PERFORMS the copy. It
// decides nothing: whether a scan admits release is a rule in the shared core
// (workspace-release.js). Nothing here follows a symlink: entries are examined
// with lstat and files are opened with O_NOFOLLOW.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { gitTry: defaultGitTry } = require("./git-ops.js");
// The one secret detector (COORD-1102). It is called through the module object so a test can replace it.
const memoryClassification = require("./memory-classification.js");

// Engine default policy. A project overrides individual keys in
// coord/project.config.js under `workspaceArchive`; an override replaces that
// key's list and is validated, never merged silently.
const DEFAULT_ARCHIVE_POLICY = Object.freeze({
  // Dependency caches: never scanned, never archived, never followed.
  dependencyDirs: Object.freeze(["node_modules", ".venv", "venv", "__pycache__", ".tox", ".gradle", ".m2", ".npm", ".yarn", ".pnpm-store", ".cache", "bower_components"]),
  // Directories whose whole contents are outputs worth keeping.
  archiveDirs: Object.freeze(["reports", "report", "coverage", "logs", "log", "test-results", "playwright-report", "artifacts", "output", "outputs", "audit", "audits"]),
  // Output files worth keeping wherever they sit.
  archiveExtensions: Object.freeze([".md", ".json", ".txt", ".log", ".html", ".csv", ".xml", ".lcov", ".info", ".yaml", ".yml", ".png", ".svg", ".pdf"]),
  // Names the policy explicitly declares disposable (neither archived nor blocking).
  disposableNames: Object.freeze([".DS_Store", "Thumbs.db", "*.tsbuildinfo", ".eslintcache", "*.pyc"]),
  // Secret-looking names are never copied. Their presence keeps the worktree.
  secretNames: Object.freeze([
    ".env", ".env.*", "*.pem", "*.key", "*.p12", "*.pfx", "*.p8", "*.ppk", "*.jks", "*.keystore", "*.kdbx", "*.gpg",
    "id_rsa*", "id_ed25519*", "credentials*", "*credentials", "*secret*", ".npmrc", ".netrc", ".pypirc", ".pgpass", ".htpasswd", ".dockercfg",
    // Exact credential shapes. Wildcards stay anchored on a separator so "tokenizer-report.json" and "author-notes.md" still archive.
    "auth.json", "auth.yml", "auth.yaml", "auth.toml", "google-services.json", "googleservice-info.*",
    "token", "token.*", "tokens", "tokens.*", "*.token", "*_token", "*_token.*", "*-token", "*-token.*", "access_token*", "refresh_token*", "id_token*",
    "password", "password.*", "passwords", "passwords.*", "passwd", "passwd.*", "*_password", "*_password.*", "*-password", "*-password.*",
    "api_key*", "api-key*", "apikey*", "*_api_key*", "*-api-key*",
    "service-account*", "service_account*", "serviceaccount*",
    "*.tfvars", "*.tfvars.json", "*.tfstate", "*.tfstate.*", "kubeconfig", "kubeconfig.*", "*.kubeconfig",
  ]),
  maxFiles: 5000,
  maxFileBytes: 50 * 1024 * 1024,
  maxTotalBytes: 500 * 1024 * 1024,
});

const LIST_KEYS = ["dependencyDirs", "archiveDirs", "archiveExtensions", "disposableNames", "secretNames"];
const NUMBER_KEYS = ["maxFiles", "maxFileBytes", "maxTotalBytes"];

// Probe names a catch-all pattern cannot avoid matching. A pattern matching every one of them would
// swallow every ignored file (or every secret), so no list may contain one.
const PROBE_NAMES = ["a", "x.y", ".hidden", "node_modules", "report.md", "Makefile", "A.B.C", "zzz-1", "notes", ".env"];

function isCatchAll(pattern) {
  if (/^[*?]+$/.test(pattern)) return true;
  const matches = globMatcher([pattern]);
  return PROBE_NAMES.every((name) => matches(name));
}

// Concrete names a set of secret patterns must keep: wildcards dropped and filled.
function secretSamples(patterns) {
  return patterns.flatMap((pattern) => [pattern.replace(/\*/g, ""), pattern.replace(/\*/g, "x")]).filter(Boolean);
}

function resolveArchivePolicy(override) {
  if (override === undefined || override === null) return DEFAULT_ARCHIVE_POLICY;
  if (typeof override !== "object" || Array.isArray(override)) throw new Error("project.config.js: workspaceArchive must be an object");
  const policy = { ...DEFAULT_ARCHIVE_POLICY };
  for (const key of Object.keys(override)) {
    if (!LIST_KEYS.includes(key) && !NUMBER_KEYS.includes(key)) throw new Error(`project.config.js: workspaceArchive.${key} is not a known policy key`);
  }
  for (const key of LIST_KEYS) {
    if (override[key] === undefined) continue;
    if (!Array.isArray(override[key]) || override[key].some((item) => typeof item !== "string" || !item || /[\\/\0]/.test(item))) {
      throw new Error(`project.config.js: workspaceArchive.${key} must be an array of non-empty names without path separators`);
    }
    policy[key] = Object.freeze([...override[key]]);
  }
  for (const key of NUMBER_KEYS) {
    if (override[key] === undefined) continue;
    if (!Number.isInteger(override[key]) || override[key] < 1) throw new Error(`project.config.js: workspaceArchive.${key} must be a positive integer`);
    policy[key] = override[key];
  }
  // The secret list is a safety floor: a project may add names but never remove
  // the engine defaults, and may not declare a secret name archivable.
  policy.secretNames = Object.freeze([...new Set([...DEFAULT_ARCHIVE_POLICY.secretNames, ...policy.secretNames])]);
  for (const key of LIST_KEYS) {
    const bad = policy[key].find((item) => isCatchAll(item));
    if (bad !== undefined) throw new Error(`project.config.js: workspaceArchive.${key} contains the catch-all pattern "${bad}"`);
  }
  for (const key of ["archiveDirs", "archiveExtensions"]) {
    const wildcard = policy[key].find((item) => /[*?]/.test(item));
    if (wildcard !== undefined) throw new Error(`project.config.js: workspaceArchive.${key} entries are exact names, not patterns ("${wildcard}")`);
  }
  if (policy.archiveExtensions.some((item) => !/^\.[A-Za-z0-9_-]+$/.test(item))) {
    throw new Error("project.config.js: workspaceArchive.archiveExtensions entries must look like \".md\"");
  }
  // Dependency and disposable names are never archived and never block release, so they may not
  // cover anything the floor protects: a secret name or an archive directory.
  const isSecretName = globMatcher(policy.secretNames);
  const protectedNames = [...secretSamples(policy.secretNames), ...DEFAULT_ARCHIVE_POLICY.archiveDirs];
  for (const key of ["dependencyDirs", "disposableNames"]) {
    for (const item of policy[key]) {
      const covers = globMatcher([item]);
      const hit = isSecretName(item) ? item : protectedNames.find((name) => covers(name));
      if (hit !== undefined) throw new Error(`project.config.js: workspaceArchive.${key} entry "${item}" would cover the protected name "${hit}"`);
    }
  }
  return Object.freeze(policy);
}

function globMatcher(patterns) {
  const regexes = patterns.map((pattern) => new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&").replace(/\\\*/g, ".*")}$`, "i"));
  return (name) => regexes.some((regex) => regex.test(name));
}

function digest(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function within(root, target) {
  const rel = path.relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// Read-only scan of the worktree's gitignored files. The result is the whole
// fact base the core needs: what would be archived and what blocks release.
function scanWorkspaceArchive({ worktreePath, policy = DEFAULT_ARCHIVE_POLICY, gitTry = defaultGitTry, fileSystem = fs } = {}) {
  const scan = { files: [], unclassified: [], secrets: [], unsafe: [], disposable: 0, dependency_dirs_skipped: [], file_count: 0, total_bytes: 0, digest: null, errors: [] };
  if (typeof worktreePath !== "string" || !path.isAbsolute(worktreePath)) {
    scan.errors.push("worktree path is unavailable");
    return scan;
  }
  const root = path.resolve(worktreePath);
  const isDependency = globMatcher(policy.dependencyDirs);
  const isSecret = globMatcher(policy.secretNames);
  const isDisposable = globMatcher(policy.disposableNames);
  const archiveDirs = new Set(policy.archiveDirs.map((name) => name.toLowerCase()));
  const extensions = new Set(policy.archiveExtensions.map((name) => name.toLowerCase()));
  const listed = gitTry(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
  if (!listed || listed.status !== 0) {
    scan.errors.push(String(listed?.stderr || "git could not list ignored files").trim());
    return scan;
  }

  function classify(rel, stat) {
    const segments = rel.split("/");
    const base = path.posix.basename(rel);
    const archivable = segments.slice(0, -1).some((segment) => archiveDirs.has(segment.toLowerCase())) ||
      extensions.has(path.posix.extname(base).toLowerCase());
    if (archivable) {
      if (stat.size > policy.maxFileBytes) { scan.unsafe.push({ path: rel, reason: "file_too_large" }); return; }
      // The bytes are read through the same no-follow path the copy uses. A file that cannot be read
      // makes the whole scan unusable; a file with a credential marker is a secret. Contents are never reported.
      let hasCredential;
      try { hasCredential = memoryClassification.containsSecretBytes(hashRegularFile(path.join(root, ...segments), stat.size, fileSystem).data); }
      catch (error) { scan.errors.push(`could not scan ${rel} for credentials (${error?.code || error?.name || "scan failed"})`); return; }
      if (hasCredential) { scan.secrets.push(rel); return; }
      scan.files.push({ path: rel, size: stat.size, mtime_ms: Math.trunc(stat.mtimeMs) });
      scan.total_bytes += stat.size;
      return;
    }
    if (isDisposable(base)) { scan.disposable += 1; return; }
    scan.unclassified.push(rel);
  }

  function visit(rel) {
    if (scan.files.length + scan.unclassified.length + scan.secrets.length + scan.unsafe.length > policy.maxFiles) {
      throw new Error(`more than ${policy.maxFiles} ignored entries`);
    }
    const segments = rel.split("/");
    if (segments.some((segment) => segment === "" || segment === "." || segment === "..") || path.isAbsolute(rel) || /\0/.test(rel)) {
      scan.unsafe.push({ path: rel, reason: "path_escapes_worktree" });
      return;
    }
    const abs = path.join(root, ...segments);
    if (!within(root, abs)) { scan.unsafe.push({ path: rel, reason: "path_escapes_worktree" }); return; }
    // Every segment is tested for secrets, directories included, from the root down to and including
    // the first dependency directory. Only what lies beneath a real dependency directory is skipped.
    for (const segment of segments) {
      if (isSecret(segment)) { scan.secrets.push(rel); return; }
      if (isDependency(segment)) {
        if (!scan.dependency_dirs_skipped.includes(segment)) scan.dependency_dirs_skipped.push(segment);
        return;
      }
    }
    const stat = fileSystem.lstatSync(abs);
    if (stat.isSymbolicLink()) { scan.unsafe.push({ path: rel, reason: "symlink" }); return; }
    if (stat.isDirectory()) {
      for (const entry of fileSystem.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        visit(`${rel}/${entry.name}`);
      }
      return;
    }
    if (stat.isFile()) { classify(rel, stat); return; }
    scan.unsafe.push({ path: rel, reason: "special_file" });
  }

  try {
    for (const entry of String(listed.stdout || "").split("\0").filter(Boolean)) {
      visit(entry.replace(/\/+$/, ""));
    }
  } catch (error) {
    scan.errors.push(String(error?.message || error));
  }
  scan.files.sort((a, b) => (a.path < b.path ? -1 : 1));
  scan.file_count = scan.files.length;
  if (scan.total_bytes > policy.maxTotalBytes) scan.errors.push(`archive exceeds ${policy.maxTotalBytes} bytes`);
  scan.digest = digest(JSON.stringify({ files: scan.files, unclassified: scan.unclassified, secrets: scan.secrets, unsafe: scan.unsafe }));
  return scan;
}

function hashRegularFile(abs, expectedSize, fileSystem = fs) {
  const fd = fileSystem.openSync(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fileSystem.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${abs} is not a regular file`);
    if (expectedSize !== undefined && stat.size !== expectedSize) throw new Error(`${abs} changed size (${stat.size} != ${expectedSize})`);
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const read = fileSystem.readSync(fd, data, offset, stat.size - offset, offset);
      if (read === 0) throw new Error(`${abs} ended early`);
      offset += read;
    }
    return { data, sha256: digest(data), size: stat.size };
  } finally {
    fileSystem.closeSync(fd);
  }
}

// O_NOFOLLOW only covers the last path component, so every directory between the worktree root
// and the file is checked too: a parent swapped for a symlink after the scan must not be followed.
function walkAncestorsRefusingSymlinks(root, abs, fileSystem = fs) {
  const parts = path.relative(root, path.dirname(abs)).split(path.sep).filter(Boolean);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = fileSystem.lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${path.relative(root, current)} is a symbolic link or not a directory`);
  }
}

function manifestText(entries) {
  return entries.map((entry) => `${entry.sha256}  ${entry.size}  ${entry.path}\n`).join("");
}

// Verify an archive directory against the expected entries by re-reading every
// byte: exactly the expected regular files (plus the manifest), matching hashes.
function verifyArchive(dir, entries, fileSystem = fs) {
  const expected = new Map(entries.map((entry) => [entry.path, entry]));
  const seen = new Set();
  const walk = (current, prefix) => {
    for (const item of fileSystem.readdirSync(current, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) { walk(path.join(current, item.name), rel); continue; }
      if (!item.isFile()) throw new Error(`archive contains a non-regular entry ${rel}`);
      if (rel === "MANIFEST.sha256") continue;
      seen.add(rel);
    }
  };
  walk(dir, "");
  if (seen.size !== expected.size || [...expected.keys()].some((rel) => !seen.has(rel))) throw new Error("archive file set differs from the expected set");
  for (const entry of entries) {
    const copied = hashRegularFile(path.join(dir, ...entry.path.split("/")), entry.size, fileSystem);
    if (copied.sha256 !== entry.sha256) throw new Error(`archive content mismatch for ${entry.path}`);
  }
  const manifest = fileSystem.readFileSync(path.join(dir, "MANIFEST.sha256"), "utf8");
  if (manifest !== manifestText(entries)) throw new Error("archive manifest does not match its files");
  return digest(manifest);
}

// Copy the scan's files into <evidenceDir>/<archiveName> and verify the copy
// completely before returning. Any failure leaves nothing behind and throws.
function archiveWorkspace({ worktreePath, scan, evidenceRoot, evidenceDir, archiveName, rescan, fileSystem = fs } = {}) {
  if (!scan || scan.errors?.length || !Array.isArray(scan.files)) throw new Error("archive scan is unavailable");
  if (!/^[A-Za-z0-9._-]+$/.test(archiveName || "") || archiveName.startsWith(".")) throw new Error("invalid archive name");
  const root = path.resolve(worktreePath);
  fileSystem.mkdirSync(evidenceDir, { recursive: true });
  const realEvidence = fileSystem.realpathSync(evidenceDir);
  if (!within(fileSystem.realpathSync(evidenceRoot), realEvidence)) throw new Error("evidence folder resolves outside the evidence root");
  const finalDir = path.join(realEvidence, archiveName);
  const tempDir = path.join(realEvidence, `.${archiveName}.partial-${process.pid}`);
  fileSystem.rmSync(tempDir, { recursive: true, force: true });
  fileSystem.mkdirSync(tempDir);
  let renamed = false;
  try {
    const entries = [];
    for (const file of scan.files) {
      const src = path.join(root, ...file.path.split("/"));
      if (!within(root, src)) throw new Error(`${file.path} escapes the worktree`);
      walkAncestorsRefusingSymlinks(root, src, fileSystem);
      const copied = hashRegularFile(src, file.size, fileSystem);
      walkAncestorsRefusingSymlinks(root, src, fileSystem);
      // The check runs on the very bytes that are about to be written, not on the earlier scan's read.
      if (memoryClassification.containsSecretBytes(copied.data)) throw new Error(`${file.path} contains a credential marker; it is not archived`);
      const dest = path.join(tempDir, ...file.path.split("/"));
      if (!within(tempDir, dest)) throw new Error(`${file.path} escapes the archive`);
      fileSystem.mkdirSync(path.dirname(dest), { recursive: true });
      fileSystem.writeFileSync(dest, copied.data, { flag: "wx" });
      entries.push({ path: file.path, size: copied.size, sha256: copied.sha256 });
    }
    fileSystem.writeFileSync(path.join(tempDir, "MANIFEST.sha256"), manifestText(entries), { flag: "wx" });
    const manifestSha = verifyArchive(tempDir, entries, fileSystem);
    if (typeof rescan === "function") {
      const again = rescan();
      if (!again || again.errors?.length || again.digest !== scan.digest) throw new Error("worktree ignored files changed during archiving");
    }
    if (fileSystem.existsSync(finalDir)) {
      // An earlier attempt may have completed before a crash; accept it only if it verifies byte for byte.
      verifyArchive(finalDir, entries, fileSystem);
      fileSystem.rmSync(tempDir, { recursive: true, force: true });
    } else {
      fileSystem.renameSync(tempDir, finalDir);
      renamed = true;
      verifyArchive(finalDir, entries, fileSystem);
    }
    return { name: archiveName, file_count: entries.length, total_bytes: entries.reduce((sum, entry) => sum + entry.size, 0), manifest_sha256: manifestSha };
  } catch (error) {
    fileSystem.rmSync(tempDir, { recursive: true, force: true });
    if (renamed) fileSystem.rmSync(finalDir, { recursive: true, force: true });
    throw error;
  }
}

// Whether git would commit a file placed at targetPath (true), ignores it (false), or cannot say (null).
function isPathCommittable({ repoRoot, targetPath, gitTry = defaultGitTry }) {
  let result;
  try {
    result = gitTry(repoRoot, ["check-ignore", "-q", "--", path.relative(repoRoot, targetPath)]);
  } catch {
    return null;
  }
  if (result?.status === 0) return false;
  return result?.status === 1 ? true : null;
}

module.exports = { isPathCommittable, DEFAULT_ARCHIVE_POLICY, resolveArchivePolicy, scanWorkspaceArchive, archiveWorkspace, verifyArchive };
