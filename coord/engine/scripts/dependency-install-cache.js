"use strict";

// Optional dependency install reuse for governed product worktrees. The private
// install path remains the default. A shared entry is eligible only when the
// host has provisioned distinct builder and reader identities and the reader
// cannot write or replace any part of the published entry.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const os = require("node:os");
const { spawnSync } = require("node:child_process");

const META_NAME = ".coord-cache.json";
const SCHEMA_VERSION = 1;
const SERVICE_CONFIG_PATH = "/etc/coord/dependency-install-cache.json";
const BASE_ENV_KEYS = new Set([
  "PATH", "HOME", "TMP", "TEMP", "TMPDIR", "SYSTEMROOT", "WINDIR",
  "COMSPEC", "PATHEXT", "HOMEDRIVE", "HOMEPATH",
]);
const SKIP_COPY_DIRS = new Set([".git", ".worktrees", "node_modules", ".runtime"]);
const LOCAL_SPEC = /^(?:file:|link:|workspace:|git\+|git:|github:|gitlab:|bitbucket:)/i;
const CREDENTIAL_CONFIG = /(?:auth|password|token|username|email|certfile|keyfile)/i;

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { return null; }
}

function absolutePath(value) {
  return typeof value === "string" && path.isAbsolute(value);
}

function readHostServiceConfig(file = SERVICE_CONFIG_PATH) {
  const pathError = rootOwnedPathError(file, false);
  if (pathError) return { error: pathError };
  const config = readJson(file);
  if (!config || ![config.root, config.serviceCommand, config.serviceScript, config.npmCommand].every(absolutePath) ||
      config.builderUid !== 0 || !Number.isInteger(config.readerGid) || config.readerGid < 0 ||
      !Number.isInteger(config.installerUid) || config.installerUid <= 0 ||
      !Number.isInteger(config.installerGid) || config.installerGid < 0 ||
      path.basename(config.serviceCommand) !== "coord-dependency-cache-service" ||
      path.basename(config.serviceScript) !== "coord-dependency-cache-builder.js" ||
      !Array.isArray(config.allowedSourceRoots) || !config.allowedSourceRoots.every(absolutePath)) {
    return { error: "host dependency cache service config has an invalid schema or identity boundary" };
  }
  for (const executable of [config.serviceCommand, config.serviceScript, config.npmCommand]) {
    const error = rootOwnedPathError(executable, true);
    if (error) return { error };
  }
  return { config };
}

function hostServiceCommandError(command) {
  if (!absolutePath(command)) return "host serviceCommand must be one absolute fixed service path";
  return rootOwnedPathError(command, true);
}

function rootOwnedPathError(target, executable) {
  if (!absolutePath(target) || target.split(path.sep).includes("..")) return "host service paths must be absolute and normalized";
  let child;
  try { child = fs.lstatSync(target); }
  catch { return executable ? "host fixed dependency cache service is unavailable" : "host-owned dependency cache service config is not provisioned"; }
  if (!child.isFile() || child.uid !== 0 || (child.mode & 0o022) !== 0 || (executable && (child.mode & 0o111) === 0)) {
    return executable ? "dependency cache service must be a root-owned executable that readers cannot replace" :
      "host dependency cache service config must be a root-owned non-writable regular file";
  }
  let current = path.dirname(target);
  for (;;) {
    let parent;
    try { parent = fs.lstatSync(current); }
    catch { return "host service path or ancestor is unavailable"; }
    if (!parent.isDirectory() || parent.uid !== 0) return "host service path has a symlink, non-directory, or non-root-owned ancestor";
    if ((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0) return "host service path is replaceable by an untrusted user";
    const next = path.dirname(current);
    if (next === current) return null;
    current = next;
  }
}

function sourceAllowedByService(source, allowedRoots) {
  try {
    const sourceStat = fs.lstatSync(source);
    if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) return false;
  } catch { return false; }
  let resolvedSource;
  try { resolvedSource = fs.realpathSync(source); }
  catch { return false; }
  for (const allowed of allowedRoots) {
    let resolvedRoot;
    try { resolvedRoot = fs.realpathSync(allowed); }
    catch { continue; }
    const relative = path.relative(resolvedRoot, resolvedSource);
    if (relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) return true;
  }
  return false;
}

function detectInstall(worktree) {
  if (fs.existsSync(path.join(worktree, "package-lock.json")) || fs.existsSync(path.join(worktree, "npm-shrinkwrap.json"))) {
    return { name: "npm", bin: "npm", args: ["ci"] };
  }
  if (fs.existsSync(path.join(worktree, "pnpm-lock.yaml"))) return { name: "pnpm", bin: "pnpm", args: ["install", "--frozen-lockfile"] };
  if (fs.existsSync(path.join(worktree, "yarn.lock"))) return { name: "yarn", bin: "yarn", args: ["install", "--frozen-lockfile"] };
  return null;
}

function readPackageJson(worktree) {
  try { return JSON.parse(fs.readFileSync(path.join(worktree, "package.json"), "utf8")); }
  catch { return null; }
}

function packageManagerVersion(bin, run = spawnSync) {
  const result = run(bin, ["--version"], { encoding: "utf8", timeout: 10_000, windowsHide: true });
  if (!result || result.status !== 0) return null;
  const version = String(result.stdout || "").trim();
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version) ? version : null;
}

function unsupportedDependencySpec(packageJson) {
  if (!packageJson) return "package.json is missing or invalid";
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides", "resolutions"] ) {
    const values = packageJson[field];
    if (!values || typeof values !== "object" || Array.isArray(values)) continue;
    for (const [name, value] of Object.entries(values)) {
      if (typeof value === "string" && LOCAL_SPEC.test(value.trim())) return `${field}.${name} uses unsupported local or git dependency`;
    }
  }
  return null;
}

function sanitizedNpmConfig(worktree) {
  const configPath = path.join(worktree, ".npmrc");
  if (!fs.existsSync(configPath)) return { hash: null, unsupported: null };
  let text;
  try { text = fs.readFileSync(configPath, "utf8"); }
  catch { return { hash: null, unsupported: "project .npmrc is unreadable" }; }
  const kept = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) { kept.push(line); continue; }
    const key = trimmed.split("=", 1)[0].replace(/^.*:/, "");
    if (CREDENTIAL_CONFIG.test(key)) return { hash: null, unsupported: "credential-bearing .npmrc is not supported for shared builds" };
    kept.push(line);
  }
  return { hash: sha256(kept.join("\n")), unsupported: null };
}

function declaredEnvironment(config, env = process.env) {
  const names = Array.isArray(config?.declaredEnv) ? config.declaredEnv : [];
  if (names.some((name) => typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) {
    return { error: "declaredEnv must contain environment variable names" };
  }
  const values = {};
  for (const key of [...new Set(names)].sort()) {
    if (Object.prototype.hasOwnProperty.call(env, key)) values[key] = sha256(String(env[key]));
  }
  return { values };
}

function installEnvironmentDigests(declaredEnv, env = process.env) {
  const digests = {};
  for (const name of [...BASE_ENV_KEYS].filter((key) => key !== "HOME")) {
    if (Object.prototype.hasOwnProperty.call(env, name)) digests[name] = sha256(String(env[name]));
  }
  for (const name of Object.keys(declaredEnv || {}).sort()) {
    if (Object.prototype.hasOwnProperty.call(env, name)) digests[name] = sha256(String(env[name]));
  }
  return digests;
}

function sourceTreeDigest(root) {
  return sha256(canonicalJson(treeManifest(root, { source: true })));
}

function compatibilityRecord({ worktree, install, config, env, run }) {
  if (!install) return { error: "no supported lockfile was found" };
  if (install.name !== "npm") return { error: `unsupported package manager ${install.name}; shared installs currently support npm only` };
  const packageJson = readPackageJson(worktree);
  const packageError = unsupportedDependencySpec(packageJson);
  if (packageError) return { error: packageError };
  const packageLock = path.join(worktree, fs.existsSync(path.join(worktree, "npm-shrinkwrap.json")) ? "npm-shrinkwrap.json" : "package-lock.json");
  let lockBytes;
  try { lockBytes = fs.readFileSync(packageLock); }
  catch { return { error: "npm lockfile is unreadable" }; }
  let lockData;
  try { lockData = JSON.parse(lockBytes.toString("utf8")); }
  catch { return { error: "npm lockfile is not valid JSON" }; }
  if (lockData?.lockfileVersion !== 3) return { error: "shared installs require npm lockfile version 3" };
  const lifecycleScript = Object.keys(packageJson.scripts || {}).find((name) => /^(?:preinstall|install|postinstall|prepare|prepublish)$/i.test(name));
  if (lifecycleScript) return { error: `root package lifecycle script ${lifecycleScript} makes install outputs unrepresented` };
  for (const [lockPath, item] of Object.entries(lockData.packages || {})) {
    if (!item || typeof item !== "object") continue;
    if (item.link === true || (typeof item.resolved === "string" && LOCAL_SPEC.test(item.resolved))) {
      return { error: `npm lockfile entry ${lockPath || "<root>"} uses an unsupported local or git dependency` };
    }
    if (item.hasInstallScript === true) return { error: `npm lockfile entry ${lockPath || "<root>"} has an install lifecycle script` };
  }
  const npmConfig = sanitizedNpmConfig(worktree);
  if (npmConfig.unsupported) return { error: npmConfig.unsupported };
  let sourceHash;
  try { sourceHash = sourceTreeDigest(worktree); }
  catch (error) { return { error: `source tree cannot be represented for shared installs: ${error.message}` }; }
  const declared = declaredEnvironment(config, env);
  if (declared.error) return declared;
  const installEnvDigests = installEnvironmentDigests(declared.values, env);
  const npmVersion = packageManagerVersion(install.bin, run);
  if (!npmVersion) return { error: "could not determine exact npm version" };
  return {
    record: {
      schema_version: SCHEMA_VERSION,
      manager: { name: "npm", version: npmVersion },
      node: { version: process.version, abi: process.versions.modules },
      platform: { os: process.platform, arch: process.arch },
      install_argv: install.args,
      lockfile: { name: path.basename(packageLock), sha256: sha256(lockBytes) },
      source_tree_sha256: sourceHash,
      project_npmrc_sha256: npmConfig.hash,
      declared_env_sha256: declared.values,
      install_env_sha256: installEnvDigests,
    },
  };
}

function treeManifest(root, { source = false, validateEntry } = {}) {
  const rootStat = fs.lstatSync(root);
  if (!source && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) throw new Error("cache tree root must be a real directory");
  const rows = [];
  function visit(current, relative) {
    const names = fs.readdirSync(current).sort();
    for (const name of names) {
      if (source && SKIP_COPY_DIRS.has(name)) continue;
      const absolute = path.join(current, name);
      const rel = relative ? `${relative}/${name}` : name;
      const stat = fs.lstatSync(absolute);
      if (validateEntry) validateEntry(absolute, stat, rel);
      const mode = source ? (stat.isDirectory() ? 0o755 : (stat.mode & 0o111) ? 0o755 : 0o644) : stat.mode & 0o777;
      if (stat.isDirectory()) {
        rows.push({ path: rel, type: "directory", mode });
        visit(absolute, rel);
      } else if (stat.isFile()) {
        if (stat.nlink > 1) throw new Error(`${source ? "hard-linked source file" : "hard-linked file"} is unsupported: ${rel}`);
        const digest = crypto.createHash("sha256");
        const fd = fs.openSync(absolute, "r");
        try {
          const buffer = Buffer.allocUnsafe(1024 * 1024);
          let read;
          while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) digest.update(buffer.subarray(0, read));
        } finally { fs.closeSync(fd); }
        rows.push({ path: rel, type: "file", mode, size: stat.size, sha256: digest.digest("hex") });
      } else if (stat.isSymbolicLink()) {
        if (source) throw new Error(`source symlink is unsupported: ${rel}`);
        const target = fs.readlinkSync(absolute);
        if (path.isAbsolute(target)) throw new Error(`absolute symlink is unsupported: ${rel}`);
        const resolved = path.resolve(path.dirname(absolute), target);
        const relResolved = path.relative(root, resolved);
        if (relResolved.startsWith("..") || path.isAbsolute(relResolved)) throw new Error(`symlink escapes cache entry: ${rel}`);
        try {
          const real = fs.realpathSync(absolute);
          const realRelative = path.relative(root, real);
          if (realRelative.startsWith("..") || path.isAbsolute(realRelative)) throw new Error(`symlink resolves outside cache entry: ${rel}`);
        } catch (error) {
          if (error.code === "ENOENT") throw new Error(`dangling symlink is unsupported: ${rel}`);
          throw error;
        }
        rows.push({ path: rel, type: "symlink", target });
      } else {
        throw new Error(`unsupported ${source ? "source entry" : "filesystem entry in cache"}: ${rel}`);
      }
    }
  }
  visit(root, "");
  return rows;
}

function digestTree(root) {
  return sha256(canonicalJson(treeManifest(root)));
}

function readerMayWrite(target) {
  try { fs.accessSync(target, fs.constants.W_OK); return true; }
  catch (error) { return !["EACCES", "EPERM", "EROFS"].includes(error.code); }
}

function cacheRootBoundaryError(root, { builderUid, readerGid, checkReaderAccess = false }) {
  if (!path.isAbsolute(root)) return "cache root must be an absolute path";
  let current = path.resolve(root);
  let stat;
  try { stat = fs.lstatSync(current); }
  catch { return "cache root must already exist; no host provisioning is performed"; }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return "cache root must be a real directory, not a symlink";
  if (stat.uid !== builderUid || stat.gid !== readerGid) return "cache root owner or reader group does not match host configuration";
  if ((stat.mode & 0o027) !== 0 || (stat.mode & 0o750) !== 0o750) return "cache root must be builder-owned with group read/execute and no group/world write or world access";
  try { fs.readdirSync(current); }
  catch { return "reader cannot list the configured cache root"; }
  while (current !== path.dirname(current)) {
    const child = current;
    current = path.dirname(current);
    try { stat = fs.lstatSync(current); }
    catch { return "cache root ancestor is unavailable"; }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return "cache root path cannot contain symlink or non-directory ancestors";
    const stickyParent = (stat.mode & 0o1000) !== 0;
    const childStat = fs.lstatSync(child);
    const readerMayWriteByMode = (stat.uid !== 0 && stat.uid !== builderUid && (stat.mode & 0o200) !== 0) ||
      (stat.gid === readerGid && (stat.mode & 0o020) !== 0) || (stat.mode & 0o002) !== 0;
    if (readerMayWriteByMode && (!stickyParent || childStat.uid !== builderUid)) return "reader can replace the cache root through a writable ancestor";
    if (checkReaderAccess && readerMayWrite(current) && (!stickyParent || childStat.uid !== builderUid)) return "reader can replace the cache root through a writable ancestor";
  }
  return null;
}

// guard:dependency-cache-service-boundary
function assertReadBoundary(entry, { builderUid, readerGid, installerUid, readerUid = process.geteuid?.() ?? process.getuid?.() }) {
  if (!Number.isInteger(builderUid) || !Number.isInteger(readerGid)) return "cache builderUid and readerGid must be configured";
  if (!Number.isInteger(readerUid)) return "effective reader UID is unavailable";
  if (readerUid === builderUid) return "reader and cache builder use the same UID; read-only modes are not an enforced boundary";
  if (readerUid === installerUid) return "reader cannot use the cache installer identity";
  if (readerUid === 0) return "root readers can bypass the cache write boundary";
  const realUid = process.getuid?.(), realGid = process.getgid?.();
  const effectiveGid = process.getegid?.() ?? realGid;
  // Node accessSync probes real IDs. A set-ID reader cannot rely on its result.
  if ((process.geteuid?.() ?? realUid) !== realUid || effectiveGid !== realGid) return "real and effective cache reader identities differ";
  const groups = new Set([effectiveGid, ...(process.getgroups?.() || [])].filter(Number.isInteger));
  if (!groups.has(readerGid)) return `reader is not a member of configured cache group ${readerGid}`;
  const boundary = assertEntryOwnershipBoundary(entry, { builderUid, readerGid });
  if (boundary) return boundary;
  return readerMayWrite(entry) ? "reader can write the cache entry" : null;
}

// guard:dependency-cache-service-boundary
function assertEntryOwnershipBoundary(entry, { builderUid, readerGid }) {
  let rootStat;
  try { rootStat = fs.lstatSync(entry); }
  catch { return "cache entry is unavailable"; }
  if (rootStat.isSymbolicLink()) return "cache entry cannot be a symbolic link";
  if (rootStat.uid !== builderUid || rootStat.gid !== readerGid) return "cache entry owner or reader group does not match host configuration";
  if ((rootStat.mode & 0o027) !== 0 || (rootStat.mode & 0o550) !== 0o550) return "cache entry permissions do not enforce the reader boundary";
  return null;
}

function verifyEntryContents(entry, expected, config, options = {}) {
  const boundaryError = options.builderVerification
    ? assertEntryOwnershipBoundary(entry, config)
    : assertReadBoundary(entry, { ...config, readerUid: options.readerUid });
  if (boundaryError) return { ok: false, reason: boundaryError };
  let metadataStat;
  let modulesStat;
  try {
    metadataStat = fs.lstatSync(path.join(entry, META_NAME));
    modulesStat = fs.lstatSync(path.join(entry, "node_modules"));
  } catch { return { ok: false, reason: "cache metadata or node_modules is missing" }; }
  if (metadataStat.isSymbolicLink() || !metadataStat.isFile() || modulesStat.isSymbolicLink() || !modulesStat.isDirectory()) {
    return { ok: false, reason: "cache metadata or node_modules has an unsupported filesystem type" };
  }
  if (metadataStat.uid !== config.builderUid || metadataStat.gid !== config.readerGid || (metadataStat.mode & 0o027) !== 0 || (metadataStat.mode & 0o440) !== 0o440) {
    return { ok: false, reason: "cache metadata owner, group, or write boundary is invalid" };
  }
  if (!options.builderVerification && readerMayWrite(path.join(entry, META_NAME))) return { ok: false, reason: "reader can modify cache metadata" };
  const metadata = readJson(path.join(entry, META_NAME));
  if (!metadata || metadata.schema_version !== SCHEMA_VERSION || metadata.key !== expected.key || canonicalJson(metadata.compatibility) !== canonicalJson(expected.record)) {
    return { ok: false, reason: "cache metadata is missing or incompatible" };
  }
  const modulesPath = path.join(entry, "node_modules");
  let treeBoundaryError = null;
  let digest;
  try {
    const manifest = treeManifest(modulesPath, { validateEntry: (target, stat) => {
      if (!treeBoundaryError && (stat.uid !== config.builderUid || stat.gid !== config.readerGid ||
          (!stat.isSymbolicLink() && ((stat.mode & 0o027) !== 0 || (stat.isDirectory() && (stat.mode & 0o550) !== 0o550) ||
            (stat.isFile() && (stat.mode & 0o440) !== 0o440) ||
            (!options.builderVerification && readerMayWrite(target)))))) {
        treeBoundaryError = "cache tree owner, group, or write boundary is invalid";
      }
    } });
    digest = sha256(canonicalJson(manifest));
  } catch (error) {
    return { ok: false, reason: `cache tree cannot be verified: ${error.message}` };
  }
  if (digest !== metadata.tree_sha256) return { ok: false, reason: "cache tree content hash does not match metadata" };
  const modulesRoot = fs.lstatSync(path.join(entry, "node_modules"));
  if (modulesRoot.uid !== config.builderUid || modulesRoot.gid !== config.readerGid || (modulesRoot.mode & 0o027) !== 0 || (modulesRoot.mode & 0o550) !== 0o550) return { ok: false, reason: "cache node_modules root owner, group, or write boundary is invalid" };
  if (!options.builderVerification && readerMayWrite(path.join(entry, "node_modules"))) return { ok: false, reason: "reader can modify the cache tree" };
  if (treeBoundaryError) return { ok: false, reason: treeBoundaryError };
  return { ok: true, metadata };
}

function verifyEntry(entry, expected, config, options = {}) {
  // Reader-boundary bypass is an internal builder-only operation and must not
  // be selectable through the exported verification API.
  return verifyEntryContents(entry, expected, config, { readerUid: options.readerUid });
}

function safeCopySource(source, destination) {
  const excluded = (src) => {
    const rel = path.relative(source, src);
    const parts = rel.split(path.sep);
    return parts.some((part) => SKIP_COPY_DIRS.has(part));
  };
  fs.cpSync(source, destination, {
    recursive: true,
    dereference: false,
    filter: (src) => !excluded(src),
    preserveTimestamps: true,
  });
  const normalize = (root) => {
    for (const name of fs.readdirSync(root)) {
      const target = path.join(root, name);
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink()) throw new Error(`source symlink is unsupported: ${path.relative(destination, target)}`);
      if (stat.isDirectory()) { fs.chmodSync(target, 0o755); normalize(target); }
      else if (stat.isFile()) fs.chmodSync(target, (stat.mode & 0o111) ? 0o755 : 0o644);
      else throw new Error(`unsupported source entry: ${path.relative(destination, target)}`);
    }
  };
  fs.chmodSync(destination, 0o755);
  normalize(destination);
}

function chownTree(root, uid, gid) {
  for (const name of fs.readdirSync(root)) {
    const target = path.join(root, name);
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) throw new Error(`installer staging tree contains an unexpected symlink: ${name}`);
    if (stat.isDirectory()) chownTree(target, uid, gid);
    else fs.chownSync(target, uid, gid);
  }
  fs.chownSync(root, uid, gid);
}

function publishBuild({ source, cacheRoot, key, compatibility, config, declaredEnv, run = spawnSync, prepareInstallerTree = chownTree }) {
  const effectiveUid = process.geteuid?.() ?? process.getuid?.();
  if (!Number.isInteger(effectiveUid) || effectiveUid !== config.builderUid) return { ok: false, reason: "builder command did not run as the configured cache builder UID" };
  if (!Number.isInteger(config.installerUid) || config.installerUid <= 0 || config.installerUid === config.builderUid || !Number.isInteger(config.installerGid)) {
    return { ok: false, reason: "dependency installation requires a separate non-root installer identity" };
  }
  const rootBoundaryError = cacheRootBoundaryError(cacheRoot, config);
  if (rootBoundaryError) return { ok: false, reason: rootBoundaryError };
  const lockDir = path.join(cacheRoot, ".locks");
  try { fs.mkdirSync(lockDir, { mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") return { ok: false, reason: `cannot prepare cache lock directory: ${error.message}` }; }
  const lockPath = path.join(lockDir, `${key}.lock`);
  try { fs.mkdirSync(lockPath, { mode: 0o700 }); }
  catch (error) { return { ok: false, reason: error.code === "EEXIST" ? "another cache builder holds this key; using a private install" : `cannot acquire cache builder lock: ${error.message}` }; }
  const stage = path.join(cacheRoot, `.staging-${key}-${crypto.randomBytes(8).toString("hex")}`);
  const final = path.join(cacheRoot, key);
  let buildRoot = null;
  let failure;
  try {
    if (fs.existsSync(final)) {
      // The builder can verify published ownership, modes, metadata, and bytes,
      // but only the requesting reader can prove its own no-write boundary.
      // The client verifies that boundary again before creating any link.
      const existing = verifyEntryContents(final, { key, record: compatibility }, config, { builderVerification: true });
      return existing.ok ? { ...existing, entry: final } : existing;
    }
    fs.mkdirSync(stage, { mode: 0o700 });
    buildRoot = fs.mkdtempSync(path.join(os.tmpdir(), `coord-cache-build-${key.slice(0, 12)}-`));
    fs.chmodSync(buildRoot, 0o700);
    const buildSource = path.join(buildRoot, "source");
    safeCopySource(source, buildSource);
    if (sourceTreeDigest(buildSource) !== compatibility.source_tree_sha256) return { ok: false, reason: "worktree source changed after compatibility analysis" };
    prepareInstallerTree(buildRoot, config.installerUid, config.installerGid);
    // Do not pass the user's home npm configuration into the isolated build.
    const privateHome = path.join(buildRoot, "home");
    fs.mkdirSync(privateHome, { mode: 0o700 });
    const emptyConfig = path.join(privateHome, "empty.npmrc");
    fs.writeFileSync(emptyConfig, "", { mode: 0o600 });
    prepareInstallerTree(privateHome, config.installerUid, config.installerGid);
    const env = {};
    for (const keyName of BASE_ENV_KEYS) if (process.env[keyName] !== undefined) env[keyName] = process.env[keyName];
    env.HOME = privateHome;
    env.NPM_CONFIG_USERCONFIG = emptyConfig;
    env.NPM_CONFIG_GLOBALCONFIG = emptyConfig;
    for (const [name, digest] of Object.entries(declaredEnv || {})) {
      // The caller passes raw values only in the private command channel. They
      // are never written to metadata; key identity binds only their hashes.
      if (process.env[name] !== undefined && sha256(String(process.env[name])) === digest) env[name] = process.env[name];
    }
    if (canonicalJson(installEnvironmentDigests(declaredEnv, process.env)) !== canonicalJson(compatibility.install_env_sha256 || {})) {
      return { ok: false, reason: "builder environment does not match the compatibility record" };
    }
    const npmCommand = config.npmCommand || "npm";
    const builderNpmVersion = packageManagerVersion(npmCommand, run);
    if (builderNpmVersion !== compatibility.manager?.version) return { ok: false, reason: "builder npm version does not match the compatibility record" };
    const result = run(npmCommand, ["ci"], { cwd: buildSource, env, uid: config.installerUid, gid: config.installerGid, encoding: "utf8", timeout: 15 * 60_000, windowsHide: true, stdio: "pipe" });
    if (!result || result.status !== 0) return { ok: false, reason: `isolated npm ci failed${result?.error ? `: ${result.error.message}` : ` (status ${result?.status ?? "unknown"})`}` };
    const installed = path.join(buildSource, "node_modules");
    if (!fs.existsSync(installed) || !fs.statSync(installed).isDirectory()) return { ok: false, reason: "isolated npm ci did not create node_modules" };
    const sourceTreeHash = digestTree(installed);
    const finalNodeModules = path.join(stage, "node_modules");
    fs.cpSync(installed, finalNodeModules, { recursive: true, dereference: false, verbatimSymlinks: true, preserveTimestamps: true });
    if (digestTree(finalNodeModules) !== sourceTreeHash) return { ok: false, reason: "validated installer output changed during cache promotion" };
    const readonly = (target) => {
      for (const name of fs.readdirSync(target)) {
        const item = path.join(target, name);
        const stat = fs.lstatSync(item);
        if (stat.isSymbolicLink()) {
          if (typeof fs.lchownSync !== "function") throw new Error("host cannot assign group ownership to cache symlinks");
          fs.lchownSync(item, config.builderUid, config.readerGid);
          continue;
        }
        if (stat.isDirectory()) { readonly(item); fs.chmodSync(item, 0o550); }
        else fs.chmodSync(item, (stat.mode & 0o111) ? 0o550 : 0o440);
        fs.chownSync(item, config.builderUid, config.readerGid);
      }
      fs.chmodSync(target, 0o550);
      fs.chownSync(target, config.builderUid, config.readerGid);
    };
    readonly(finalNodeModules);
    const treeHash = sha256(canonicalJson(treeManifest(finalNodeModules)));
    const metadata = { schema_version: SCHEMA_VERSION, key, compatibility, tree_sha256: treeHash, created_at: new Date().toISOString() };
    const metadataPath = path.join(stage, META_NAME);
    fs.writeFileSync(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    fs.chownSync(metadataPath, config.builderUid, config.readerGid);
    fs.chmodSync(metadataPath, 0o440);
    fs.chmodSync(stage, 0o550);
    fs.chownSync(stage, config.builderUid, config.readerGid);
    fs.renameSync(stage, final);
    return { ok: true, entry: final, metadata };
  } catch (error) {
    failure = error;
  } finally {
    try { fs.chmodSync(stage, 0o750); } catch { /* missing or published */ }
    try { fs.rmSync(stage, { recursive: true, force: true }); } catch { /* best effort */ }
    if (buildRoot) try { fs.chmodSync(buildRoot, 0o700); fs.rmSync(buildRoot, { recursive: true, force: true }); } catch { /* best effort */ }
    try { fs.rmdirSync(lockPath); } catch { /* a crash-stale lock is never stolen */ }
  }
  return { ok: false, reason: `cache build failed safely: ${failure?.message ?? String(failure)}` };
}

function runBuilderMode(argv = process.argv.slice(2), deps = {}) {
  if (argv[0] !== "--build-cache-entry") return false;
  const write = deps.write || ((value) => process.stdout.write(value));
  const setExitCode = deps.setExitCode || ((value) => { process.exitCode = value; });
  let payload;
  try { payload = JSON.parse(Buffer.from(argv[1], "base64url").toString("utf8")); }
  catch { write("invalid dependency cache build payload\n"); setExitCode(2); return true; }
  const host = deps.readServiceConfig?.() || readHostServiceConfig();
  if (host.error) {
    write(`${JSON.stringify({ ok: false, reason: host.error })}\n`);
    setExitCode(1);
    return true;
  }
  const service = host.config;
  const effectiveUid = (deps.effectiveUid || (() => process.geteuid?.() ?? process.getuid?.()))();
  const payloadValid = payload && typeof payload === "object" && !Array.isArray(payload) &&
    typeof payload.source === "string" && /^[a-f0-9]{64}$/.test(payload.key || "") &&
    payload.cacheRoot === service.root && payload.builderUid === service.builderUid && payload.readerGid === service.readerGid &&
    payload.declaredEnv && typeof payload.declaredEnv === "object" && !Array.isArray(payload.declaredEnv);
  const serviceScript = path.resolve(deps.serviceScript || process.argv[1] || "");
  const serviceScriptError = deps.validateServiceScript?.(service.serviceScript) ?? rootOwnedPathError(service.serviceScript, true);
  if (!payloadValid || effectiveUid !== service.builderUid || serviceScript !== path.resolve(service.serviceScript) || serviceScriptError ||
      !sourceAllowedByService(payload.source, service.allowedSourceRoots)) {
    write(`${JSON.stringify({ ok: false, reason: "cache service rejected caller identity, source root, or payload boundary" })}\n`);
    setExitCode(1);
    return true;
  }
  const install = detectInstall(payload.source);
  const declaredNames = Object.keys(payload.declaredEnv);
  const compatibilityCheck = compatibilityRecord({
    worktree: payload.source,
    install,
    config: { declaredEnv: declaredNames },
    env: process.env,
    run: (_bin, args, options) => spawnSync(service.npmCommand, args, options),
  });
  if (!compatibilityCheck.record || canonicalJson(compatibilityCheck.record) !== canonicalJson(payload.compatibility) ||
      sha256(canonicalJson(payload.compatibility)) !== payload.key ||
      canonicalJson(payload.declaredEnv) !== canonicalJson(compatibilityCheck.record.declared_env_sha256)) {
    write(`${JSON.stringify({ ok: false, reason: "cache service rejected stale or forged compatibility inputs" })}\n`);
    setExitCode(1);
    return true;
  }
  const result = (deps.publishBuild || publishBuild)({
    source: payload.source,
    cacheRoot: service.root,
    key: payload.key,
    compatibility: compatibilityCheck.record,
    config: service,
    declaredEnv: payload.declaredEnv,
  });
  write(`${JSON.stringify(result)}\n`);
  setExitCode(result.ok ? 0 : 1);
  return true;
}

function privateInstall(worktree, install, run = spawnSync, env = process.env) {
  const result = run(install.bin, install.args, { cwd: worktree, env, encoding: "utf8", timeout: 15 * 60_000, windowsHide: true, stdio: "inherit" });
  return result?.status === 0 ? { ok: true } : { ok: false, reason: `private ${install.name} install failed (status ${result?.status ?? "unknown"})` };
}

function createDependencyInstallCache(deps = {}) {
  const run = deps.spawnSync || spawnSync;
  const readEnv = deps.env || (() => process.env);
  const readServiceConfig = deps.readHostServiceConfig || readHostServiceConfig;
  const checkServiceCommand = deps.hostServiceCommandError || hostServiceCommandError;
  const effectiveUid = deps.effectiveUid || (() => process.geteuid?.() ?? process.getuid?.());
  const readerUid = deps.readerUid || effectiveUid;

  function linkVerifiedEntry(entry, key, record, settings, nodeModules) {
    const verificationOptions = { readerUid: readerUid() };
    let verified = verifyEntry(entry, { key, record }, settings, verificationOptions);
    if (!verified.ok) return verified;
    // Re-check after the test seam / scheduling boundary and immediately before
    // creating the link. The enforced reader boundary prevents reader mutation;
    // this second check also catches a changed entry between initial validation
    // and use (for example, a broken or misconfigured builder boundary).
    deps.beforeCacheLink?.(entry);
    verified = verifyEntry(entry, { key, record }, settings, verificationOptions);
    if (!verified.ok) return verified;
    try {
      // The target is an absolute directory. POSIX ignores the link type.
      fs.symlinkSync(path.join(entry, "node_modules"), nodeModules, "junction");
      return { ok: true, metadata: verified.metadata };
    } catch (error) { return { ok: false, reason: `cache link could not be created: ${error.message}` }; }
  }

  function prepare({ repoCode, worktree, repoConfig, cacheConfig, repoRoot }) {
    if (!repoConfig || repoConfig.dependencyStrategy !== "link-shared") return { status: "unchanged" };
    const install = detectInstall(worktree);
    if (!install) return { status: "private", reason: "no recognized lockfile; existing install behavior is unchanged" };
    const nodeModules = path.join(worktree, "node_modules");
    try {
      const existing = fs.lstatSync(nodeModules);
      // guard:dependency-cache-service-boundary
      if (existing.isSymbolicLink()) return { status: "failed", reason: "worktree node_modules is already a symbolic link; refusing to follow or replace it" };
      if (!existing.isDirectory()) return { status: "failed", reason: "worktree node_modules exists but is not a directory" };
      return { status: "private", reason: "worktree already has a private node_modules install; preserving it" };
    } catch (error) {
      if (error.code !== "ENOENT") return { status: "failed", reason: `cannot inspect worktree node_modules: ${error.message}` };
    }
    const settings = cacheConfig || {};
    const env = readEnv();
    const compatibility = compatibilityRecord({ worktree, install, config: repoConfig, env, run });
    if (compatibility.error) {
      const result = privateInstall(worktree, install, run, env);
      return result.ok ? { status: "private", reason: compatibility.error } : { status: "failed", reason: `${compatibility.error}; ${result.reason}` };
    }
    const record = compatibility.record;
    const key = sha256(canonicalJson(record));
    const root = typeof settings.root === "string" ? path.resolve(settings.root) : settings.root;
    const serviceCommand = settings.serviceCommand;
    const builderUid = settings.builderUid;
    const readerGid = settings.readerGid;
    let reason = null;
    if (typeof root !== "string" || !path.isAbsolute(root)) reason = "absolute host cache root is not configured";
    else if (typeof serviceCommand !== "string" || !path.isAbsolute(serviceCommand)) reason = "host serviceCommand must name one absolute fixed service executable";
    else if (!Number.isInteger(builderUid) || !Number.isInteger(readerGid)) reason = "host builderUid and readerGid are not configured";
    const hostConfigResult = reason ? null : readServiceConfig();
    const service = hostConfigResult?.config;
    if (!reason && hostConfigResult?.error) reason = hostConfigResult.error;
    else if (!reason && (!service || path.resolve(service.root) !== root || service.serviceCommand !== serviceCommand ||
        service.builderUid !== builderUid || service.readerGid !== readerGid)) reason = "project settings do not match the root-owned host cache service configuration";
    else if (!reason) reason = checkServiceCommand(serviceCommand);
    if (!reason && readerUid() === builderUid) reason = "this process has the cache builder identity and cannot safely read its published entries";
    if (!reason && readerUid() === service.installerUid) reason = "reader cannot use the cache installer identity";
    if (!reason && typeof repoRoot !== "string") reason = "product repository root is unavailable for cache boundary validation";
    if (!reason) {
      const resolvedRoot = path.resolve(root);
      const relative = path.relative(path.resolve(repoRoot), resolvedRoot);
      const cacheInsideRepo = relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
      if (cacheInsideRepo) reason = "host cache root must be outside the product repository";
      else {
        reason = cacheRootBoundaryError(resolvedRoot, { builderUid, readerGid, checkReaderAccess: true });
        if (!reason && readerMayWrite(resolvedRoot)) reason = "reader can write the configured cache root";
      }
    }
    if (!reason) {
      const entry = path.join(root, key);
      if (fs.existsSync(entry)) {
        const verified = linkVerifiedEntry(entry, key, record, service, nodeModules);
        if (verified.ok) {
          return { status: "hit", key, source: entry };
        } else reason = verified.reason;
      }
    }
    if (!reason) {
      const payload = {
        source: worktree,
        cacheRoot: root,
        key,
        compatibility: record,
        builderUid,
        readerGid,
        declaredEnv: record.declared_env_sha256,
      };
      const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
      const builderEnv = {};
      for (const keyName of BASE_ENV_KEYS) if (env[keyName] !== undefined) builderEnv[keyName] = env[keyName];
      for (const name of Array.isArray(repoConfig.declaredEnv) ? repoConfig.declaredEnv : []) {
        if (env[name] !== undefined) builderEnv[name] = String(env[name]);
      }
      const result = run(serviceCommand, [encoded], {
        cwd: worktree, env: builderEnv, encoding: "utf8", timeout: 20 * 60_000, windowsHide: true, stdio: "pipe",
      });
      let response = null;
      const lines = String(result?.stdout || "").trim().split(/\r?\n/);
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        try { response = JSON.parse(lines[index]); break; } catch { /* wrapper output before JSON */ }
      }
      if (result?.status === 0 && response?.ok) {
        const expectedEntry = path.join(root, key);
        const verified = response.entry === expectedEntry
          ? linkVerifiedEntry(expectedEntry, key, record, service, nodeModules)
          : { ok: false, reason: "host cache builder returned an unexpected entry path" };
        if (verified.ok) {
          return { status: "built", key, source: response.entry };
        } else reason = verified.reason;
      } else reason = response?.reason || `host cache builder failed (status ${result?.status ?? "unknown"})`;
    }
    const fallback = privateInstall(worktree, install, run, env);
    if (!fallback.ok) return { status: "failed", key, reason: `${reason}; ${fallback.reason}` };
    return { status: "private", key, reason };
  }

  return { prepare };
}

const dependencyInstallCache = createDependencyInstallCache();
function installDependenciesForTicket({ repoCode, worktree, repoRoot }) {
  const { DEFAULT_PATHS } = require("./governance-context.js");
  return dependencyInstallCache.prepare({
    repoCode,
    worktree,
    repoRoot,
    repoConfig: DEFAULT_PATHS.projectConfig.repos?.[repoCode],
    cacheConfig: DEFAULT_PATHS.projectConfig.dependencyInstallCache,
  });
}

module.exports = {
  META_NAME,
  assertReadBoundary,
  cacheRootBoundaryError,
  canonicalJson,
  compatibilityRecord,
  createDependencyInstallCache,
  hostServiceCommandError,
  installDependenciesForTicket,
  readHostServiceConfig,
  detectInstall,
  digestTree,
  packageManagerVersion,
  publishBuild,
  runBuilderMode,
  safeCopySource,
  sourceTreeDigest,
  treeManifest,
  verifyEntry,
};

if (require.main === module) runBuilderMode();
