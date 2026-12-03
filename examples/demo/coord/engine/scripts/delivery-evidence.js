"use strict";

const path = require("node:path");
const { defaultControlPlaneLayout, requireCoordRepoRoot, coordRepoPathForManifestPath } = require("./control-plane-paths.js");
const { gitTry } = require("./git-ops.js");
const { ghPrView, ghRepoView, runGh } = require("./landing-gh.js");

const DELIVERY_MILESTONES = new Set(["integration", "pr_handoff", "issue_filed", "analysis_archived"]);
const DEFAULT_DELIVERY_POLICY = Object.freeze({ delivery: "integration", closure: "integration" });

// Resolve configured policy once at each lifecycle/reporting boundary. The
// absence of a config override remains meaningful and does not write a default
// back into project.config.js or the board.
function resolveEffectiveDeliveryPolicy(repo, repoCode = null) {
  if (repoCode === "X") return { policy: null, source: "control-plane" };
  const configured = Boolean(repo && repo.deliveryPolicy);
  const policy = configured ? repo.deliveryPolicy : DEFAULT_DELIVERY_POLICY;
  return { policy: { delivery: policy.delivery, closure: policy.closure }, source: configured ? "configured" : "default" };
}

// Read immutable analysis bytes from the committed coordination archive. A
// ticket checkout may disappear after review, so local files cannot prove it.
function analysisReceipt(ticket, location, archiveRoot, archiveRef) {
  const prefix = `coord/evidence/${ticket}/`;
  if (typeof location !== "string" || !location.startsWith(prefix) ||
      path.posix.normalize(location) !== location || location.endsWith("/") || /[\\:\x00-\x1f]/.test(location)) {
    throw new Error(`Expected a committed analysis artifact beneath ${prefix}`);
  }
  const layout = archiveRoot ? null : defaultControlPlaneLayout();
  const root = archiveRoot || requireCoordRepoRoot(layout, null, "verify archived analysis");
  const file = layout ? coordRepoPathForManifestPath(layout, location) : location;
  const result = gitTry(root, ["ls-tree", "-z", archiveRef, "--", `:(literal)${file}`]);
  const entry = /^(100644|100755) blob ([a-f0-9]{40,64})\t([^\0]+)\0$/.exec(result.stdout || "");
  if (result.status !== 0 || !entry || entry[3] !== file) throw new Error(`Analysis archive is missing ${location} at ${archiveRef}`);
  const size = gitTry(root, ["cat-file", "-s", entry[2]]);
  if (size.status !== 0 || !(Number(size.stdout) > 0)) throw new Error("Analysis archive must contain a nonempty report");
  return { milestone: "analysis_archived", path: location, blob: entry[2] };
}

function issueReceipt(ticket, url, repoRoot, provider) {
  const repository = provider.ghRepoView(repoRoot).nameWithOwner;
  const number = typeof url === "string" && /\/issues\/([1-9]\d*)$/.exec(url)?.[1];
  if (!number || url !== `https://github.com/${repository}/issues/${number}`) throw new Error(`Expected a GitHub issue in ${repository}`);
  const issue = JSON.parse(provider.runGh(repoRoot, ["issue", "view", url, "--json", "id,url,title,body"], { capture: true }));
  const references = (issue.title + "\n" + issue.body).match(/[A-Z][A-Z0-9]*-\d+/g) || [];
  if (issue.url !== url || !issue.id || !references.includes(ticket)) throw new Error(`Issue does not identify ticket ${ticket}`);
  return { milestone: "issue_filed", url, id: issue.id };
}

function verifyDeliveryEvidence({ milestone, ticket, evidence, repoRoot, branch, revision, base, archiveRoot, archiveRef, allowMerged = false },
  provider = { ghPrView, ghRepoView, runGh }) {
  if (milestone === "analysis_archived") return analysisReceipt(ticket, evidence, archiveRoot, archiveRef);
  if (milestone === "issue_filed") return issueReceipt(ticket, evidence, repoRoot, provider);
  if (milestone !== "pr_handoff") throw new Error(`Unsupported delivery evidence milestone ${milestone}`);
  const pr = evidence && provider.ghPrView(evidence);
  if (!pr || (pr.state !== "OPEN" && !(allowMerged && pr.state === "MERGED" && pr.mergedAt)) || pr.baseRefName !== base || !revision || pr.headRefOid !== revision ||
      !branch || pr.headRefName !== branch || pr.url !== evidence ||
      pr.url !== `https://github.com/${provider.ghRepoView(repoRoot).nameWithOwner}/pull/${pr.number}`) {
    throw new Error(`Ticket ${ticket} requires an open PR for the submitted revision against ${base} in the ticket repository.`);
  }
  return { milestone, url: pr.url, head: revision, branch, base };
}

function hasNonIntegrationClosure(board, row) {
  const entry = board.delivery_index?.[row.ID];
  const policy = entry?.policy;
  if (!policy || !DELIVERY_MILESTONES.has(policy.delivery) || !DELIVERY_MILESTONES.has(policy.closure) ||
      policy.closure === "integration" || entry.repo !== row.Repo) return false;
  if (policy.delivery !== "integration" && !isReceiptShape(entry.delivery, policy.delivery, row.ID)) return false;
  return isReceiptShape(entry.closure, policy.closure, row.ID);
}

function resolvePolicyClosureTimestamp(board, row, ticket, readGovernanceEventLog) {
  if (!row || row.ID !== ticket || !hasNonIntegrationClosure(board, row) || typeof readGovernanceEventLog !== "function") return null;
  const events = readGovernanceEventLog();
  if (!Array.isArray(events)) return null;
  const closeout = [...events].reverse().find(event => event.command === "mark-done" && event.ticket === ticket && event.after_status === "done");
  if (!closeout || closeout.result !== "succeeded" || !["review", "doing"].includes(closeout.before_status) ||
      typeof closeout.ts !== "string" || !Number.isFinite(Date.parse(closeout.ts))) return null;
  return closeout.ts;
}

function isReceiptShape(receipt, milestone, ticket) {
  if (!receipt || receipt.milestone !== milestone) return false;
  if (milestone === "issue_filed") {
    return typeof receipt.url === "string" && /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/[1-9]\d*$/.test(receipt.url) &&
      typeof receipt.id === "string" && receipt.id.trim().length > 0;
  }
  if (milestone === "pr_handoff") {
    return typeof receipt.url === "string" && /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/[1-9]\d*$/.test(receipt.url) &&
      typeof receipt.head === "string" && /^[a-f0-9]{40,64}$/i.test(receipt.head) &&
      typeof receipt.branch === "string" && receipt.branch.trim().length > 0 &&
      typeof receipt.base === "string" && receipt.base.trim().length > 0;
  }
  const prefix = `coord/evidence/${ticket}/`;
  return milestone === "analysis_archived" && typeof receipt.path === "string" && receipt.path.startsWith(prefix) &&
    path.posix.normalize(receipt.path) === receipt.path && !receipt.path.endsWith("/") &&
    typeof receipt.blob === "string" && /^[a-f0-9]{40,64}$/i.test(receipt.blob);
}

module.exports = { resolveEffectiveDeliveryPolicy, verifyDeliveryEvidence, hasNonIntegrationClosure, resolvePolicyClosureTimestamp };
