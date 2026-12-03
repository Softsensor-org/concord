"use strict";
// Which processes could be working inside a worktree (from COORD-1101's probe, taken alone for COORD-1079).
// Standalone: it requires only node built-ins. Read-only: /proc reads, no signals.
//
// Known limits, which the callers' other keep rules (lease, recent tracked-file change, gate processes,
// cleanliness, pushed state, ignored files) must cover:
//   - an agent whose cwd is the repository root, outside the worktree, is not seen;
//   - a detached, childless, terminal-less process that cannot be read and is in the worktree is treated as
//     a harmless helper, and so is a childless process whose parent is outside the worktree;
//   - other users' processes are skipped;
//   - no readable process table (no /proc) is not ok, which callers must read as unknown.

const fs = require("node:fs");
const path = require("node:path");

function realProcFs(root = "/proc") {
  const read = (pid, file) => { try { return fs.readFileSync(path.join(root, String(pid), file), "utf8"); } catch { return null; } };
  return {
    list: () => fs.readdirSync(root).filter((name) => /^\d+$/.test(name)).map(Number),
    status: (pid) => read(pid, "status"),
    stat: (pid) => read(pid, "stat"),
    cwd: (pid) => {
      try { return { path: fs.readlinkSync(path.join(root, String(pid), "cwd")) }; }
      catch (error) { return { error: error.code || "EIO" }; }
    },
  };
}

function parseProc(procFs, pid) {
  const status = procFs.status(pid);
  const stat = procFs.stat(pid);
  if (!status || !stat) return null;
  const field = (name) => (status.match(new RegExp(`^${name}:\\s*(.*)$`, "m")) || [])[1] || "";
  const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const uid = Number(field("Uid").split(/\s+/)[0]);
  if (!Number.isInteger(uid)) return null;
  return {
    pid, state: field("State").trim()[0], ppid: Number(field("PPid")), uid,
    pgrp: Number(rest[2]), sess: Number(rest[3]), tty: Number(rest[4]),
  };
}

const inside = (cwd, worktree) => cwd === worktree || cwd.startsWith(worktree + path.sep);

// Same-uid processes whose cwd cannot be read are mostly permanent non-dumpable helpers
// (ssh-agent, gpg-agent, sshd session monitors, container processes). They are excluded by
// structure, never by name, and only when nothing about them could be an agent or a tool it
// runs. Everything else stays unknown.
function probeWorktreeProcesses({ worktree, procFs = realProcFs(), uid = process.getuid?.() } = {}) {
  if (!worktree) return { ok: false, error: "no worktree", inside: [], unknown: [], excluded: {} };
  let pids;
  try {
    pids = procFs.list();
  } catch (error) {
    return { ok: false, error: `process table unreadable: ${error.code || error.message}`, inside: [], unknown: [], excluded: {} };
  }
  const target = path.resolve(worktree);
  let real = target;
  try { real = fs.realpathSync(target); } catch { /* worktree may be absent; compare the literal path */ }
  const table = new Map();
  for (const pid of pids) {
    const p = parseProc(procFs, pid);
    if (p) table.set(pid, p);
  }
  const children = new Map();
  for (const p of table.values()) children.set(p.ppid, [...(children.get(p.ppid) || []), p.pid]);
  const excluded = { other_uid: 0, zombie: 0, detached_leaf: 0, leaf_outside_parent: 0, monitor: 0, readable_outside: 0 };
  const insideList = [];
  const unreadable = new Map();
  for (const p of table.values()) {
    if (p.uid !== uid) { excluded.other_uid += 1; continue; }
    if (p.state === "Z") { excluded.zombie += 1; continue; }
    const cwd = procFs.cwd(p.pid);
    if (cwd.path !== undefined) {
      const resolved = path.resolve(cwd.path.replace(/ \(deleted\)$/, ""));
      if (inside(resolved, target) || inside(resolved, real)) insideList.push({ pid: p.pid, cwd: resolved });
      else excluded.readable_outside += 1;
    } else if (cwd.error === "ENOENT" || cwd.error === "ESRCH") continue;
    else unreadable.set(p.pid, { ...p, error: cwd.error });
  }
  const insidePids = new Set(insideList.map((p) => p.pid));
  const verdict = new Map();
  const classify = (p, depth = 0) => {
    if (verdict.has(p.pid)) return verdict.get(p.pid);
    verdict.set(p.pid, { cls: "unknown", reason: "cycle" });
    const kids = children.get(p.pid) || [];
    let out;
    if (p.tty !== 0) out = { cls: "unknown", reason: "has a controlling terminal" };
    else if (kids.length === 0 && p.sess === p.pid && p.pgrp === p.pid) out = { cls: "detached_leaf" };
    else if (kids.length === 0) {
      const parent = table.get(p.ppid);
      const parentCwd = parent && parent.uid === uid && !unreadable.has(parent.pid) ? procFs.cwd(parent.pid) : null;
      const parentPath = parentCwd && parentCwd.path !== undefined ? path.resolve(parentCwd.path) : null;
      if (parentPath && !inside(parentPath, target) && !inside(parentPath, real)) out = { cls: "leaf_outside_parent" };
      else out = { cls: "unknown", reason: "leaf whose parent cannot be shown to be outside the worktree" };
    } else {
      const bad = kids.map((id) => table.get(id)).filter(Boolean).filter((kid) => {
        if (kid.uid !== uid || kid.state === "Z") return false;
        if (insidePids.has(kid.pid)) return true;
        return unreadable.has(kid.pid) ? classify(unreadable.get(kid.pid), depth + 1).cls === "unknown" : false;
      });
      out = bad.length === 0 ? { cls: "monitor" } : { cls: "unknown", reason: "has a child that is in the worktree or unclassifiable" };
    }
    verdict.set(p.pid, out);
    return out;
  };
  const unknownList = [];
  for (const p of unreadable.values()) {
    const v = classify(p);
    if (v.cls === "unknown") unknownList.push({ pid: p.pid, reason: `${v.reason} (cwd ${p.error})` });
    else excluded[v.cls] += 1;
  }
  return { ok: true, inside: insideList, unknown: unknownList, excluded };
}

module.exports = { probeWorktreeProcesses, realProcFs };
