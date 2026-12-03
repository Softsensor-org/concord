"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const createUpgradeLock = require("./upgrade-lock.js");

function makeFixture({ renameSync, mkdirSync, rmdirSync, rmSync, writeJsonAtomicSync, signalProcess } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coord-upgrade-lock-"));
  const lockDir = path.join(root, "coord", ".runtime", "upgrade-lock");
  const fsOps = new Proxy(fs, {
    get(target, key) {
      if (key === "renameSync" && renameSync) return renameSync;
      if (key === "mkdirSync" && mkdirSync) return mkdirSync;
      if (key === "rmdirSync" && rmdirSync) return rmdirSync;
      if (key === "rmSync" && rmSync) return rmSync;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const locks = createUpgradeLock({
    fs: fsOps,
    UPGRADE_LOCK_REL: "coord/.runtime/upgrade-lock",
    hostname: () => os.hostname(),
    nowMs: () => Date.now(),
    signalProcess: signalProcess || (() => { throw Object.assign(new Error("process is gone"), { code: "ESRCH" }); }),
    unverifiableLockStaleMs: 60_000,
    writeJsonAtomicSync: writeJsonAtomicSync || ((file, value) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));
    }),
    writeUpgradeReceipt() {},
    fsyncDirectoryBestEffort() {},
    checkpoint() {},
    validateTargetCoordRoot() {},
  });
  return { root, lockDir, locks };
}

function seedStaleOwner(lockDir) {
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({
    schema: 1,
    lock_id: "a".repeat(32),
    pid: 999999,
    host: os.hostname(),
    acquired_at: "2026-09-30T00:00:00.000Z",
  }));
}

test("COORD-516 releasing an absent target lock is a no-op", () => {
  const { root, lockDir, locks } = makeFixture();
  try {
    assert.deepEqual(locks.releaseUpgradeLock(null), { released: false });
    assert.equal(fs.existsSync(lockDir), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("COORD-786 upgrade lock retries when a stale lock vanishes during quarantine", () => {
  let renameCalls = 0;
  const { root, lockDir, locks } = makeFixture({
    renameSync(source, destination) {
      renameCalls += 1;
      if (renameCalls === 1) {
        fs.rmSync(source, { recursive: true, force: true });
        throw Object.assign(new Error("lock disappeared"), { code: "ENOENT" });
      }
      return fs.renameSync(source, destination);
    },
  });
  try {
    seedStaleOwner(lockDir);
    const lock = locks.acquireUpgradeLock(root);
    assert.equal(renameCalls, 1);
    assert.equal(fs.existsSync(path.join(lockDir, "owner.json")), true);
    assert.equal(locks.releaseUpgradeLock(lock).released, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("COORD-786 quarantine retries stop after the bounded attempt count", () => {
  let renameCalls = 0;
  const { root, lockDir, locks } = makeFixture({
    renameSync() {
      renameCalls += 1;
      throw Object.assign(new Error("quarantine entry disappeared"), { code: "ENOENT" });
    },
  });
  try {
    seedStaleOwner(lockDir);
    assert.throws(() => locks.acquireUpgradeLock(root), /unable to acquire target upgrade lock after concurrent recovery attempts/);
    assert.equal(renameCalls, 4);
    assert.equal(fs.existsSync(path.join(lockDir, "owner.json")), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("COORD-516 failed owner publication cleans a new lock and restores quarantined stale ownership", () => {
  let failOwnerWrite = false;
  const { root, lockDir, locks } = makeFixture({
    writeJsonAtomicSync(file, value) {
      if (failOwnerWrite) throw new Error("owner metadata write failed");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(value));
    },
  });
  const fresh = makeFixture({
    writeJsonAtomicSync() { throw new Error("owner metadata write failed"); },
  });
  try {
    assert.throws(() => fresh.locks.acquireUpgradeLock(fresh.root), /owner metadata write failed/);
    assert.equal(fs.existsSync(fresh.lockDir), false, "a newly-created lock directory is removed");

    seedStaleOwner(lockDir);
    failOwnerWrite = true;
    assert.throws(() => locks.acquireUpgradeLock(root), /owner metadata write failed/);
    const restored = JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8"));
    assert.equal(restored.lock_id, "a".repeat(32));
    assert.equal(fs.readdirSync(path.dirname(lockDir)).some((name) => name.includes(".stale-")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(fresh.root, { recursive: true, force: true });
  }
});

test("COORD-786 upgrade lock surfaces a non-ENOENT quarantine failure", () => {
  const { root, lockDir, locks } = makeFixture({
    renameSync() { throw Object.assign(new Error("permission denied"), { code: "EACCES" }); },
  });
  try {
    seedStaleOwner(lockDir);
    assert.throws(() => locks.acquireUpgradeLock(root), (error) => error.code === "EACCES");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("COORD-786 upgrade lock rejects a busy directory with unknown ownership", () => {
  const { root, lockDir, locks } = makeFixture();
  try {
    fs.mkdirSync(lockDir, { recursive: true });
    assert.throws(() => locks.acquireUpgradeLock(root), /upgrade lock busy for target \(unknown holder;/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("COORD-786 upgrade lock propagates non-EEXIST directory creation failures", () => {
  let blockedPath;
  const { root, lockDir, locks } = makeFixture({
    mkdirSync(target, options) {
      if (target === blockedPath) throw Object.assign(new Error("creation refused"), { code: "EACCES" });
      return fs.mkdirSync(target, options);
    },
  });
  try {
    blockedPath = lockDir;
    assert.throws(() => locks.acquireUpgradeLock(root), (error) => error.code === "EACCES");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("COORD-1002 created directories sort deepest-first and same-depth siblings deterministically", () => {
  const { root, locks } = makeFixture();
  try {
    const actions = [
      { action: "add", rel: "coord/zeta/one/a.js" },
      { action: "update", rel: "coord/alpha/two/b.js" },
    ];
    assert.deepEqual(locks.createdDirectoriesForActions(root, actions, (base, rel) => path.join(base, ...rel.split("/"))), [
      "coord/zeta/one", "coord/alpha/two", "coord/zeta", "coord/alpha", "coord",
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("COORD-1002 empty-directory cleanup ignores ENOENT and ENOTEMPTY, but reports actionable failures", () => {
  const { root, locks } = makeFixture();
  try {
    const nonEmpty = path.join(root, "coord", "kept");
    fs.mkdirSync(path.join(nonEmpty, "child"), { recursive: true });
    fs.writeFileSync(path.join(nonEmpty, "child", "keep.txt"), "keep\n");
    const failures = locks.removeEmptyDirectories(root, ["coord/missing", "coord/kept"], (base, rel) => path.join(base, ...rel.split("/")));
    assert.deepEqual(failures, []);
    assert.equal(fs.existsSync(path.join(nonEmpty, "child", "keep.txt")), true);

    const blocked = path.join(root, "coord", "blocked");
    fs.mkdirSync(blocked);
    const broken = makeFixture({ rmdirSync(target) {
      if (target === blocked) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      return fs.rmdirSync(target);
    }});
    try {
      const reported = broken.locks.removeEmptyDirectories(root, ["coord/blocked"], (base, rel) => path.join(base, ...rel.split("/")));
      assert.equal(reported.length, 1);
      assert.equal(reported[0].path, "coord/blocked");
      assert.equal(reported[0].error.code, "EACCES");
    } finally {
      fs.rmSync(broken.root, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("COORD-1002 created-directory journal validation accepts legacy absence and rejects malformed lists", () => {
  const { root, locks } = makeFixture();
  try {
    assert.equal(locks.validCreatedDirectories(undefined), true);
    assert.equal(locks.validCreatedDirectories(["coord/scripts/new"]), true);
    assert.equal(locks.validCreatedDirectories("coord/scripts/new"), false);
    assert.equal(locks.validCreatedDirectories(["coord/scripts/new", null]), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("COORD-516 a signal permission error means the owner is alive and the lock stays busy", () => {
  const { root, lockDir, locks } = makeFixture({ signalProcess: () => { throw Object.assign(new Error("not permitted"), { code: "EPERM" }); } });
  try {
    seedStaleOwner(lockDir);
    const verdict = locks.classifyExistingLock(lockDir);
    assert.equal(verdict.stale, false);
    assert.equal(verdict.reason, "same-host process is alive");
    assert.throws(() => locks.acquireUpgradeLock(root), /upgrade lock busy for target/);
    assert.equal(fs.existsSync(path.join(lockDir, "owner.json")), true, "the live owner's lock is left intact");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
