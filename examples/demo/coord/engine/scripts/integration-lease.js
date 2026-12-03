"use strict";

const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { GovernanceError } = require("./governance-context.js");
const { hasNonIntegrationClosure } = require("./delivery-evidence.js");
const { execFileSync } = require("node:child_process");

const TERM_MS = 2 * 60 * 60 * 1000;

function expiresAt(now = Date.now()) {
  return new Date(now + TERM_MS).toISOString();
}

function matchesSession(left, right) {
  return Boolean(left?.session_id && left.session_id === right?.session_id && left.handle === right.handle &&
    left.thread_id && left.thread_id === right.thread_id);
}

function holdsAuthority(holder, caller) {
  if (!holder || !caller) return false;
  return holder.lease || holder.session_bound ? matchesSession(holder, caller) : holder.handle === caller.handle;
}

function verifyExpiry(record, caller, state) {
  const { standby, expires_at: expires } = record.holder.lease;
  if (!matchesSession(standby, caller)) throw new GovernanceError("Landing takeover requires the approved standby session.");
  const sessions = JSON.parse(fs.readFileSync(state.AGENT_SESSIONS_PATH, "utf8"));
  const agents = JSON.parse(fs.readFileSync(state.AGENTS_PATH, "utf8"));
  const inDomain = sessions.filter(s => s.board_path === state.BOARD_PATH);
  if (!inDomain.some(s => s.status === "active" && matchesSession(s, caller)) ||
      !agents.some(a => a.status === "active" && a.handle === caller.handle)) {
    throw new GovernanceError("Landing takeover requires an active registered standby.");
  }
  const owner = inDomain.find(s => matchesSession(s, record.holder));
  const deadline = Date.parse(expires);
  const lastSeen = Date.parse(owner?.last_seen_at || owner?.claimed_at);
  if (!Number.isFinite(deadline) || !Number.isFinite(lastSeen)) throw new GovernanceError("Cannot prove holder lease expiry from its session record.");
  if (Date.now() < Math.max(deadline, lastSeen + TERM_MS)) throw new GovernanceError("Integration holder lease is still live.");
  return { expires_at: expires, holder_last_seen: new Date(lastSeen).toISOString() };
}

// Only a final, non-force board push has a uniquely verifiable completion
// point. Earlier merge/PR windows may have outstanding provider side effects.
function git(root, args) {
  try {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    throw new GovernanceError(`Cannot verify publication evidence (${args[0]} failed). Use gov integration recover.`);
  }
}

function publicationIntent(root, remote, branch, url = git(root, ["remote", "get-url", "--push", "--all", remote])) {
  return { head: git(root, ["rev-parse", "HEAD"]), remote, branch,
    push_url: createHash("sha256").update(url).digest("hex") };
}

function verifyPublication(op, ticket, verb, state, executor, readJournal) {
  const p = op.final_push;
  if (op.ticket !== ticket || op.verb !== verb || !p || op.requires_recovery ||
      !(executor === "gone" || (executor === "held" && op.status === "interrupted"))) {
    throw new GovernanceError("Cannot exclude a live executor or establish the matching final board push. Use gov integration recover.");
  }
  const root = path.dirname(state.RUNTIME_DIR);
  const dest = git(root, ["remote", "get-url", "--push", "--all", p.remote]);
  const current = publicationIntent(root, p.remote, p.branch, dest);
  if (dest.includes("\n") || current.head !== p.head || current.push_url !== p.push_url ||
      git(root, ["ls-remote", "--refs", "--exit-code", "--", dest, "refs/heads/" + p.branch]) !== p.head + "\trefs/heads/" + p.branch) {
    throw new GovernanceError("Cannot prove the final push reached the exact recorded destination and commit. Use gov integration recover.");
  }
  // Compare exact committed bytes without loading large journals into memory.
  const top = git(root, ["rev-parse", "--show-toplevel"]);
  for (const file of [state.BOARD_PATH, state.GOVERNANCE_EVENT_LOG_PATH]) {
    const rel = path.relative(top, file);
    if (git(root, ["rev-parse", p.head + ":" + rel]) !== git(root, ["hash-object", "--", file])) {
      throw new GovernanceError("Local board or journal differs from the published receipt. Use gov integration recover.");
    }
  }
  const board = JSON.parse(fs.readFileSync(state.BOARD_PATH, "utf8"));
  const row = board.sections.flatMap(s => s.rows || []).find(r => r.ID === ticket);
  const receipt = board.landing_index?.[ticket];
  if (row?.Status !== "done" || !(/^[a-f0-9]{40,64}$/.test(receipt?.commit_sha || "") || hasNonIntegrationClosure(board, row))) {
    throw new GovernanceError("Missing terminal ticket and landing evidence in published board. Use gov integration recover.");
  }
  const terminal = readJournal?.().findLast(event => event.ticket === ticket && event.after_status === "done" &&
    ["review", "doing"].includes(event.before_status) && event.result === "succeeded" &&
    ["mark-done", "land", "finalize"].includes(event.command) && Date.parse(event.ts) >= Date.parse(op.started_at));
  if (!terminal) throw new GovernanceError("The published journal has no matching terminal transition for this operation. Use gov integration recover.");
  return { terminal_event: terminal.ts, operation: op.id, published_commit: p.head, remote: p.remote, branch: p.branch };
}

function requestDigest(command, args) {
  return createHash("sha256").update(JSON.stringify([command, args])).digest("hex");
}

module.exports = { holdsAuthority, requestDigest, expiresAt, matchesSession, verifyExpiry, publicationIntent, verifyPublication };
