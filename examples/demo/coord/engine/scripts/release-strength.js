"use strict";

// COORD-1068: report gate strength from the release policy and byte-bound
// promotion/publication/deployment evidence. This is descriptive and does not
// participate in promotion, publication or deployment decisions.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const promote = require("./promote.js");
const runtimeEvidence = require("./runtime-evidence.js");
const cutAttestation = require("../../cut-attestation.js");
const releaseGates = require("./release-gates.js");

const UNITS = Object.freeze({
  community: { edge: "main->concord-public-release", branch: "concord-public-release", artifact: "softsensor-concord" },
  enterprise: { edge: "main->concord-enterprise-release", branch: "concord-enterprise-release", artifact: "softsensor-concord-enterprise" },
});
const MERGE_EDGE = "staging->main";
const GIT_ID = /^[a-f0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;

function fail(message) { throw new Error(message); }
function hash(bytes) { return crypto.createHash("sha256").update(bytes).digest("hex"); }
function git(root, args) { return execFileSync("git", ["--no-replace-objects", "-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); }

function verifyStageManifest(repoRoot, edge, evidence) {
  if (!evidence?.manifestPath || !evidence.commit || !evidence.tree) {
    return { status: "unknown", gates: [], reason: "exact promotion manifest and producer journal evidence were not supplied" };
  }
  try {
    if (!GIT_ID.test(evidence.commit) || git(repoRoot, ["rev-parse", `${evidence.commit}^{tree}`]) !== evidence.tree) {
      return { status: "unverified", gates: [], reason: "promotion evidence names a different commit tree" };
    }
    const policyText = execFileSync("git", ["--no-replace-objects", "-C", repoRoot, "show", `${evidence.commit}:coord/engine/test-policy.json`], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    const journalPath = path.join(repoRoot, "coord", ".runtime", "governance-events.ndjson");
    const journalLines = fs.readFileSync(journalPath, "utf8").split(/\r?\n/).filter(Boolean);
    const journalEvents = journalLines.map((line) => JSON.parse(line));
    const chainTools = require("./journal-chain.js");
    const chain = chainTools.verifyGovernanceChain(journalEvents);
    if (!chain.ok) throw new Error("governance producer journal hash chain is broken");
    const manifestSha = promote.sha256Hex(fs.readFileSync(evidence.manifestPath));
    const policySha = promote.sha256Hex(Buffer.from(policyText));
    const producerEvent = journalEvents.find((event) => event.command === "promotion-manifest" && event.result === "produced" &&
      event.details?.edge === edge && event.details?.commit === evidence.commit && event.details?.tree === evidence.tree &&
      event.details?.manifest_sha256 === manifestSha && event.details?.policy_sha256 === policySha);
    if (!producerEvent || !chainTools.isChainedEvent(producerEvent)) throw new Error("promotion manifest lacks a chained producer event in the governance journal");
    const verified = promote.readGateManifest(evidence.manifestPath, edge, evidence.commit, evidence.tree, policyText, fail, journalEvents);
    return { status: "pass", commit: evidence.commit, tree: evidence.tree, manifest_sha256: verified.sha256,
      gates: verified.gates, qualification_sha256: verified.qualification_sha256 || null };
  } catch (error) {
    return { status: "unverified", gates: [], reason: error.message };
  }
}

function policyStages(policy, unit) {
  const target = UNITS[unit];
  const policyEdges = policy?.promotion_edges || {};
  const pr = policy?.stages?.pr;
  const merge = policyEdges[MERGE_EDGE];
  const release = policyEdges[target.edge];
  return [
    { stage: "pull-request", enforcement: pr?.coverage === "advisory" ? "advisory" : "unknown",
      configured_checks: pr?.checks?.engine || [], coverage: pr?.coverage || "unknown", result: "unknown; no run report supplied" },
    { stage: "merge-to-main", edge: MERGE_EDGE, enforcement: Array.isArray(merge?.gates) && merge.gates.length ? "blocking" : "unknown",
      configured_gates: merge?.gates || [], result: "unknown" },
    { stage: "publish-promotion", edge: target.edge, enforcement: Array.isArray(release?.gates) && release.gates.length ? "blocking" : "unknown",
      configured_gates: release?.gates || [], result: "unknown" },
    { stage: "deployment", enforcement: "unknown; deploy receipts are post-deployment evidence, not a demonstrated pre-deploy blocker", result: "unknown" },
  ];
}

function policyAt(repoRoot, evidence, fallback) {
  if (evidence?.commit && GIT_ID.test(evidence.commit)) {
    try {
      const text = execFileSync("git", ["--no-replace-objects", "-C", repoRoot, "show", `${evidence.commit}:coord/engine/test-policy.json`], {
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      });
      return { policy: JSON.parse(text), status: "pass", commit: evidence.commit, sha256: hash(text) };
    } catch (error) {
      return { policy: fallback || {}, status: "unverified", commit: evidence.commit, reason: error.message };
    }
  }
  try {
    const text = fs.readFileSync(path.join(repoRoot, "coord/engine/test-policy.json"), "utf8");
    return { policy: JSON.parse(text), status: "unknown", commit: null, sha256: hash(text), reason: "no immutable promotion commit supplied for policy binding" };
  } catch (error) {
    return { policy: fallback || {}, status: "unverified", commit: null, reason: error.message };
  }
}

function publishedIdentity(unit, cutDir, qualificationReceipt) {
  if (!cutDir) return { status: "unknown", digest: null, reason: "publication cut bytes were not supplied" };
  const root = path.resolve(cutDir);
  try {
    const sidecar = `${root}.attestation.json`;
    const sidecarStat = fs.lstatSync(sidecar);
    if (!sidecarStat.isFile() || sidecarStat.isSymbolicLink()) throw new Error("publication attestation is not a regular file");
    const attestationBytes = fs.readFileSync(sidecar);
    const attestation = JSON.parse(attestationBytes.toString("utf8"));
    const accepted = cutAttestation.requirePublishableCut(root);
    const cutArtifactDigest = releaseGates.cutArtifactDigest(root);
    const expected = UNITS[unit];
    if (accepted.artifact !== expected.artifact || accepted.cut !== (unit === "community" ? "Community" : "Enterprise") ||
        accepted.donor_edition !== unit || accepted.donor_mode !== "donor-branch" ||
        accepted.donor_branch !== expected.branch || accepted.publishable !== true || accepted.hygiene_gate !== "pass" || accepted.donor_tree_state !== "clean") {
      throw new Error(`publication attestation does not bind a clean publishable ${unit} donor cut`);
    }
    if (path.resolve(accepted.cut_dir || "") !== root || git(root, ["rev-parse", "HEAD"]) !== accepted.cut_commit ||
        git(root, ["rev-parse", "HEAD^{tree}"]) !== accepted.cut_tree_digest ||
        git(root, ["-c", "core.filemode=true", "status", "--porcelain", "--untracked-files=all"])) {
      throw new Error("publication cut bytes or Git tree differ from its attestation");
    }
    if (unit === "community") {
      const digest = cutAttestation.communityPayloadDigest(root, accepted);
      if (!fs.readFileSync(sidecar).equals(attestationBytes)) throw new Error("publication attestation changed during assessment");
      const qualified = qualificationReceipt?.cuts?.community?.payload_sha256;
      if (!qualificationReceipt) return { status: "unknown", digest, qualified_digest: null, donor_commit: accepted.donor_commit,
        cut_commit: accepted.cut_commit, cut_tree_digest: accepted.cut_tree_digest, cut_artifact_digest: cutArtifactDigest, attestation_sha256: hash(attestationBytes),
        reason: "publication bytes verified, but no verified Community promotion receipt was supplied" };
      if (accepted.donor_commit !== qualificationReceipt.commit || accepted.donor_tag !== `cut/community/${qualificationReceipt.commit.slice(0, 12)}`) {
        throw new Error("Community publication attestation does not bind the qualified commit and tag");
      }
      return { status: qualified && digest === qualified ? "pass" : "mismatch", digest, cut_artifact_digest: cutArtifactDigest,
        attestation_sha256: hash(attestationBytes), qualified_digest: qualified || null,
        donor_commit: accepted.donor_commit, cut_commit: accepted.cut_commit, cut_tree_digest: accepted.cut_tree_digest,
        reason: qualified && digest === qualified ? null : "rebuilt Community payload digest differs from or lacks the qualified payload digest" };
    }
    if (!fs.readFileSync(sidecar).equals(attestationBytes)) throw new Error("publication attestation changed during assessment");
    return { status: "pass", digest: cutArtifactDigest, cut_artifact_digest: cutArtifactDigest, attestation_sha256: hash(attestationBytes), donor_commit: accepted.donor_commit, cut_commit: accepted.cut_commit, cut_tree_digest: accepted.cut_tree_digest,
      qualified_digest: null, reason: "Enterprise publication is verified, but the promotion edge has no retained qualification payload digest to compare" };
  } catch (error) {
    return { status: "unverified", digest: null, reason: error.message };
  }
}

function qualifiedReceipt(unit, repoRoot, edgeEvidence, receiptPath) {
  if (unit !== "community") return { status: "unknown", receipt: null, reason: "Enterprise release edge does not retain a promotion qualification receipt digest" };
  const expectedSha = edgeEvidence?.qualification_sha256;
  if (!receiptPath || !SHA256.test(String(expectedSha || ""))) {
    return { status: "unknown", receipt: null, reason: "promotion manifest does not bind a qualification receipt" };
  }
  try {
    const receipt = releaseGates.readQualificationReceipt(receiptPath, expectedSha, repoRoot);
    if (receipt.commit !== edgeEvidence.commit || receipt.tree !== edgeEvidence.tree) throw new Error("qualification receipt commit/tree differs from the promotion gate manifest");
    return { status: "pass", receipt, sha256: expectedSha, reason: null };
  } catch (error) {
    return { status: "unverified", receipt: null, reason: error.message };
  }
}

function deployedIdentity(deployReceipt, artifactPath, unit, publication) {
  if (!deployReceipt) return { status: "unknown", digest: null, reason: "deployment receipt was not supplied" };
  try {
    const identity = runtimeEvidence.validateDeployReceipt(deployReceipt);
    if (!artifactPath) throw new Error("deployed artifact bytes were not supplied");
    const absolute = path.resolve(artifactPath);
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink()) throw new Error("deployed artifact path cannot be a symlink");
    const digest = stat.isFile() ? hash(fs.readFileSync(absolute)) : stat.isDirectory()
      ? (unit === "community" ? cutAttestation.communityPayloadDigest(absolute, cutAttestation.readAttestation(absolute)) : releaseGates.cutArtifactDigest(absolute))
      : null;
    if (!digest) throw new Error("deployed artifact path must be a regular file or directory");
    if (deployReceipt.artifact !== `${UNITS[unit].artifact}@sha256:${digest}`) throw new Error("deployment receipt artifact digest does not match deployed bytes");
    const matchesPublication = publication?.digest === digest && publication.status === "pass" && publication.donor_commit === identity.commit;
    return { status: matchesPublication ? "pass" : "mismatch", digest, commit: identity.commit,
      same_publication_artifact: matchesPublication, reason: matchesPublication ? null : "deployed artifact digest does not match the verified publication identity" };
  } catch (error) {
    return { status: "unverified", digest: null, reason: error.message };
  }
}

function assessReleaseStrength({ repoRoot, unit, policy, mergeEvidence = null, releaseEvidence = null,
  qualificationReceiptPath = null, publicationCutDir = null, deployReceipt = null, deployedArtifactPath = null } = {}) {
  if (!Object.hasOwn(UNITS, unit)) throw new Error("release unit must be community or enterprise");
  const boundPolicy = policyAt(repoRoot, releaseEvidence, policy);
  const stages = policyStages(boundPolicy.policy, unit);
  const merge = verifyStageManifest(repoRoot, MERGE_EDGE, mergeEvidence);
  const release = verifyStageManifest(repoRoot, UNITS[unit].edge, releaseEvidence);
  stages.find((row) => row.stage === "merge-to-main").result = merge.status;
  stages.find((row) => row.stage === "merge-to-main").evidence = merge;
  stages.find((row) => row.stage === "publish-promotion").result = release.status;
  stages.find((row) => row.stage === "publish-promotion").evidence = release;
  const qualification = qualifiedReceipt(unit, repoRoot, release, qualificationReceiptPath);
  const publication = publishedIdentity(unit, publicationCutDir, qualification.receipt);
  stages.find((row) => row.stage === "publish-promotion").publication = publication;
  const deployed = deployedIdentity(deployReceipt, deployedArtifactPath, unit, publication);
  stages.find((row) => row.stage === "deployment").result = deployed.status;
  stages.find((row) => row.stage === "deployment").evidence = deployed;
  const sameBuild = unit === "community" && release.status === "pass" && qualification.status === "pass" &&
    publication.status === "pass" && deployed.status === "pass" && deployed.same_publication_artifact === true;
  return {
    schema: "concord.release-strength/v1", release_unit: unit, stages,
    policy_binding: { status: boundPolicy.status, commit: boundPolicy.commit, sha256: boundPolicy.sha256 || null, reason: boundPolicy.reason || null },
    qualification: { status: qualification.status, receipt_sha256: qualification.sha256 || null, reason: qualification.reason },
    publication: { status: publication.status, artifact_digest: publication.digest, qualified_digest: publication.qualified_digest || null, reason: publication.reason },
    deployment: deployed,
    same_build_credit: sameBuild ? "verified" : (release.status === "unknown" || qualification.status === "unknown" || publication.status === "unknown" || deployed.status === "unknown" ? "unknown" : "not-verified"),
    enforcement_changed: false,
  };
}

module.exports = { assessReleaseStrength, verifyStageManifest, policyStages, publishedIdentity, qualifiedReceipt, deployedIdentity };
