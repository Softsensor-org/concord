"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { gitTry: defaultGitTry } = require("./git-ops.js");
const gateRegistry = require("./gate-proc-registry.js");
const { probeWorktreeProcesses } = require("./worktree-process-probe.js");
const processIdentity = require("./process-identity.js");
const { candidateTicketIds } = require("./landing-reconciliation.js");

function asError(error) {
  return error instanceof Error ? error.message : String(error);
}

function within(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function normalizePrState(state, mergedAt) {
  if (mergedAt) return "merged";
  return typeof state === "string" ? state.toLowerCase() : null;
}

// COORD-1080: the identity of one checkout, bound at registration. A checkout recreated at the same path
// has a new git directory (new birth time, usually a new inode), so it cannot inherit the registration.
function checkoutIdentity(worktreePath, { gitTry = defaultGitTry, fileSystem = fs } = {}) {
  const result = gitTry(worktreePath, ["rev-parse", "--absolute-git-dir"]);
  if (!result || result.status !== 0) throw new Error("could not read the checkout's git directory");
  const gitDir = String(result.stdout || "").trim();
  const stat = fileSystem.statSync(gitDir);
  return { git_dir: gitDir, ino: String(stat.ino), birthtime_ms: Math.trunc(stat.birthtimeMs) };
}

// Whether `ancestor` is `descendant` or one of its ancestors: true, false, or null when Git cannot say
// (a commit that is not present locally is unknown, never unrelated).
function commitContains({ gitTry = defaultGitTry, root, ancestor, descendant }) {
  if (!/^[0-9a-f]{40,64}$/i.test(String(ancestor)) || !/^[0-9a-f]{40,64}$/i.test(String(descendant))) return null;
  const result = gitTry(root, ["merge-base", "--is-ancestor", ancestor, descendant]);
  if (result?.status === 0) return true;
  return result?.status === 1 ? false : null;
}

function createWorkspaceReleaseProbes(deps = {}) {
  const gitTry = deps.gitTry || defaultGitTry;
  const fileSystem = deps.fs || fs;
  const pathApi = deps.path || path;
  const now = deps.now || (() => Date.now());
  const heartbeatTtlMs = Number.isFinite(deps.heartbeatTtlMs) ? deps.heartbeatTtlMs : 30 * 60 * 1000;
  // COORD-1079: a host that does not answer must not hang a verb. Every call to the remote is bounded and never
  // prompts; a timeout is a failed call, which the callers read as unknown and keep the checkout.
  const remoteTimeoutMs = Number.isFinite(deps.remoteTimeoutMs) ? deps.remoteTimeoutMs : 30000;
  const remoteGit = (root, args) => gitTry(root, args, { timeout: remoteTimeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });

  function invoke(name, fn, fallback, errors) {
    try {
      const value = fn();
      if (value === undefined) throw new Error("probe returned undefined");
      return value;
    } catch (error) {
      errors.push({ probe: name, error: asError(error) });
      return fallback;
    }
  }

  function git(root, args, options = {}) {
    if (typeof root !== "string" || !root) throw new Error("repository root is unavailable");
    const result = gitTry(root, args, options);
    if (!result || result.status !== 0) throw new Error(String(result?.stderr || `git ${args.join(" ")} failed` ).trim());
    return String(result.stdout || "");
  }

  function worktreeList(root) {
    if (deps.listWorktrees) return deps.listWorktrees(root);
    const raw = git(root, ["worktree", "list", "--porcelain"]);
    return raw.trim().split(/\n\s*\n/).filter(Boolean).map((block) => {
      const entry = {};
      for (const line of block.split("\n")) {
        if (line.startsWith("worktree ")) entry.path = line.slice(9).trim();
        else if (line.startsWith("branch refs/heads/")) entry.branch = line.slice(18).trim();
        else if (line === "locked" || line.startsWith("locked ")) entry.locked = true;
      }
      return entry;
    });
  }

  // COORD-1079: processes that could be working inside the checkout, from the shared process probe. `inside`
  // are readable working directories in the checkout; `unreadable` counts the processes of this user the
  // probe could not rule out. Without a readable process table nothing is claimed (checked: false).
  function processCwdFacts(worktreePath) {
    const result = (deps.probeProcesses || probeWorktreeProcesses)({ worktree: worktreePath });
    if (!result || typeof result.ok !== "boolean" || !Array.isArray(result.inside) || !Array.isArray(result.unknown)) {
      throw new Error("process probe returned an invalid result");
    }
    if (!result.ok) return { checked: false, inside: [], unreadable: 0, error: result.error || null };
    return { checked: true, inside: result.inside.map((entry) => entry.pid).sort((a, b) => a - b), unreadable: result.unknown.length };
  }

  function getLease(candidate) {
    if (!candidate.ticketId) return null;
    if (!deps.readLease) throw new Error("ticket lease reader is not configured");
    return deps.readLease(candidate.ticketId, candidate);
  }

  function leaseStatus(lease, worktreePath) {
    if (lease == null) return { live: false, source: "ticket-lock", reason: "no ticket lease found" };
    if (typeof deps.isLeaseLive === "function") {
      const live = deps.isLeaseLive(lease, { worktreePath, now: now() });
      if (typeof live !== "boolean") throw new Error("lease liveness probe did not return a boolean");
      if (live) return { live: true, source: "ticket-lock", reason: "ticket lease is live" };
    }
    const heartbeat = Date.parse(lease.heartbeat_utc || lease.heartbeat || "");
    if (!Number.isFinite(heartbeat) && typeof deps.isLeaseLive !== "function") throw new Error("ticket lease has no valid heartbeat timestamp");
    const fileMtime = deps.newestTrackedFileMtime ? deps.newestTrackedFileMtime(worktreePath) : trackedFileMtime(worktreePath);
    const lastActivity = Number.isFinite(heartbeat) && Number.isFinite(fileMtime) ? Math.max(heartbeat, fileMtime) : (Number.isFinite(fileMtime) ? fileMtime : heartbeat);
    const live = now() - lastActivity <= heartbeatTtlMs;
    return { live, source: Number.isFinite(fileMtime) && (!Number.isFinite(heartbeat) || fileMtime > heartbeat) ? "tracked-file" : "ticket-lock", reason: live ? "recent lease heartbeat or tracked file" : "lease heartbeat and tracked files are stale" };
  }

  function trackedFileMtime(worktreePath) {
    if (deps.newestTrackedFileMtime) return deps.newestTrackedFileMtime(worktreePath);
    const raw = git(worktreePath, ["ls-files", "-z"]);
    let newest = null;
    for (const name of raw.split("\0").filter(Boolean)) {
      const candidatePath = pathApi.join(worktreePath, name);
      try {
        const stat = fileSystem.lstatSync(candidatePath);
        if (stat.isFile() && (newest === null || stat.mtimeMs > newest)) newest = stat.mtimeMs;
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    }
    return newest;
  }

  function dependentWorktrees(candidatePath, repoRoot, errors) {
    const rows = invoke("worktree-list-for-node-modules", () => {
      if (!deps.listAllWorktrees) throw new Error("full registered worktree inventory is not configured");
      return deps.listAllWorktrees();
    }, null, errors);
    if (!Array.isArray(rows)) return null;
    const dependents = [];
    for (const row of rows) {
      const root = row?.path;
      if (typeof root !== "string" || path.resolve(root) === path.resolve(candidatePath)) continue;
      const modules = path.join(root, "node_modules");
      const pending = [modules];
      const visited = new Set();
      let matched = false;
      try {
        while (pending.length && !matched) {
          const current = pending.pop();
          let stat;
          try { stat = fileSystem.lstatSync(current); } catch (error) { if (error?.code === "ENOENT") continue; throw error; }
          if (stat.isSymbolicLink()) {
            const resolved = fileSystem.realpathSync(current);
            if (within(candidatePath, resolved)) { matched = true; break; }
            continue;
          }
          if (!stat.isDirectory()) continue;
          const real = fileSystem.realpathSync(current);
          if (visited.has(real)) continue;
          visited.add(real);
          for (const entry of fileSystem.readdirSync(current, { withFileTypes: true })) {
            if (entry.isDirectory() || entry.isSymbolicLink()) pending.push(path.join(current, entry.name));
          }
        }
      } catch (error) {
        errors.push({ probe: "node-modules-dependents", error: `${root}: ${asError(error)}` });
        return null;
      }
      if (matched) dependents.push(root);
    }
    return dependents.sort();
  }

  function readLiveGateProcesses() {
    const registryDir = deps.gateRegistryDir || gateRegistry.defaultRegistryDir();
    let names;
    try { names = fileSystem.readdirSync(registryDir); }
    catch (error) { if (error?.code === "ENOENT") return []; throw error; }
    const live = [];
    for (const name of names.filter((item) => item.endsWith(".json")).sort()) {
      const entry = JSON.parse(fileSystem.readFileSync(path.join(registryDir, name), "utf8"));
      if (!entry || typeof entry.gate_run_id !== "string" || !Array.isArray(entry.procs)) {
        throw new Error(`invalid gate process registry entry: ${name}`);
      }
      if (entry.procs.length === 0) throw new Error(`gate process registry entry has no process evidence: ${name}`);
      if (entry.procs.some((proc) => !proc || !Number.isInteger(proc.pid) || proc.pid <= 0 || typeof proc.start_time !== "string" || !proc.start_time)) {
        throw new Error(`invalid process identity in gate registry entry: ${name}`);
      }
      const ownerLiveness = deps.ownerLiveness || processIdentity.ownerLiveness;
      const verdicts = entry.procs.map((proc) => ownerLiveness(proc.pid, proc.start_time, deps.processIdentityOptions || {}));
      if (verdicts.some((verdict) => verdict === "live" || verdict === "unknown")) live.push(entry);
    }
    return live;
  }

  function inspectCandidate(candidate = {}) {
    const errors = [];
    const worktreePath = candidate.worktreePath || null;
    const repoRoot = candidate.repoRoot || null;
    const branch = candidate.branch || null;
    const worktree = { path: worktreePath, registered: null, locked: null, head: null, clean: null, status_entries: null, unpushed_commits: null };
    let registeredRows = invoke("worktree-list", () => worktreeList(repoRoot), null, errors);
    if (Array.isArray(registeredRows) && worktreePath) worktree.registered = registeredRows.some((entry) => typeof entry?.path === "string" && path.resolve(entry.path) === path.resolve(worktreePath));
    if (worktree.registered === true) {
      worktree.locked = registeredRows.find((entry) => typeof entry?.path === "string" && path.resolve(entry.path) === path.resolve(worktreePath)).locked === true;
    }
    worktree.head = invoke("worktree-head", () => git(worktreePath, ["rev-parse", "HEAD"]).trim(), null, errors);
    worktree.status_entries = invoke("worktree-status", () => git(worktreePath, ["status", "--porcelain", "--untracked-files=all"], { env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }).split(/\r?\n/).filter(Boolean), null, errors);
    if (Array.isArray(worktree.status_entries)) worktree.clean = worktree.status_entries.length === 0;
    worktree.hidden_changes = invoke("hidden-changes", () => hiddenChanges(worktreePath), null, errors);

    const prInput = candidate.pr || null;
    const pr = prInput ? {
      state: normalizePrState(prInput.state, prInput.mergedAt),
      mergedAt: prInput.mergedAt || null,
      url: prInput.url || null,
      headRefName: prInput.headRefName || null,
      headRefOid: prInput.headRefOid || null,
      headSha: prInput.headSha || prInput.headRefOid || null,
      mergeCommit: prInput.mergeCommit?.oid || prInput.mergeCommit || prInput.merge_commit_sha || null,
    } : { state: null, mergedAt: null, url: null, headRefName: null, headRefOid: null, headSha: null, mergeCommit: null };
    let open_pr_exists = null;
    let branchPullRequests = null;
    if (candidate.helper === true) {
      // COORD-1079: a helper checkout is not a ticket branch; it needs no pull-request evidence.
      open_pr_exists = false;
    } else if (deps.listPullRequests) {
      const prs = invoke("pull-requests", () => deps.listPullRequests(candidate.repoCode, branch), null, errors);
      if (Array.isArray(prs)) {
        const matching = prs.filter((item) => item?.headRefName === branch);
        branchPullRequests = matching;
        const open = matching.filter((item) => String(item?.state || "").toUpperCase() === "OPEN");
        open_pr_exists = open.length > 0;
        const selected = matching.find((item) => pr.url && item?.url === pr.url) || (matching.length === 1 ? matching[0] : null);
        if (selected) Object.assign(pr, { state: normalizePrState(selected.state, selected.mergedAt), mergedAt: selected.mergedAt || null, url: selected.url || null, headRefName: selected.headRefName || null, headRefOid: selected.headRefOid || null, headSha: selected.headSha || selected.headRefOid || null, mergeCommit: selected.mergeCommit?.oid || selected.mergeCommit || null });
        else if (pr.url) {
          Object.assign(pr, { state: null, mergedAt: null, url: null, headRefName: null, headRefOid: null, headSha: null, mergeCommit: null });
          errors.push({ probe: "pull-requests", error: "previously discovered PR is absent from the complete fresh branch listing" });
        }
      } else if (prs !== null) errors.push({ probe: "pull-requests", error: "branch PR reader returned an invalid result" });
    } else {
      errors.push({ probe: "pull-requests", error: "complete branch PR reader is not configured" });
    }

    let ancestry_status = "unknown";
    let integration_checked_at = null;
    let integration_fresh = null;
    let integration_contains_worktree_head = null;
    if (pr.mergeCommit && candidate.integrationRef) {
      ancestry_status = invoke("integration-ancestry", () => {
        const base = String(candidate.integrationRef).replace(/^refs\/heads\//, "").replace(/^origin\//, "");
        const ref = `refs/heads/${base}`;
        const result = remoteGit(repoRoot, ["ls-remote", "--heads", "origin", ref]);
        if (!result || result.status !== 0) throw new Error(String(result?.stderr || "integration remote query failed").trim());
        integration_checked_at = new Date(now()).toISOString();
        integration_fresh = true;
        const line = String(result.stdout || "").trim().split(/\r?\n/).find(Boolean);
        if (!line) return "not_ancestor";
        const oid = line.split(/\s+/)[0];
        const headCheck = gitTry(repoRoot, ["merge-base", "--is-ancestor", worktree.head, oid]);
        if (headCheck?.status === 0) integration_contains_worktree_head = true;
        else if (headCheck?.status === 1) integration_contains_worktree_head = false;
        else throw new Error(String(headCheck?.stderr || "could not compare worktree HEAD to live integration tip").trim());
        const contained = gitTry(repoRoot, ["merge-base", "--is-ancestor", pr.mergeCommit, oid]);
        if (contained?.status === 0) return "confirmed";
        if (contained?.status === 1) return "not_ancestor";
        else throw new Error(String(contained?.stderr || "could not compare merge commit to live integration tip").trim());
      }, "unknown", errors);
    }

    let remote = { exists: null, contains_head: null, checkedAt: null, fresh: null };
    if (candidate.helper !== true && branch && worktree.head) {
      const remoteRef = `refs/heads/${branch}`;
      remote = invoke("remote-branch", () => {
        const result = remoteGit(repoRoot, ["ls-remote", "--heads", "origin", remoteRef]);
        if (!result || result.status !== 0) throw new Error(String(result?.stderr || "remote branch query failed").trim());
        const checkedAt = new Date(now()).toISOString();
        const line = String(result.stdout || "").trim().split(/\r?\n/).find(Boolean);
        if (!line) return { exists: false, contains_head: false, checkedAt, fresh: true };
        const oid = line.split(/\s+/)[0];
        const ancestor = gitTry(repoRoot, ["merge-base", "--is-ancestor", worktree.head, oid]);
        if (ancestor?.status !== 0 && ancestor?.status !== 1) throw new Error(String(ancestor?.stderr || "could not compare remote branch tip").trim());
        return { exists: true, contains_head: ancestor.status === 0, checkedAt, fresh: true };
      }, { exists: null, contains_head: null, checkedAt: null, fresh: null }, errors);
    } else if (candidate.helper !== true) {
      errors.push({ probe: "remote-branch", error: "candidate branch or worktree head is unavailable" });
    }

    const lease = invoke("ticket-lease", () => getLease(candidate), null, errors);
    const leaseStatusValue = lease == null && errors.some((item) => item.probe === "ticket-lease")
      ? { live: null, source: null, reason: "ticket lease could not be read" }
      : invoke("lease-liveness", () => leaseStatus(lease, worktreePath), { live: null, source: null, reason: "ticket lease liveness unknown" }, errors);
    if (lease == null && !errors.some((item) => item.probe === "ticket-lease")) {
      const lastActivity = invoke("tracked-file-liveness", () => trackedFileMtime(worktreePath), null, errors);
      if (Number.isFinite(lastActivity)) {
        const live = now() - lastActivity <= heartbeatTtlMs;
        leaseStatusValue.live = live;
        leaseStatusValue.source = "tracked-file";
        leaseStatusValue.reason = live ? "tracked file activity is recent" : "no live lease or recent tracked file activity";
      } else if (lastActivity === null && !errors.some((item) => item.probe === "tracked-file-liveness")) {
        leaseStatusValue.live = false;
        leaseStatusValue.reason = "no ticket lease or tracked files found";
      } else if (errors.some((item) => item.probe === "tracked-file-liveness")) {
        leaseStatusValue.live = null;
        leaseStatusValue.source = null;
        leaseStatusValue.reason = "tracked file liveness could not be determined";
      }
    }

    const gateRows = invoke("gate-registry", () => deps.listGateProcesses ? deps.listGateProcesses() : readLiveGateProcesses(), null, errors);
    let gate_processes = { present: null, entries: null };
    if (Array.isArray(gateRows) && typeof worktreePath === "string") {
      const matching = gateRows.filter((entry) => {
        const paths = [entry.worktree, entry.worktree_path, entry.cwd, entry.path, entry.repo_root].filter((value) => typeof value === "string");
        const scopedToPath = paths.some((value) => within(worktreePath, value) || within(value, worktreePath));
        const unscoped = !entry.ticket && paths.length === 0;
        return entry.ticket === candidate.ticketId || scopedToPath || (unscoped && (!entry.repo || entry.repo === candidate.repoCode));
      });
      gate_processes = { present: matching.length > 0, entries: matching };
    }

    const node_modules_dependents = worktreePath ? dependentWorktrees(worktreePath, repoRoot, errors) : null;
    const process_cwd = worktreePath ? invoke("process-cwd", () => processCwdFacts(worktreePath), null, errors) : null;
    const matching_ticket_ids = Array.isArray(candidate.matchingTicketIds)
      ? candidate.matchingTicketIds.slice()
      : (Array.isArray(candidate.candidateTicketIds) ? candidate.candidateTicketIds.slice() : branchPullRequests && !(candidate.outcome && branchPullRequests.length === 0)
        ? [...new Set(branchPullRequests.flatMap((item) => candidateTicketIds(item)))]
        : candidate.ticketId ? [candidate.ticketId] : []);
    const classification = pr.state === "closed" && !pr.mergedAt
      ? "closed_unmerged"
      : (candidate.classification || null);

    // COORD-1078: outcome facts. Only the ticket's recorded outcome is copied; for an analysis
    // ticket the read-only archive scan is added. The core alone decides what they permit.
    let outcome;
    if (candidate.outcome) {
      outcome = { ...candidate.outcome };
      if (outcome.kind === "analysis" || outcome.kind === "issue") {
        outcome.archive_scan = invoke("archive-scan", () => {
          if (!deps.scanArchive) throw new Error("workspace archive scanner is not configured");
          return deps.scanArchive(candidate);
        }, null, errors);
        if (outcome.archive_scan?.secrets?.length > 0) {
          outcome.evidence_folder_committable = invoke("evidence-folder-tracking", () => (deps.evidenceFolderCommittable ? deps.evidenceFolderCommittable(candidate) : null), null, errors);
        }
      }
    }

    // The remote is asked once, now. If it cannot answer, nothing below is guessed and the checkout stays.
    const remoteState = invoke("remote-heads", () => remoteHeads(repoRoot, provenPullRequestHead(repoRoot, pr)), null, errors);
    worktree.unpushed_commits = remoteState ? invoke("unpushed-commits", () => unprovenCommits(worktreePath, remoteState, candidate.integrationRef, branch), null, errors) : null;
    worktree.own_state = remoteState ? invoke("worktree-own-state", () => worktreeOwnState(worktreePath, remoteState), null, errors) : null;
    let ignored_entries = null;
    try { ignored_entries = listIgnoredEntries(worktreePath); } catch { /* only reported (unknown) or read by the strict policy */ }
    return {
      keep_policy: typeof deps.keepPolicy === "function" ? deps.keepPolicy() : "strict",
      ticket_id: candidate.ticketId || null,
      repo_code: candidate.repoCode || null,
      ...(outcome ? { outcome } : {}),
      worktree,
      ignored_entries,
      classification,
      pr,
      integration_checked_at,
      integration_fresh,
      integration_contains_worktree_head,
      open_pr_exists,
      ancestry_status,
      remote_branch: remote,
      lease: leaseStatusValue,
      gate_processes,
      node_modules_dependents,
      process_cwd,
      matching_ticket_ids,
      probe_errors: errors,
    };
  }

  // COORD-1080: the review-checkout facts layered on the shared candidate facts:
  // the registered PR read by URL, and ignored files (which `git status` hides
  // but a worktree removal would destroy).
  function inspectReviewCheckout(candidate = {}) {
    const facts = inspectCandidate(candidate);
    const errors = [...facts.probe_errors];
    const registration = candidate.reviewCheckout || {};
    const registeredPr = invoke("review-pull-request", () => {
      if (typeof deps.readPullRequest !== "function") throw new Error("registered pull request reader is not configured");
      const raw = deps.readPullRequest(registration.pr_url);
      if (!raw || raw.url !== registration.pr_url) throw new Error("registered pull request could not be read back by URL");
      return { url: raw.url, state: normalizePrState(raw.state, raw.mergedAt), mergedAt: raw.mergedAt || null,
        mergeCommit: raw.mergeCommit?.oid || raw.mergeCommit || null,
        head_oid: raw.headRefOid || null };
    }, null, errors);
    // The checkout, the registration and the PR are tied by commit, never by branch name.
    const identity = invoke("review-checkout-identity", () => checkoutIdentity(candidate.worktreePath, { gitTry, fileSystem }), null, errors);
    const contains = (ancestor, descendant) => commitContains({ gitTry, root: candidate.worktreePath, ancestor, descendant });
    const headOid = registeredPr?.head_oid || null;
    const relations = {
      checkout_contains_registered: contains(registration.head, facts.worktree.head),
      pr_contains_registered: headOid ? contains(registration.head, headOid) : null,
      head_on_pr: headOid ? contains(facts.worktree.head, headOid) : null,
    };
    return { ...facts, probe_errors: errors, review: { now_ms: now(), registered_pr: registeredPr, identity, relations } };
  }

  // COORD-1079: changes `git status` cannot show. An assume-unchanged or skip-worktree file (also every file a
  // sparse checkout leaves out) is flagged by `ls-files -v` with anything other than H, and a removal discards
  // its edits. Content is not compared: any such flag keeps the checkout.
  function hiddenChanges(worktreePath) {
    const out = git(worktreePath, ["ls-files", "-v", "-z"]);
    return out.split("\0").filter(Boolean).filter((entry) => entry[0] !== "H").map((entry) => entry.slice(2));
  }

  // COORD-1079: what a removal gives up, and what it must not. The keep rules look at the current branch or HEAD:
  // a commit stays only if its CHANGES are on no remote branch. The checkout's own git state (HEAD reflog,
  // refs/worktree, refs/bisect, refs/rewritten, ORIG_HEAD and the like) is counted so a removal can report what it
  // gave up; only the strict policy keeps for it. An operation in progress keeps under both policies.
  const OWN_STATE_REFS = ["refs/worktree", "refs/bisect", "refs/rewritten"];
  // Every top-level pseudo ref in the git directory (ORIG_HEAD, FETCH_HEAD, MERGE_HEAD and any name a tool or a
  // person made: uppercase letters, digits and underscores). A fixed list would miss the custom ones.
  const PSEUDO_REF_NAME = /^[A-Z][A-Z0-9_]*$/;
  const OPERATION_MARKERS = ["rebase-merge", "rebase-apply", "sequencer", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "BISECT_LOG", "BISECT_START"];
  const OID = /^[0-9a-f]{40,64}$/i;
  const MAX_CHERRY_TIPS = 40;

  // A squash-merged PR whose branch was deleted leaves the branch's commits in no remote branch. GitHub keeps the PR
  // head at refs/pull/<n>/head, so the PR head (and only what it contains) counts as preserved, but only when the PR is
  // merged per the host and the remote returns exactly that sha for that ref right now. Anything less is not proof.
  function provenPullRequestHead(repoRoot, pr) {
    const sha = String(pr?.headRefOid || "").toLowerCase();
    const number = /\/pull\/(\d+)$/.exec(String(pr?.url || ""))?.[1];
    if (pr?.state !== "merged" || !OID.test(sha) || !number) return null;
    const ref = `refs/pull/${number}/head`;
    const result = remoteGit(repoRoot, ["ls-remote", "origin", ref]);
    if (!result || result.status !== 0) return null;
    // ls-remote matches a pattern against the tail of every ref name, so only the line naming exactly this ref counts.
    const answer = String(result.stdout || "").trim().split(/\r?\n/).filter(Boolean).map((line) => line.split(/\s+/)).find(([, name]) => name === ref);
    return answer && String(answer[0]).toLowerCase() === sha ? sha : null;
  }

  // The remote branch tips right now, the ones this repository has the objects for, and the proven PR head.
  function remoteHeads(repoRoot, provenPrHead) {
    const listing = remoteGit(repoRoot, ["ls-remote", "--heads", "origin"]);
    if (!listing || listing.status !== 0) throw new Error(String(listing?.stderr || "remote heads query failed").trim());
    const heads = String(listing.stdout || "").split(/\r?\n/).map((line) => line.split(/\s+/)).filter(([oid, name]) => OID.test(oid || "") && name)
      .map(([oid, name]) => ({ oid: oid.toLowerCase(), name }));
    const known = (oid) => gitTry(repoRoot, ["cat-file", "-e", `${oid}^{commit}`])?.status === 0;
    const usable = heads.filter((head) => known(head.oid));
    const preserved = [...new Set([...usable.map((head) => head.oid), ...(provenPrHead && known(provenPrHead) ? [provenPrHead] : [])])];
    return { heads: usable, preserved };
  }

  // Commits of HEAD (the current branch) whose changes are on no remote branch. A commit is proven by id (it is in a
  // remote branch) or by patch (`git cherry` finds an equivalent change in a remote branch, as after a rebase or a
  // cherry-pick). The integration branch and the checkout's own branch are tried first and the number of branches
  // tried is bounded; a commit still unproven then is reported, which keeps the checkout.
  function unprovenCommits(worktreePath, remoteState, integrationRef, branch) {
    const input = `${[...remoteState.preserved.map((oid) => `^${oid}`), "HEAD"].join("\n")}\n`;
    const candidates = git(worktreePath, ["rev-list", "--stdin"], { input }).split(/\r?\n/).filter(Boolean);
    if (candidates.length === 0) return [];
    const remaining = new Set(candidates);
    const base = String(integrationRef || "").replace(/^refs\/heads\//, "").replace(/^origin\//, "");
    const own = String(branch || "").replace(/^refs\/heads\//, "");
    const rank = (head) => (base && head.name === `refs/heads/${base}` ? 0 : own && head.name === `refs/heads/${own}` ? 1 : 2);
    const tips = [...remoteState.heads].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_CHERRY_TIPS);
    for (const tip of tips) {
      for (const line of git(worktreePath, ["cherry", tip.oid, "HEAD"]).split(/\r?\n/)) {
        const match = /^- ([0-9a-f]{40,64})$/i.exec(line.trim());
        if (match) remaining.delete(match[1]);
      }
      if (remaining.size === 0) break;
    }
    return [...remaining];
  }

  function worktreeOwnState(worktreePath, remoteState) {
    const gitDir = git(worktreePath, ["rev-parse", "--absolute-git-dir"]).trim();
    const present = (name) => { try { fileSystem.lstatSync(path.join(gitDir, name)); return true; } catch (error) { if (error?.code === "ENOENT") return false; throw error; } };
    const in_progress = OPERATION_MARKERS.filter(present);
    const tips = new Set();
    const add = (value) => { const oid = String(value).trim().split(/\s+/)[0]; if (OID.test(oid)) tips.add(oid.toLowerCase()); };
    git(worktreePath, ["reflog", "show", "--format=%H", "HEAD"]).split(/\r?\n/).forEach(add);
    git(worktreePath, ["for-each-ref", "--format=%(objectname)", ...OWN_STATE_REFS]).split(/\r?\n/).forEach(add);
    for (const entry of fileSystem.readdirSync(gitDir, { withFileTypes: true })) {
      if (!entry.isFile() || !PSEUDO_REF_NAME.test(entry.name)) continue;
      let text;
      try { text = fileSystem.readFileSync(path.join(gitDir, entry.name), "utf8"); } catch (error) { if (error?.code === "ENOENT") continue; throw error; }
      text.split(/\r?\n/).forEach(add);
    }
    const local = [...tips].filter((oid) => gitTry(worktreePath, ["cat-file", "-e", `${oid}^{commit}`])?.status === 0);
    const count = (negatives) => {
      if (local.length === 0) return 0;
      const input = `${[...negatives.map((oid) => `^${oid}`), ...local].join("\n")}\n`;
      const value = Number(git(worktreePath, ["rev-list", "--count", "--stdin"], { input }).trim());
      if (!Number.isInteger(value)) throw new Error("could not count the commits only this checkout holds");
      return value;
    };
    // uncontained: reachable from the state above and from no remote branch (the strict policy keeps for these).
    // reflog_only: the same, minus what the current HEAD reaches (a removal gives these up and reports them by id).
    const reflogOnly = local.length === 0 ? [] : git(worktreePath, ["rev-list", "--stdin"], { input: `${[...remoteState.preserved, "HEAD"].map((oid) => `^${oid}`).concat(local).join("\n")}\n` }).split(/\r?\n/).filter(Boolean);
    return { in_progress, uncontained_count: count(remoteState.preserved), reflog_only_commits: reflogOnly.length, reflog_only_commit_ids: reflogOnly.slice(0, 20) };
  }

  // The proof a removal repeats at the moment of removal, from the same inputs and the same functions the decision used:
  // the remote branches as they are now, patch equivalence against them, and the PR head when the remote proves it.
  // Under the strict policy the by-id rule on the checkout's own git state is repeated too. Returns what is unproven.
  function reverifyUnpushed(candidate, facts) {
    const remoteState = remoteHeads(candidate.repoRoot, provenPullRequestHead(candidate.repoRoot, facts?.pr));
    const unproven = unprovenCommits(candidate.worktreePath, remoteState, candidate.integrationRef, candidate.branch);
    if (facts?.keep_policy !== "reclaim") {
      const held = worktreeOwnState(candidate.worktreePath, remoteState).uncontained_count;
      if (held > 0) unproven.push(`${held} commit(s) held only by the checkout's own git state`);
    }
    return unproven;
  }

  // Ignored files are invisible to `git status` and are destroyed by a worktree removal.
  function listIgnoredEntries(worktreePath) {
    return git(worktreePath, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]).split("\0").filter(Boolean);
  }

  return { inspectCandidate, inspectReviewCheckout, worktreeList, reverifyUnpushed };
}

module.exports = { createWorkspaceReleaseProbes, checkoutIdentity, commitContains };
