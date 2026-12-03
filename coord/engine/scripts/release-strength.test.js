"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const test = require("node:test");
const strength = require("./release-strength.js");
const { gitFixture, gitFixtureEnv } = require("./test-git-fixture.js");

const POLICY_PATH = path.resolve(__dirname, "../test-policy.json");
const policyText = fs.readFileSync(POLICY_PATH, "utf8");
const policy = JSON.parse(policyText);
const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

function git(root, ...args) {
  return gitFixture(root, ["--no-replace-objects", ...args], { env: gitFixtureEnv() });
}

function makeFixture({ differentPublishedPayload = false, policyOverride = null } = {}) {
  const fixturePolicyText = policyOverride ? `${JSON.stringify(policyOverride, null, 2)}\n` : policyText;
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coord-1068-donor-"));
  const cutRoot = fs.mkdtempSync(path.join(os.tmpdir(), "coord-1068-cut-"));
  gitFixture(repoRoot, ["init", "--quiet"], { env: gitFixtureEnv() });
  git(repoRoot, "config", "user.name", "Coord fixture");
  git(repoRoot, "config", "user.email", "coord@example.invalid");
  fs.mkdirSync(path.join(repoRoot, "coord/engine"), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, "release"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, "coord/engine/test-policy.json"), fixturePolicyText);
  fs.writeFileSync(path.join(repoRoot, "release/build-public-release.sh"), "fixture builder bytes\n");
  git(repoRoot, "add", ".");
  git(repoRoot, "commit", "--quiet", "-m", "candidate");
  const commit = git(repoRoot, "rev-parse", "HEAD");
  const tree = git(repoRoot, "rev-parse", "HEAD^{tree}");
  git(repoRoot, "update-ref", "refs/remotes/origin/concord-public-release", commit);

  fs.mkdirSync(path.join(cutRoot, "coord"), { recursive: true });
  fs.writeFileSync(path.join(cutRoot, "payload.txt"), "same bytes\n");
  const donorBranch = "concord-public-release";
  const donorTag = `cut/community/${commit.slice(0, 12)}`;
  const provenance = { artifact: "softsensor-concord", cut: "Community", donor_commit: commit,
    donor_branch: donorBranch, donor_mode: "donor-branch", donor_tag: donorTag, hygiene_gate: "pass" };
  fs.writeFileSync(path.join(cutRoot, "coord/RELEASE_PROVENANCE.json"), `${JSON.stringify(provenance, null, 2)}\n`);
  gitFixture(cutRoot, ["init", "--quiet"], { env: gitFixtureEnv() });
  git(cutRoot, "config", "user.name", "Coord fixture");
  git(cutRoot, "config", "user.email", "coord@example.invalid");
  git(cutRoot, "add", ".");
  git(cutRoot, "commit", "--quiet", "-m", "published cut");

  const attestPath = `${cutRoot}.attestation.json`;
  const attestation = { schema_version: 1, artifact: "softsensor-concord", cut: "Community", cut_dir: cutRoot,
    cut_commit: git(cutRoot, "rev-parse", "HEAD"), cut_tree_digest: git(cutRoot, "rev-parse", "HEAD^{tree}"),
    donor_commit: commit, donor_branch: donorBranch, donor_edition: "community", donor_mode: "donor-branch", donor_tag: donorTag,
    donor_tree_state: "clean", hygiene_gate: "pass", publishable: true };
  if (differentPublishedPayload) {
    // Save the candidate's intended payload digest, then rebuild the same
    // source commit into a distinct immutable artifact tree.
    const { communityPayloadDigest } = require("../../cut-attestation.js");
    var qualifiedPayloadDigest = communityPayloadDigest(cutRoot, attestation);
    fs.writeFileSync(path.join(cutRoot, "payload.txt"), "rebuilt bytes\n");
    git(cutRoot, "add", "payload.txt");
    git(cutRoot, "commit", "--quiet", "-m", "rebuild same source differently");
    attestation.cut_commit = git(cutRoot, "rev-parse", "HEAD");
    attestation.cut_tree_digest = git(cutRoot, "rev-parse", "HEAD^{tree}");
  }
  fs.writeFileSync(attestPath, `${JSON.stringify(attestation, null, 2)}\n`);
  const { communityPayloadDigest } = require("../../cut-attestation.js");
  const publishedPayloadDigest = communityPayloadDigest(cutRoot, attestation);
  if (!differentPublishedPayload) qualifiedPayloadDigest = publishedPayloadDigest;

  const qualification = { schema: "concord-dual-qualification/1", purpose: "qualification", publishable: false,
    commit, tree, policy_sha256: hash(fixturePolicyText), builder_sha256: hash("fixture builder bytes\n"),
    cuts: { community: { cut_commit: "1".repeat(40), cut_tree_digest: "2".repeat(40),
      cut_content_digest: "3".repeat(64), attestation_sha256: "4".repeat(64), payload_sha256: qualifiedPayloadDigest } } };
  const qualificationPath = path.join(repoRoot, "qualification.json");
  fs.writeFileSync(qualificationPath, `${JSON.stringify(qualification, null, 2)}\n`);
  const qualificationSha = hash(fs.readFileSync(qualificationPath));
  const edge = "main->concord-public-release";
  const required = JSON.parse(fixturePolicyText).promotion_edges[edge].gates;
  const gateManifest = { schema: "promotion-gate-manifest/1", edge, commit, tree, policy_sha256: hash(fixturePolicyText),
    gates: Object.fromEntries(required.map((gate) => [gate, "pass"])), qualification_sha256: qualificationSha };
  const manifestPath = path.join(repoRoot, "promotion-gates.json");
  const manifestBytes = Buffer.from(`${JSON.stringify(gateManifest, null, 2)}\n`);
  fs.writeFileSync(manifestPath, manifestBytes);
  const manifestSha = hash(manifestBytes);
  const journalEvents = [{ command: "promotion-manifest", result: "produced", details: { edge, commit, tree,
    policy_sha256: hash(fixturePolicyText), manifest_sha256: manifestSha } }];
  const chain = require("./journal-chain.js");
  const anchor = chain.buildChainAnchorEvent("COORD-1068 fixture journal");
  journalEvents[0] = { ts: "2026-01-01T00:00:00.000Z", command: "promotion-manifest", result: "produced", ticket: null,
    before_status: null, after_status: null, identity: null, details: journalEvents[0].details, changed_paths: [],
    prev_event_hash: chain.hashGovernanceEventRecord(anchor) };
  fs.mkdirSync(path.join(repoRoot, "coord/.runtime"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, "coord/.runtime/governance-events.ndjson"),
    `${JSON.stringify(anchor)}\n${JSON.stringify(journalEvents[0])}\n`);
  git(repoRoot, "tag", "-a", donorTag, commit, "-m", `COORD promotion provenance\n\nQualification-SHA256: ${qualificationSha}\nGate-Manifest-SHA256: ${manifestSha}\nPromotion-Approval-Subject-SHA256: ${"5".repeat(64)}`);
  const deployedArtifactPath = cutRoot;
  const deployReceipt = { ticket: "COORD-1068", environment: "production", landed_commit: commit, build_source: commit,
    artifact: `softsensor-concord@sha256:${publishedPayloadDigest}`, running_artifact: `softsensor-concord@sha256:${publishedPayloadDigest}`,
    deploy_id: "deployment-1", operator: "fixture", rollback: "previous digest" };
  return { repoRoot, cutRoot, manifestPath, qualificationPath, qualificationSha, journalEvents, commit, tree,
    deployReceipt, deployedArtifactPath, publishedPayloadDigest, cleanup() { fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(cutRoot, { recursive: true, force: true }); fs.rmSync(attestPath, { force: true }); } };
}

function evaluate(fixture, { missingPromotion = false } = {}) {
  return strength.assessReleaseStrength({ repoRoot: fixture.repoRoot, unit: "community", policy,
    releaseEvidence: missingPromotion ? null : { manifestPath: fixture.manifestPath, commit: fixture.commit, tree: fixture.tree },
    qualificationReceiptPath: fixture.qualificationPath, publicationCutDir: fixture.cutRoot,
    deployReceipt: fixture.deployReceipt, deployedArtifactPath: fixture.deployedArtifactPath });
}

test("COORD-1068 credits same-build evidence only when promotion, qualified payload, published bytes and deployment digest all match", (t) => {
  const f = makeFixture();
  t.after(f.cleanup);
  const result = evaluate(f);
  assert.equal(result.same_build_credit, "verified", JSON.stringify(result, null, 2));
  assert.deepEqual([result.qualification.status, result.publication.status, result.deployment.status], ["pass", "pass", "pass"]);
  assert.equal(result.stages.find((stage) => stage.stage === "publish-promotion").enforcement, "blocking");
  assert.equal(result.stages.find((stage) => stage.stage === "pull-request").enforcement, "advisory");
  assert.equal(result.enforcement_changed, false);
});

test("COORD-1068 rejects a rebuilt publication digest even when donor source commit is unchanged", (t) => {
  const f = makeFixture({ differentPublishedPayload: true });
  t.after(f.cleanup);
  assert.equal(f.deployReceipt.landed_commit, f.commit);
  const result = evaluate(f);
  assert.equal(result.publication.status, "mismatch");
  assert.equal(result.same_build_credit, "not-verified");
});

test("COORD-1068 keeps same-build credit unknown when promotion evidence is missing", (t) => {
  const f = makeFixture();
  t.after(f.cleanup);
  const result = evaluate(f, { missingPromotion: true });
  assert.equal(result.stages.find((stage) => stage.stage === "publish-promotion").result, "unknown");
  assert.equal(result.qualification.status, "unknown");
  assert.equal(result.same_build_credit, "unknown");
});

test("COORD-1068 does not credit a caller-asserted deploy digest that differs from actual artifact bytes", (t) => {
  const f = makeFixture();
  t.after(f.cleanup);
  f.deployReceipt.artifact = `softsensor-concord@sha256:${"9".repeat(64)}`;
  f.deployReceipt.running_artifact = f.deployReceipt.artifact;
  assert.equal(require("./runtime-evidence.js").validateDeployReceipt(f.deployReceipt).ok, true,
    "the existing receipt validator checks paired labels but not bytes");
  const result = evaluate(f);
  assert.equal(result.deployment.status, "unverified");
  assert.equal(result.same_build_credit, "not-verified");
});

test("COORD-1068 rejects a hand-asserted promotion event that is outside the valid governance chain", (t) => {
  const f = makeFixture();
  t.after(f.cleanup);
  const journalPath = path.join(f.repoRoot, "coord/.runtime/governance-events.ndjson");
  const lines = fs.readFileSync(journalPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  lines[1].details.manifest_sha256 = "0".repeat(64);
  fs.writeFileSync(journalPath, `${lines.map((event) => JSON.stringify(event)).join("\n")}\n`);
  const result = evaluate(f);
  assert.equal(result.stages.find((stage) => stage.stage === "publish-promotion").result, "unverified");
  assert.notEqual(result.same_build_credit, "verified");
});

test("COORD-1068 leaves missing, stale and malformed release evidence unknown or unverified", (t) => {
  const f = makeFixture();
  t.after(f.cleanup);
  const edge = "main->concord-public-release";

  assert.equal(strength.verifyStageManifest(f.repoRoot, edge, null).status, "unknown");
  assert.equal(strength.verifyStageManifest(f.repoRoot, edge, { manifestPath: f.manifestPath, commit: f.commit,
    tree: "f".repeat(40) }).status, "unverified");
  const unbound = strength.assessReleaseStrength({ repoRoot: f.repoRoot, unit: "community", policy,
    releaseEvidence: { manifestPath: f.manifestPath, commit: "f".repeat(40), tree: "f".repeat(40) } });
  assert.equal(unbound.policy_binding.status, "unverified");
  assert.notEqual(unbound.same_build_credit, "verified");
  assert.ok(strength.policyStages({}, "community").every((stage) => stage.enforcement === "unknown" || stage.enforcement.startsWith("unknown;")));

  assert.equal(strength.publishedIdentity("community", null, null).status, "unknown");
  const unqualified = strength.publishedIdentity("community", f.cutRoot, null);
  assert.equal(unqualified.status, "unknown", "verified publication bytes cannot replace the promotion receipt");
  assert.equal(strength.publishedIdentity("community", path.join(f.repoRoot, "missing-cut"), null).status, "unverified");
  assert.equal(strength.qualifiedReceipt("enterprise", f.repoRoot, {}, f.qualificationPath).status, "unknown");
  assert.equal(strength.qualifiedReceipt("community", f.repoRoot, {}, f.qualificationPath).status, "unknown");
  assert.equal(strength.qualifiedReceipt("community", f.repoRoot, { qualification_sha256: "a".repeat(64), commit: f.commit, tree: f.tree },
    path.join(f.repoRoot, "missing-receipt.json")).status, "unverified");

  assert.equal(strength.deployedIdentity(null, null, "community", null).status, "unknown");
  assert.equal(strength.deployedIdentity(f.deployReceipt, null, "community", null).status, "unverified");
  const linkedArtifact = path.join(f.repoRoot, "linked-artifact");
  fs.symlinkSync(f.cutRoot, linkedArtifact, "dir");
  assert.equal(strength.deployedIdentity(f.deployReceipt, linkedArtifact, "community", null).status, "unverified");
  assert.throws(() => strength.assessReleaseStrength({ repoRoot: f.repoRoot, unit: "unknown", policy }), /release unit/);
  assert.equal(unqualified.digest, f.publishedPayloadDigest);
});

test("COORD-1068 fails closed when policy defines no promotion gates", (t) => {
  const policyWithoutReleaseGates = structuredClone(policy);
  policyWithoutReleaseGates.promotion_edges["main->concord-public-release"].gates = [];
  const f = makeFixture({ policyOverride: policyWithoutReleaseGates });
  t.after(f.cleanup);
  const result = evaluate(f);
  assert.equal(result.stages.find((stage) => stage.stage === "publish-promotion").result, "unverified");
  assert.match(result.stages.find((stage) => stage.stage === "publish-promotion").evidence.reason, /no gates for this edge/);
  assert.notEqual(result.same_build_credit, "verified");
});

test("COORD-1068 refuses an absent policy repository and a publication attestation for another artifact", (t) => {
  const f = makeFixture();
  t.after(f.cleanup);
  const missingRepo = strength.assessReleaseStrength({ repoRoot: path.join(f.repoRoot, "missing"), unit: "community", policy });
  assert.equal(missingRepo.policy_binding.status, "unverified");
  assert.equal(missingRepo.same_build_credit, "unknown");

  const sidecar = `${f.cutRoot}.attestation.json`;
  const attestation = JSON.parse(fs.readFileSync(sidecar, "utf8"));
  attestation.artifact = "unexpected-artifact";
  fs.writeFileSync(sidecar, `${JSON.stringify(attestation, null, 2)}\n`);
  assert.equal(strength.publishedIdentity("community", f.cutRoot, null).status, "unverified");
});

test("COORD-1068 rejects publication bound to another donor and detects later cut-tree changes", (t) => {
  const f = makeFixture();
  t.after(f.cleanup);
  const sidecar = `${f.cutRoot}.attestation.json`;
  const attestation = JSON.parse(fs.readFileSync(sidecar, "utf8"));
  attestation.donor_commit = "f".repeat(40);
  fs.writeFileSync(sidecar, `${JSON.stringify(attestation, null, 2)}\n`);
  const receipt = { commit: f.commit, tree: f.tree, cuts: { community: { payload_sha256: f.publishedPayloadDigest } } };
  assert.equal(strength.publishedIdentity("community", f.cutRoot, receipt).status, "unverified");

  fs.writeFileSync(path.join(f.cutRoot, "unexpected.txt"), "modified after attestation\n");
  assert.equal(strength.publishedIdentity("community", f.cutRoot, null).status, "unverified");
});

test("COORD-1068 refuses a publication attestation that names a different cut directory", (t) => {
  const f = makeFixture();
  t.after(f.cleanup);
  const sidecar = `${f.cutRoot}.attestation.json`;
  const attestation = JSON.parse(fs.readFileSync(sidecar, "utf8"));
  attestation.cut_dir = path.join(f.repoRoot, "other-cut");
  fs.writeFileSync(sidecar, `${JSON.stringify(attestation, null, 2)}\n`);

  const result = strength.publishedIdentity("community", f.cutRoot, null);
  assert.equal(result.status, "unverified");
  assert.match(result.reason, /cut bytes or Git tree differ from its attestation/);

  attestation.cut_dir = "";
  fs.writeFileSync(sidecar, `${JSON.stringify(attestation, null, 2)}\n`);
  const missingDirectory = strength.publishedIdentity("community", f.cutRoot, null);
  assert.equal(missingDirectory.status, "unverified");
  assert.match(missingDirectory.reason, /cut bytes or Git tree differ from its attestation/);
});

test("COORD-1068 verifies the Enterprise publication digest without Community-only qualification credit", (t) => {
  const f = makeFixture();
  t.after(f.cleanup);
  const sidecar = `${f.cutRoot}.attestation.json`;
  const attestation = JSON.parse(fs.readFileSync(sidecar, "utf8"));
  Object.assign(attestation, { artifact: "softsensor-concord-enterprise", cut: "Enterprise", donor_edition: "enterprise",
    donor_branch: "concord-enterprise-release", donor_tag: "cut/enterprise/fixture" });
  fs.writeFileSync(sidecar, `${JSON.stringify(attestation, null, 2)}\n`);
  const result = strength.publishedIdentity("enterprise", f.cutRoot, null);
  assert.equal(result.status, "pass");
  assert.equal(result.qualified_digest, null);
  assert.match(result.reason, /no retained qualification payload digest/);
});

test("COORD-1068 verifies producer-chain failures and manifests without a qualification digest", (t) => {
  const f = makeFixture();
  t.after(f.cleanup);
  const journalPath = path.join(f.repoRoot, "coord/.runtime/governance-events.ndjson");
  const journal = fs.readFileSync(journalPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const manifest = JSON.parse(fs.readFileSync(f.manifestPath, "utf8"));
  delete manifest.qualification_sha256;
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(f.manifestPath, manifestBytes);
  journal[1].details.manifest_sha256 = hash(manifestBytes);
  fs.writeFileSync(journalPath, `${journal.map((event) => JSON.stringify(event)).join("\n")}\n`);

  const withoutReceiptDigest = strength.verifyStageManifest(f.repoRoot, "main->concord-public-release", {
    manifestPath: f.manifestPath, commit: f.commit, tree: f.tree,
  });
  assert.equal(withoutReceiptDigest.status, "pass");
  assert.equal(withoutReceiptDigest.qualification_sha256, null);

  journal[1].prev_event_hash = "0".repeat(64);
  fs.writeFileSync(journalPath, `${journal.map((event) => JSON.stringify(event)).join("\n")}\n`);
  const brokenChain = strength.verifyStageManifest(f.repoRoot, "main->concord-public-release", {
    manifestPath: f.manifestPath, commit: f.commit, tree: f.tree,
  });
  assert.equal(brokenChain.status, "unverified");
  assert.match(brokenChain.reason, /journal hash chain is broken/);
});

test("COORD-1068 uses an empty policy only when both immutable and local policy sources fail", (t) => {
  const f = makeFixture();
  t.after(f.cleanup);

  const missingCommitPolicy = strength.assessReleaseStrength({ repoRoot: f.repoRoot, unit: "community",
    releaseEvidence: { commit: "f".repeat(40) } });
  assert.equal(missingCommitPolicy.policy_binding.status, "unverified");
  assert.ok(missingCommitPolicy.stages.every((stage) => stage.enforcement === "unknown" || stage.enforcement.startsWith("unknown;")));

  const missingLocalPolicy = strength.assessReleaseStrength({ repoRoot: path.join(f.repoRoot, "missing-repo"), unit: "community" });
  assert.equal(missingLocalPolicy.policy_binding.status, "unverified");
  assert.deepEqual(missingLocalPolicy.stages.map((stage) => stage.configured_gates || []), [[], [], [], []]);
  assert.equal(missingLocalPolicy.same_build_credit, "unknown");
});

test("COORD-1068 rejects a symlinked publication attestation and detects attestation replacement during assessment", (t) => {
  const f = makeFixture();
  t.after(f.cleanup);
  const sidecar = `${f.cutRoot}.attestation.json`;
  const backup = path.join(f.repoRoot, "attestation.json");
  fs.renameSync(sidecar, backup);
  fs.symlinkSync(backup, sidecar);
  assert.equal(strength.publishedIdentity("community", f.cutRoot, null).status, "unverified");
  fs.unlinkSync(sidecar);
  fs.renameSync(backup, sidecar);

  const parity = require("../../cut-attestation.js");
  const originalDigest = parity.communityPayloadDigest;
  parity.communityPayloadDigest = (...args) => {
    const digest = originalDigest(...args);
    const attestation = JSON.parse(fs.readFileSync(sidecar, "utf8"));
    attestation.operator_note = "changed during assessment";
    fs.writeFileSync(sidecar, `${JSON.stringify(attestation, null, 2)}\n`);
    return digest;
  };
  try {
    const changed = strength.publishedIdentity("community", f.cutRoot, null);
    assert.equal(changed.status, "unverified");
    assert.match(changed.reason, /attestation changed during assessment/);
  } finally {
    parity.communityPayloadDigest = originalDigest;
  }
});

test("COORD-1068 checks Enterprise attestation bytes again after computing the published artifact digest", (t) => {
  const f = makeFixture();
  t.after(f.cleanup);
  const sidecar = `${f.cutRoot}.attestation.json`;
  const attestation = JSON.parse(fs.readFileSync(sidecar, "utf8"));
  Object.assign(attestation, { artifact: "softsensor-concord-enterprise", cut: "Enterprise", donor_edition: "enterprise",
    donor_branch: "concord-enterprise-release", donor_tag: "cut/enterprise/fixture" });
  fs.writeFileSync(sidecar, `${JSON.stringify(attestation, null, 2)}\n`);
  const releaseGates = require("./release-gates.js");
  const originalDigest = releaseGates.cutArtifactDigest;
  releaseGates.cutArtifactDigest = (root) => {
    const digest = originalDigest(root);
    const current = JSON.parse(fs.readFileSync(sidecar, "utf8"));
    current.operator_note = "changed during assessment";
    fs.writeFileSync(sidecar, `${JSON.stringify(current, null, 2)}\n`);
    return digest;
  };
  try {
    const result = strength.publishedIdentity("enterprise", f.cutRoot, null);
    assert.equal(result.status, "unverified");
    assert.match(result.reason, /attestation changed during assessment/);
  } finally {
    releaseGates.cutArtifactDigest = originalDigest;
  }
});

test("COORD-1068 treats an absent qualified payload digest as mismatch after verifying the publication bytes", (t) => {
  const f = makeFixture();
  t.after(f.cleanup);
  const receipt = { commit: f.commit, cuts: { community: {} } };

  const result = strength.publishedIdentity("community", f.cutRoot, receipt);
  assert.equal(result.status, "mismatch");
  assert.equal(result.digest, f.publishedPayloadDigest);
  assert.equal(result.qualified_digest, null);
  assert.match(result.reason, /differs from or lacks the qualified payload digest/);
});

test("COORD-1068 verifies file deployment bytes against the runtime artifact digest", (t) => {
  const f = makeFixture();
  t.after(f.cleanup);
  const artifactPath = path.join(f.repoRoot, "deployed-binary.tar");
  const bytes = Buffer.from("fixture deployment bytes\n");
  fs.writeFileSync(artifactPath, bytes);
  const digest = hash(bytes);
  const receipt = { ...f.deployReceipt, artifact: `softsensor-concord@sha256:${digest}`,
    running_artifact: `softsensor-concord@sha256:${digest}` };

  const result = strength.deployedIdentity(receipt, artifactPath, "community", {
    status: "pass", digest, donor_commit: f.commit,
  });
  assert.equal(result.status, "pass");
  assert.equal(result.digest, digest);
  assert.equal(result.same_publication_artifact, true);
});

test("COORD-1068 binds a valid qualification receipt to the exact promoted commit and tree", (t) => {
  const f = makeFixture();
  t.after(f.cleanup);

  const wrongCommit = strength.qualifiedReceipt("community", f.repoRoot, {
    qualification_sha256: f.qualificationSha, commit: "f".repeat(40), tree: f.tree,
  }, f.qualificationPath);
  assert.equal(wrongCommit.status, "unverified");
  assert.match(wrongCommit.reason, /receipt commit\/tree differs from the promotion gate manifest/);

  const wrongTree = strength.qualifiedReceipt("community", f.repoRoot, {
    qualification_sha256: f.qualificationSha, commit: f.commit, tree: "e".repeat(40),
  }, f.qualificationPath);
  assert.equal(wrongTree.status, "unverified");
  assert.match(wrongTree.reason, /receipt commit\/tree differs from the promotion gate manifest/);
});

test("COORD-1068 hashes an Enterprise deployed directory and refuses special artifact bytes", (t) => {
  const f = makeFixture();
  t.after(f.cleanup);
  const sidecar = `${f.cutRoot}.attestation.json`;
  const attestation = JSON.parse(fs.readFileSync(sidecar, "utf8"));
  Object.assign(attestation, { artifact: "softsensor-concord-enterprise", cut: "Enterprise", donor_edition: "enterprise",
    donor_branch: "concord-enterprise-release", donor_tag: "cut/enterprise/fixture" });
  fs.writeFileSync(sidecar, `${JSON.stringify(attestation, null, 2)}\n`);
  const enterpriseDigest = require("./release-gates.js").cutArtifactDigest(f.cutRoot);
  const receipt = { ...f.deployReceipt,
    artifact: `softsensor-concord-enterprise@sha256:${enterpriseDigest}`,
    running_artifact: `softsensor-concord-enterprise@sha256:${enterpriseDigest}` };
  const publication = { status: "pass", digest: enterpriseDigest, donor_commit: f.commit };
  const deployed = strength.deployedIdentity(receipt, f.cutRoot, "enterprise", publication);
  assert.equal(deployed.status, "pass");
  assert.equal(deployed.digest, enterpriseDigest);

  if (process.platform === "win32") return t.skip("Unix socket fixture is only available on POSIX hosts");
  const fifoPath = path.join(f.repoRoot, "unsupported-artifact.fifo");
  execFileSync("mkfifo", [fifoPath]);
  const unsupported = strength.deployedIdentity(f.deployReceipt, fifoPath, "community", null);
  assert.equal(unsupported.status, "unverified");
  assert.match(unsupported.reason, /must be a regular file or directory/);
});
