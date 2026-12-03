"use strict";

// COORD-1100 (ADR 0034): is another Coord session live in the TARGET installation right now?
// `coord upgrade` asks before it takes the upgrade lock or recovers an interrupted upgrade.
//
// Rule (human admin, 2026-12-01): identities are used for live session conflicts and not for
// future holdouts. Only a session that is live NOW blocks. A registered identity, an owned
// ticket, a stale lock or lease and an ended session never block. So this module reads three
// kinds of evidence and nothing else. Each is judged by the rule that already exists:
//   1. Session records (agent_sessions.json): isLiveForeignSession, the COORD-222 predicate
//      the co-located-writer guard uses. Active, another thread, heartbeat inside the window
//      (SESSION_LIVE_WINDOW_MS: identity-v2's 15 minute default TTL, human ruling 2026-12-01).
//   2. Identity-v2 instances (identity/instances.json): identity-v2 isFresh, the predicate
//      behind leaseHeldByOtherLiveInstance. Active and heartbeat inside the 15 minute TTL.
//   3. Registered gate processes (gate-procs/*.json): gate-proc-registry classifyEntry. A
//      recorded pid is still running with the recorded start time (the pid-reuse guard).
// Ticket locks are NOT read. A lock heartbeat alone (isWorkspaceLeaseLive allows 24 hours) is
// not liveness; a lock's owner is live only through the evidence above. isWorkspaceLeaseLive is
// deliberately not called: its 24 hour windows would turn hours-old idle owners into holdouts.
//
// Hardening: a heartbeat more than one TTL in the future is reported as unverified, not live
// (this check only; the shared predicate is unchanged). Every record is read bounded and from a
// regular file only; a malformed gate entry is unverified and never throws; a gate process that
// is a zombie or already exited is ended and does not block; every field in a message is
// escaped and truncated, and at most 10 sessions are listed.
//
// Unreadable evidence (corrupt, unsupported or unreadable files) is reported as `unverified` and
// does NOT block (human ruling 2026-12-01: warn and continue). ADR 0034 favours failing closed,
// but a corrupt file is not a live session.
//
// Limits, stated plainly: this reads the target's files on this host only; it cannot see
// writers outside Coord; a session may start after the check (COORD-516-F2 stays unfixed); a
// session idle for less than 15 minutes still counts as live and one quiet for longer does not; a
// crashed upgrade's own session record counts as live for up to 15 minutes, so recovering it
// within that time of the crash can be refused until the window passes; the instance TTL comes from this
// process's COORD_INSTANCE_TTL; the first upgrade onto a version that has this check runs the
// engine already installed, which does not have it, so that upgrade is unprotected.

const fs = require("node:fs");
const path = require("node:path");
const identityV2 = require("./identity-v2.js");
const gateProcRegistry = require("./gate-proc-registry.js");
const { isLiveForeignSession, sessionHeartbeatMs, currentThreadId } = require("./governance-constants.js");
const { readProcState } = require("./process-identity.js");
const { readProviderIdentity } = require("./runtime-authority-decision.js");

// Human ruling 2026-12-01: "15 minutes, warn and continue". How recent a session record's
// heartbeat must be to count as live: the identity-v2 default TTL, 15 minutes. A one-line
// switch, tested at both 15 minutes and 4 hours. The COORD-222 4 hour idle window
// (AGENT_SESSION_IDLE_MS) still governs the co-located-writer guard and is not touched.
// Cost, stated plainly: an agent that edits for over 15 minutes without a gov command stops
// counting as live and does not block an upgrade. A registered running gate process counts
// however long it runs.
const SESSION_LIVE_WINDOW_MS = identityV2.DEFAULT_TTL_SECONDS * 1000;

const RUNTIME_REL = "coord/.runtime";
const SESSION_FILE_RELS = [`${RUNTIME_REL}/agent_sessions.json`, "coord/agent_sessions.json"];
const GATE_PROCS_REL = `${RUNTIME_REL}/gate-procs`;
const INSTANCES_REL = `${RUNTIME_REL}/identity/instances.json`;
const MAX_EVIDENCE_BYTES = 16 * 1024 * 1024;
const MAX_GATE_ENTRY_BYTES = 64 * 1024;
const MAX_FIELD_CHARS = 80;
const MAX_LISTED = 10;
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

// Escape control, bidi and zero-width characters and truncate, so a record can never forge or flood a message.
function clean(value, max = MAX_FIELD_CHARS) {
  const text = String(value ?? "").replace(CONTROL_CHARS, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

// A regular file only (never a FIFO, device, directory or symlink), bounded in size, opened
// without blocking. Null when absent. Anything else throws and the caller reports it.
function readEvidenceFile(file, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(file, OPEN_FLAGS);
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error("not a regular file");
    if (stat.size > maxBytes) throw new Error(`larger than ${maxBytes} bytes`);
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function reasonOf(error) {
  return clean((error && (error.code || error.message)) || "unreadable");
}

// The caller's own identity, from the one provider thread-id resolver. Sub-agents that share
// one provider session id and set no COORD_SESSION_ID are one session to the engine, so they
// cannot block each other.
function ownIdentity(env = process.env) {
  const provider = readProviderIdentity(env);
  const threadId = currentThreadId(env) || null;
  return {
    thread_id: threadId,
    instance_id: provider.instanceId || null,
    provider_session_ids: [provider.providerSessionId, threadId].filter(Boolean),
  };
}

function isOwnThread(identities, threadId) {
  return identities.some((identity) => identity.thread_id && identity.thread_id === threadId);
}

function isOwnInstance(identities, instance) {
  return identities.some((identity) => {
    if (identity.instance_id && instance.instance_id === identity.instance_id) return true;
    return Boolean(instance.provider_session_id) && identity.provider_session_ids.includes(instance.provider_session_id);
  });
}

function sessionEvidence(root, context) {
  const live = [];
  const unverified = [];
  const seen = new Set();
  for (const rel of SESSION_FILE_RELS) {
    let records;
    try {
      const raw = readEvidenceFile(path.join(root, rel), MAX_EVIDENCE_BYTES);
      if (raw === null) continue;
      records = JSON.parse(raw);
      if (!Array.isArray(records)) throw new Error("not a JSON array");
    } catch (error) {
      unverified.push({ source: rel, reason: reasonOf(error) });
      continue;
    }
    for (const session of records) {
      if (!session || session.status !== "active" || isOwnThread(context.identities, session.thread_id)) continue;
      if (sessionHeartbeatMs(session) - context.now > context.ttlMs) {
        unverified.push({ source: rel, reason: `session ${clean(session.session_id)} has a heartbeat in the future` });
        continue;
      }
      if (!isLiveForeignSession(session, { currentThreadId: null, now: context.now, idleMs: context.windowMs })) continue;
      if (seen.has(session.session_id)) continue;
      seen.add(session.session_id);
      live.push({
        kind: "session", id: clean(session.session_id || "?"), handle: clean(session.handle || "?"),
        thread_id: clean(session.thread_id), last_seen_at: clean(session.last_seen_at || session.claimed_at || "unknown"),
      });
    }
  }
  return { live, unverified };
}

function instanceEvidence(root, context) {
  let registry;
  try {
    const file = path.join(root, INSTANCES_REL);
    const raw = readEvidenceFile(file, MAX_EVIDENCE_BYTES);
    if (raw === null) return { live: [], unverified: [] };
    registry = identityV2.parseRegistryText(raw, file);
  } catch (error) {
    return { live: [], unverified: [{ source: INSTANCES_REL, reason: reasonOf(error) }] };
  }
  const live = registry.instances
    .filter((instance) => !isOwnInstance(context.identities, instance))
    .filter((instance) => identityV2.isFresh(instance, context.ttlMs, context.now))
    .map((instance) => ({
      kind: "instance", id: clean(instance.instance_id), owner: clean(instance.owner || "?"),
      provider_session_id: clean(instance.provider_session_id || ""), heartbeat_at: clean(instance.heartbeat_at),
      holds_lease: registry.leases[instance.owner]?.instance_id === instance.instance_id,
    }));
  return { live, unverified: [] };
}

// Ended: state X, or state Z with no other thread. A zombie leader whose other threads still run
// keeps the process running, so it counts as live. This check only; readProcState is unchanged.
function isEnded(pid, procRoot) {
  const state = readProcState(pid, procRoot);
  if (state === "X") return true;
  if (state !== "Z") return false;
  try {
    return fs.readdirSync(path.join(procRoot, String(pid), "task")).length <= 1;
  } catch {
    return true;
  }
}

function classifyGateEntry(file, context) {
  const raw = readEvidenceFile(file, MAX_GATE_ENTRY_BYTES);
  if (raw === null) throw new Error("vanished");
  const entry = JSON.parse(raw);
  if (!entry || typeof entry !== "object" || typeof entry.gate_run_id !== "string") throw new Error("not a gate entry");
  if (entry.procs !== undefined && !Array.isArray(entry.procs)) throw new Error("procs is not an array");
  const verdict = gateProcRegistry.classifyEntry(entry, { procRoot: context.procRoot });
  const running = verdict.matchedProcs.filter((proc) => !isEnded(proc.pid, context.procRoot));
  if (!verdict.ownerLive || running.length === 0) return null;
  return {
    kind: "gate-process", id: clean(verdict.gateRunId), ticket: clean(entry.ticket || "none"),
    pids: running.map((proc) => proc.pid),
  };
}

function gateProcessEvidence(root, context) {
  const registryDir = path.join(root, GATE_PROCS_REL);
  let names;
  try {
    names = fs.readdirSync(registryDir).filter((name) => name.endsWith(".json"));
  } catch (error) {
    if (error && error.code === "ENOENT") return { live: [], unverified: [] };
    return { live: [], unverified: [{ source: GATE_PROCS_REL, reason: reasonOf(error) }] };
  }
  const live = [];
  const unverified = [];
  for (const name of names) {
    try {
      const found = classifyGateEntry(path.join(registryDir, name), context);
      if (found) live.push(found);
    } catch (error) {
      unverified.push({ source: `${GATE_PROCS_REL}/${clean(name)}`, reason: reasonOf(error) });
    }
  }
  return { live, unverified };
}

function describe(item) {
  if (item.kind === "session") {
    return `session ${item.id} (handle ${item.handle}, thread ${item.thread_id}, last seen ${item.last_seen_at})`;
  }
  if (item.kind === "instance") {
    return `identity instance ${item.id} (owner ${item.owner}, heartbeat ${item.heartbeat_at})`;
  }
  return `gate run ${item.id} (ticket ${item.ticket}, pid ${item.pids.join(", ")})`;
}

// guard:upgrade-apply-safety
function refusalMessage(live) {
  const more = live.length > MAX_LISTED ? `; and ${live.length - MAX_LISTED} more` : "";
  const named = live.slice(0, MAX_LISTED).map(describe).join("; ");
  return `another Coord session is live in this installation: ${named}${more}. ` +
    "Upgrade and recovery of an interrupted upgrade need exclusive control (ADR 0034). " +
    "Wait for it to finish, or end it in the target installation (a stray session: coord/scripts/gov agent-release " +
    '<session-id> --human-admin-override "<reason>"; a gate run: let the gate finish), then run coord upgrade again. ' +
    "An identity instance stops blocking after 15 minutes without a heartbeat and a session record after 15 minutes " +
    "without one, so recovering an interrupted upgrade within 15 minutes of its crash can be refused until then " +
    "(check with coord upgrade --dry-run or coord/scripts/gov agent-status <handle>). An agent that edits quietly " +
    "for longer without a gov command does not count as live. This check cannot see writers outside Coord and " +
    "cannot stop a session that starts after it; the symlink and rename race (COORD-516-F2) is not fixed.";
}

function unverifiedLines(unverified) {
  return unverified.map((item) => `coord upgrade: WARNING - could not verify that no other session is live: ` +
    `${item.source} (${item.reason}). Continuing: unreadable evidence is not a live session.`);
}

function createUpgradeLiveSessions({
  env = process.env, nowMs = () => Date.now(), procRoot = "/proc", sessionWindowMs = SESSION_LIVE_WINDOW_MS,
} = {}) {
  function check(targetRoot) {
    const context = {
      identities: [ownIdentity(env)], now: nowMs(), ttlMs: identityV2.ttlMsFromEnv(env), windowMs: sessionWindowMs, procRoot,
    };
    const found = [sessionEvidence, instanceEvidence, gateProcessEvidence].map((read) => read(targetRoot, context));
    return { live: found.flatMap((part) => part.live), unverified: found.flatMap((part) => part.unverified) };
  }
  return { check, refusalMessage, unverifiedLines };
}

module.exports = {
  createUpgradeLiveSessions, refusalMessage, clean, SESSION_LIVE_WINDOW_MS,
};
