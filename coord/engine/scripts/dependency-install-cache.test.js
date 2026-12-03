"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const {
  assertReadBoundary,
  compatibilityRecord,
  createDependencyInstallCache,
  detectInstall,
  hostServiceCommandError,
  installDependenciesForTicket,
  readHostServiceConfig,
  runBuilderMode,
  digestTree,
  publishBuild,
  safeCopySource,
  verifyEntry,
} = require("./dependency-install-cache.js");

// Model the host above the test fixtures. Shard and CI workspaces may put
// TMPDIR below group-writable runner directories. The cache itself, its
// fixture parents and its contents keep their actual on-disk metadata.
const temporaryRoot = path.resolve(os.tmpdir());
const hostAncestors = new Set();
for (let current = temporaryRoot; ; current = path.dirname(current)) {
  hostAncestors.add(current);
  if (current === path.dirname(current)) break;
}
const hostStat = fs.lstatSync;
test.before(() => {
  test.mock.method(fs, "lstatSync", (file, ...args) => {
    const stat = hostStat.call(fs, file, ...args);
    if (!hostAncestors.has(file)) return stat;
    const permissions = file === temporaryRoot ? 0o1777 : 0o755;
    return Object.assign(Object.create(stat), { uid: 0, gid: 0, mode: (stat.mode & ~0o7777) | permissions });
  });
});
test.after(() => test.mock.restoreAll());

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coord-install-cache-"));
  t.after(() => {
    const loosen = (target) => {
      let stat;
      try { stat = fs.lstatSync(target); } catch { return; }
      if (stat.isSymbolicLink()) return;
      if (stat.isDirectory()) {
        try { fs.chmodSync(target, 0o750); } catch { /* cleanup continues */ }
        for (const name of fs.readdirSync(target)) loosen(path.join(target, name));
      } else {
        try { fs.chmodSync(target, 0o600); } catch { /* cleanup continues */ }
      }
    };
    loosen(root);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const worktree = path.join(root, "worktree");
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree, "package.json"), JSON.stringify({ name: "fixture", version: "1.0.0", dependencies: { leftpad: "1.3.0" } }));
  fs.writeFileSync(path.join(worktree, "package-lock.json"), JSON.stringify({ name: "fixture", lockfileVersion: 3, packages: { "": { name: "fixture", version: "1.0.0" } } }));
  return { root, worktree };
}

const npmVersion = (_bin, args) => args[0] === "--version" ? { status: 0, stdout: "10.8.2\n" } : { status: 0, stdout: "", stderr: "" };

function seedCacheEntry({ root, worktree }) {
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  fs.chmodSync(cacheRoot, 0o750);
  const uid = process.getuid();
  const gid = process.getgid();
  fs.chownSync(cacheRoot, uid, gid);
  const config = { builderUid: uid, readerGid: gid, installerUid: uid + 2, installerGid: gid };
  const install = { name: "npm", bin: "npm", args: ["ci"] };
  const compatibility = compatibilityRecord({ worktree, install, config: { declaredEnv: [] }, env: process.env, run: npmVersion }).record;
  const key = require("./dependency-install-cache.js").canonicalJson(compatibility);
  const crypto = require("node:crypto");
  const cacheKey = crypto.createHash("sha256").update(key).digest("hex");
  const fakeInstall = (_bin, args, options) => {
    if (args[0] === "--version") return { status: 0, stdout: "10.8.2\n" };
    const sample = path.join(options.cwd, "node_modules", "sample");
    fs.mkdirSync(sample, { recursive: true });
    fs.writeFileSync(path.join(sample, "index.js"), "module.exports = 1;\n");
    const binDir = path.join(options.cwd, "node_modules", ".bin");
    fs.mkdirSync(binDir, { recursive: true });
    const cli = path.join(sample, "cli.js");
    fs.writeFileSync(cli, "#!/bin/sh\necho cache-bin-ok\n", { mode: 0o755 });
    fs.chmodSync(cli, 0o755);
    fs.symlinkSync("../sample/cli.js", path.join(binDir, "sample"));
    return { status: 0, stdout: "", stderr: "" };
  };
  const result = publishBuild({ source: worktree, cacheRoot, key: cacheKey, compatibility, config, run: fakeInstall, prepareInstallerTree: () => {} });
  assert.equal(result.ok, true, result.reason);
  return { cacheRoot, config, compatibility, cacheKey, entry: result.entry, fakeInstall };
}

test("compatibility identity binds lock, npm, Node ABI, platform, args and declared env digests", (t) => {
  const { root, worktree } = fixture(t);
  const env = { PRIVATE_REGISTRY_TENANT: "tenant-a", UNUSED_SECRET: "never-record-this" };
  const config = { declaredEnv: ["PRIVATE_REGISTRY_TENANT"] };
  const first = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] }, config, env, run: npmVersion });
  assert.ok(first.record);
  assert.equal(first.record.manager.version, "10.8.2");
  assert.equal(first.record.node.abi, process.versions.modules);
  assert.equal(first.record.install_argv[0], "ci");
  assert.equal(first.record.declared_env_sha256.PRIVATE_REGISTRY_TENANT.length, 64);
  assert.doesNotMatch(JSON.stringify(first.record), /tenant-a|never-record-this/);

  fs.appendFileSync(path.join(worktree, "package-lock.json"), "\n");
  const changed = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] }, config, env, run: npmVersion });
  assert.notEqual(first.record.lockfile.sha256, changed.record.lockfile.sha256);
  assert.notEqual(first.record.declared_env_sha256.PRIVATE_REGISTRY_TENANT, compatibilityRecord({
    worktree, install: { name: "npm", bin: "npm", args: ["ci"] }, config,
    env: { PRIVATE_REGISTRY_TENANT: "tenant-b" }, run: npmVersion,
  }).record.declared_env_sha256.PRIVATE_REGISTRY_TENANT);
  fs.writeFileSync(path.join(worktree, "install-input.txt"), "input one");
  const sourceChanged = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] }, config, env, run: npmVersion });
  assert.notEqual(changed.record.source_tree_sha256, sourceChanged.record.source_tree_sha256);
});

test("compatibility rejects unreadable, unsupported, or incomplete install inputs", (t) => {
  const { worktree } = fixture(t);
  const install = { name: "npm", bin: "npm", args: ["ci"] };
  const read = (overrides = {}) => compatibilityRecord({ worktree, install, env: {}, run: npmVersion, ...overrides });
  assert.match(read({ install: null }).error, /no supported lockfile/);
  assert.match(read({ install: { name: "pnpm" } }).error, /support npm only/);
  for (const run of [() => null, () => ({ status: 1 }), () => ({ status: 0 }), () => ({ status: 0, stdout: "unknown" })]) {
    assert.match(read({ run }).error, /exact npm version/);
  }
  assert.match(read({ config: { declaredEnv: ["invalid-name"] } }).error, /environment variable names/);
  const packageFile = path.join(worktree, "package.json");
  fs.writeFileSync(packageFile, "{");
  assert.match(read().error, /package.json is missing or invalid/);
  fs.writeFileSync(packageFile, "{}");
  const lockFile = path.join(worktree, "package-lock.json");
  fs.unlinkSync(lockFile);
  assert.match(read().error, /lockfile is unreadable/);
  fs.writeFileSync(lockFile, "{");
  assert.match(read().error, /not valid JSON/);
  for (const lock of [null, { lockfileVersion: 2 }]) {
    fs.writeFileSync(lockFile, JSON.stringify(lock));
    assert.match(read().error, /require npm lockfile version 3/);
  }
  for (const [entry, lockPath, why] of [
    [{ link: true }, "", /<root> uses an unsupported/],
    [{ resolved: "file:local" }, "node_modules/local", /node_modules\/local uses an unsupported/],
    [{ hasInstallScript: true }, "", /<root> has an install/],
    [{ hasInstallScript: true }, "node_modules/script", /node_modules\/script has an install/],
  ]) {
    fs.writeFileSync(lockFile, JSON.stringify({ lockfileVersion: 3, packages: { [lockPath]: entry } }));
    assert.match(read().error, why);
  }
  fs.writeFileSync(lockFile, JSON.stringify({ lockfileVersion: 3 }));
  assert.equal(read().record.lockfile.name, "package-lock.json");
  const shrinkwrap = { lockfileVersion: 3, packages: { ignored: null } };
  fs.writeFileSync(path.join(worktree, "npm-shrinkwrap.json"), JSON.stringify(shrinkwrap));
  assert.equal(read().record.lockfile.name, "npm-shrinkwrap.json");
  const npmrc = path.join(worktree, ".npmrc");
  fs.mkdirSync(npmrc);
  assert.match(read().error, /npmrc is unreadable/);
  fs.rmdirSync(npmrc);
  fs.writeFileSync(npmrc, "# project's npm settings\n; comment\nregistry=https://example.test/\n");
  const before = read().record;
  assert.equal(before.project_npmrc_sha256.length, 64);
  fs.mkdirSync(path.join(worktree, "bin"));
  const script = path.join(worktree, "bin", "setup");
  fs.writeFileSync(script, "fixture", { mode: 0o755 });
  assert.notEqual(read().record.source_tree_sha256, before.source_tree_sha256);
  if (process.platform !== "win32") {
    const linkedScript = path.join(worktree, "link");
    fs.symlinkSync(script, linkedScript);
    assert.match(read().error, /source symlink/);
    fs.unlinkSync(linkedScript);
    fs.linkSync(script, path.join(worktree, "second-name"));
    assert.match(read().error, /hard-linked source/);
  }
});

test("shared compatibility rejects local, workspace, git and credential-bearing dependencies", (t) => {
  const { worktree } = fixture(t);
  const install = { name: "npm", bin: "npm", args: ["ci"] };
  const config = { declaredEnv: [] };
  fs.writeFileSync(path.join(worktree, "package.json"), JSON.stringify({ dependencies: { local: "file:../local" } }));
  assert.match(compatibilityRecord({ worktree, install, config, env: {}, run: npmVersion }).error, /unsupported local or git/);
  fs.writeFileSync(path.join(worktree, "package.json"), JSON.stringify({ dependencies: {} }));
  fs.writeFileSync(path.join(worktree, ".npmrc"), "//registry.example/:_authToken=super-secret\n");
  const result = compatibilityRecord({ worktree, install, config, env: {}, run: npmVersion });
  assert.match(result.error, /credential-bearing .npmrc/);
  assert.doesNotMatch(JSON.stringify(result), /super-secret/);
  fs.unlinkSync(path.join(worktree, ".npmrc"));
  fs.writeFileSync(path.join(worktree, "package.json"), JSON.stringify({ scripts: { postinstall: "node build.js" } }));
  assert.match(compatibilityRecord({ worktree, install, config, env: {}, run: npmVersion }).error, /lifecycle script/);
});

test("private remains the default and link-shared safely falls back when host boundary settings are absent", (t) => {
  const { root, worktree } = fixture(t);
  const calls = [];
  const run = (bin, args, options) => {
    calls.push({ bin, args, cwd: options.cwd });
    return npmVersion(bin, args);
  };
  const cache = createDependencyInstallCache({ spawnSync: run, env: () => ({ PATH: "/usr/bin" }) });
  assert.deepEqual(cache.prepare({ repoCode: "B", worktree, repoRoot: root, repoConfig: { dependencyStrategy: "private" } }), { status: "unchanged" });
  assert.equal(calls.length, 0);
  const result = cache.prepare({
    repoCode: "B", worktree, repoRoot: root,
    repoConfig: { dependencyStrategy: "link-shared", declaredEnv: [] },
    cacheConfig: null,
  });
  assert.equal(result.status, "private");
  assert.match(result.reason, /cache root is not configured/);
  assert.deepEqual(calls.map((call) => call.args), [["--version"], ["ci"]]);
});

test("private install failure is returned with an actionable status and exact runner context", (t) => {
  const { root, worktree } = fixture(t);
  const env = { PATH: "/fake/bin", PRIVATE_REGISTRY: "fixture-only" };
  const calls = [];
  const cache = createDependencyInstallCache({
    spawnSync: (bin, args, options) => {
      calls.push({ bin, args, options });
      if (args[0] === "--version") return { status: 0, stdout: "10.8.2\n" };
      return { status: null, error: Object.assign(new Error("simulated installer timeout"), { code: "ETIMEDOUT" }) };
    },
    env: () => env,
  });

  const result = cache.prepare({ repoCode: "B", worktree, repoRoot: root,
    repoConfig: { dependencyStrategy: "link-shared", declaredEnv: [] }, cacheConfig: null });

  assert.equal(result.status, "failed");
  assert.match(result.key, /^[a-f0-9]{64}$/);
  assert.equal(result.reason, "absolute host cache root is not configured; private npm install failed (status unknown)");
  const installCall = calls.at(-1);
  assert.deepEqual({ bin: installCall.bin, args: installCall.args }, { bin: "npm", args: ["ci"] });
  assert.equal(installCall.options.cwd, worktree);
  assert.equal(installCall.options.env, env);
  assert.equal(installCall.options.timeout, 15 * 60_000);
  assert.equal(installCall.options.stdio, "inherit");
});

test("cache builder receives only declared environment values and fallback survives an unexpected entry path", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  fs.chmodSync(cacheRoot, 0o750);
  fs.chownSync(cacheRoot, process.getuid(), process.getgid());
  const serviceCommand = "/usr/local/libexec/coord-dependency-cache-service";
  const config = { root: cacheRoot, serviceCommand, builderUid: process.getuid(), readerGid: process.getgid() };
  const env = { PATH: "/fake/bin", DECLARED_BUILD_MODE: "test-value", UNDECLARED_SECRET: "do-not-forward" };
  const calls = [];
  t.mock.method(fs, "accessSync", () => { throw Object.assign(new Error("read only"), { code: "EACCES" }); });
  const cache = createDependencyInstallCache({
    spawnSync: (bin, args, options) => {
      calls.push({ bin, args, options });
      if (bin === "npm" && args[0] === "--version") return { status: 0, stdout: "10.8.2\n" };
      if (bin === serviceCommand) return { status: 0, stdout: `${JSON.stringify({ ok: true, entry: path.join(cacheRoot, "wrong-entry") })}\n` };
      return { status: 0, stdout: "" };
    },
    env: () => env,
    effectiveUid: () => process.getuid() + 1,
    readerUid: () => process.getuid() + 1,
    readHostServiceConfig: () => ({ config }),
    hostServiceCommandError: () => null,
  });

  const result = cache.prepare({ repoCode: "B", worktree, repoRoot: worktree,
    repoConfig: { dependencyStrategy: "link-shared", declaredEnv: ["DECLARED_BUILD_MODE", "UNSET_BUILD_MODE"] },
    cacheConfig: { ...config, builderUid: process.getuid(), readerGid: process.getgid() } });

  assert.equal(result.status, "private");
  assert.match(result.reason, /unexpected entry path/);
  const request = calls.find((call) => call.bin === serviceCommand);
  assert.ok(request);
  assert.equal(request.options.env.DECLARED_BUILD_MODE, "test-value");
  assert.equal(Object.hasOwn(request.options.env, "UNSET_BUILD_MODE"), false);
  assert.equal(Object.hasOwn(request.options.env, "UNDECLARED_SECRET"), false);
  assert.deepEqual(calls.at(-1).args, ["ci"], "a rejected builder response falls back to the ordinary private installer");
});

test("cache hit link failure falls back privately without replacing the cache entry", (t) => {
  const source = fixture(t);
  const seeded = seedCacheEntry(source);
  const secondRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coord-install-cache-link-failure-"));
  t.after(() => fs.rmSync(secondRoot, { recursive: true, force: true }));
  const secondWorktree = path.join(secondRoot, "worktree");
  fs.cpSync(source.worktree, secondWorktree, { recursive: true });
  const calls = [];
  t.mock.method(fs, "accessSync", () => { throw Object.assign(new Error("reader is read only"), { code: "EACCES" }); });
  t.mock.method(fs, "symlinkSync", () => { throw Object.assign(new Error("simulated link denial"), { code: "EACCES" }); });
  const serviceCommand = "/usr/local/libexec/coord-dependency-cache-service";
  const cache = createDependencyInstallCache({
    spawnSync: (bin, args) => { calls.push({ bin, args }); return npmVersion(bin, args); },
    env: () => process.env,
    effectiveUid: () => seeded.config.builderUid + 1,
    readerUid: () => seeded.config.builderUid + 1,
    readHostServiceConfig: () => ({ config: { root: seeded.cacheRoot, serviceCommand,
      builderUid: seeded.config.builderUid, readerGid: seeded.config.readerGid } }),
    hostServiceCommandError: () => null,
  });

  const result = cache.prepare({ repoCode: "B", worktree: secondWorktree, repoRoot: secondWorktree,
    repoConfig: { dependencyStrategy: "link-shared", declaredEnv: [] },
    cacheConfig: { root: seeded.cacheRoot, serviceCommand, builderUid: seeded.config.builderUid, readerGid: seeded.config.readerGid } });

  assert.equal(result.status, "private");
  assert.match(result.reason, /cache link could not be created: simulated link denial/);
  assert.deepEqual(calls.map((call) => call.args), [["--version"], ["ci"]]);
  assert.equal(fs.existsSync(path.join(secondWorktree, "node_modules")), false);
  assert.equal(fs.existsSync(path.join(seeded.entry, ".coord-cache.json")), true);
});

test("worktree node_modules symlinks and non-directory entries fail closed without invoking an installer", (t) => {
  for (const kind of ["symlink", "file"]) {
    const { root, worktree } = fixture(t);
    const nodeModules = path.join(worktree, "node_modules");
    if (kind === "symlink") fs.symlinkSync(root, nodeModules);
    else fs.writeFileSync(nodeModules, "not a directory");
    const cache = createDependencyInstallCache({ spawnSync: () => assert.fail("unsafe node_modules must not start an install") });

    const result = cache.prepare({ repoCode: "B", worktree, repoRoot: root,
      repoConfig: { dependencyStrategy: "link-shared", declaredEnv: [] }, cacheConfig: {} });

    assert.equal(result.status, "failed");
    assert.match(result.reason, kind === "symlink" ? /already a symbolic link/ : /not a directory/);
  }
});

test("cache orchestration keeps recognized and private-only worktrees on safe fallback paths", (t) => {
  const noLock = fixture(t);
  fs.unlinkSync(path.join(noLock.worktree, "package-lock.json"));
  const noLockCalls = [];
  const noLockCache = createDependencyInstallCache({ spawnSync: (...args) => { noLockCalls.push(args); return npmVersion(...args); } });
  assert.deepEqual(noLockCache.prepare({ repoCode: "B", worktree: noLock.worktree, repoRoot: noLock.root,
    repoConfig: { dependencyStrategy: "link-shared" }, cacheConfig: {} }),
  { status: "private", reason: "no recognized lockfile; existing install behavior is unchanged" });
  assert.deepEqual(noLockCalls, []);

  const localSpec = fixture(t);
  fs.writeFileSync(path.join(localSpec.worktree, "package.json"), JSON.stringify({ dependencies: { local: "file:../local" } }));
  const localCalls = [];
  const localCache = createDependencyInstallCache({ spawnSync: (bin, args) => {
    localCalls.push(args);
    if (args[0] === "--version") return { status: 0, stdout: "10.8.2\n" };
    return { status: 1, stderr: "simulated private install failure" };
  } });
  const localResult = localCache.prepare({ repoCode: "B", worktree: localSpec.worktree, repoRoot: localSpec.root,
    repoConfig: { dependencyStrategy: "link-shared", declaredEnv: [] }, cacheConfig: {} });
  assert.equal(localResult.status, "failed");
  assert.match(localResult.reason, /unsupported local or git dependency; private npm install failed \(status 1\)/);
  assert.deepEqual(localCalls, [["ci"]]);
});

test("cache service identity and repository boundary refusals run only the private installer", (t) => {
  const cases = [
    { name: "reader is builder", root: (root) => path.join(root, "cache"), builder: (uid) => uid, expected: /builder identity/, defaultReader: true },
    { name: "reader is installer", root: (root) => path.join(root, "cache"), builder: (uid) => uid + 1, installerUid: process.getuid(), expected: /installer identity/ },
    { name: "cache is inside product repository", root: (_root, worktree) => path.join(worktree, "cache"), builder: (uid) => uid + 1, expected: /outside the product repository/ },
  ];
  for (const scenario of cases) {
    const { root, worktree } = fixture(t);
    const cacheRoot = scenario.root(root, worktree);
    fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o750 });
    fs.chmodSync(cacheRoot, 0o750);
    fs.chownSync(cacheRoot, process.getuid(), process.getgid());
    const serviceCommand = "/usr/local/libexec/coord-dependency-cache-service";
    const builderUid = scenario.builder(process.getuid());
    const config = { root: cacheRoot, serviceCommand, builderUid, readerGid: process.getgid() };
    const calls = [];
    t.mock.method(fs, "accessSync", () => { throw Object.assign(new Error("read only"), { code: "EACCES" }); });
    const deps = {
      spawnSync: (bin, args) => { calls.push({ bin, args }); return npmVersion(bin, args); },
      env: () => process.env,
      readHostServiceConfig: () => ({ config: { ...config, installerUid: scenario.installerUid } }),
      hostServiceCommandError: () => null,
    };
    if (!scenario.defaultReader) {
      deps.effectiveUid = () => process.getuid();
      deps.readerUid = deps.effectiveUid;
    }
    const cache = createDependencyInstallCache(deps);
    const geteuidMock = scenario.defaultReader ? t.mock.method(process, "geteuid", () => undefined) : null;
    const result = cache.prepare({ repoCode: "B", worktree, repoRoot: worktree,
      repoConfig: { dependencyStrategy: "link-shared", declaredEnv: [] }, cacheConfig: config });
    geteuidMock?.mock.restore();
    assert.equal(result.status, "private", scenario.name);
    assert.match(result.reason, scenario.expected, scenario.name);
    assert.deepEqual(calls.map((call) => call.args), [["--version"], ["ci"]], scenario.name);
  }
});

test("an invalid cache hit is not linked and falls back through the ordinary private installer", (t) => {
  const source = fixture(t);
  const seeded = seedCacheEntry(source);
  const secondRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coord-install-cache-invalid-hit-"));
  t.after(() => fs.rmSync(secondRoot, { recursive: true, force: true }));
  const secondWorktree = path.join(secondRoot, "worktree");
  fs.cpSync(source.worktree, secondWorktree, { recursive: true });
  const metadataPath = path.join(seeded.entry, ".coord-cache.json");
  const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
  metadata.key = "f".repeat(64);
  fs.chmodSync(metadataPath, 0o640);
  fs.writeFileSync(metadataPath, JSON.stringify(metadata));
  fs.chmodSync(metadataPath, 0o440);
  t.mock.method(fs, "accessSync", () => { throw Object.assign(new Error("reader is read only"), { code: "EACCES" }); });
  const serviceCommand = "/usr/local/libexec/coord-dependency-cache-service";
  const cache = createDependencyInstallCache({
    spawnSync: (_bin, args) => npmVersion(_bin, args),
    env: () => process.env,
    effectiveUid: () => seeded.config.builderUid + 1,
    readerUid: () => seeded.config.builderUid + 1,
    readHostServiceConfig: () => ({ config: { root: seeded.cacheRoot, serviceCommand,
      builderUid: seeded.config.builderUid, readerGid: seeded.config.readerGid } }),
    hostServiceCommandError: () => null,
  });
  const result = cache.prepare({ repoCode: "B", worktree: secondWorktree, repoRoot: secondWorktree,
    repoConfig: { dependencyStrategy: "link-shared", declaredEnv: [] },
    cacheConfig: { root: seeded.cacheRoot, serviceCommand, builderUid: seeded.config.builderUid, readerGid: seeded.config.readerGid } });

  assert.equal(result.status, "private");
  assert.match(result.reason, /metadata is missing or incompatible/);
  assert.equal(fs.existsSync(path.join(secondWorktree, "node_modules")), false);
});

test("cache service schema mismatches refuse shared use and preserve private installation", (t) => {
  t.mock.method(fs, "accessSync", () => { throw Object.assign(new Error("reader is read only"), { code: "EACCES" }); });
  const cases = [
    { name: "missing service command", settings: (config) => ({ ...config, serviceCommand: undefined }), service: null,
      expected: /serviceCommand must name one absolute fixed service executable/ },
    { name: "invalid builder identity", settings: (config) => ({ ...config, builderUid: "root" }), service: null,
      expected: /builderUid and readerGid are not configured/ },
    { name: "host config mismatch", settings: (config) => config,
      service: (config) => ({ ...config, serviceCommand: `${config.serviceCommand}-other` }),
      expected: /do not match the root-owned host cache service configuration/ },
  ];
  for (const scenario of cases) {
    const { root, worktree } = fixture(t);
    const cacheRoot = path.join(root, "cache");
    fs.mkdirSync(cacheRoot, { mode: 0o750 });
    fs.chmodSync(cacheRoot, 0o750);
    fs.chownSync(cacheRoot, process.getuid(), process.getgid());
    const serviceCommand = "/usr/local/libexec/coord-dependency-cache-service";
    const config = { root: cacheRoot, serviceCommand, builderUid: process.getuid(), readerGid: process.getgid() };
    const serviceConfig = scenario.service ? scenario.service(config) : config;
    const calls = [];
    const cache = createDependencyInstallCache({
      spawnSync: (bin, args) => { calls.push({ bin, args }); return npmVersion(bin, args); },
      env: () => process.env,
      effectiveUid: () => process.getuid() + 1,
      readerUid: () => process.getuid() + 1,
      readHostServiceConfig: () => ({ config: serviceConfig }),
      hostServiceCommandError: () => null,
    });
    const result = cache.prepare({ repoCode: "B", worktree, repoRoot: worktree,
      repoConfig: { dependencyStrategy: "link-shared", declaredEnv: [] }, cacheConfig: scenario.settings(config) });
    assert.equal(result.status, "private", scenario.name);
    assert.match(result.reason, scenario.expected, scenario.name);
    assert.deepEqual(calls.map((call) => call.args), [["--version"], ["ci"]], scenario.name);
  }
});

test("cache service output without a response fails closed and reaches the private fallback", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  fs.chmodSync(cacheRoot, 0o750);
  fs.chownSync(cacheRoot, process.getuid(), process.getgid());
  const serviceCommand = "/usr/local/libexec/coord-dependency-cache-service";
  const config = { root: cacheRoot, serviceCommand, builderUid: process.getuid(), readerGid: process.getgid() };
  const calls = [];
  t.mock.method(fs, "accessSync", () => { throw Object.assign(new Error("reader is read only"), { code: "EACCES" }); });
  const cache = createDependencyInstallCache({
    spawnSync: (bin, args, options) => {
      calls.push({ bin, args, options });
      if (bin === "npm" && args[0] === "--version") return { status: 0, stdout: "10.8.2\n" };
      if (bin === serviceCommand) return { status: null };
      return { status: 0, stdout: "" };
    },
    env: () => process.env,
    effectiveUid: () => process.getuid() + 1,
    readerUid: () => process.getuid() + 1,
    readHostServiceConfig: () => ({ config }),
    hostServiceCommandError: () => null,
  });
  const result = cache.prepare({ repoCode: "B", worktree, repoRoot: worktree,
    repoConfig: { dependencyStrategy: "link-shared", declaredEnv: "invalid-config-is-normalized-to-empty" }, cacheConfig: config });

  assert.equal(result.status, "private");
  assert.equal(result.reason, "host cache builder failed (status unknown)");
  const request = calls.find((call) => call.bin === serviceCommand);
  assert.ok(request);
  assert.equal(Object.hasOwn(request.options?.env || {}, "UNDECLARED_SECRET"), false);
  assert.deepEqual(calls.at(-1).args, ["ci"]);
});

test("cache inspection errors refuse installation before reading compatibility inputs", (t) => {
  const { root, worktree } = fixture(t);
  const nodeModules = path.join(worktree, "node_modules");
  const lstat = fs.lstatSync.bind(fs);
  t.mock.method(fs, "lstatSync", (target, ...args) => {
    if (target === nodeModules) throw Object.assign(new Error("simulated inaccessible path"), { code: "EACCES" });
    return lstat(target, ...args);
  });
  const cache = createDependencyInstallCache({ spawnSync: () => assert.fail("inspection failure must not start an installer") });

  const result = cache.prepare({ repoCode: "B", worktree, repoRoot: root,
    repoConfig: { dependencyStrategy: "link-shared", declaredEnv: [] }, cacheConfig: {} });

  assert.equal(result.status, "failed");
  assert.match(result.reason, /cannot inspect worktree node_modules: simulated inaccessible path/);
});

test("running the cache module without a builder command is a safe no-op", () => {
  const modulePath = path.resolve(__dirname, "dependency-install-cache.js");
  assert.equal(execFileSync(process.execPath, [modulePath], { cwd: path.resolve(__dirname, "../../.."), encoding: "utf8" }), "");
});

test("ticket-start cache adapter leaves default repositories on the unchanged private path", (t) => {
  const { root, worktree } = fixture(t);
  assert.deepEqual(installDependenciesForTicket({ repoCode: "B", worktree, repoRoot: root }), { status: "unchanged" });
});

test("install detection recognizes supported lockfiles and leaves unsupported worktrees untouched", (t) => {
  const { worktree } = fixture(t);
  assert.deepEqual(detectInstall(worktree), { name: "npm", bin: "npm", args: ["ci"] });
  fs.unlinkSync(path.join(worktree, "package-lock.json"));
  fs.writeFileSync(path.join(worktree, "npm-shrinkwrap.json"), "{}");
  assert.equal(detectInstall(worktree).name, "npm");
  fs.unlinkSync(path.join(worktree, "npm-shrinkwrap.json"));
  fs.writeFileSync(path.join(worktree, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  assert.equal(detectInstall(worktree).name, "pnpm");
  fs.unlinkSync(path.join(worktree, "pnpm-lock.yaml"));
  fs.writeFileSync(path.join(worktree, "yarn.lock"), "# frozen\n");
  assert.equal(detectInstall(worktree).name, "yarn");
  fs.unlinkSync(path.join(worktree, "yarn.lock"));
  assert.equal(detectInstall(worktree), null);
});

test("existing private node_modules is preserved and unsupported dependency topology falls back privately", (t) => {
  const { root, worktree } = fixture(t);
  const nodeModules = path.join(worktree, "node_modules");
  fs.mkdirSync(nodeModules);
  fs.writeFileSync(path.join(nodeModules, "private-install"), "owned by this worktree");
  const calls = [];
  const cache = createDependencyInstallCache({ spawnSync: (_bin, args) => { calls.push(args); return npmVersion(_bin, args); } });
  const existing = cache.prepare({ repoCode: "B", worktree, repoRoot: root,
    repoConfig: { dependencyStrategy: "link-shared" }, cacheConfig: {} });
  assert.equal(existing.status, "private");
  assert.match(existing.reason, /already has a private/);
  assert.equal(fs.readFileSync(path.join(nodeModules, "private-install"), "utf8"), "owned by this worktree");
  assert.deepEqual(calls, []);

  fs.rmSync(nodeModules, { recursive: true });
  fs.writeFileSync(path.join(worktree, "package.json"), JSON.stringify({ dependencies: { local: "file:../local" } }));
  const fallback = cache.prepare({ repoCode: "B", worktree, repoRoot: root,
    repoConfig: { dependencyStrategy: "link-shared", declaredEnv: [] }, cacheConfig: {} });
  assert.equal(fallback.status, "private");
  assert.match(fallback.reason, /unsupported local or git/);
  assert.deepEqual(calls, [["ci"]]);
});

test("link-shared falls back privately when the product repository root is unavailable", (t) => {
  const { root, worktree } = fixture(t);
  const calls = [];
  const cache = createDependencyInstallCache({ spawnSync: (bin, args, options) => {
    calls.push(args);
    return npmVersion(bin, args);
  }, env: () => ({ PATH: "/usr/bin" }), readHostServiceConfig: () => ({ config: {
    root, serviceCommand: "/usr/local/libexec/coord-dependency-cache-service",
    builderUid: (process.getuid?.() ?? 0) + 1, readerGid: process.getgid?.() ?? 0,
  } }), hostServiceCommandError: () => null });
  const result = cache.prepare({ repoCode: "X", worktree, repoRoot: null, repoConfig: { dependencyStrategy: "link-shared" }, cacheConfig: {
    root,
    serviceCommand: "/usr/local/libexec/coord-dependency-cache-service",
    builderUid: (process.getuid?.() ?? 0) + 1,
    readerGid: process.getgid?.() ?? 0,
  } });
  assert.equal(result.status, "private");
  assert.match(result.reason, /repository root is unavailable/);
  assert.deepEqual(calls.at(-1), ["ci"]);
});

test("link-shared falls back privately when the root-owned service config is absent", (t) => {
  const { root, worktree } = fixture(t);
  const calls = [];
  const cache = createDependencyInstallCache({
    spawnSync: (_bin, args) => { calls.push(args); return npmVersion(_bin, args); },
    env: () => process.env,
    readHostServiceConfig: () => ({ error: "host-owned dependency cache service config is not provisioned" }),
  });
  const result = cache.prepare({
    repoCode: "B", worktree, repoRoot: worktree,
    repoConfig: { dependencyStrategy: "link-shared", declaredEnv: [] },
    cacheConfig: { root: path.join(root, "cache"), builderUid: 0, readerGid: process.getgid(), serviceCommand: "/usr/local/libexec/coord-dependency-cache-service" },
  });
  assert.equal(result.status, "private");
  assert.match(result.reason, /host-owned dependency cache service config is not provisioned/);
  assert.deepEqual(calls.at(-1), ["ci"]);
  assert.match(hostServiceCommandError(["/usr/bin/node", "untrusted.js"]), /one absolute fixed service path/);
});

test("fixed builder service rejects caller-supplied source paths outside its allowed roots", (t) => {
  const { root } = fixture(t);
  const serviceScript = "/usr/local/libexec/coord-dependency-cache-builder.js";
  const payload = {
    source: "/etc",
    cacheRoot: path.join(root, "cache"),
    builderUid: 0,
    readerGid: 2202,
    key: "a".repeat(64),
    compatibility: {},
    declaredEnv: {},
  };
  let output = "";
  let exitCode = 0;
  const handled = runBuilderMode(["--build-cache-entry", Buffer.from(JSON.stringify(payload)).toString("base64url")], {
    readServiceConfig: () => ({ config: {
      root: payload.cacheRoot, builderUid: 0, readerGid: payload.readerGid, serviceCommand: "/usr/local/libexec/coord-dependency-cache-service",
      serviceScript, npmCommand: "/usr/bin/npm", installerUid: 2203, installerGid: 2203, allowedSourceRoots: [root],
    } }),
    effectiveUid: () => 0,
    serviceScript,
    validateServiceScript: () => false,
    publishBuild: () => { throw new Error("forged source must not reach promotion"); },
    write: (value) => { output += value; },
    setExitCode: (value) => { exitCode = value; },
  });
  assert.equal(handled, true);
  assert.equal(exitCode, 1);
  assert.match(output, /rejected caller identity, source root, or payload boundary/);
});

test("builder mode emits a fail-closed response when service configuration is unavailable", () => {
  let output = "";
  let exitCode;
  const payload = Buffer.from(JSON.stringify({})).toString("base64url");
  const handled = runBuilderMode(["--build-cache-entry", payload], {
    readServiceConfig: () => ({ error: "host-owned dependency cache service config is not provisioned" }),
    write: (value) => { output += value; },
    setExitCode: (value) => { exitCode = value; },
  });
  assert.equal(handled, true);
  assert.equal(exitCode, 1);
  assert.deepEqual(JSON.parse(output), { ok: false, reason: "host-owned dependency cache service config is not provisioned" });
});

test("builder mode reads the fixed system service configuration when no test reader is supplied", (t) => {
  let output = "";
  let exitCode;
  const payload = Buffer.from(JSON.stringify({})).toString("base64url");
  const handled = runBuilderMode(["--build-cache-entry", payload], {
    write: (value) => { output += value; }, setExitCode: (value) => { exitCode = value; },
    publishBuild: () => { throw new Error("invalid payload must not publish"); },
  });
  assert.equal(handled, true);
  assert.equal(exitCode, 1);
  assert.equal(JSON.parse(output).ok, false);
});

test("builder mode uses its production output and exit-code defaults for malformed payloads", (t) => {
  let output = "";
  const previousExitCode = process.exitCode;
  t.mock.method(process.stdout, "write", (value) => { output += String(value); return true; });
  try {
    assert.equal(runBuilderMode(["--build-cache-entry", "not-base64-json"]), true);
    assert.equal(process.exitCode, 2);
    assert.match(output, /invalid dependency cache build payload/);
  } finally {
    process.exitCode = previousExitCode;
  }
});

test("builder mode checks the actual effective identity before accepting service work", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  const serviceScript = path.join(root, "coord-dependency-cache-builder.js");
  const service = { root: cacheRoot, serviceCommand: path.join(root, "coord-dependency-cache-service"), serviceScript,
    builderUid: process.getuid(), readerGid: process.getgid(), installerUid: process.getuid() + 1,
    installerGid: process.getgid(), npmCommand: "/usr/bin/npm", allowedSourceRoots: [root] };
  const payload = { source: worktree, cacheRoot, key: "a".repeat(64), builderUid: service.builderUid,
    readerGid: service.readerGid, declaredEnv: {}, compatibility: {} };
  let output = "";
  let exitCode;
  const handled = runBuilderMode(["--build-cache-entry", Buffer.from(JSON.stringify(payload)).toString("base64url")], {
    readServiceConfig: () => ({ config: service }), serviceScript,
    validateServiceScript: () => "fixed service script ownership is invalid",
    write: (value) => { output += value; }, setExitCode: (value) => { exitCode = value; },
    publishBuild: () => { throw new Error("invalid service identity must not publish"); },
  });
  assert.equal(handled, true);
  assert.equal(exitCode, 1);
  assert.match(output, /rejected caller identity, source root, or payload boundary/);
});

test("builder mode ignores unrelated process arguments without output", (t) => {
  let output = "";
  const handled = runBuilderMode(["--help"], { write: (value) => { output += value; } });
  assert.equal(handled, false);
  assert.equal(output, "");
});

test("builder mode rejects malformed payload variants before publication", (t) => {
  const { root, worktree } = fixture(t);
  const serviceScript = path.resolve(process.argv[1] || "");
  const service = { root: path.join(root, "cache"), serviceCommand: path.join(root, "coord-dependency-cache-service"),
    serviceScript, builderUid: process.getuid(), readerGid: process.getgid(), installerUid: process.getuid() + 1,
    installerGid: process.getgid(), npmCommand: "/definitely/missing/cache-test-npm", allowedSourceRoots: [root] };
  const payload = { source: worktree, cacheRoot: service.root, key: "a".repeat(64), compatibility: {},
    builderUid: service.builderUid, readerGid: service.readerGid, declaredEnv: {} };
  const variants = [null, [], { ...payload, source: 42 }, { ...payload, key: "not-a-key" },
    { source: payload.source, cacheRoot: payload.cacheRoot, compatibility: {}, builderUid: payload.builderUid,
      readerGid: payload.readerGid, declaredEnv: {} },
    { ...payload, declaredEnv: null },
    { ...payload, cacheRoot: path.join(root, "other-cache") }, { ...payload, builderUid: service.builderUid + 1 },
    { ...payload, readerGid: service.readerGid + 1 }, { ...payload, declaredEnv: [] }];
  for (const variant of variants) {
    let output = "";
    let exitCode;
    const handled = runBuilderMode(["--build-cache-entry", Buffer.from(JSON.stringify(variant)).toString("base64url")], {
      readServiceConfig: () => ({ config: service }), effectiveUid: () => service.builderUid,
      validateServiceScript: () => false,
      publishBuild: () => { throw new Error("malformed payload must not publish"); },
      write: (value) => { output += value; }, setExitCode: (value) => { exitCode = value; },
    });
    assert.equal(handled, true);
    assert.equal(exitCode, 1);
    assert.match(output, /rejected caller identity, source root, or payload boundary/);
  }
});

test("builder mode uses the process script fallback and root-owned path validator", (t) => {
  const { root, worktree } = fixture(t);
  const serviceScript = path.resolve(process.argv[1] || "");
  const service = { root: path.join(root, "cache"), serviceCommand: path.join(root, "coord-dependency-cache-service"),
    serviceScript, builderUid: process.getuid(), readerGid: process.getgid(), installerUid: process.getuid() + 1,
    installerGid: process.getgid(), npmCommand: "/definitely/missing/cache-test-npm", allowedSourceRoots: [root] };
  const payload = { source: worktree, cacheRoot: service.root, key: "a".repeat(64), compatibility: {},
    builderUid: service.builderUid, readerGid: service.readerGid, declaredEnv: {} };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  let output = "";
  let exitCode;
  t.mock.method(process, "geteuid", () => undefined);
  runBuilderMode(["--build-cache-entry", encoded], {
    readServiceConfig: () => ({ config: service }),
    validateServiceScript: () => false,
    publishBuild: () => { throw new Error("stale compatibility must not publish"); },
    write: (value) => { output += value; }, setExitCode: (value) => { exitCode = value; },
  });
  assert.equal(exitCode, 1);
  assert.match(output, /stale or forged compatibility inputs/);

  const originalScriptArg = process.argv[1];
  process.argv[1] = "";
  try {
    output = "";
    exitCode = null;
    runBuilderMode(["--build-cache-entry", encoded], {
      readServiceConfig: () => ({ config: { ...service, serviceScript: path.resolve("") } }),
      effectiveUid: () => service.builderUid, validateServiceScript: () => false,
      publishBuild: () => { throw new Error("invalid compatibility must not publish"); },
      write: (value) => { output += value; }, setExitCode: (value) => { exitCode = value; },
    });
  } finally {
    process.argv[1] = originalScriptArg;
  }
  assert.equal(exitCode, 1);
  assert.match(output, /stale or forged compatibility inputs/);

  const missingScriptService = { ...service, serviceScript: path.join(root, "missing-builder-script") };
  output = "";
  exitCode = null;
  runBuilderMode(["--build-cache-entry", encoded], {
    readServiceConfig: () => ({ config: missingScriptService }), effectiveUid: () => service.builderUid,
    serviceScript: missingScriptService.serviceScript,
    publishBuild: () => { throw new Error("missing service script must not publish"); },
    write: (value) => { output += value; }, setExitCode: (value) => { exitCode = value; },
  });
  assert.equal(exitCode, 1);
  assert.match(output, /rejected caller identity, source root, or payload boundary/);
});

test("host service configuration accepts only a root-owned schema and fixed service paths", (t) => {
  const { root } = fixture(t);
  const configPath = path.join(root, "host-config.json");
  const serviceCommand = path.join(root, "coord-dependency-cache-service");
  const serviceScript = path.join(root, "coord-dependency-cache-builder.js");
  const npmCommand = path.join(root, "npm");
  const config = { root: path.join(root, "cache"), serviceCommand, serviceScript, npmCommand,
    builderUid: 0, readerGid: 2202, installerUid: 2203, installerGid: 2203, allowedSourceRoots: [root] };
  fs.writeFileSync(configPath, JSON.stringify(config));
  const makeStat = ({ file = false, executable = false } = {}) => ({ uid: 0, gid: 0,
    mode: file ? (executable ? 0o100755 : 0o100440) : 0o040755,
    isSymbolicLink: () => false, isDirectory: () => !file, isFile: () => file });
  const files = new Set([configPath, serviceCommand, serviceScript, npmCommand].map((item) => path.resolve(item)));
  assert.match(readHostServiceConfig(path.join(root, "absent.json")).error, /not provisioned/);
  assert.match(hostServiceCommandError(path.join(root, "absent-service")), /unavailable/);
  t.mock.method(fs, "lstatSync", (target, ...args) => files.has(path.resolve(target))
    ? makeStat({ file: true, executable: target !== configPath }) : makeStat());
  try {
    assert.deepEqual(readHostServiceConfig(configPath), { config });
    assert.equal(hostServiceCommandError(serviceCommand), null);
    assert.match(hostServiceCommandError(path.join(root, "directory-not-service")), /root-owned executable/);
    fs.writeFileSync(configPath, "invalid JSON");
    assert.match(readHostServiceConfig(configPath).error, /invalid schema/);
    for (const change of [{ root: 7 }, { serviceCommand: null }, { serviceScript: "relative" }, { npmCommand: {} },
      { builderUid: 9 }, { readerGid: -1 }, { readerGid: null }, { installerUid: 0 }, { installerUid: null },
      { installerGid: -1 }, { installerGid: null }, { serviceCommand: npmCommand }, { serviceScript: npmCommand },
      { allowedSourceRoots: null }, { allowedSourceRoots: [3] }]) {
      fs.writeFileSync(configPath, JSON.stringify({ ...config, ...change }));
      assert.match(readHostServiceConfig(configPath).error, /invalid schema or identity boundary/);
    }
    fs.writeFileSync(configPath, JSON.stringify({ ...config, npmCommand: root }));
    assert.match(readHostServiceConfig(configPath).error, /root-owned executable/);
    assert.match(hostServiceCommandError("relative-service"), /absolute fixed service path/);
  } finally {
    t.mock.restoreAll();
  }
});

test("host service validates file permissions and every ancestor including the filesystem root", (t) => {
  const { root } = fixture(t);
  const service = path.join(root, "service");
  const stat = (file, uid = 0, mode = 0o755) => ({ uid, mode, isFile: () => file, isDirectory: () => !file });
  let changed;
  const target = () => hostServiceCommandError(service);
  t.mock.method(fs, "lstatSync", (file) => {
    if (changed?.path === file) {
      if (changed.stat === null) throw new Error("ancestor disappeared");
      return changed.stat;
    }
    return stat(file === service);
  });
  try {
    changed = { path: service, stat: stat(false) };
    assert.match(readHostServiceConfig(service).error, /non-writable regular file/);
    for (const bad of [stat(true, 9), stat(true, 0, 0o777), stat(true, 0, 0o644)]) {
      changed = { path: service, stat: bad };
      assert.match(target(), /root-owned executable/);
    }
    for (const bad of [stat(true), stat(false, 9)]) {
      changed = { path: root, stat: bad };
      assert.match(target(), /ancestor/);
    }
    changed = { path: root, stat: null };
    assert.match(target(), /ancestor is unavailable/);
    changed = { path: path.parse(root).root, stat: stat(false, 0, 0o777) };
    assert.match(target(), /replaceable/);
    changed = { path: root, stat: stat(false, 0, 0o1777) };
    assert.equal(target(), null);
    assert.match(hostServiceCommandError(root + "/../service"), /normalized/);
  } finally { t.mock.restoreAll(); }
});

test("builder mode accepts an allowed source only after rederiving compatibility inputs", (t) => {
  const { root, worktree } = fixture(t);
  const serviceCommand = path.join(root, "coord-dependency-cache-service");
  const serviceScript = path.join(root, "coord-dependency-cache-builder.js");
  const npmCommand = path.join(root, "npm");
  fs.writeFileSync(npmCommand, "#!/bin/sh\nprintf '10.8.2\\n'\n", { mode: 0o755 });
  fs.chmodSync(npmCommand, 0o755);
  const install = { name: "npm", bin: "npm", args: ["ci"] };
  const compatibility = compatibilityRecord({ worktree, install, config: { declaredEnv: [] }, env: process.env, run: npmVersion }).record;
  const key = require("node:crypto").createHash("sha256").update(require("./dependency-install-cache.js").canonicalJson(compatibility)).digest("hex");
  const payload = { source: worktree, cacheRoot: path.join(root, "cache"), key, compatibility,
    builderUid: 0, readerGid: 2202, declaredEnv: {} };
  const service = { root: payload.cacheRoot, builderUid: 0, readerGid: 2202, installerUid: 2203, installerGid: 2203,
    serviceCommand, serviceScript, npmCommand, allowedSourceRoots: [root] };
  let output = "";
  let exitCode = null;
  let published = null;
  const handled = runBuilderMode(["--build-cache-entry", Buffer.from(JSON.stringify(payload)).toString("base64url")], {
    readServiceConfig: () => ({ config: service }), effectiveUid: () => service.builderUid,
    serviceScript, validateServiceScript: () => false,
    publishBuild: (args) => { published = args; return { ok: true, entry: path.join(service.root, key) }; },
    write: (value) => { output += value; }, setExitCode: (value) => { exitCode = value; },
  });
  assert.equal(handled, true);
  assert.equal(exitCode, 0, output);
  assert.equal(published.source, worktree);
  assert.equal(published.compatibility.source_tree_sha256, compatibility.source_tree_sha256);
  assert.match(output, /"ok":true/);

  // Exercise the real publication path with an unavailable store.
  const hostService = { ...service, builderUid: process.getuid(), readerGid: process.getgid() };
  const unavailable = { ...payload, builderUid: hostService.builderUid, readerGid: hostService.readerGid };
  let failure;
  runBuilderMode(["--build-cache-entry", Buffer.from(JSON.stringify(unavailable)).toString("base64url")], {
    readServiceConfig: () => ({ config: hostService }), effectiveUid: () => hostService.builderUid,
    serviceScript, validateServiceScript: () => false,
    write: value => { failure = JSON.parse(value); }, setExitCode: value => assert.equal(value, 1),
  });
  assert.equal(failure.ok, false);
  assert.match(failure.reason, /cache root/);

  const refuseSource = (source, allowedSourceRoots) => {
    let response;
    runBuilderMode(["--build-cache-entry", Buffer.from(JSON.stringify({ ...payload, source })).toString("base64url")], {
      readServiceConfig: () => ({ config: { ...service, allowedSourceRoots } }), effectiveUid: () => service.builderUid,
      serviceScript, validateServiceScript: () => false, publishBuild: () => assert.fail("ineligible source"),
      write: value => { response = JSON.parse(value); }, setExitCode: value => assert.equal(value, 1),
    });
    assert.match(response.reason, /source root/);
  };
  const missing = path.join(root, "missing");
  refuseSource(missing, [root]);
  refuseSource(npmCommand, [root]);
  refuseSource(worktree, [missing]);
  const realpath = fs.realpathSync;
  const mockRealpath = t.mock.method(fs, "realpathSync", file => {
    if (file === worktree) throw new Error("source moved during check");
    return realpath(file);
  });
  try { refuseSource(worktree, [root]); }
  finally { mockRealpath.mock.restore(); }

  const forgedPayload = { ...payload, compatibility: { ...compatibility,
    manager: { ...compatibility.manager, version: "0.0.0-forged" } } };
  let forgedOutput = "";
  let forgedExit = null;
  const rejected = runBuilderMode(["--build-cache-entry", Buffer.from(JSON.stringify(forgedPayload)).toString("base64url")], {
    readServiceConfig: () => ({ config: service }), effectiveUid: () => service.builderUid,
    serviceScript, validateServiceScript: () => false,
    publishBuild: () => { throw new Error("forged compatibility must not reach publication"); },
    write: (value) => { forgedOutput += value; }, setExitCode: (value) => { forgedExit = value; },
  });
  assert.equal(rejected, true);
  assert.equal(forgedExit, 1);
  assert.match(forgedOutput, /rejected stale or forged compatibility inputs/);
});

test("private fallback rejects a pre-existing worktree symlink without following it", (t) => {
  const { root, worktree } = fixture(t);
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "sentinel"), "safe");
  fs.symlinkSync(outside, path.join(worktree, "node_modules"), "dir");
  const calls = [];
  const cache = createDependencyInstallCache({ spawnSync: (bin, args, options) => {
    calls.push(args);
    if (args[0] === "--version") return { status: 0, stdout: "10.8.2\n" };
    throw new Error("must not run installer");
  } });
  const result = cache.prepare({ repoCode: "B", worktree, repoRoot: root, repoConfig: { dependencyStrategy: "link-shared" }, cacheConfig: {} });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /already a symbolic link/);
  assert.deepEqual(calls, []);
  assert.equal(fs.readFileSync(path.join(outside, "sentinel"), "utf8"), "safe");
});

test("tree digest detects content changes and rejects escaping or dangling symlinks", (t) => {
  const { root } = fixture(t);
  const tree = path.join(root, "tree");
  fs.mkdirSync(tree);
  fs.writeFileSync(path.join(tree, "a.txt"), "one");
  fs.writeFileSync(path.join(tree, ".coord-cache.json"), "installed package data one");
  const original = digestTree(tree);
  fs.writeFileSync(path.join(tree, "a.txt"), "two");
  assert.notEqual(original, digestTree(tree));
  const withInstalledMetadata = digestTree(tree);
  fs.writeFileSync(path.join(tree, ".coord-cache.json"), "installed package data two");
  assert.notEqual(withInstalledMetadata, digestTree(tree), "a package-owned .coord-cache.json inside node_modules is content-hashed");
  fs.symlinkSync("../../outside", path.join(tree, "escape"));
  assert.throws(() => digestTree(tree), /symlink escapes/);
  fs.unlinkSync(path.join(tree, "escape"));
  fs.symlinkSync(path.join(root, "outside"), path.join(tree, "absolute"));
  assert.throws(() => digestTree(tree), /absolute symlink/);
  fs.unlinkSync(path.join(tree, "absolute"));
  fs.symlinkSync("missing", path.join(tree, "dangling"));
  assert.throws(() => digestTree(tree), /dangling symlink/);
  fs.unlinkSync(path.join(tree, "dangling"));
  assert.throws(() => digestTree(path.join(tree, "a.txt")), /real directory/);
  fs.linkSync(path.join(tree, "a.txt"), path.join(tree, "alias"));
  assert.throws(() => digestTree(tree), /hard-linked/);
  fs.unlinkSync(path.join(tree, "alias"));
  fs.symlinkSync("b", path.join(tree, "a"));
  fs.symlinkSync(path.join(tree, "../outside-file"), path.join(tree, "b"));
  fs.writeFileSync(path.join(root, "outside-file"), "fixture");
  assert.throws(() => digestTree(tree), /resolves outside/);
});

test("tree fingerprints reject unsupported file types before consuming their bytes", (t) => {
  const { worktree } = fixture(t);
  const input = path.join(worktree, "non-regular");
  fs.writeFileSync(input, "");
  const lstat = fs.lstatSync;
  const stub = t.mock.method(fs, "lstatSync", (target, ...args) => {
    const stat = lstat(target, ...args);
    if (target === input) stat.isFile = () => false;
    return stat;
  });
  try {
    assert.match(compatibilityRecord({ worktree, install: detectInstall(worktree), config: {}, env: {}, run: npmVersion }).error,
      /unsupported source entry: non-regular/);
    assert.throws(() => digestTree(worktree), /unsupported filesystem entry in cache: non-regular/);
  } finally { stub.mock.restore(); }
});

test("source copy excludes git/runtime/install state and refuses source symlinks", (t) => {
  const { root, worktree } = fixture(t);
  fs.mkdirSync(path.join(worktree, ".git"));
  fs.writeFileSync(path.join(worktree, ".git", "config"), "private");
  fs.mkdirSync(path.join(worktree, "node_modules"));
  fs.writeFileSync(path.join(worktree, "node_modules", "ignored"), "ignored");
  fs.writeFileSync(path.join(worktree, "tool.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.chmodSync(path.join(worktree, "tool.sh"), 0o755);
  fs.mkdirSync(path.join(worktree, "source-directory"));
  fs.writeFileSync(path.join(worktree, "source-directory", "ordinary.txt"), "ordinary\n");
  const copy = path.join(root, "copy");
  safeCopySource(worktree, copy);
  assert.equal(fs.existsSync(path.join(copy, "package.json")), true);
  assert.equal((fs.statSync(path.join(copy, "tool.sh")).mode & 0o111) !== 0, true);
  assert.equal(fs.statSync(path.join(copy, "source-directory")).mode & 0o777, 0o755);
  assert.equal(fs.existsSync(path.join(copy, ".git")), false);
  assert.equal(fs.existsSync(path.join(copy, "node_modules")), false);
  fs.symlinkSync("package.json", path.join(worktree, "link"));
  assert.throws(() => safeCopySource(worktree, path.join(root, "copy-with-link")), /source symlink is unsupported/);
  fs.unlinkSync(path.join(worktree, "link"));
  fs.linkSync(path.join(worktree, "package.json"), path.join(worktree, "hard-link"));
  const result = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] },
    config: { declaredEnv: [] }, env: process.env, run: npmVersion });
  assert.match(result.error, /hard-linked source file is unsupported/);
});

test("builder publishes atomically, leaves a verified digest, and refuses a held per-key lock", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  fs.mkdirSync(path.join(cacheRoot, ".locks"), { mode: 0o700 });
  const config = { builderUid: process.getuid(), readerGid: process.getgid(), installerUid: process.getuid() + 2, installerGid: process.getgid(), npmCommand: "npm" };
  const compatibility = compatibilityRecord({
    worktree,
    install: { name: "npm", bin: "npm", args: ["ci"] },
    config: { declaredEnv: [] },
    env: process.env,
    run: npmVersion,
  }).record;
  let installerCredentials = null;
  const fakeInstall = (_bin, args, options) => {
    if (args[0] === "--version") return { status: 0, stdout: "10.8.2\n", stderr: "" };
    assert.deepEqual(args, ["ci"]);
    installerCredentials = { uid: options.uid, gid: options.gid };
    const nodeModules = path.join(options.cwd, "node_modules", "sample");
    fs.mkdirSync(nodeModules, { recursive: true });
    fs.writeFileSync(path.join(nodeModules, "index.js"), "module.exports = 1;\n");
    fs.mkdirSync(path.join(options.cwd, "node_modules", ".bin"));
    fs.symlinkSync("../sample/index.js", path.join(options.cwd, "node_modules", ".bin", "sample"));
    return { status: 0, stdout: "", stderr: "" };
  };
  const key = "a".repeat(64);
  const result = publishBuild({ source: worktree, cacheRoot, key, compatibility, config, declaredEnv: {}, run: fakeInstall, prepareInstallerTree: () => {} });
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(installerCredentials, { uid: config.installerUid, gid: config.installerGid }, "npm must run as the isolated installer identity, not the cache builder");
  assert.equal(fs.existsSync(path.join(result.entry, "node_modules", "sample", "index.js")), true);
  assert.equal(fs.readlinkSync(path.join(result.entry, "node_modules", ".bin", "sample")), "../sample/index.js");
  const verified = verifyEntry(result.entry, { key, record: compatibility }, config);
  assert.equal(verified.ok, false);
  assert.match(verified.reason, /same UID/);
  t.mock.method(fs, "accessSync", () => { throw Object.assign(new Error("reader is read-only"), { code: "EACCES" }); });
  const asReader = verifyEntry(result.entry, { key, record: compatibility }, config, { readerUid: process.getuid() + 1 });
  assert.equal(asReader.ok, true, asReader.reason);
  const asInstaller = verifyEntry(result.entry, { key, record: compatibility }, config, { readerUid: config.installerUid });
  assert.match(asInstaller.reason, /installer identity/);
  const cachedFile = path.join(result.entry, "node_modules", "sample", "index.js");
  fs.chmodSync(cachedFile, 0o640);
  fs.writeFileSync(cachedFile, "module.exports = 2;\n");
  fs.chmodSync(cachedFile, 0o440);
  const corrupted = verifyEntry(result.entry, { key, record: compatibility }, config, { readerUid: process.getuid() + 1 });
  assert.equal(corrupted.ok, false);
  assert.match(corrupted.reason, /content hash/);
  const lockPath = path.join(cacheRoot, ".locks", `${"b".repeat(64)}.lock`);
  fs.mkdirSync(lockPath, { recursive: true });
  const held = publishBuild({ source: worktree, cacheRoot, key: "b".repeat(64), compatibility, config, declaredEnv: {}, run: fakeInstall });
  assert.equal(held.ok, false);
  assert.match(held.reason, /another cache builder holds/);
});

test("builder retries an already-published final path and leaves reader verification authoritative", (t) => {
  const seeded = seedCacheEntry(fixture(t));
  const result = publishBuild({ source: path.dirname(seeded.entry), cacheRoot: seeded.cacheRoot,
    key: seeded.cacheKey, compatibility: seeded.compatibility, config: seeded.config, declaredEnv: {},
    run: () => { throw new Error("a completed entry must not be rebuilt"); } });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.entry, seeded.entry);
  t.mock.method(fs, "accessSync", () => { throw Object.assign(new Error("reader is read-only"), { code: "EACCES" }); });
  const verified = verifyEntry(seeded.entry, { key: seeded.cacheKey, record: seeded.compatibility }, seeded.config,
    { readerUid: seeded.config.builderUid + 1 });
  assert.equal(verified.ok, true, verified.reason);
  const builderCannotUseTheReaderApi = verifyEntry(seeded.entry,
    { key: seeded.cacheKey, record: seeded.compatibility }, seeded.config,
    { builderVerification: true, readerUid: seeded.config.builderUid });
  assert.equal(builderCannotUseTheReaderApi.ok, false);
  assert.match(builderCannotUseTheReaderApi.reason, /same UID/);
});

test("builder rejects incomplete or content-corrupt pre-existing final paths", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  const config = { builderUid: process.getuid(), readerGid: process.getgid(),
    installerUid: process.getuid() + 1, installerGid: process.getgid(), npmCommand: "npm" };
  const compatibility = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] },
    config: { declaredEnv: [] }, env: process.env, run: npmVersion }).record;
  const key = "e".repeat(64);
  const incomplete = path.join(cacheRoot, key);
  fs.mkdirSync(incomplete, { mode: 0o550 });
  fs.chmodSync(incomplete, 0o550);
  const rejectedIncomplete = publishBuild({ source: worktree, cacheRoot, key, compatibility, config,
    declaredEnv: {}, run: () => { throw new Error("incomplete entry must not be rebuilt"); } });
  assert.equal(rejectedIncomplete.ok, false);
  assert.match(rejectedIncomplete.reason, /metadata or node_modules is missing/);
  fs.chmodSync(incomplete, 0o750);
  fs.rmSync(incomplete, { recursive: true });

  const seeded = seedCacheEntry(fixture(t));
  const moduleFile = path.join(seeded.entry, "node_modules", "sample", "index.js");
  fs.chmodSync(moduleFile, 0o640);
  fs.writeFileSync(moduleFile, "tampered\n");
  fs.chmodSync(moduleFile, 0o440);
  const rejectedCorrupt = publishBuild({ source: worktree, cacheRoot: seeded.cacheRoot, key: seeded.cacheKey,
    compatibility: seeded.compatibility, config: seeded.config, declaredEnv: {},
    run: () => { throw new Error("corrupt entry must not be rebuilt or trusted"); } });
  assert.equal(rejectedCorrupt.ok, false);
  assert.match(rejectedCorrupt.reason, /content hash does not match metadata/);
});

test("builder assigns the isolated installer identity to its staged source and private home", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  const uid = process.getuid();
  const gid = process.getgid();
  const config = { builderUid: uid, readerGid: gid, installerUid: uid + 2, installerGid: gid };
  const compatibility = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] },
    config: { declaredEnv: [] }, env: process.env, run: npmVersion }).record;
  const ownershipCalls = [];
  t.mock.method(fs, "chownSync", (target, targetUid, targetGid) => {
    ownershipCalls.push({ target, uid: targetUid, gid: targetGid });
  });
  let installerOptions;
  const fakeInstall = (_bin, args, options) => {
    if (args[0] === "--version") return { status: 0, stdout: "10.8.2\n" };
    installerOptions = options;
    fs.mkdirSync(path.join(options.cwd, "node_modules", "sample"), { recursive: true });
    fs.writeFileSync(path.join(options.cwd, "node_modules", "sample", "index.js"), "module.exports = 1;\n");
    return { status: 0, stdout: "", stderr: "" };
  };
  const result = publishBuild({ source: worktree, cacheRoot, key: "d".repeat(64), compatibility, config,
    declaredEnv: {}, run: fakeInstall });
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual({ uid: installerOptions.uid, gid: installerOptions.gid },
    { uid: config.installerUid, gid: config.installerGid });
  assert.ok(ownershipCalls.some((call) => call.uid === config.installerUid && call.gid === config.installerGid && call.target.endsWith("/source")));
  assert.ok(ownershipCalls.some((call) => call.uid === config.installerUid && call.gid === config.installerGid && call.target.endsWith("/home")));
  assert.ok(ownershipCalls.some((call) => call.uid === config.builderUid && call.gid === config.readerGid &&
    call.target.endsWith("/node_modules/sample/index.js")),
  "the private installer output must be copied into builder-owned, reader-group cache content");
  assert.equal(fs.existsSync(path.join(result.entry, "node_modules", "sample", "index.js")), true);
});

test("installer ownership preparation fails closed if staging unexpectedly gains a symlink", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  fs.chmodSync(cacheRoot, 0o750);
  const config = { builderUid: process.getuid(), readerGid: process.getgid(),
    installerUid: process.getuid() + 1, installerGid: process.getgid(), npmCommand: "npm" };
  const compatibility = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] },
    config: { declaredEnv: [] }, env: process.env, run: npmVersion }).record;
  const readdir = fs.readdirSync;
  let injected = false;
  t.mock.method(fs, "readdirSync", (target, ...args) => {
    if (!injected && path.basename(target).startsWith("coord-cache-build-")) {
      fs.symlinkSync(root, path.join(target, "source", "late-link"));
      injected = true;
    }
    return readdir.call(fs, target, ...args);
  });
  const result = publishBuild({ source: worktree, cacheRoot, key: "2".repeat(64), compatibility,
    config, declaredEnv: {}, run: () => { throw new Error("unexpected staging link must stop before install"); } });
  assert.equal(result.ok, false);
  assert.match(result.reason, /installer staging tree contains an unexpected symlink/);
  assert.equal(fs.existsSync(path.join(cacheRoot, "2".repeat(64))), false);
  assert.deepEqual(fs.readdirSync(path.join(cacheRoot, ".locks")), []);
});

test("a verified existing entry is linked as a cache hit for an identical worktree", (t) => {
  const first = fixture(t);
  const seeded = seedCacheEntry(first);
  const secondRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coord-install-cache-copy-"));
  t.after(() => fs.rmSync(secondRoot, { recursive: true, force: true }));
  const secondWorktree = path.join(secondRoot, "worktree");
  fs.cpSync(first.worktree, secondWorktree, { recursive: true });
  t.mock.method(fs, "accessSync", () => { throw Object.assign(new Error("read only"), { code: "EACCES" }); });
  const cache = createDependencyInstallCache({
    spawnSync: npmVersion,
    env: () => process.env,
    effectiveUid: () => seeded.config.builderUid + 1,
    readerUid: () => seeded.config.builderUid + 1,
    readHostServiceConfig: () => ({ config: { root: seeded.cacheRoot, serviceCommand: "/usr/local/libexec/coord-dependency-cache-service", builderUid: seeded.config.builderUid, readerGid: seeded.config.readerGid } }),
    hostServiceCommandError: () => null,
  });
  const result = cache.prepare({
    repoCode: "B", worktree: secondWorktree, repoRoot: secondWorktree,
    repoConfig: { dependencyStrategy: "link-shared", declaredEnv: [] },
    cacheConfig: { root: seeded.cacheRoot, serviceCommand: "/usr/local/libexec/coord-dependency-cache-service", builderUid: seeded.config.builderUid, readerGid: seeded.config.readerGid },
  });
  assert.equal(result.status, "hit", result.reason);
  assert.equal(result.key, seeded.cacheKey);
  assert.equal(fs.realpathSync(path.join(secondWorktree, "node_modules")), path.join(seeded.entry, "node_modules"));
  const linkedBin = path.join(secondWorktree, "node_modules", ".bin", "sample");
  assert.ok(fs.statSync(linkedBin).mode & 0o111, "cache promotion must retain executable permission for npm binaries");
  assert.equal(execFileSync(linkedBin, { encoding: "utf8" }), "cache-bin-ok\n", "npm binary executes through the linked cache hit");
});

test("a cache miss invokes only the fixed host service with a validated payload", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  fs.chmodSync(cacheRoot, 0o750);
  fs.chownSync(cacheRoot, process.getuid(), process.getgid());
  const serviceCommand = "/usr/local/libexec/coord-dependency-cache-service";
  const commands = [];
  t.mock.method(fs, "accessSync", () => { throw Object.assign(new Error("reader is read-only"), { code: "EACCES" }); });
  const cache = createDependencyInstallCache({
    spawnSync: (bin, args) => {
      commands.push({ bin, args });
      if (bin === "npm" && args[0] === "--version") return { status: 0, stdout: "10.8.2\n" };
      if (bin === serviceCommand) return { status: 1, stdout: `${JSON.stringify({ ok: false, reason: "service unavailable" })}\n` };
      return { status: 0, stdout: "" };
    },
    env: () => ({ PATH: "/usr/bin" }),
    effectiveUid: () => process.getuid() + 1,
    readerUid: () => process.getuid() + 1,
    readHostServiceConfig: () => ({ config: { root: cacheRoot, serviceCommand, builderUid: process.getuid(), readerGid: process.getgid() } }),
    hostServiceCommandError: () => null,
  });
  const result = cache.prepare({
    repoCode: "B", worktree, repoRoot: worktree,
    repoConfig: { dependencyStrategy: "link-shared", declaredEnv: [] },
    cacheConfig: { root: cacheRoot, serviceCommand, builderUid: process.getuid(), readerGid: process.getgid() },
  });
  assert.equal(result.status, "private");
  const request = commands.find((entry) => entry.bin === serviceCommand);
  assert.ok(request);
  assert.equal(request.args.length, 1);
  assert.notEqual(request.args[0], process.execPath);
  const payload = JSON.parse(Buffer.from(request.args[0], "base64url").toString("utf8"));
  assert.equal(payload.source, worktree);
  assert.equal(payload.builderUid, process.getuid());
  assert.equal(Object.hasOwn(payload, "builderCommand"), false);
  assert.equal(Object.hasOwn(payload, "serviceScript"), false);
});

test("a cache miss publishes through the isolated builder and links the verified result", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  fs.chmodSync(cacheRoot, 0o750);
  fs.chownSync(cacheRoot, process.getuid(), process.getgid());
  const serviceCommand = "/usr/local/libexec/coord-dependency-cache-service";
  const config = {
    root: cacheRoot,
    serviceCommand,
    builderUid: process.getuid(),
    readerGid: process.getgid(),
    installerUid: process.getuid() + 2,
    installerGid: process.getgid(),
    npmCommand: "npm",
  };
  const fakeInstall = (_bin, args, options) => {
    if (args[0] === "--version") return { status: 0, stdout: "10.8.2\n" };
    const sample = path.join(options.cwd, "node_modules", "sample");
    fs.mkdirSync(sample, { recursive: true });
    fs.writeFileSync(path.join(sample, "index.js"), "module.exports = 7;\n");
    return { status: 0, stdout: "", stderr: "" };
  };
  t.mock.method(fs, "accessSync", () => { throw Object.assign(new Error("reader is read-only"), { code: "EACCES" }); });
  const cache = createDependencyInstallCache({
    spawnSync: (bin, args) => {
      if (bin === "npm" && args[0] === "--version") return { status: 0, stdout: "10.8.2\n" };
      if (bin === serviceCommand) {
        const payload = JSON.parse(Buffer.from(args[0], "base64url").toString("utf8"));
        const built = publishBuild({ source: payload.source, cacheRoot: config.root, key: payload.key, compatibility: payload.compatibility,
          config, declaredEnv: payload.declaredEnv, run: fakeInstall, prepareInstallerTree: () => {} });
        return { status: built.ok ? 0 : 1, stdout: `${JSON.stringify(built)}\n` };
      }
      return { status: 0, stdout: "" };
    },
    env: () => process.env,
    effectiveUid: () => config.builderUid + 1,
    readerUid: () => config.builderUid + 1,
    readHostServiceConfig: () => ({ config }),
    hostServiceCommandError: () => null,
  });
  const result = cache.prepare({ repoCode: "B", worktree, repoRoot: worktree,
    repoConfig: { dependencyStrategy: "link-shared", declaredEnv: [] }, cacheConfig: config });
  assert.equal(result.status, "built", result.reason);
  assert.equal(fs.readFileSync(path.join(worktree, "node_modules", "sample", "index.js"), "utf8"), "module.exports = 7;\n");
});

test("cache content changed after first verification is refused before creating a link", (t) => {
  const fixtureData = fixture(t);
  const seeded = seedCacheEntry(fixtureData);
  const secondRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coord-install-cache-copy-"));
  t.after(() => fs.rmSync(secondRoot, { recursive: true, force: true }));
  const secondWorktree = path.join(secondRoot, "worktree");
  fs.cpSync(fixtureData.worktree, secondWorktree, { recursive: true });
  t.mock.method(fs, "accessSync", () => { throw Object.assign(new Error("read only"), { code: "EACCES" }); });
  const cachedFile = path.join(seeded.entry, "node_modules", "sample", "index.js");
  const cache = createDependencyInstallCache({
    spawnSync: (_bin, args) => args[0] === "--version" ? { status: 0, stdout: "10.8.2\n" } : { status: 0, stdout: "" },
    env: () => process.env,
    effectiveUid: () => seeded.config.builderUid + 1,
    readerUid: () => seeded.config.builderUid + 1,
    readHostServiceConfig: () => ({ config: { root: seeded.cacheRoot, serviceCommand: "/usr/local/libexec/coord-dependency-cache-service", builderUid: seeded.config.builderUid, readerGid: seeded.config.readerGid } }),
    hostServiceCommandError: () => null,
    beforeCacheLink: () => {
      fs.chmodSync(cachedFile, 0o640);
      fs.writeFileSync(cachedFile, "module.exports = 2;\n");
      fs.chmodSync(cachedFile, 0o440);
    },
  });
  const result = cache.prepare({
    repoCode: "B", worktree: secondWorktree, repoRoot: secondWorktree,
    repoConfig: { dependencyStrategy: "link-shared", declaredEnv: [] },
    cacheConfig: { root: seeded.cacheRoot, serviceCommand: "/usr/local/libexec/coord-dependency-cache-service", builderUid: seeded.config.builderUid, readerGid: seeded.config.readerGid },
  });
  assert.equal(result.status, "private");
  assert.match(result.reason, /content hash/);
  assert.equal(fs.existsSync(path.join(secondWorktree, "node_modules")), false);
});

test("verified cache rejects modified metadata before linking", (t) => {
  const fixtureData = fixture(t);
  const seeded = seedCacheEntry(fixtureData);
  const metadataPath = path.join(seeded.entry, ".coord-cache.json");
  const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
  metadata.key = "f".repeat(64);
  fs.chmodSync(metadataPath, 0o640);
  fs.writeFileSync(metadataPath, JSON.stringify(metadata));
  fs.chmodSync(metadataPath, 0o440);
  const verified = verifyEntry(seeded.entry, { key: seeded.cacheKey, record: seeded.compatibility }, seeded.config,
    { readerUid: seeded.config.builderUid + 1 });
  assert.equal(verified.ok, false);
  assert.match(verified.reason, /metadata is missing or incompatible/);
});

test("an interrupted builder failure removes staging and lock state without publishing an entry", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  const config = { builderUid: process.getuid(), readerGid: process.getgid(), installerUid: process.getuid() + 1, installerGid: process.getgid(), npmCommand: "npm" };
  const compatibility = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] }, config: { declaredEnv: [] }, env: process.env, run: npmVersion }).record;
  const key = "c".repeat(64);
  const interrupted = (_bin, args) => args[0] === "--version"
    ? { status: 0, stdout: "10.8.2\n" }
    : { status: null, error: Object.assign(new Error("simulated interrupted npm ci"), { code: "ETIMEDOUT" }) };
  const result = publishBuild({ source: worktree, cacheRoot, key, compatibility, config, declaredEnv: {}, run: interrupted, prepareInstallerTree: () => {} });
  assert.equal(result.ok, false);
  assert.match(result.reason, /simulated interrupted npm ci/);
  const failedPreparation = publishBuild({ source: worktree, cacheRoot, key, compatibility, config, declaredEnv: {},
    run: npmVersion, prepareInstallerTree: () => { throw "installer unavailable"; } });
  assert.equal(failedPreparation.ok, false);
  assert.match(failedPreparation.reason, /installer unavailable/);
  assert.equal(fs.existsSync(path.join(cacheRoot, key)), false);
  assert.deepEqual(fs.readdirSync(cacheRoot).sort(), [".locks"]);
  assert.deepEqual(fs.readdirSync(path.join(cacheRoot, ".locks")), []);
});

test("read boundary rejects same-user mode-only protection and same-key reuse", (t) => {
  const { root } = fixture(t);
  const entry = path.join(root, "entry");
  fs.mkdirSync(entry, { mode: 0o550 });
  assert.match(assertReadBoundary(entry, { builderUid: process.getuid(), readerGid: process.getgid() }), /same UID/);
});

test("cache read boundary refuses invalid reader identity, membership, missing entries, symlinks and writable roots", (t) => {
  const { root } = fixture(t);
  const entry = path.join(root, "entry");
  const target = path.join(root, "target");
  fs.mkdirSync(entry, { mode: 0o550 });
  fs.chmodSync(entry, 0o550);
  fs.mkdirSync(target, { mode: 0o550 });
  fs.chmodSync(target, 0o550);
  const config = { builderUid: process.getuid(), readerGid: process.getgid(), readerUid: process.getuid() + 1 };
  assert.match(assertReadBoundary(entry, { ...config, builderUid: "bad" }), /must be configured/);
  assert.match(assertReadBoundary(entry, { ...config, readerUid: null }), /effective reader UID is unavailable/);
  assert.match(assertReadBoundary(entry, { ...config, readerUid: 0 }), /root readers/);
  const wrongGroup = config.readerGid === 999999 ? 999998 : 999999;
  assert.match(assertReadBoundary(entry, { ...config, readerGid: wrongGroup }), /not a member/);
  assert.match(assertReadBoundary(path.join(root, "absent"), config), /entry is unavailable/);
  const link = path.join(root, "entry-link");
  fs.symlinkSync(target, link);
  assert.match(assertReadBoundary(link, config), /cannot be a symbolic link/);
  assert.match(assertReadBoundary(entry, { ...config, builderUid: config.builderUid + 2 }), /owner or reader group/);
  fs.chmodSync(entry, 0o500);
  assert.match(assertReadBoundary(entry, config), /permissions do not enforce/);
  fs.chmodSync(entry, 0o550);
  t.mock.method(fs, "accessSync", () => {});
  assert.match(assertReadBoundary(entry, config), /reader can write/);
});

test("cache reader verification rejects mixed process identities and inconclusive write probes", (t) => {
  const seeded = seedCacheEntry(fixture(t));
  const options = { ...seeded.config, readerUid: seeded.config.builderUid + 1 };
  for (const [effective, real] of [["geteuid", "getuid"], ["getegid", "getgid"]]) {
    const mock = t.mock.method(process, effective, () => process[real]() + 1);
    assert.match(assertReadBoundary(seeded.entry, options), /real and effective/);
    mock.mock.restore();
  }
  t.mock.method(fs, "accessSync", () => { throw Object.assign(new Error("I/O error"), { code: "EIO" }); });
  assert.match(assertReadBoundary(seeded.entry, options), /reader can write/);
});

test("reader identity falls back to process group APIs when effective-group APIs are unavailable", (t) => {
  const { root } = fixture(t);
  const entry = path.join(root, "entry");
  fs.mkdirSync(entry, { mode: 0o550 });
  fs.chmodSync(entry, 0o550);
  t.mock.method(process, "geteuid", () => undefined);
  t.mock.method(process, "getegid", () => undefined);
  t.mock.method(process, "getgroups", () => undefined);
  t.mock.method(fs, "accessSync", () => { throw Object.assign(new Error("reader is read-only"), { code: "EACCES" }); });
  const result = assertReadBoundary(entry, { builderUid: process.getuid() + 1, readerGid: process.getgid() });
  assert.match(result, /owner or reader group/);
});

test("reader identity also falls back to the real UID when effective UID is unavailable", (t) => {
  const { root } = fixture(t);
  const entry = path.join(root, "entry");
  fs.mkdirSync(entry, { mode: 0o550 });
  fs.chmodSync(entry, 0o550);
  t.mock.method(process, "geteuid", () => undefined);
  const result = assertReadBoundary(entry, { builderUid: process.getuid() + 1, readerGid: process.getgid() });
  assert.match(result, /owner or reader group/);
});

test("cache verification fails closed for missing or typed metadata and writable reader-visible files", (t) => {
  const seeded = seedCacheEntry(fixture(t));
  const metadataPath = path.join(seeded.entry, ".coord-cache.json");
  const modulesPath = path.join(seeded.entry, "node_modules");
  const expected = { key: seeded.cacheKey, record: seeded.compatibility };
  const options = { readerUid: seeded.config.builderUid + 1 };
  fs.chmodSync(seeded.entry, 0o750);
  t.mock.method(fs, "accessSync", (target) => {
    if (target === seeded.entry) throw Object.assign(new Error("read-only entry"), { code: "EACCES" });
  });
  fs.renameSync(metadataPath, `${metadataPath}.saved`);
  assert.match(verifyEntry(seeded.entry, expected, seeded.config, options).reason, /metadata or node_modules is missing/);
  fs.renameSync(`${metadataPath}.saved`, metadataPath);
  fs.chmodSync(seeded.entry, 0o550);

  fs.chmodSync(metadataPath, 0o420);
  assert.match(verifyEntry(seeded.entry, expected, seeded.config, options).reason, /metadata owner, group, or write boundary/);
  fs.chmodSync(metadataPath, 0o440);

  t.mock.restoreAll();
  t.mock.method(fs, "accessSync", (target, mode) => {
    if (target === seeded.entry) throw Object.assign(new Error("read-only entry"), { code: "EACCES" });
    if (target === metadataPath && mode === fs.constants.W_OK) return;
    throw Object.assign(new Error("read-only cache tree"), { code: "EACCES" });
  });
  assert.match(verifyEntry(seeded.entry, expected, seeded.config, options).reason, /reader can modify cache metadata/);
  t.mock.restoreAll();

  fs.chmodSync(modulesPath, 0o570);
  t.mock.method(fs, "accessSync", (target) => {
    if (target === seeded.entry) throw Object.assign(new Error("read-only entry"), { code: "EACCES" });
    throw Object.assign(new Error("read-only cache tree"), { code: "EACCES" });
  });
  assert.match(verifyEntry(seeded.entry, expected, seeded.config, options).reason, /node_modules root owner, group, or write boundary/);
});

test("cache verification rejects symlinked metadata and module roots before use", (t) => {
  const seeded = seedCacheEntry(fixture(t));
  const metadataPath = path.join(seeded.entry, ".coord-cache.json");
  const modulesPath = path.join(seeded.entry, "node_modules");
  const expected = { key: seeded.cacheKey, record: seeded.compatibility };
  const options = { readerUid: seeded.config.builderUid + 1 };
  const outside = path.join(path.dirname(seeded.entry), "outside");
  fs.mkdirSync(outside);
  fs.chmodSync(seeded.entry, 0o750);
  t.mock.method(fs, "accessSync", () => { throw Object.assign(new Error("reader cannot write"), { code: "EACCES" }); });

  fs.renameSync(metadataPath, `${metadataPath}.saved`);
  fs.symlinkSync(outside, metadataPath);
  assert.match(verifyEntry(seeded.entry, expected, seeded.config, options).reason, /unsupported filesystem type/);
  fs.unlinkSync(metadataPath);
  fs.renameSync(`${metadataPath}.saved`, metadataPath);

  fs.renameSync(modulesPath, `${modulesPath}.saved`);
  fs.symlinkSync(outside, modulesPath);
  assert.match(verifyEntry(seeded.entry, expected, seeded.config, options).reason, /unsupported filesystem type/);
});

test("cache verification refuses files whose published ownership no longer matches", (t) => {
  const seeded = seedCacheEntry(fixture(t));
  const moduleFile = path.join(seeded.entry, "node_modules", "sample", "index.js");
  const expected = { key: seeded.cacheKey, record: seeded.compatibility };
  const options = { readerUid: seeded.config.builderUid + 1 };
  const lstat = fs.lstatSync;
  t.mock.method(fs, "accessSync", () => { throw Object.assign(new Error("reader is read-only"), { code: "EACCES" }); });
  t.mock.method(fs, "lstatSync", (target, ...args) => {
    const stat = lstat.call(fs, target, ...args);
    if (target !== moduleFile) return stat;
    return new Proxy(stat, { get(original, property) {
      if (property === "uid") return seeded.config.builderUid + 1;
      return Reflect.get(original, property, original);
    } });
  });
  const verified = verifyEntry(seeded.entry, expected, seeded.config, options);
  assert.equal(verified.ok, false);
  assert.match(verified.reason, /cache tree owner, group, or write boundary/);
});

test("cache verification distinguishes unreadable metadata, writable modules and invalid metadata owners", (t) => {
  const seeded = seedCacheEntry(fixture(t));
  const metadataPath = path.join(seeded.entry, ".coord-cache.json");
  const modulesPath = path.join(seeded.entry, "node_modules");
  const expected = { key: seeded.cacheKey, record: seeded.compatibility };
  const options = { readerUid: seeded.config.builderUid + 1 };
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (target, ...args) => {
    const stat = lstat.call(fs, target, ...args);
    if (target !== metadataPath) return stat;
    return new Proxy(stat, { get(original, property) {
      if (property === "uid") return seeded.config.builderUid + 1;
      return Reflect.get(original, property, original);
    } });
  });
  t.mock.method(fs, "accessSync", (target) => {
    if (target === seeded.entry) throw Object.assign(new Error("reader is read-only"), { code: "EACCES" });
    throw Object.assign(new Error("reader is read-only"), { code: "EACCES" });
  });
  assert.match(verifyEntry(seeded.entry, expected, seeded.config, options).reason, /metadata owner, group, or write boundary/);
  t.mock.restoreAll();

  t.mock.method(fs, "accessSync", (target) => {
    if (target === seeded.entry) throw Object.assign(new Error("reader is read-only"), { code: "EACCES" });
    if (target === modulesPath) return;
    throw Object.assign(new Error("reader is read-only"), { code: "EACCES" });
  });
  assert.match(verifyEntry(seeded.entry, expected, seeded.config, options).reason, /reader can modify the cache tree/);
});

test("cache verification refuses unreadable metadata JSON and nested dangling links", (t) => {
  const seeded = seedCacheEntry(fixture(t));
  const metadataPath = path.join(seeded.entry, ".coord-cache.json");
  const modulesPath = path.join(seeded.entry, "node_modules");
  const expected = { key: seeded.cacheKey, record: seeded.compatibility };
  const options = { readerUid: seeded.config.builderUid + 1 };
  const validMetadata = fs.readFileSync(metadataPath, "utf8");
  t.mock.method(fs, "accessSync", () => { throw Object.assign(new Error("reader is read-only"), { code: "EACCES" }); });
  fs.chmodSync(metadataPath, 0o640);
  fs.writeFileSync(metadataPath, "not-json\n");
  fs.chmodSync(metadataPath, 0o440);
  assert.match(verifyEntry(seeded.entry, expected, seeded.config, options).reason, /metadata is missing or incompatible/);
  fs.chmodSync(metadataPath, 0o640);
  fs.writeFileSync(metadataPath, validMetadata);
  fs.chmodSync(metadataPath, 0o440);

  const dangling = path.join(modulesPath, "sample", "dangling-link");
  fs.chmodSync(path.join(modulesPath, "sample"), 0o750);
  fs.symlinkSync("missing-target", dangling);
  fs.chmodSync(path.join(modulesPath, "sample"), 0o550);
  assert.match(verifyEntry(seeded.entry, expected, seeded.config, options).reason, /tree cannot be verified: dangling symlink/);
});

test("source copy rejects a special entry even if one appears in the staged copy", (t) => {
  const { root, worktree } = fixture(t);
  const destination = path.join(root, "copy");
  const sourceFile = path.join(worktree, "package.json");
  const copiedFile = path.join(destination, "package.json");
  const cp = fs.cpSync;
  t.mock.method(fs, "cpSync", (source, target, options) => {
    const result = cp.call(fs, source, target, options);
    if (target === destination) {
      fs.unlinkSync(copiedFile);
      execFileSync("mkfifo", [copiedFile]);
    }
    return result;
  });
  assert.throws(() => safeCopySource(worktree, destination), /unsupported source entry: package\.json/);
  assert.equal(fs.existsSync(sourceFile), true, "the source worktree is unchanged");
});

test("builder rejects invalid service identities and reports staged build exceptions safely", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  const validConfig = { builderUid: process.getuid(), readerGid: process.getgid(),
    installerUid: process.getuid() + 1, installerGid: process.getgid(), npmCommand: "npm" };
  const compatibility = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] },
    config: { declaredEnv: [] }, env: process.env, run: npmVersion }).record;
  const wrongBuilder = publishBuild({ source: worktree, cacheRoot, key: "f".repeat(64), compatibility,
    config: { ...validConfig, builderUid: validConfig.builderUid + 1 }, declaredEnv: {}, run: npmVersion });
  assert.match(wrongBuilder.reason, /builder command did not run/);
  for (const config of [
    { ...validConfig, installerUid: 0 },
    { ...validConfig, installerUid: validConfig.builderUid },
    { ...validConfig, installerGid: "invalid" },
  ]) {
    const invalidInstaller = publishBuild({ source: worktree, cacheRoot, key: "f".repeat(64), compatibility,
      config, declaredEnv: {}, run: npmVersion });
    assert.match(invalidInstaller.reason, /separate non-root installer identity/);
  }

  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  fs.chmodSync(cacheRoot, 0o750);
  const failed = publishBuild({ source: worktree, cacheRoot, key: "0".repeat(64), compatibility,
    config: validConfig, declaredEnv: {}, run: npmVersion,
    prepareInstallerTree: () => { throw new Error("simulated ownership staging failure"); } });
  assert.equal(failed.ok, false);
  assert.match(failed.reason, /cache build failed safely: simulated ownership staging failure/);
  assert.equal(fs.existsSync(path.join(cacheRoot, "0".repeat(64))), false);
  assert.deepEqual(fs.readdirSync(path.join(cacheRoot, ".locks")), []);
});

test("builder effective UID falls back to the real UID when unavailable", (t) => {
  const { root, worktree } = fixture(t);
  const config = { builderUid: process.getuid(), readerGid: process.getgid(),
    installerUid: process.getuid() + 1, installerGid: process.getgid(), npmCommand: "npm" };
  const compatibility = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] },
    config: { declaredEnv: [] }, env: process.env, run: npmVersion }).record;
  t.mock.method(process, "geteuid", () => undefined);
  const result = publishBuild({ source: worktree, cacheRoot: path.join(root, "missing-cache"), key: "1".repeat(64),
    compatibility, config, declaredEnv: {}, run: npmVersion });
  assert.match(result.reason, /cache root must already exist/);
});

test("builder rejects a worktree changed after compatibility analysis", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  fs.chmodSync(cacheRoot, 0o750);
  const config = { builderUid: process.getuid(), readerGid: process.getgid(),
    installerUid: process.getuid() + 1, installerGid: process.getgid(), npmCommand: "npm" };
  const compatibility = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] },
    config: { declaredEnv: [] }, env: process.env, run: npmVersion }).record;
  fs.writeFileSync(path.join(worktree, "late-input.txt"), "changed after key calculation\n");
  const result = publishBuild({ source: worktree, cacheRoot, key: "5".repeat(64), compatibility,
    config, declaredEnv: {}, run: () => { throw new Error("install must not run for stale source"); },
    prepareInstallerTree: () => {} });
  assert.equal(result.ok, false);
  assert.match(result.reason, /worktree source changed after compatibility analysis/);
  assert.equal(fs.existsSync(path.join(cacheRoot, "5".repeat(64))), false);
  assert.deepEqual(fs.readdirSync(path.join(cacheRoot, ".locks")), []);
});

test("builder reports lock preparation and acquisition failures without partial state", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  fs.chmodSync(cacheRoot, 0o750);
  const config = { builderUid: process.getuid(), readerGid: process.getgid(),
    installerUid: process.getuid() + 1, installerGid: process.getgid(), npmCommand: "npm" };
  const compatibility = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] },
    config: { declaredEnv: [] }, env: process.env, run: npmVersion }).record;
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, "mkdirSync", (target, ...args) => {
    if (target === path.join(cacheRoot, ".locks")) throw Object.assign(new Error("lock directory unavailable"), { code: "EACCES" });
    return mkdir.call(fs, target, ...args);
  });
  const preparation = publishBuild({ source: worktree, cacheRoot, key: "4".repeat(64), compatibility,
    config, declaredEnv: {}, run: npmVersion });
  assert.equal(preparation.ok, false);
  assert.match(preparation.reason, /cannot prepare cache lock directory/);
  t.mock.restoreAll();

  t.mock.method(fs, "mkdirSync", (target, ...args) => {
    if (target === path.join(cacheRoot, ".locks", `${"3".repeat(64)}.lock`)) {
      throw Object.assign(new Error("lock acquisition denied"), { code: "EACCES" });
    }
    return mkdir.call(fs, target, ...args);
  });
  const acquisition = publishBuild({ source: worktree, cacheRoot, key: "3".repeat(64), compatibility,
    config, declaredEnv: {}, run: npmVersion });
  assert.equal(acquisition.ok, false);
  assert.match(acquisition.reason, /cannot acquire cache builder lock/);
  assert.deepEqual(fs.readdirSync(path.join(cacheRoot, ".locks")), []);
});

test("builder rejects unrepresented environment fields before invoking the installer", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  fs.chmodSync(cacheRoot, 0o750);
  const config = { builderUid: process.getuid(), readerGid: process.getgid(),
    installerUid: process.getuid() + 1, installerGid: process.getgid(), npmCommand: "npm" };
  const compatibility = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] },
    config: { declaredEnv: [] }, env: process.env, run: npmVersion }).record;
  delete compatibility.install_env_sha256;
  const result = publishBuild({ source: worktree, cacheRoot, key: "b".repeat(64), compatibility,
    config, declaredEnv: null, run: npmVersion, prepareInstallerTree: () => {} });
  assert.equal(result.ok, false);
  assert.match(result.reason, /builder environment does not match/);
  assert.deepEqual(fs.readdirSync(path.join(cacheRoot, ".locks")), []);
});

test("builder uses the default runner but refuses an unavailable package manager safely", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  fs.chmodSync(cacheRoot, 0o750);
  const config = { builderUid: process.getuid(), readerGid: process.getgid(),
    installerUid: process.getuid() + 1, installerGid: process.getgid(), npmCommand: "coord-nonexistent-npm-for-cache-test" };
  const compatibility = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] },
    config: { declaredEnv: [] }, env: process.env, run: npmVersion }).record;
  const result = publishBuild({ source: worktree, cacheRoot, key: "c".repeat(64), compatibility,
    config, declaredEnv: null, prepareInstallerTree: () => {} });
  assert.equal(result.ok, false);
  assert.match(result.reason, /builder npm version does not match/);
  assert.deepEqual(fs.readdirSync(path.join(cacheRoot, ".locks")), []);
});

test("builder refuses cached symlinks when the host cannot assign symlink ownership", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  fs.chmodSync(cacheRoot, 0o750);
  const config = { builderUid: process.getuid(), readerGid: process.getgid(),
    installerUid: process.getuid() + 1, installerGid: process.getgid(), npmCommand: "npm" };
  const compatibility = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] },
    config: { declaredEnv: [] }, env: process.env, run: npmVersion }).record;
  const original = fs.lchownSync;
  try {
    fs.lchownSync = undefined;
    const run = (_bin, args, options) => {
      if (args[0] === "--version") return { status: 0, stdout: "10.8.2\n" };
      const modules = path.join(options.cwd, "node_modules");
      fs.mkdirSync(path.join(modules, "package"), { recursive: true });
      fs.writeFileSync(path.join(modules, "package", "cli.js"), "#!/bin/sh\nexit 0\n");
      fs.mkdirSync(path.join(modules, ".bin"));
      fs.symlinkSync("../package/cli.js", path.join(modules, ".bin", "cli"));
      return { status: 0 };
    };
    const result = publishBuild({ source: worktree, cacheRoot, key: "d".repeat(64), compatibility,
      config, declaredEnv: {}, run, prepareInstallerTree: () => {} });
    assert.equal(result.ok, false);
    assert.match(result.reason, /cannot assign group ownership to cache symlinks/);
    assert.equal(fs.existsSync(path.join(cacheRoot, "d".repeat(64))), false);
  } finally {
    fs.lchownSync = original;
  }
});

test("publish cleanup failures remain best effort after an atomic cache commit", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  fs.chmodSync(cacheRoot, 0o750);
  const config = { builderUid: process.getuid(), readerGid: process.getgid(),
    installerUid: process.getuid() + 1, installerGid: process.getgid(), npmCommand: "npm" };
  const compatibility = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] },
    config: { declaredEnv: [] }, env: process.env, run: npmVersion }).record;
  const key = "0".repeat(64);
  const lockPath = path.join(cacheRoot, ".locks", `${key}.lock`);
  let buildRootPath;
  const run = (_bin, args, options) => {
    if (args[0] === "--version") return { status: 0, stdout: "10.8.2\n" };
    buildRootPath = path.dirname(options.cwd);
    fs.mkdirSync(path.join(options.cwd, "node_modules"), { recursive: true });
    return { status: 0 };
  };
  const originalChmod = fs.chmodSync;
  const originalRm = fs.rmSync;
  const originalRmdir = fs.rmdirSync;
  let buildRootCleanupAttempt = 0;
  t.mock.method(fs, "chmodSync", (target, mode) => {
    if (target === buildRootPath && mode === 0o700 && ++buildRootCleanupAttempt === 1) {
      throw new Error("simulated temporary build cleanup issue");
    }
    return originalChmod.call(fs, target, mode);
  });
  t.mock.method(fs, "rmSync", (target, options) => {
    if (String(target).startsWith(path.join(cacheRoot, ".staging-"))) throw new Error("simulated stage cleanup issue");
    return originalRm.call(fs, target, options);
  });
  t.mock.method(fs, "rmdirSync", (target) => {
    if (target === lockPath) throw new Error("simulated lock cleanup issue");
    return originalRmdir.call(fs, target);
  });
  let result;
  try {
    result = publishBuild({ source: worktree, cacheRoot, key, compatibility, config,
      declaredEnv: {}, run, prepareInstallerTree: () => {} });
  } finally {
    t.mock.restoreAll();
    if (buildRootPath) {
      try { originalChmod.call(fs, buildRootPath, 0o700); } catch { /* test cleanup continues */ }
      try { originalRm.call(fs, buildRootPath, { recursive: true, force: true }); } catch { /* fixture cleanup continues */ }
    }
  }
  assert.equal(result.ok, true, result.reason);
  assert.equal(fs.existsSync(path.join(cacheRoot, key)), true);
  assert.equal(fs.existsSync(lockPath), true, "failed lock cleanup leaves a stale lock rather than stealing it");
});

test("builder discards staged output changed during atomic promotion", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  fs.chmodSync(cacheRoot, 0o750);
  const config = { builderUid: process.getuid(), readerGid: process.getgid(),
    installerUid: process.getuid() + 1, installerGid: process.getgid(), npmCommand: "npm" };
  const compatibility = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] },
    config: { declaredEnv: [] }, env: process.env, run: npmVersion }).record;
  const run = (_bin, args, options) => {
    if (args[0] === "--version") return { status: 0, stdout: "10.8.2\n" };
    fs.mkdirSync(path.join(options.cwd, "node_modules", "sample"), { recursive: true });
    fs.writeFileSync(path.join(options.cwd, "node_modules", "sample", "index.js"), "validated bytes\n");
    return { status: 0 };
  };
  const cp = fs.cpSync;
  t.mock.method(fs, "cpSync", (source, destination, options) => {
    const result = cp.call(fs, source, destination, options);
    if (destination.startsWith(path.join(cacheRoot, ".staging-")) && path.basename(destination) === "node_modules") {
      fs.appendFileSync(path.join(destination, "sample", "index.js"), "changed after copy\n");
    }
    return result;
  });
  const result = publishBuild({ source: worktree, cacheRoot, key: "6".repeat(64), compatibility, config,
    declaredEnv: {}, run, prepareInstallerTree: () => {} });
  assert.equal(result.ok, false);
  assert.match(result.reason, /changed during cache promotion/);
  assert.equal(fs.existsSync(path.join(cacheRoot, "6".repeat(64))), false);
  assert.deepEqual(fs.readdirSync(path.join(cacheRoot, ".locks")), []);
});

test("builder refuses cache roots with unsafe type, permissions, or writable ancestors", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  fs.chmodSync(cacheRoot, 0o750);
  const config = { builderUid: process.getuid(), readerGid: process.getgid(),
    installerUid: process.getuid() + 1, installerGid: process.getgid(), npmCommand: "npm" };
  const compatibility = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] },
    config: { declaredEnv: [] }, env: process.env, run: npmVersion }).record;
  const run = (candidate) => publishBuild({ source: worktree, cacheRoot: candidate, key: "7".repeat(64),
    compatibility, config, declaredEnv: {}, run: npmVersion });
  assert.match(run("relative-cache-root").reason, /absolute path/);
  assert.match(run(path.join(root, "absent-cache")).reason, /must already exist/);
  const fileRoot = path.join(root, "not-a-directory");
  fs.writeFileSync(fileRoot, "file");
  assert.match(run(fileRoot).reason, /real directory/);
  const symlinkRoot = path.join(root, "cache-link");
  fs.symlinkSync(cacheRoot, symlinkRoot);
  assert.match(run(symlinkRoot).reason, /real directory/);
  fs.chmodSync(cacheRoot, 0o770);
  assert.match(run(cacheRoot).reason, /no group\/world write/);
  fs.chmodSync(cacheRoot, 0o750);

  const aliasRoot = path.join(root, "cache-alias");
  fs.symlinkSync(root, aliasRoot);
  assert.match(run(path.join(aliasRoot, "cache")).reason, /symlink or non-directory ancestors/);

  fs.chmodSync(root, 0o770);
  assert.match(run(cacheRoot).reason, /writable ancestor/);
});

test("builder reports cache root ownership and filesystem inspection failures", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  fs.chmodSync(cacheRoot, 0o750);
  const config = { builderUid: process.getuid(), readerGid: process.getgid(),
    installerUid: process.getuid() + 1, installerGid: process.getgid(), npmCommand: "npm" };
  const compatibility = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] },
    config: { declaredEnv: [] }, env: process.env, run: npmVersion }).record;
  const publish = (candidate, settings = config) => publishBuild({ source: worktree, cacheRoot: candidate,
    key: "8".repeat(64), compatibility, config: settings, declaredEnv: {}, run: npmVersion });
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (target, ...args) => {
    const stat = lstat.call(fs, target, ...args);
    if (target !== cacheRoot) return stat;
    return new Proxy(stat, { get(original, property) {
      if (property === "uid") return config.builderUid + 1;
      return Reflect.get(original, property, original);
    } });
  });
  assert.match(publish(cacheRoot).reason, /owner or reader group/);
  t.mock.restoreAll();
  assert.match(publish(cacheRoot, { ...config, readerGid: config.readerGid + 1 }).reason, /owner or reader group/);

  const readdir = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (target, ...args) => {
    if (target === cacheRoot) throw Object.assign(new Error("reader cannot list"), { code: "EACCES" });
    return readdir.call(fs, target, ...args);
  });
  assert.match(publish(cacheRoot).reason, /reader cannot list/);
  t.mock.restoreAll();

  t.mock.method(fs, "lstatSync", (target, ...args) => {
    if (target === root) throw Object.assign(new Error("ancestor missing"), { code: "ENOENT" });
    return lstat.call(fs, target, ...args);
  });
  assert.match(publish(cacheRoot).reason, /ancestor is unavailable/);
});

test("builder detects owner-write and world-write cache ancestors", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  fs.chmodSync(cacheRoot, 0o750);
  const config = { builderUid: process.getuid(), readerGid: process.getgid(),
    installerUid: process.getuid() + 1, installerGid: process.getgid(), npmCommand: "npm" };
  const compatibility = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] },
    config: { declaredEnv: [] }, env: process.env, run: npmVersion }).record;
  const publish = () => publishBuild({ source: worktree, cacheRoot, key: "9".repeat(64), compatibility,
    config, declaredEnv: {}, run: npmVersion });
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (target, ...args) => {
    const stat = lstat.call(fs, target, ...args);
    if (target !== root) return stat;
    return new Proxy(stat, { get(original, property) {
      if (property === "uid") return config.builderUid + 1;
      if (property === "mode") return (original.mode & ~0o777) | 0o700;
      return Reflect.get(original, property, original);
    } });
  });
  assert.match(publish().reason, /writable ancestor/);
  t.mock.restoreAll();

  fs.chmodSync(root, 0o777);
  assert.match(publish().reason, /writable ancestor/);
});

test("reader-side prepare falls back when effective access can write a cache ancestor", (t) => {
  const { root, worktree } = fixture(t);
  const cacheParent = fs.mkdtempSync(path.join(os.tmpdir(), "coord-cache-parent-"));
  t.after(() => {
    try { fs.chmodSync(path.join(cacheParent, "cache"), 0o750); } catch { /* absent */ }
    try { fs.rmSync(cacheParent, { recursive: true, force: true }); } catch { /* cleanup continues */ }
  });
  fs.chmodSync(cacheParent, 0o700);
  const cacheRoot = path.join(cacheParent, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  fs.chmodSync(cacheRoot, 0o750);
  fs.chownSync(cacheRoot, process.getuid(), process.getgid());
  const config = { root: cacheRoot, serviceCommand: "/usr/local/libexec/coord-dependency-cache-service",
    builderUid: process.getuid(), readerGid: process.getgid(), installerUid: process.getuid() + 2,
    installerGid: process.getgid(), npmCommand: "npm" };
  const calls = [];
  const cache = createDependencyInstallCache({
    spawnSync: (_bin, args) => { calls.push(args); return npmVersion(_bin, args); },
    env: () => process.env,
    readHostServiceConfig: () => ({ config }),
    hostServiceCommandError: () => null,
    effectiveUid: () => config.builderUid + 1,
    readerUid: () => config.builderUid + 1,
  });
  t.mock.method(fs, "accessSync", (target) => {
    if (target === cacheParent) return;
    throw Object.assign(new Error("reader cannot write"), { code: "EACCES" });
  });
  const result = cache.prepare({ repoCode: "B", worktree, repoRoot: root,
    repoConfig: { dependencyStrategy: "link-shared", declaredEnv: [] }, cacheConfig: config });
  assert.equal(result.status, "private");
  assert.match(result.reason, /writable ancestor/);
  assert.deepEqual(calls.at(-1), ["ci"]);
});

test("reader accepts a sticky shared ancestor only when the builder owns its cache child", (t) => {
  const { root, worktree } = fixture(t);
  const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coord-cache-sticky-root-"));
  t.after(() => {
    try { fs.chmodSync(cacheRoot, 0o750); } catch { /* cleanup continues */ }
    try { fs.rmSync(cacheRoot, { recursive: true, force: true }); } catch { /* cleanup continues */ }
  });
  fs.chmodSync(cacheRoot, 0o750);
  fs.chownSync(cacheRoot, process.getuid(), process.getgid());
  const config = { root: cacheRoot, serviceCommand: "/usr/local/libexec/coord-dependency-cache-service",
    builderUid: process.getuid(), readerGid: process.getgid(), installerUid: process.getuid() + 2,
    installerGid: process.getgid(), npmCommand: "npm" };
  const cache = createDependencyInstallCache({
    spawnSync: (bin, args) => args[0] === "--version" ? npmVersion(bin, args)
      : bin === "npm" ? { status: 0, stdout: "" } : { status: 1, stdout: "" },
    env: () => process.env,
    readHostServiceConfig: () => ({ config }),
    hostServiceCommandError: () => null,
    effectiveUid: () => config.builderUid + 1,
    readerUid: () => config.builderUid + 1,
  });
  let writable = os.tmpdir();
  t.mock.method(fs, "accessSync", (target) => {
    if (target === writable) return;
    throw Object.assign(new Error("reader cannot write"), { code: "EACCES" });
  });
  const prepare = () => cache.prepare({ repoCode: "B", worktree, repoRoot: root,
    repoConfig: { dependencyStrategy: "link-shared", declaredEnv: [] }, cacheConfig: config });
  const result = prepare();
  assert.equal(result.status, "private");
  assert.doesNotMatch(result.reason, /writable ancestor/);
  assert.deepEqual(result.reason, "host cache builder failed (status 1)");
  writable = cacheRoot;
  const unsafeRoot = prepare();
  assert.equal(unsafeRoot.status, "private");
  assert.match(unsafeRoot.reason, /reader can write the configured cache root/);
});

test("reader verifier enforces group write and read bits on every cached file and directory", (t) => {
  const mutations = [
    { target: (entry) => path.join(entry, "node_modules", "sample", "index.js"), mode: (mode) => mode | 0o020 },
    { target: (entry) => path.join(entry, "node_modules", "sample"), mode: (mode) => mode & ~0o050 },
    { target: (entry) => path.join(entry, "node_modules", "sample", "index.js"), mode: (mode) => mode & ~0o440 },
  ];
  for (const mutation of mutations) {
    const seeded = seedCacheEntry(fixture(t));
    const target = mutation.target(seeded.entry);
    let matchingStats = 0;
    const lstat = fs.lstatSync;
    t.mock.method(fs, "accessSync", () => { throw Object.assign(new Error("reader is read-only"), { code: "EACCES" }); });
    t.mock.method(fs, "lstatSync", (candidate, ...args) => {
      const stat = lstat.call(fs, candidate, ...args);
      if (candidate !== target || ++matchingStats !== 1) return stat;
      return new Proxy(stat, { get(original, property) {
        if (property === "mode") return mutation.mode(original.mode);
        return Reflect.get(original, property, original);
      } });
    });
    const result = verifyEntry(seeded.entry, { key: seeded.cacheKey, record: seeded.compatibility }, seeded.config,
      { readerUid: seeded.config.builderUid + 1 });
    assert.equal(result.ok, false);
    assert.match(result.reason, /cache tree (?:owner, group, or write boundary|content hash does not match metadata)/);
    t.mock.restoreAll();
  }
});

test("reader verification refuses a cache file that its access probe reports writable", (t) => {
  const seeded = seedCacheEntry(fixture(t));
  const writableFile = path.join(seeded.entry, "node_modules", "sample", "index.js");
  t.mock.method(fs, "accessSync", (candidate) => {
    if (candidate !== writableFile) throw Object.assign(new Error("read-only"), { code: "EACCES" });
  });
  const result = verifyEntry(seeded.entry, { key: seeded.cacheKey, record: seeded.compatibility },
    seeded.config, { readerUid: seeded.config.builderUid + 1 });
  assert.equal(result.ok, false);
  assert.match(result.reason, /cache tree owner, group, or write boundary/);
});

test("builder-side reuse rejects a final entry with an invalid root owner or mode", (t) => {
  for (const change of [
    { property: "uid", value: () => process.getuid() + 1 },
    { property: "mode", value: (mode) => mode | 0o020 },
  ]) {
    const seeded = seedCacheEntry(fixture(t));
    const lstat = fs.lstatSync;
    t.mock.method(fs, "lstatSync", (target, ...args) => {
      const stat = lstat.call(fs, target, ...args);
      if (target !== seeded.entry) return stat;
      return new Proxy(stat, { get(original, property) {
        if (property === change.property) return change.value(original[property]);
        return Reflect.get(original, property, original);
      } });
    });
    const result = publishBuild({ source: path.dirname(seeded.entry), cacheRoot: seeded.cacheRoot,
      key: seeded.cacheKey, compatibility: seeded.compatibility, config: seeded.config, declaredEnv: {},
      run: () => { throw new Error("invalid final entry must not be trusted"); } });
    assert.equal(result.ok, false);
    assert.match(result.reason, /cache entry owner or reader group|cache entry permissions/);
    t.mock.restoreAll();
  }
});

test("builder-side reuse refuses a symlinked final entry and a path removed during inspection", (t) => {
  const seeded = seedCacheEntry(fixture(t));
  const final = seeded.entry;
  const backup = `${final}.saved`;
  const external = path.join(path.dirname(final), "external-entry");
  fs.mkdirSync(external);
  fs.chmodSync(final, 0o750);
  fs.renameSync(final, backup);
  fs.symlinkSync(external, final);
  fs.chmodSync(path.join(seeded.cacheRoot, ".locks"), 0o700);
  const symlinkResult = publishBuild({ source: path.dirname(final), cacheRoot: seeded.cacheRoot,
    key: seeded.cacheKey, compatibility: seeded.compatibility, config: seeded.config, declaredEnv: {},
    run: () => { throw new Error("symlinked final must not be trusted"); } });
  assert.equal(symlinkResult.ok, false);
  assert.match(symlinkResult.reason, /cache entry cannot be a symbolic link/);
  fs.unlinkSync(final);
  fs.renameSync(backup, final);
  fs.chmodSync(final, 0o550);

  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (target, ...args) => {
    if (target === final) throw Object.assign(new Error("entry removed during check"), { code: "ENOENT" });
    return lstat.call(fs, target, ...args);
  });
  const missingResult = publishBuild({ source: path.dirname(final), cacheRoot: seeded.cacheRoot,
    key: seeded.cacheKey, compatibility: seeded.compatibility, config: seeded.config, declaredEnv: {},
    run: () => { throw new Error("removed final must not be rebuilt while the reader is racing"); } });
  assert.equal(missingResult.ok, false);
  assert.match(missingResult.reason, /cache entry is unavailable/);
  t.mock.restoreAll();
});

test("builder refuses stale environment, npm mismatch, failed installs and missing install output", (t) => {
  const scenarios = [
    { name: "environment mismatch", recordedEnv: { COORD_CACHE_TEST_TENANT: "recorded" }, declaredEnv: {},
      expected: /environment does not match/ },
    { name: "npm mismatch", npmVersion: "99.0.0", expected: /npm version does not match/ },
    { name: "npm failure", installResult: { status: 17 }, expected: /isolated npm ci failed \(status 17\)/ },
    { name: "missing npm result", nullResult: true, expected: /isolated npm ci failed \(status unknown\)/ },
    { name: "missing node_modules", omitOutput: true, expected: /did not create node_modules/ },
  ];
  for (const [index, scenario] of scenarios.entries()) {
    const { root, worktree } = fixture(t);
    const cacheRoot = path.join(root, "cache");
    fs.mkdirSync(cacheRoot, { mode: 0o750 });
    fs.chmodSync(cacheRoot, 0o750);
    fs.chownSync(cacheRoot, process.getuid(), process.getgid());
    const config = { builderUid: process.getuid(), readerGid: process.getgid(),
      installerUid: process.getuid() + 1, installerGid: process.getgid(), npmCommand: "npm" };
    const installEnv = scenario.recordedEnv || process.env;
    const declaredConfig = { declaredEnv: scenario.recordedEnv ? ["COORD_CACHE_TEST_TENANT"] : [] };
    const compatibility = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] },
      config: declaredConfig, env: installEnv, run: npmVersion }).record;
    const run = (_bin, args) => {
      if (args[0] === "--version") return { status: 0, stdout: `${scenario.npmVersion || "10.8.2"}\n` };
      if (scenario.nullResult) return null;
      if (scenario.installResult) return scenario.installResult;
      if (!scenario.omitOutput) {
        fs.mkdirSync(path.join(worktree, "node_modules", `sample-${index}`), { recursive: true });
        fs.writeFileSync(path.join(worktree, "node_modules", `sample-${index}`, "index.js"), "ok\n");
      }
      return { status: 0 };
    };
    const result = publishBuild({ source: worktree, cacheRoot, key: String(index).repeat(64), compatibility, config,
      declaredEnv: scenario.recordedEnv ? { COORD_CACHE_TEST_TENANT: "recorded" } : {}, run, prepareInstallerTree: () => {} });
    assert.equal(result.ok, false, `${scenario.name} should not publish`);
    assert.match(result.reason, scenario.expected, scenario.name);
    assert.equal(fs.existsSync(path.join(cacheRoot, String(index).repeat(64))), false, `${scenario.name} leaves no entry`);
    assert.deepEqual(fs.readdirSync(path.join(cacheRoot, ".locks")), [], `${scenario.name} releases its key lock`);
  }
});

test("builder forwards only declared environment values whose digests match", (t) => {
  const variable = "COORD_CACHE_FOCUSED_TENANT";
  const previous = process.env[variable];
  process.env[variable] = "tenant-for-this-test";
  t.after(() => {
    if (previous === undefined) delete process.env[variable];
    else process.env[variable] = previous;
  });
  const digest = require("node:crypto").createHash("sha256").update(process.env[variable]).digest("hex");
  const { root, worktree } = fixture(t);
  const cacheRoot = path.join(root, "cache");
  fs.mkdirSync(cacheRoot, { mode: 0o750 });
  fs.chmodSync(cacheRoot, 0o750);
  const config = { builderUid: process.getuid(), readerGid: process.getgid(),
    installerUid: process.getuid() + 1, installerGid: process.getgid() };
  const compatibility = compatibilityRecord({ worktree, install: { name: "npm", bin: "npm", args: ["ci"] },
    config: { declaredEnv: [variable] }, env: process.env, run: npmVersion }).record;
  let forwarded;
  const run = (bin, args, options) => {
    if (args[0] === "--version") return { status: 0, stdout: "10.8.2\n" };
    forwarded = options.env;
    fs.mkdirSync(path.join(options.cwd, "node_modules"), { recursive: true });
    return { status: 0 };
  };
  const result = publishBuild({ source: worktree, cacheRoot, key: "1".repeat(64), compatibility, config,
    declaredEnv: { [variable]: digest }, run, prepareInstallerTree: () => {} });
  assert.equal(result.ok, true, result.reason);
  assert.equal(forwarded[variable], "tenant-for-this-test");
  assert.equal(forwarded.NPM_CONFIG_USERCONFIG, forwarded.NPM_CONFIG_GLOBALCONFIG);

  const missing = "COORD_CACHE_ABSENT_TENANT";
  const oldMissing = process.env[missing];
  delete process.env[missing];
  t.after(() => { if (oldMissing !== undefined) process.env[missing] = oldMissing; });
  const second = fixture(t);
  const secondCache = path.join(second.root, "cache");
  fs.mkdirSync(secondCache, { mode: 0o750 });
  fs.chmodSync(secondCache, 0o750);
  const secondCompatibility = compatibilityRecord({ worktree: second.worktree,
    install: { name: "npm", bin: "npm", args: ["ci"] }, config: { declaredEnv: [missing] }, env: process.env, run: npmVersion }).record;
  let secondEnv;
  const secondRun = (bin, args, options) => {
    if (args[0] === "--version") return { status: 0, stdout: "10.8.2\n" };
    secondEnv = options.env;
    fs.mkdirSync(path.join(options.cwd, "node_modules"), { recursive: true });
    return { status: 0 };
  };
  const secondResult = publishBuild({ source: second.worktree, cacheRoot: secondCache, key: "a".repeat(64),
    compatibility: secondCompatibility, config, declaredEnv: { [missing]: "0".repeat(64) }, run: secondRun,
    prepareInstallerTree: () => {} });
  assert.equal(secondResult.ok, true, secondResult.reason);
  assert.equal(Object.hasOwn(secondEnv, missing), false);
});

test("COORD-1054: lifecycle injects the cache installer into ticket start transitions", () => {
  const cachePath = path.resolve(__dirname, "dependency-install-cache.js");
  const transitionsPath = path.resolve(__dirname, "ticket-transitions.js");
  const lifecyclePath = path.resolve(__dirname, "lifecycle.js");
  const probe = `
    const assert = require("node:assert/strict");
    const cachePath = ${JSON.stringify(cachePath)};
    const transitionsPath = ${JSON.stringify(transitionsPath)};
    const lifecyclePath = ${JSON.stringify(lifecyclePath)};
    const installer = () => ({ status: "unchanged" });
    require.cache[cachePath] = { id: cachePath, filename: cachePath, loaded: true,
      exports: { installDependenciesForTicket: installer } };
    const transitionFactory = require(transitionsPath);
    let received;
    require.cache[transitionsPath].exports = (deps) => {
      received = deps.installDependenciesForTicket;
      return transitionFactory(deps);
    };
    require(lifecyclePath);
    assert.equal(received, installer, "the production composition root must pass the cache installer to ticket transitions");
  `;
  execFileSync(process.execPath, ["-e", probe], { cwd: path.resolve(__dirname, "../../.."), encoding: "utf8" });
});
