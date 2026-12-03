"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const probeModule = require("./workspace-release-probes.js");
const { createWorkspaceReleaseProbes } = probeModule;
const releaseCore = require("./workspace-release.js");
const workspaceArchive = require("./workspace-archive.js");
const { createWorkspaceUpgrade, readUpgradeMarker } = require("./workspace-mode.js");
const identityV2 = require("./identity-v2.js");
const { STALLED_LOCK_MS } = require("./governance-constants.js");
const worktreeHygiene = require("./worktree-hygiene.js");

function isWorkspaceLeaseLive(lock, { now = Date.now(), runtimeDir, isStaleTicketLock, findActiveSessionForHandle } = {}) {
  if (typeof isStaleTicketLock !== "function") throw new TypeError("ticket lock staleness check is required");
  const instant = Number.isFinite(now) ? now : Date.now();
  if (!Number.isFinite(Date.parse(lock?.heartbeat_utc || ""))) throw new Error("ticket lease has no valid heartbeat timestamp");
  if (!isStaleTicketLock(lock, instant)) return true;
  if (lock.identity_model === "v2") {
    if (!lock.owner) throw new Error("v2 ticket lock has no owner");
    const file = identityV2.registryPath(runtimeDir);
    // An existing v2 lock is past first use. A missing registry is unknown.
    const registry = identityV2.parseRegistryText(fs.readFileSync(file, "utf8"), file);
    return identityV2.leaseHeldByOtherLiveInstance(registry, lock.owner, null, instant);
  }
  if (lock.session_id) {
    if (!lock.owner || typeof findActiveSessionForHandle !== "function") throw new Error("ticket session lookup is unavailable");
    const session = findActiveSessionForHandle(lock.owner, { readOnly: true });
    if (session && session.session_id === lock.session_id) {
      const activity = Date.parse(session.last_seen_at);
      if (!Number.isFinite(activity)) throw new Error("ticket session has no valid last activity timestamp");
      return instant - activity <= STALLED_LOCK_MS;
    }
  }
  return false;
}

// Thin transport-independent command adapter. Candidate discovery, probing,
// eligibility and removal stay in their owning services; this module only
// assembles the read-only report or invokes the shared executor.
function createWorkspaceReleaseCommand({
  listCandidates,
  inspectCandidate,
  decideWorkspaceRelease,
  executeWorkspaceRelease,
  mutationServices,
  upgradeWorkspace,
  registerReview,
  listUnregistered,
  helpers = null,
  requireNamedSession = null,
  keepPolicy = () => null,
  onEvaluated = null,
  recordRefusal = null,
  listInterruptedUpgrades,
  fail = (message) => { throw new Error(message); },
}) {
  for (const [name, value] of Object.entries({
    listCandidates, inspectCandidate, decideWorkspaceRelease,
    executeWorkspaceRelease,
  })) {
    if (typeof value !== "function") throw new TypeError(`workspace-release command requires ${name}`);
  }

  function evaluate(options = {}) {
    const candidates = listCandidates(options);
    if (!Array.isArray(candidates)) fail("workspace release candidate discovery returned an invalid result");
    const evaluated = candidates.map((candidate) => {
      let facts;
      try {
        facts = inspectCandidate(candidate);
      } catch (error) {
        facts = { probe_errors: [`workspace release inspection failed: ${String(error.message || error)}`] };
      }
      const decision = decideWorkspaceRelease({ candidate, facts });
      return { candidate, facts, decision };
    });
    // A complete view (no repo, ticket or owner filter) is remembered so gov start and claim can warn without asking the remote.
    if (onEvaluated && !options.repo && !options.ticket && !options.owner) onEvaluated(evaluated);
    return evaluated;
  }

  function projectDecisions(evaluated) {
    return evaluated.map(({ candidate, facts, decision }) => ({
      ticket_id: candidate.ticketId,
      repo_code: candidate.repoCode,
      worktree: candidate.worktreePath,
      branch: candidate.branch,
      action: decision.action,
      eligible: decision.eligible,
      reason: decision.reason,
      evidence: facts,
    }));
  }

  function printReport(result, options = {}) {
    if (options.silent !== true) console.log(JSON.stringify(result, null, 2));
    return result;
  }

  // COORD-1080: unregistered non-ticket worktrees are reported, never released.
  const reportUnregistered = (options) => ({
    ...(typeof listUnregistered === "function" ? { unregistered_non_ticket_worktrees: listUnregistered(options) } : {}),
    // COORD-1081: a workspace upgrade that was interrupted and has not been finished or cleared.
    ...(typeof listInterruptedUpgrades === "function"
      ? { interrupted_workspace_upgrades: listInterruptedUpgrades(options) } : {}),
  });

  function status(options = {}) {
    return printReport({ read_only: true, decisions: projectDecisions(evaluate(options)), ...reportUnregistered(options) });
  }

  // `extra` is merged into each executor call; the hygiene verb passes the named session through it.
  function executeEvaluated(evaluated, extra = {}) {
    // COORD-1079: one candidate's failed removal is reported (output and journal) and never ends the run: the
    // candidates after it are still processed.
    const attempt = ({ candidate, facts, decision }) => {
      try {
        return { ticket_id: candidate.ticketId, ...executeWorkspaceRelease({ candidate, decision, facts, ...mutationServices, ...extra }) };
      } catch (error) {
        const detail = String(error?.message || error);
        if (typeof recordRefusal === "function") recordRefusal({ candidate, detail, identity: extra.identity || null });
        // guard:worktree-removal-safety (reports the refusal raised in worktree-ops.js; keeps the worktree)
        return { ticket_id: candidate.ticketId, action: "keep", reason: "removal_refused", detail };
      }
    };
    return evaluated.map((item) => {
      const { candidate, facts, decision } = item;
      if (decision.action !== "release" || decision.eligible !== true) {
        if (candidate.pendingIntent === true) return attempt(item);
        return { ticket_id: candidate.ticketId, action: "keep", reason: decision.reason, evidence: facts };
      }
      return attempt(item);
    });
  }

  function release(options = {}) {
    const evaluated = evaluate(options);
    if (options.dryRun) {
      return printReport({ read_only: true, dry_run: true, decisions: projectDecisions(evaluated), ...reportUnregistered(options) });
    }
    return printReport({ read_only: false, results: executeEvaluated(evaluated) });
  }

  // COORD-1079: one on-demand run over the release family and helper-checkout cleanup, each through its
  // own decision in the release core. It is never scheduled. A run that removes anything must name the
  // session that ran it, and that is checked before anything is evaluated or removed.
  function hygiene(options = {}) {
    if (!helpers) fail("gov workspaces hygiene is not available in this runtime.");
    if (!options.dryRun && typeof requireNamedSession !== "function") fail("gov workspaces hygiene cannot identify the session that runs it, so it removes nothing.");
    const identity = options.dryRun ? null : requireNamedSession("gov workspaces hygiene");
    const evaluated = evaluate(options);
    // The helper scan lists candidates again, which replaces the scan this report reads: take it first.
    const unregistered = reportUnregistered(options);
    const helperEvaluated = helpers.evaluate(options);
    const decisions = projectDecisions(evaluated);
    const helperDecisions = helperEvaluated.map(helpers.project);
    if (options.dryRun) {
      return printReport({ read_only: true, dry_run: true, keep_policy: keepPolicy(), release: { decisions }, helpers: { decisions: helperDecisions },
        summary: { release: worktreeHygiene.summarizeWorkspaceDecisions(decisions), helpers: worktreeHygiene.summarizeWorkspaceDecisions(helperDecisions) },
        ...unregistered });
    }
    const releaseResults = executeEvaluated(evaluated, { identity });
    if (onEvaluated && !options.repo) {
      const released = new Set(releaseResults.filter((entry) => entry.released === true).map((entry) => entry.ticket_id));
      onEvaluated(evaluated.filter((entry) => !released.has(entry.candidate.ticketId)));
    }
    return printReport({ read_only: false, keep_policy: keepPolicy(), run_by: { owner: identity.agent.handle, session_id: identity.session.session_id },
      release: { results: releaseResults }, helpers: { results: helpers.execute(helperEvaluated, { ...options, identity }) } });
  }

  function run(args = [], parseFlags = (tokens) => ({})) {
    const [subcommand, ...rest] = args;
    if (!["status", "release", "upgrade", "hygiene", "register-review"].includes(subcommand)) {
      fail('gov workspaces requires "status", "release" or "upgrade" (or "hygiene" for a named session\'s cleanup, or "register-review" to register a review checkout).');
    }
    if (subcommand === "register-review") {
      const [target, ...flagArgs] = rest;
      if (!target || target.startsWith("--")) fail("gov workspaces register-review requires a worktree path.");
      const registerOptions = parseFlags(flagArgs);
      const rejected = Object.keys(registerOptions).find((key) => key !== "pr" && key !== "expires");
      if (rejected) fail(`gov workspaces register-review does not accept --${rejected.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}.`);
      if (typeof registerReview !== "function") fail("gov workspaces register-review is unavailable.");
      return printReport(registerReview(target, registerOptions));
    }
    const options = parseFlags(rest);
    if (subcommand === "upgrade") {
      // COORD-1081: one ticket, no repo scan, no dry run.
      const unsupportedUpgrade = Object.keys(options).find((key) => key !== "ticket");
      if (unsupportedUpgrade) {
        const flag = unsupportedUpgrade.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
        fail(`gov workspaces upgrade does not accept --${flag}.`);
      }
      if (typeof upgradeWorkspace !== "function") fail("gov workspaces upgrade is unavailable in this runtime.");
      return upgradeWorkspace(options);
    }
    keepPolicy(); // an unknown cleanup choice in the project config ends the verb here, as one clean line
    const allowed = new Set(subcommand === "release" ? ["repo", "ticket", "dryRun"] : subcommand === "hygiene" ? ["repo", "dryRun"] : ["repo", "ticket"]);
    const unsupported = Object.keys(options).find((key) => !allowed.has(key));
    if (unsupported) fail(`gov workspaces ${subcommand} does not accept --${unsupported.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}.`);
    if (subcommand === "hygiene") return hygiene(options);
    return subcommand === "status" ? status(options) : release(options);
  }

  return { run, status, release, hygiene, evaluate, projectDecisions };
}

function createWorkspaceReleaseRuntime(services) {
  if (!services || typeof services !== "object") throw new TypeError("workspace-release runtime requires lifecycle services");
  const { fail } = services;
  const repoRootFor = (repoCode) => repoCode === "X" ? services.coordRepoRoot() : services.getRepoRoot(repoCode);
  const integrationRefFor = (repoCode) => repoCode === "X"
    ? services.coordIntegrationBranch()
    : services.resolveRepoIntegrationBranch(repoCode);

  function validatedIndependentRoot(repoRoot, allowOffGit = false) {
    const result = services.gitTry(repoRoot, ["rev-parse", "--show-toplevel"]);
    if (result?.status !== 0) {
      const detail = String(result?.stderr || "").trim();
      if (allowOffGit && /not a git repository|outside a work tree/i.test(detail)) return null;
      throw new Error(detail || `cannot verify repository root ${repoRoot}`);
    }
    const top = path.resolve(String(result.stdout || "").trim());
    if (top !== path.resolve(repoRoot)) return null;
    return top;
  }

  function pathExists(worktreePath) {
    try { fs.lstatSync(worktreePath); return true; }
    catch (error) { if (error?.code === "ENOENT") return false; throw error; }
  }

  function listAllWorktrees() {
    const roots = [];
    for (const repoCode of [...Object.keys(services.REPO_ROOTS || {}), "X"]) {
      try { roots.push({ repoCode, root: repoRootFor(repoCode) }); }
      catch (error) { if (repoCode !== "X") throw error; }
    }
    const seenRoots = new Set();
    const seenPaths = new Set();
    const all = [];
    for (const { repoCode, root } of roots) {
      if (!root || seenRoots.has(path.resolve(root))) continue;
      const independent = validatedIndependentRoot(root, repoCode === "X");
      if (!independent) continue;
      seenRoots.add(independent);
      const entries = services.listGitWorktrees(independent);
      if (!Array.isArray(entries)) throw new Error(`worktree registry for ${independent} is unreadable`);
      for (const entry of entries) {
        if (!entry?.path) throw new Error(`worktree registry for ${independent} contains a pathless entry`);
        const resolved = path.resolve(entry.path);
        if (!seenPaths.has(resolved)) {
          seenPaths.add(resolved);
          all.push({ ...entry, path: resolved });
        }
      }
    }
    return all;
  }

  function readLease(ticketId) {
    const mirrors = [];
    for (const dir of [services.state.LOCKS_DIR, services.state.LEGACY_LOCKS_DIR].filter(Boolean)) {
      const filename = path.join(dir, `${ticketId}.lock`);
      if (!fs.lstatSync(filename, { throwIfNoEntry: false })) continue;
      const value = JSON.parse(fs.readFileSync(filename, "utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`ticket lease ${filename} is not an object`);
      mirrors.push(value);
    }
    if (mirrors.length > 1 && !isDeepStrictEqual(mirrors[0], mirrors[1])) throw new Error(`ticket lease mirrors conflict for ${ticketId}`);
    return mirrors[0] || null;
  }

  function isLeaseLive(lock, { now }) {
    return isWorkspaceLeaseLive(lock, { now, runtimeDir: services.state.RUNTIME_DIR, isStaleTicketLock: services.isStaleTicketLock,
      findActiveSessionForHandle: services.findActiveSessionForHandle });
  }

  // COORD-1080: registrations are derived from the journal. An unreadable
  // journal yields no registrations, so every checkout stays unregistered and kept.
  function reviewRegistrations() {
    try { return releaseCore.projectReviewCheckouts(services.readGovernanceEventLog()); }
    catch { return new Map(); }
  }

  // The independent repository root and its registered worktrees, or null when the repo has none.
  function repoInventory(repoCode, registry) {
    let repoRoot;
    try { repoRoot = repoRootFor(repoCode); }
    catch (error) { if (repoCode === "X") return null; throw error; }
    const independent = validatedIndependentRoot(repoRoot, repoCode === "X");
    if (!independent) return null;
    const entries = registry(independent);
    if (!Array.isArray(entries)) throw new Error(`worktree registry for ${independent} is unreadable`);
    return { independent, entries };
  }

  // Registered worktrees that are neither a repository root, nor a ticket
  // worktree (any ticket-like path segment), nor one of coord's own helpers.
  function nonTicketWorktrees(selected, registry = (root) => services.listGitWorktrees(root)) {
    const found = [];
    for (const repoCode of selected) {
      const inventory = repoInventory(repoCode, registry);
      if (!inventory) continue;
      const { independent, entries } = inventory;
      for (const entry of entries) {
        if (!entry?.path || path.resolve(entry.path) === independent || services.inferTicketIdFromPath(entry.path) ||
            /^(CLOSE-|merge-)/.test(path.basename(entry.path))) continue;
        found.push({ repoCode, repoRoot: independent, integrationRef: integrationRefFor(repoCode), entry });
      }
    }
    return found;
  }

  function selectedRepoCodes(options = {}) {
    const codes = [...new Set([...Object.keys(services.REPO_ROOTS || {}), "X"])].sort();
    if (options.repo && !codes.includes(String(options.repo))) fail(`Unsupported repo code "${options.repo}".`);
    return options.repo ? [String(options.repo)] : codes;
  }

  const unregisteredFrom = (found, registrations) => found
    .filter(({ repoCode, entry }) => registrations.get(path.resolve(entry.path))?.repo_code !== repoCode)
    .map(({ repoCode, entry }) => ({ repo_code: repoCode, worktree: path.resolve(entry.path), branch: entry.branch || null,
      action: "keep", eligible: false, reason: "unregistered_non_ticket_worktree" }));
  // Reports the scan made by the latest listCandidates(options) call for the same options object.
  let latestScan = null;

  let latestInterrupted = null;
  const markerOf = (candidate) => {
    try { return readUpgradeMarker(services.gitTry, candidate.worktreePath); } catch { return null; }
  };
  const interruptedUpgradesOf = (candidates) => candidates
    .map((candidate) => ({ candidate, found: markerOf(candidate) }))
    .filter(({ found }) => found)
    .map(({ candidate, found }) => ({
      ticket_id: candidate.ticketId, repo_code: candidate.repoCode, worktree: candidate.worktreePath,
      unreadable: Boolean(found.record.corrupt), started_at_ms: found.record.started_at_ms ?? null, marker: found.file,
      next: "inspect node_modules; remove it and the marker if it is not wanted, then run " +
        `gov workspaces upgrade --ticket ${candidate.ticketId} again`,
    }));

  function listInterruptedUpgrades(options = {}) {
    return latestInterrupted?.options === options ? latestInterrupted.list : [];
  }

  function listUnregistered(options = {}) {
    return latestScan?.options === options ? latestScan.unregistered : [];
  }

  function registerReview(target, options = {}) {
    const prs = [].concat(options.pr || []);
    if (prs.length !== 1 || !releaseCore.GITHUB_PR_URL.test(prs[0])) fail("gov workspaces register-review requires exactly one --pr <github-pull-request-url>.");
    let expiresAt = null;
    if (options.expires !== undefined) {
      const expiresMs = Date.parse(String(options.expires));
      if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) fail("--expires must be a future date such as 2026-12-31.");
      expiresAt = new Date(expiresMs).toISOString();
    }
    let resolved;
    try { resolved = fs.realpathSync(target); }
    catch { fail(`Worktree path ${target} does not exist.`); }
    const found = nonTicketWorktrees(selectedRepoCodes()).filter(({ entry }) => path.resolve(entry.path) === resolved);
    if (found.length !== 1) {
      fail(`${resolved} is not a non-ticket Git worktree of a configured repository; ticket worktrees, repository roots and unknown paths cannot be registered.`);
    }
    const { repoCode, entry } = found[0];
    if (!entry.branch) fail(`${resolved} has a detached HEAD; only a checkout on a named branch can be released safely.`);
    const head = services.gitTry(resolved, ["rev-parse", "HEAD"]);
    const headSha = String(head?.stdout || "").trim();
    if (head?.status !== 0 || !/^[0-9a-f]{40,64}$/i.test(headSha)) fail(`Could not read HEAD of ${resolved}.`);
    // The checkout must be this PR's checkout: tie them by commit (the PR's head is this HEAD or a descendant),
    // never by branch name, since a local pr-<n> branch legitimately differs from the PR's head branch.
    let pull;
    try { pull = services.ghPrView(prs[0]); }
    catch (error) { fail(`The pull request ${prs[0]} could not be read: ${error?.message || error}`); }
    const prHead = String(pull?.headRefOid || "");
    if (!pull || pull.url !== prs[0] || probeModule.commitContains({ gitTry: services.gitTry, root: resolved, ancestor: headSha, descendant: prHead }) !== true) {
      fail(`The checkout at ${resolved} (HEAD ${headSha}) does not correspond to ${prs[0]}: the pull request's head commit is not this HEAD or a descendant of it, or could not be read.`);
    }
    let identity;
    try { identity = probeModule.checkoutIdentity(resolved, { gitTry: services.gitTry }); }
    catch (error) { fail(`Could not read the checkout identity of ${resolved}: ${error?.message || error}`); }
    const ticketId = releaseCore.reviewCheckoutKey(repoCode, resolved);
    const details = { event_type: releaseCore.REVIEW_REGISTERED_EVENT, repo_code: repoCode, worktree_path: resolved,
      branch: entry.branch, head: headSha, pr_url: prs[0], expires_at: expiresAt, identity };
    services.withGovernanceMutation({ command: releaseCore.REVIEW_REGISTER_COMMAND, ticket: ticketId, forceLog: true, details }, () => undefined);
    return { read_only: false, registered: { ticket_id: ticketId, ...details } };
  }

  // COORD-1078: the ticket's recorded outcome and the receipts that admit release for it. This only
  // gathers; the core decides. A plan with no outcome reads as pr and carries no outcome facts.
  function recordedReceipts(board, row, milestone) {
    const entry = board.delivery_index?.[row.ID];
    if (!entry || entry.repo !== row.Repo) return [];
    return [entry.delivery, entry.closure].filter((receipt) => receipt && receipt.milestone === milestone);
  }

  function singleValue(values) {
    const distinct = [...new Set(values.filter((value) => typeof value === "string" && value))];
    return distinct.length === 1 ? distinct[0] : null;
  }

  function readOutcome(row, board) {
    let kind = "pr";
    if (typeof services.readPlanRecord === "function") {
      try {
        const value = services.readPlanRecord(row.ID, { allowMissing: true })?.governance?.expected_outcome;
        kind = value === undefined || value === null ? "pr" : value;
      } catch {
        kind = null;
      }
    }
    if (kind === "pr") return undefined;
    const landing = Array.isArray(board.landing_index?.[row.ID]?.evidence) ? board.landing_index[row.ID].evidence : [];
    const outcome = { kind, status: row.Status, issue: null, evidence: null };
    const issueReceipt = singleValue(recordedReceipts(board, row, "issue_filed").map((receipt) => receipt.url));
    const issueLanded = singleValue(landing.filter((item) => typeof item === "string" && item.includes("/issues/")));
    if (issueReceipt) outcome.issue = { url: issueReceipt, source: "receipt" };
    else if (issueLanded) outcome.issue = { url: issueLanded, source: "landing_index" };
    const evidenceReceipt = singleValue(recordedReceipts(board, row, "analysis_archived").map((receipt) => receipt.path));
    if (evidenceReceipt) outcome.evidence = { path: evidenceReceipt, source: "receipt" };
    return outcome;
  }

  function listCandidates(options = {}) {
    const board = services.readBoard();
    const rows = services.getRows(board);
    const rowsById = new Map(rows.map((row) => [String(row.ID), row]));
    const codes = [...new Set([...Object.keys(services.REPO_ROOTS || {}), "X"])].sort();
    if (options.repo && !codes.includes(String(options.repo))) fail(`Unsupported repo code "${options.repo}".`);
    const selected = options.repo ? [String(options.repo)] : codes;
    const candidates = new Map();
    const registries = new Map();
    const registry = (root) => {
      if (!registries.has(root)) registries.set(root, services.listGitWorktrees(root));
      return registries.get(root);
    };
    for (const repoCode of selected) {
      const inventory = repoInventory(repoCode, registry);
      if (!inventory) continue;
      const { independent, entries } = inventory;
      const integrationRef = integrationRefFor(repoCode);
      for (const entry of entries) {
        if (!entry?.path || path.resolve(entry.path) === independent) continue;
        const ticketId = services.inferTicketIdFromPath(entry.path);
        if (!ticketId || (options.ticket && options.ticket !== ticketId)) continue;
        const row = rowsById.get(ticketId);
        if (!row || row.Repo !== repoCode || path.basename(entry.path) !== ticketId) continue;
        if (path.resolve(services.defaultWorktreePath(repoCode, row.Owner, ticketId)) !== path.resolve(entry.path)) continue;
        if (options.owner && row.Owner !== options.owner) continue;
        const candidate = {
          ticketId,
          repoCode,
          owner: row.Owner || null,
          worktreePath: path.resolve(entry.path),
          branch: entry.branch || null,
          repoRoot: independent,
          integrationRef,
          classification: board.landing_index?.[ticketId] ? "recorded" : "merged_without_closeout",
        };
        const outcome = readOutcome(row, board);
        if (outcome) candidate.outcome = outcome;
        candidates.set(`${repoCode}\0${ticketId}\0${candidate.worktreePath}`, candidate);
      }
    }

    if (!options.ticket) {
      const registrations = reviewRegistrations();
      const found = nonTicketWorktrees(selected, registry);
      latestScan = { options, unregistered: unregisteredFrom(found, registrations) };
      for (const { repoCode, repoRoot, integrationRef, entry } of found) {
        const registration = registrations.get(path.resolve(entry.path));
        if (!registration || registration.repo_code !== repoCode) continue;
        candidates.set(`${repoCode}\0${registration.ticket_id}\0${path.resolve(entry.path)}`, {
          ticketId: registration.ticket_id, repoCode, worktreePath: path.resolve(entry.path), branch: entry.branch || null,
          repoRoot, integrationRef, classification: null, reviewCheckout: registration,
        });
      }
    }

    const events = services.readGovernanceEventLog();
    for (const event of events) {
      const intent = event?.details?.workspace_release;
      if (event?.result !== "succeeded" || event.details?.event_type !== releaseCore.INTENT_EVENT || !intent) continue;
      if (releaseCore.latestPendingWorkspaceReleaseIntent(events, intent.ticket_id, intent.repo_code, intent.worktree_path) !== event) continue;
      if (options.ticket && options.ticket !== intent.ticket_id) continue;
      if (options.repo && options.repo !== intent.repo_code) continue;
      const repoCode = intent.repo_code;
      let repoRoot;
      try { repoRoot = repoRootFor(repoCode); }
      catch { continue; }
      if (!repoRoot) continue;
      const resolvedPath = path.resolve(intent.worktree_path);
      const current = [...candidates.values()].find((candidate) => candidate.repoCode === repoCode && candidate.worktreePath === resolvedPath);
      if (current) {
        if (current.branch === intent.branch) current.pendingIntent = true;
        continue;
      }
      if (pathExists(resolvedPath)) continue;
      const registrations = services.listGitWorktrees(repoRoot);
      if (!Array.isArray(registrations) || registrations.some((entry) => path.resolve(entry.path) === resolvedPath)) continue;
      const candidate = {
        ticketId: intent.ticket_id,
        repoCode,
        worktreePath: resolvedPath,
        branch: intent.branch,
        repoRoot,
        integrationRef: integrationRefFor(repoCode),
        classification: intent.classification,
        pendingIntent: true,
      };
      const key = `${repoCode}\0${candidate.ticketId}\0${path.resolve(candidate.worktreePath)}`;
      candidates.set(key, candidate);
    }
    const found = [...candidates.values()];
    latestInterrupted = { options, list: interruptedUpgradesOf(found) };
    return found;
  }

  // The engine default, overridden by project.config.js `workspaceArchive`. A malformed override throws,
  // which the probes record as a scan error, so the worktree is kept.
  const archivePolicy = () => (typeof services.workspaceArchivePolicy === "function"
    ? services.workspaceArchivePolicy()
    : workspaceArchive.resolveArchivePolicy(require("../../paths.js").loadProjectConfig(path.dirname(services.state.PLAN_PATH))?.workspaceArchive));
  const evidenceRoot = () => (typeof services.evidenceRoot === "function"
    ? services.evidenceRoot() : path.join(path.dirname(services.state.PLAN_PATH), "evidence"));
  const scanArchive = (candidate) => workspaceArchive.scanWorkspaceArchive({
    worktreePath: candidate.worktreePath, policy: archivePolicy(), gitTry: services.gitTry,
  });

  // Whether git would commit a file placed in the ticket's evidence folder (not ignored).
  function evidenceFolderCommittable(candidate) {
    const coordRoot = services.coordRepoRoot();
    const folder = path.join(evidenceRoot(), candidate.ticketId);
    const probe = path.join(folder, releaseCore.archiveName(candidate.expectedHead || "unknown"), ".env");
    return workspaceArchive.isPathCommittable({ repoRoot: coordRoot, targetPath: probe, gitTry: services.gitTry });
  }

  const probes = createWorkspaceReleaseProbes({
    keepPolicy: () => cleanupKeepPolicy(),
    listPullRequests(repoCode, branch) {
      if (!branch) throw new Error("candidate branch is unavailable");
      const prs = services.ghPrListByBranch(repoRootFor(repoCode), branch, { releaseEvidence: true });
      if (!Array.isArray(prs) || prs.length >= 1000) throw new Error("branch pull request query is incomplete or reached the 1000-result limit");
      return prs;
    },
    listAllWorktrees,
    probeProcesses: typeof services.probeProcesses === "function" ? (...args) => services.probeProcesses(...args) : undefined,
    readPullRequest: (url) => services.ghPrView(url),
    readLease,
    isLeaseLive,
    heartbeatTtlMs: STALLED_LOCK_MS,
    get gateRegistryDir() { return path.join(services.state.RUNTIME_DIR, "gate-procs"); },
    scanArchive: (candidate) => scanArchive(candidate),
    evidenceFolderCommittable: (candidate) => evidenceFolderCommittable(candidate),
  });

  const inspectAny = (candidate) => candidate?.reviewCheckout ? probes.inspectReviewCheckout(candidate) : probes.inspectCandidate(candidate);

  function worktreeState(candidate, worktreePath) {
    const exists = pathExists(worktreePath);
    const rows = services.listGitWorktrees(candidate.repoRoot);
    if (!Array.isArray(rows)) return { pathExists: exists, registered: null };
    return { pathExists: exists, registered: rows.some((row) => path.resolve(row.path) === path.resolve(worktreePath)) };
  }

  // COORD-1079: a removal run by a named session is journaled under that session (metadata.identity).
  const attributed = (identity) => identity
    ? (metadata, fn) => services.withGovernanceMutation({ ...metadata, identity }, fn)
    : services.withGovernanceMutation;

  // A removal that was refused or failed is also a journal entry, so the refusal is visible after the run.
  function journalRemovalRefusal({ ticket, repoCode, worktree, detail, identity }) {
    // guard:worktree-removal-safety (journals the refusal raised in worktree-ops.js)
    try {
      attributed(identity)({ command: "workspaces-removal-report", ticket, forceLog: true,
        details: { event_type: releaseCore.REMOVAL_REFUSED_EVENT, ticket_id: ticket, repo_code: repoCode, worktree_path: worktree, reason: "removal_refused", detail } }, () => undefined);
    } catch { /* a refusal that cannot be journaled is still reported in the output */ }
  }

  const execute = ({ candidate, decision, facts, identity = null }) => {
    const executionCandidate = { ...candidate, expectedHead: decision?.event?.head || null };
    return releaseCore.executeWorkspaceRelease({
      candidate: executionCandidate,
      initialFacts: facts,
      inspectCandidate: inspectAny,
      withGovernanceMutation: attributed(identity),
      readGovernanceEventLog: services.readGovernanceEventLog,
      worktreeState: (worktreePath) => worktreeState(executionCandidate, worktreePath),
      archiveWorkspace: ({ candidate: item, event, facts: fresh }) => workspaceArchive.archiveWorkspace({
        worktreePath: item.worktreePath,
        scan: fresh.outcome.archive_scan,
        evidenceRoot: evidenceRoot(),
        evidenceDir: path.join(evidenceRoot(), item.ticketId),
        archiveName: path.posix.basename(event.archive_path),
        rescan: () => scanArchive(item),
      }),
      removeWorktree: (item, fresh) => services.removeGovernedReleaseWorktree({ repoRoot: item.repoRoot, worktree: item.worktreePath, branch: item.branch, label: `Worktree for ${item.ticketId}`, expectedHead: item.expectedHead, expectedBranch: item.branch,
        unpushedCheck: () => probes.reverifyUnpushed(item, fresh) }),
    });
  };

  // COORD-1079: the cleanup keep policy (reclaim | strict), read for every probe so a change in the project config
  // applies to the next run. A malformed value throws, which stops the verb that read it.
  const cleanupKeepPolicy = () => {
    try {
      return typeof services.worktreeCleanupKeep === "function"
        ? services.worktreeCleanupKeep()
        : worktreeHygiene.resolveWorktreeCleanupKeep(services.state?.PLAN_PATH
          ? require("../../paths.js").loadProjectConfig(path.dirname(services.state.PLAN_PATH))?.worktreeCleanup : undefined);
    } catch (error) {
      fail(String(error?.message || error)); // one line, no stack: the project config names an unknown choice
    }
  };

  // COORD-1079: the project policy. A malformed override throws, which stops the verb that read it.
  const hygienePolicy = () => (typeof services.worktreeHygienePolicy === "function"
    ? services.worktreeHygienePolicy()
    : worktreeHygiene.resolveWorktreeHygienePolicy(require("../../paths.js").loadProjectConfig(path.dirname(services.state.PLAN_PATH))?.worktreeHygiene));

  // Helper and detached checkouts: registered worktrees that look like helper runs and are not a
  // ticket's canonical worktree. A checkout is attributed to a ticket only by a ticket id in its own
  // directory name or branch that is also on the board; anything else stays unattributed.
  const TICKET_IN_NAME = /(?<![A-Za-z0-9_])[A-Za-z][A-Za-z0-9_]*-[0-9]+(?![0-9A-Za-z_])/g;

  function listHelperCandidates(options = {}) {
    const board = services.readBoard();
    const rowsById = new Map(services.getRows(board).map((row) => [String(row.ID), row]));
    const codes = [...new Set([...Object.keys(services.REPO_ROOTS || {}), "X"])].sort();
    if (options.repo && !codes.includes(String(options.repo))) fail(`Unsupported repo code "${options.repo}".`);
    const canonical = new Set(listCandidates({}).map((candidate) => candidate.worktreePath));
    // COORD-1080 decides which non-ticket checkouts are not coord's own: an unregistered one is reported and
    // never removed, so a helper-looking review checkout is not a helper candidate. The same scan is reused.
    const notCoordsOwn = new Set(nonTicketWorktrees(selectedRepoCodes(options)).map(({ entry }) => path.resolve(entry.path)));
    const roots = new Set();
    for (const repoCode of codes) {
      try { roots.add(path.resolve(repoRootFor(repoCode))); } catch { /* an unconfigured control plane has no root */ }
    }
    const seen = new Set();
    const found = [];
    for (const repoCode of codes) {
      let repoRoot;
      try { repoRoot = repoRootFor(repoCode); }
      catch (error) { if (repoCode === "X") continue; throw error; }
      const independent = validatedIndependentRoot(repoRoot, repoCode === "X");
      if (!independent) continue;
      const entries = services.listGitWorktrees(independent);
      if (!Array.isArray(entries)) throw new Error(`worktree registry for ${independent} is unreadable`);
      for (const entry of entries) {
        if (!entry?.path) continue;
        const resolved = path.resolve(entry.path);
        if (roots.has(resolved) || canonical.has(resolved) || notCoordsOwn.has(resolved) || seen.has(resolved) || !services.isHelperWorktree({ ...entry, path: resolved })) continue;
        seen.add(resolved);
        if (options.repo && options.repo !== repoCode) continue;
        const names = `${path.basename(resolved)}\n${entry.branch || ""}`;
        const ids = [...new Set((names.match(TICKET_IN_NAME) || []).map((id) => id.toUpperCase()).filter((id) => rowsById.has(id)))].sort();
        found.push({
          ticketId: ids.length === 1 ? ids[0] : null,
          repoCode,
          worktreePath: resolved,
          branch: entry.branch || null,
          repoRoot: independent,
          helper: true,
          matchingTicketIds: ids,
          ticketStatus: ids.length === 1 ? rowsById.get(ids[0]).Status : null,
        });
      }
    }
    return found;
  }

  const inspectHelper = (candidate) => ({ ...probes.inspectCandidate(candidate), ticket_status: candidate.ticketStatus });

  function evaluateHelpers(options = {}) {
    return listHelperCandidates(options).map((candidate) => {
      let facts;
      if (candidate.matchingTicketIds.length !== 1 || !["done", "superseded"].includes(candidate.ticketStatus)) {
        // Attribution or ticket state already keeps it; no need to probe a checkout that cannot be removed.
        facts = { probe_errors: [], matching_ticket_ids: candidate.matchingTicketIds, ticket_status: candidate.ticketStatus };
      } else {
        try { facts = inspectHelper(candidate); }
        catch (error) { facts = { probe_errors: [`helper inspection failed: ${String(error.message || error)}`] }; }
      }
      return { candidate, facts, decision: releaseCore.decideHelperCleanup({ candidate, facts }) };
    });
  }

  const projectHelper = ({ candidate, facts, decision }) => ({
    worktree: candidate.worktreePath,
    branch: candidate.branch,
    ticket_id: candidate.ticketId,
    matching_ticket_ids: candidate.matchingTicketIds,
    action: decision.action,
    eligible: decision.eligible,
    reason: decision.reason,
    evidence: facts,
  });

  function executeHelpers(evaluated, options = {}) {
    return evaluated.map(({ candidate, facts, decision }) => {
      if (decision.eligible !== true) return { worktree: candidate.worktreePath, action: "keep", reason: decision.reason, evidence: facts };
      try {
        const result = releaseCore.executeHelperCleanup({
          candidate,
          initialFacts: facts,
          inspectCandidate: inspectHelper,
          withGovernanceMutation: attributed(options.identity),
          worktreeState: (worktreePath) => worktreeState(candidate, worktreePath),
          removeWorktree: (item, fresh) => services.removeGovernedHelperWorktree({ repoRoot: item.repoRoot, worktree: item.worktreePath, branch: item.branch,
            label: `Helper worktree ${item.worktreePath}`, expectedHead: decision.event.head, deleteBranch: options.deleteBranch === true,
            unpushedCheck: () => probes.reverifyUnpushed(item, fresh) }),
        });
        return { worktree: candidate.worktreePath, ...result };
      } catch (error) {
        const detail = String(error.message || error);
        journalRemovalRefusal({ ticket: candidate.ticketId, repoCode: candidate.repoCode, worktree: candidate.worktreePath, detail, identity: options.identity });
        return { worktree: candidate.worktreePath, removed: false, action: "keep", reason: "helper_removal_failed", detail };
      }
    });
  }

  const command = createWorkspaceReleaseCommand({
    listCandidates,
    inspectCandidate: inspectAny,
    decideWorkspaceRelease: releaseCore.decideWorkspaceRelease,
    executeWorkspaceRelease: execute,
    upgradeWorkspace: services.upgradeWorkspace || createWorkspaceUpgrade({
      ...services, stableIdempotencyKey: require("./idempotency.js").stableIdempotencyKey,
    }).upgradeWorkspace,
    registerReview,
    listUnregistered,
    helpers: { evaluate: evaluateHelpers, execute: executeHelpers, project: projectHelper },
    requireNamedSession,
    keepPolicy: () => cleanupKeepPolicy(),
    onEvaluated: (evaluated) => recordReleasableCounts(evaluated),
    recordRefusal: ({ candidate, detail, identity }) => journalRemovalRefusal({ ticket: candidate.ticketId, repoCode: candidate.repoCode, worktree: candidate.worktreePath, detail, identity }),
    listInterruptedUpgrades,
    fail,
  });

  // A removal is refused before it starts unless a named, active session runs it. No session means no
  // owner on the journal entry, so the verb stops here instead of removing anonymously.
  function requireNamedSession(verb) {
    if (typeof services.currentIdentity !== "function") fail(`${verb} cannot identify the session that runs it, so it removes nothing.`);
    let identity = null;
    try { identity = services.currentIdentity(); }
    catch (error) { fail(`${verb} removes worktrees only for a named session, and none could be identified: ${error?.message || error}`); }
    if (!identity?.agent?.handle || !identity?.session?.session_id) fail(`${verb} removes worktrees only for a named session, and none could be identified.`);
    return identity;
  }

  // The manual cleanup-helpers verb: the same helper decisions, applied to one repository.
  function cleanupHelpers(repoCode, options = {}) {
    const identity = requireNamedSession("gov cleanup-helpers");
    const evaluated = evaluateHelpers({ repo: repoCode });
    const results = executeHelpers(evaluated, { ...options, identity });
    console.log(JSON.stringify({ read_only: false, keep_policy: cleanupKeepPolicy(), run_by: { owner: identity.agent.handle, session_id: identity.session.session_id }, results }, null, 2));
    return results;
  }

  // The releasable count per owner from the last complete evaluation (doctor's report, a hygiene run or preview).
  // gov start and gov claim read this file and never ask the remote themselves, so they never wait on it.
  const COUNTS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
  const countsFile = () => path.join(services.state.RUNTIME_DIR, "worktree-hygiene-counts.json");
  function recordReleasableCounts(evaluated) {
    try {
      const byOwner = {};
      for (const { candidate, decision } of evaluated) {
        if (decision.eligible === true && candidate.owner) byOwner[candidate.owner] = (byOwner[candidate.owner] || 0) + 1;
      }
      fs.writeFileSync(countsFile(), `${JSON.stringify({ at: new Date().toISOString(), by_owner: byOwner })}\n`);
    } catch { /* a count that cannot be remembered is simply not available to start and claim */ }
  }
  function recordedReleasable(handle) {
    try {
      const recorded = JSON.parse(fs.readFileSync(countsFile(), "utf8"));
      const age = Date.now() - Date.parse(recorded.at);
      if (!Number.isFinite(age) || age > COUNTS_MAX_AGE_MS || age < -60000) return null;
      return Number.isInteger(recorded.by_owner?.[handle]) ? recorded.by_owner[handle] : 0;
    } catch { return null; }
  }

  // Doctor and start/claim read the release core's decisions in report mode; they hold no rules of their own.
  function hygieneReport({ owner = null } = {}) {
    const decisions = command.projectDecisions(command.evaluate(owner ? { owner } : {}));
    return worktreeHygiene.summarizeWorkspaceDecisions(decisions);
  }

  // Remaining filesystem space (MB) for the filesystem that will hold a worktree.
  function freeDiskMb(targetPath) {
    let probe = path.resolve(targetPath);
    while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
    const stats = (services.statfsSync || fs.statfsSync)(probe);
    return Math.floor((Number(stats.bavail) * Number(stats.bsize)) / (1024 * 1024));
  }

  // gov start and gov claim: warn above the warning limit and refuse above the hard limit. A reading that
  // cannot be taken is reported, never treated as a pass for a refusal and never as a reason to refuse.
  function enforceHygiene({ verb, handle, worktreePath = null, warnOnly = false }) {
    const policy = hygienePolicy();
    if (!worktreeHygiene.thresholdsConfigured(policy)) return { level: "off" };
    let releasable = null;
    let disk = null;
    const notes = [];
    if (policy.warnReleasable !== null || policy.refuseReleasable !== null) {
      // From the last report only. With none recent the count is skipped, never fetched: the remote may not answer.
      releasable = recordedReleasable(handle);
    }
    if (policy.warnFreeDiskMb !== null || policy.refuseFreeDiskMb !== null) {
      try { disk = freeDiskMb(worktreePath || path.join(services.coordRepoRoot(), ".worktrees")); }
      catch (error) { notes.push(`could not read free disk space: ${error.message || error}`); }
    }
    const evaluation = worktreeHygiene.evaluateThresholds({ policy, releasable, freeDiskMb: disk });
    for (const note of notes) console.warn(`[worktree-hygiene] ${note}`);
    if (evaluation.level === "ok") return evaluation;
    const message = worktreeHygiene.formatHygieneMessage({ verb, handle, evaluation });
    if (evaluation.level === "refuse" && !warnOnly) fail(message);
    console.warn(`[worktree-hygiene] ${message}`);
    return evaluation;
  }

  return { ...command, cleanupHelpers, hygieneReport, enforceHygiene, hygienePolicy };
}

function createWorkspaceReleaseMcpTools(runGov) {
  if (typeof runGov !== "function") throw new TypeError("workspace-release MCP adapter requires runGov");
  return {
    gov_workspaces_status: {
      description: "Report the shared release eligibility decisions for governed ticket worktrees.",
      inputSchema: { type: "object", properties: {
        repo: { type: "string", description: "Optional repository code" },
        ticket: { type: "string", description: "Optional ticket ID" },
      } },
      handler: ({ repo, ticket } = {}) => {
        const args = ["workspaces", "status"];
        if (repo) args.push("--repo", repo);
        if (ticket) args.push("--ticket", ticket);
        return runGov(args);
      },
    },
    gov_workspaces_release: {
      description: "Preview the shared worktree release decision. Mutating release remains CLI-only under identity v2.",
      inputSchema: { type: "object", properties: {
        repo: { type: "string", description: "Optional repository code" },
        ticket: { type: "string", description: "Optional ticket ID" },
        dry_run: { type: "boolean", description: "Required true for the MCP read-only preview" },
      }, required: ["dry_run"] },
      handler: ({ repo, ticket, dry_run }) => {
        if (dry_run !== true) return { error: "MCP release is preview-only under identity v2; pass dry_run=true." };
        const args = ["workspaces", "release", "--dry-run"];
        if (repo) args.push("--repo", repo);
        if (ticket) args.push("--ticket", ticket);
        return runGov(args);
      },
    },
  };
}

module.exports = { isWorkspaceLeaseLive, createWorkspaceReleaseCommand, createWorkspaceReleaseRuntime, createWorkspaceReleaseMcpTools };
