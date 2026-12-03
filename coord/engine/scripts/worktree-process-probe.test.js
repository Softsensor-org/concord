"use strict";

// The worktree process probe, with injected process tables. Taken from COORD-1101 for COORD-1079's
// helper cleanup: only the probe and the tests of the probe.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const probeModule = require("./worktree-process-probe.js");

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), "process-probe-")); }

test("worktree-process-probe: stands alone, so a worktree-release probe can import it without any other engine module", () => {
  const { spawnSync } = require("node:child_process");
  const code = `const m=require(${JSON.stringify(require.resolve("./worktree-process-probe.js"))});` +
    "const loaded=Object.keys(require.cache).filter((f)=>/session-liveness|ownership-release|identity-v2|journal-chain/.test(f));" +
    "console.log(JSON.stringify({fns:Object.keys(m).sort(),loaded}));";
  const out = JSON.parse(spawnSync(process.execPath, ["-e", code], { encoding: "utf8" }).stdout);
  assert.deepEqual(out, { fns: ["probeWorktreeProcesses", "realProcFs"], loaded: [] });
});

const WT = "/repo/wt";
function procTable(entries) {
  const byPid = new Map(entries.map((e) => [e.pid, e]));
  return {
    list: () => [...byPid.keys()],
    status: (pid) => { const e = byPid.get(pid); return e && `Name:\t${e.name || "p"}\nState:\t${e.state || "S"} (sleeping)\nPPid:\t${e.ppid ?? 1}\nUid:\t${e.uid ?? 1000}\t${e.uid ?? 1000}\t0\t0\n`; },
    stat: (pid) => { const e = byPid.get(pid); return e && `${pid} (${e.name || "p"}) ${e.state || "S"} ${e.ppid ?? 1} ${e.pgrp ?? pid} ${e.sess ?? pid} ${e.tty ?? 0} 0 0`; },
    cwd: (pid) => { const e = byPid.get(pid); return e.cwd === undefined ? { error: "EACCES" } : typeof e.cwd === "string" ? { path: e.cwd } : e.cwd; },
  };
}
const probe = (entries) => probeModule.probeWorktreeProcesses({ worktree: WT, procFs: procTable(entries), uid: 1000 });

const PROBES = [
  ["a readable process inside the worktree is inside", [{ pid: 10, cwd: `${WT}/src` }], { inside: 1, unknown: 0 }],
  ["a readable process outside is ignored", [{ pid: 10, cwd: "/home" }], { inside: 0, unknown: 0 }],
  ["a deleted cwd inside still counts as inside", [{ pid: 10, cwd: `${WT}/old (deleted)` }], { inside: 1, unknown: 0 }],
  ["a sibling path with the same prefix is not inside", [{ pid: 10, cwd: `${WT}-other` }], { inside: 0, unknown: 0 }],
  ["another uid is skipped even when unreadable", [{ pid: 10, uid: 0, cwd: undefined }], { inside: 0, unknown: 0, excluded: { other_uid: 1 } }],
  ["a zombie is excluded", [{ pid: 10, state: "Z", cwd: { error: "ENOENT" } }], { inside: 0, unknown: 0, excluded: { zombie: 1 } }],
  ["an exited process is skipped, not classified", [{ pid: 10, cwd: { error: "ENOENT" } }], { inside: 0, unknown: 0, excluded: { detached_leaf: 0, zombie: 0 } }],
  ["a process that exits between the listing and the read (ESRCH) is skipped, not classified", [{ pid: 10, cwd: { error: "ESRCH" } }], { inside: 0, unknown: 0, excluded: { detached_leaf: 0, zombie: 0, monitor: 0, leaf_outside_parent: 0 } }],
  ["an unexpected read error is not a skip: it stays classified", [{ pid: 10, cwd: { error: "EIO" }, tty: 3 }], { inside: 0, unknown: 1 }],
  ["a deleted worktree directory itself still counts as inside", [{ pid: 10, cwd: `${WT} (deleted)` }], { inside: 1, unknown: 0 }],
  ["a detached childless helper is excluded (ssh-agent shape)", [{ pid: 10, ppid: 1, sess: 10, pgrp: 10 }], { inside: 0, unknown: 0, excluded: { detached_leaf: 1 } }],
  ["a detached multi-thread helper is excluded (container process shape)", [{ pid: 10, ppid: 5, sess: 10, pgrp: 10 }], { inside: 0, unknown: 0, excluded: { detached_leaf: 1 } }],
  ["a detached helper with a controlling terminal is unknown", [{ pid: 10, ppid: 1, sess: 10, pgrp: 10, tty: 34816 }], { inside: 0, unknown: 1 }],
  ["a childless non-leader whose readable parent is outside is excluded (sd-pam shape)", [{ pid: 5, ppid: 1, cwd: "/", sess: 5 }, { pid: 10, ppid: 5, sess: 5, pgrp: 5 }], { inside: 0, unknown: 0, excluded: { leaf_outside_parent: 1 } }],
  ["a childless non-leader whose readable parent is inside the worktree is unknown", [{ pid: 5, ppid: 1, cwd: WT, sess: 5 }, { pid: 10, ppid: 5, sess: 5, pgrp: 5 }], { inside: 1, unknown: 1 }],
  ["a childless non-leader whose parent is also unreadable is unknown", [{ pid: 5, ppid: 1, cwd: undefined, sess: 5, pgrp: 1 }, { pid: 10, ppid: 5, sess: 5, pgrp: 5 }], { unknown: 2 }],
  ["a session monitor whose child is readable and outside is excluded (sshd shape)", [{ pid: 5, ppid: 1, sess: 1, pgrp: 1 }, { pid: 6, ppid: 5, cwd: "/home/u", sess: 6 }], { inside: 0, unknown: 0, excluded: { monitor: 1 } }],
  ["a monitor with a child inside the worktree is unknown", [{ pid: 5, ppid: 1, sess: 1, pgrp: 1 }, { pid: 6, ppid: 5, cwd: `${WT}/x`, sess: 6 }], { inside: 1, unknown: 1 }],
  ["a monitor with an unclassifiable child is unknown", [{ pid: 5, ppid: 1, sess: 1, pgrp: 1 }, { pid: 6, ppid: 5, sess: 6, pgrp: 6, tty: 1 }], { unknown: 2 }],
  ["a monitor with a zombie child is excluded", [{ pid: 5, ppid: 1, sess: 1, pgrp: 1 }, { pid: 6, ppid: 5, state: "Z", cwd: { error: "ENOENT" } }], { unknown: 0, excluded: { monitor: 1, zombie: 1 } }],
  ["a monitor with a terminal is unknown", [{ pid: 5, ppid: 1, sess: 1, pgrp: 1, tty: 3 }, { pid: 6, ppid: 5, cwd: "/", sess: 6 }], { unknown: 1 }],
];
for (const [name, entries, want] of PROBES) {
  test(`process probe: ${name}`, () => {
    const out = probe(entries);
    assert.equal(out.ok, true);
    assert.equal(out.inside.length, want.inside ?? 0, JSON.stringify(out));
    assert.equal(out.unknown.length, want.unknown ?? 0, JSON.stringify(out));
    for (const [cls, n] of Object.entries(want.excluded || {})) assert.equal(out.excluded[cls], n, `${cls}: ${JSON.stringify(out)}`);
  });
}

test("process probe: a worktree reached through a symlink is the same place as its real directory (realpath)", () => {
  const dir = tmp();
  try {
    const real = path.join(dir, "real");
    const link = path.join(dir, "link");
    fs.mkdirSync(path.join(real, "src"), { recursive: true });
    fs.symlinkSync(real, link);
    const table = procTable([{ pid: 10, cwd: path.join(real, "src") }, { pid: 11, cwd: path.join(dir, "elsewhere") }]);
    const viaLink = probeModule.probeWorktreeProcesses({ worktree: link, procFs: table, uid: 1000 });
    assert.deepEqual(viaLink.inside.map((p) => p.pid), [10], "a process in the real directory is inside a worktree named through the link");
    assert.deepEqual(probeModule.probeWorktreeProcesses({ worktree: real, procFs: table, uid: 1000 }).inside.map((p) => p.pid), [10]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("process probe: an unreadable process table or a missing worktree is not ok", () => {
  assert.equal(probeModule.probeWorktreeProcesses({ worktree: WT, procFs: { list: () => { const e = new Error("x"); e.code = "EACCES"; throw e; } }, uid: 1 }).ok, false);
  assert.equal(probeModule.probeWorktreeProcesses({ worktree: null, procFs: procTable([]), uid: 1 }).ok, false);
});

test("process probe: the shape measured on the host (113 ssh-agent, 8 sshd, 2 container, others) leaves nothing unknown", () => {
  const rows = [];
  let pid = 100;
  for (let i = 0; i < 113; i += 1) rows.push({ pid: pid += 1, ppid: i < 108 ? 1 : 50, sess: pid, pgrp: pid });
  rows.push({ pid: 50, ppid: 1, cwd: "/", sess: 50 });
  for (let i = 0; i < 8; i += 1) { const m = (pid += 1); rows.push({ pid: m, ppid: 1, sess: 1, pgrp: 1 }, { pid: (pid += 1), ppid: m, cwd: "/home/u", sess: pid }); }
  rows.push({ pid: (pid += 1), ppid: 50, sess: 50, pgrp: 50 }, { pid: (pid += 1), ppid: 1, state: "Z", cwd: { error: "ENOENT" } });
  const out = probe(rows);
  assert.equal(out.unknown.length, 0, JSON.stringify(out.unknown));
  assert.equal(out.excluded.monitor, 8);
});


test("COORD-1117: the real process-table reader lists numeric entries and reads status, stat and cwd, with an unreadable cwd reported by code", () => {
  const dir = tmp();
  try {
    fs.mkdirSync(path.join(dir, "42"));
    fs.mkdirSync(path.join(dir, "self"));
    fs.writeFileSync(path.join(dir, "42", "status"), "State:\tS (sleeping)\nPPid:\t1\nUid:\t1000\t1000\t0\t0\n");
    fs.writeFileSync(path.join(dir, "42", "stat"), "42 (node) S 1 42 42 0 0 0");
    fs.symlinkSync("/somewhere/else (deleted)", path.join(dir, "42", "cwd"));
    fs.mkdirSync(path.join(dir, "43"));
    const procFs = probeModule.realProcFs(dir);
    assert.deepEqual(procFs.list(), [42, 43], "only numeric entries are processes");
    assert.match(procFs.status(42), /^State:\tS/);
    assert.match(procFs.stat(42), /^42 \(node\)/);
    assert.equal(procFs.status(43), null, "a process that vanished mid-read has no status");
    assert.deepEqual(procFs.cwd(42), { path: "/somewhere/else (deleted)" });
    assert.deepEqual(procFs.cwd(43), { error: "ENOENT" });
    // A read that fails without an error code is still reported, as a generic I/O error.
    const original = fs.readlinkSync;
    fs.readlinkSync = () => { throw new Error("no code on this failure"); };
    try { assert.deepEqual(procFs.cwd(42), { error: "EIO" }); } finally { fs.readlinkSync = original; }
    // The probe reads the same table end to end: a process whose cwd is the worktree is inside.
    fs.rmSync(path.join(dir, "42", "cwd"));
    fs.symlinkSync(dir, path.join(dir, "42", "cwd"));
    const out = probeModule.probeWorktreeProcesses({ worktree: dir, procFs, uid: 1000 });
    assert.deepEqual(out.inside, [{ pid: 42, cwd: dir }]);
    assert.equal(out.ok, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("COORD-1117: a process whose status cannot be parsed is left out of the table instead of failing the probe", () => {
  const base = procTable([{ pid: 10, cwd: `${WT}/src` }, { pid: 11 }, { pid: 12 }, { pid: 13 }, { pid: 14 }]);
  const statuses = {
    11: "PPid:\t1\nUid:\tnot-a-number\nState:\tS (sleeping)\n", // a uid that is not a number
    12: "PPid:\t1\nUid:\t1000\t1000\t0\t0\n", // no State line at all
    13: null, // gone between the listing and the read
    14: "PPid:\t1\nUid:\t1000\t1000\t0\t0\nState:", // an empty State value
  };
  const withStatus = { ...base, status: (pid) => (pid in statuses ? statuses[pid] : base.status(pid)) };
  const out = probeModule.probeWorktreeProcesses({ worktree: WT, procFs: withStatus, uid: 1000 });
  assert.equal(out.ok, true);
  assert.deepEqual(out.inside.map((entry) => entry.pid), [10]);
  // 11 and 13 never entered the table; 12 and 14 did, with no state (unreadable cwd, detached leaves), so exactly two are excluded.
  assert.deepEqual(out.unknown, []);
  assert.equal(out.excluded.detached_leaf, 2);
});

test("COORD-1117: a process table that cannot be listed for a reason without a code is reported by its message", () => {
  const out = probeModule.probeWorktreeProcesses({ worktree: WT, procFs: { list: () => { throw new Error("proc is not mounted"); } }, uid: 1000 });
  assert.deepEqual(out, { ok: false, error: "process table unreadable: proc is not mounted", inside: [], unknown: [], excluded: {} });
});
