#!/usr/bin/env node
"use strict";

// COORD-1044 / ADR 0028: runners for the eight release-edge gates that
// coord/engine/test-policy.json promotion_edges names for main -> concord-public-release and
// main -> concord-enterprise-release. The gate-manifest producer (promote.js produceGateManifest)
// runs each gate as `node coord/engine/scripts/release-gates.js <gate> --report <file>`
// inside its detached temporary worktree of the gate's commit, with that gate's lane Node
// first on PATH. Each runner wires to the EXISTING release script for its gate and reports
// pass only when that script passes; anything else is fail, with the reason recorded.
//
// Nothing here publishes, pushes, tags or creates a remote. Builds write only under the cache
// root (default: os.tmpdir()/coord-release-gates/<commit>). Steps that need the network or
// credentials are refused with a "refused:" detail, never reported as passing.
//
// The producer checks out the gate's commit in a clean worktree. The local installation
// and Enterprise qualification gates build from that explicit immutable candidate.
//
// CLI: release-gates.js <gate> [--report <file>]. Exit 0 only on pass.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { readAttestation, readQualificationAttestation, treeDigest, communityPayloadDigest } = require("../../cut-attestation.js");

const REPORT_SCHEMA = "release-gate-run/1";
const CUT_RECEIPT_SCHEMA = "release-cut-cache/1";
const DUAL_COMMUNITY_CUT_SCHEMA = "dual-community-cut-reuse/1";
const DUAL_COMMUNITY_CUT_FILE = "dual-community-cut-reuse.json";
const PUBLISHED_ASSET_INSTALL = "published-asset install";
const BUILD_TIMEOUT_MS = 50 * 60 * 1000;
const SCAN_TIMEOUT_MS = 10 * 60 * 1000;
const POSTJECT_VERSION_RE = /postject@[0-9][^\s"']*/;
const NETWORK_RE = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|network|registry\.npmjs\.org|getaddrinfo/i;
const ENTERPRISE_DIRS = ["coord/engine/scripts/enterprise", "coord/scripts/enterprise"];
const COMMUNITY_PROMOTION_EDGE = "main->concord-public-release";
const COMMUNITY_GATES = new Set(["community-cut-build", "donor-hygiene-scan", "release-secret-scan", "dual-release-verify", "install-canaries-npm-sea"]);
const DUAL_QUALIFICATION_SCHEMA = "concord-dual-qualification/1";
const DEFAULT_DONOR_ROOT = path.resolve(__dirname, "../../..");

const SCRIPTS = Object.freeze({
  build: "release/build-public-release.sh",
  scanDonor: "release/scan-donor-refs.sh",
  scanSecrets: "release/scan-secrets.sh",
  dualVerify: "release/verify-dual-release.sh",
  stageNpm: "release/stage-npm-package.js",
  buildSea: "release/build-linux-binary.sh",
});

// Real process execution. Tests inject their own exec so no real build runs in a fixture.
// The gate leads its own process group (detached), and that group is killed when the gate returns or times
// out: a timeout SIGKILLs only the direct child, so without this a build's grandchildren (node --test
// workers, scans) would outlive the gate and keep writing into the cache. Output goes to a file, not a pipe,
// because a grandchild holding a pipe open would block spawnSync past the timeout.
function defaultExec(command, args, options) {
  const spill = fs.mkdtempSync(path.join(os.tmpdir(), "coord-gate-exec-"));
  const outPath = path.join(spill, "output");
  const fd = fs.openSync(outPath, "w");
  let run;
  try {
    run = spawnSync(command, args, {
      cwd: options.cwd,
      env: options.env || process.env,
      timeout: options.timeout,
      killSignal: "SIGKILL",
      detached: true,
      stdio: ["ignore", fd, fd],
    });
  } finally {
    fs.closeSync(fd);
  }
  if (run.pid) {
    try {
      process.kill(-run.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  const captured = fs.readFileSync(outPath, "utf8");
  fs.rmSync(spill, { recursive: true, force: true });
  const output = `${captured}${run.error ? `\n${run.error.message}` : ""}`;
  if (options.log) fs.writeFileSync(options.log, output);
  return { status: run.status === null ? 1 : run.status, output };
}

function git(root, args) {
  const run = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(run.stderr || "").trim()}`);
  return run.stdout.trim();
}

function gitBytes(root, args) {
  const run = spawnSync("git", ["--no-replace-objects", ...args], { cwd: root });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(run.stderr || Buffer.alloc(0)).toString("utf8").trim()}`);
  return run.stdout;
}

function readQualificationReceipt(file, expectedSha, donor = DEFAULT_DONOR_ROOT) {
  const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
  const gitText = (...args) => {
    const run = spawnSync("git", ["--no-replace-objects", ...args], { cwd: donor, encoding: "utf8" });
    if (run.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(run.stderr || "").trim()}`);
    return run.stdout.trim();
  };
  if (!file || !/^[a-f0-9]{64}$/.test(expectedSha || "")) throw new Error("provide the qualification receipt and its governed manifest SHA-256");
  const bytes = fs.readFileSync(file);
  if (sha256(bytes) !== expectedSha) throw new Error("Community qualification receipt SHA-256 differs from the governed manifest");
  const receipt = JSON.parse(bytes);
  if (receipt?.schema !== DUAL_QUALIFICATION_SCHEMA || receipt.purpose !== "qualification" || receipt.publishable !== false ||
      !/^[a-f0-9]{40}$/.test(receipt.commit || "") || !/^[a-f0-9]{40}$/.test(receipt.tree || "") ||
      !/^[a-f0-9]{64}$/.test(receipt.cuts?.community?.payload_sha256 || "")) throw new Error("invalid Community qualification receipt");
  if (gitText("rev-parse", "--verify", `${receipt.commit}^{commit}`) !== receipt.commit ||
      gitText("rev-parse", "--verify", `${receipt.commit}^{tree}`) !== receipt.tree ||
      sha256(gitBytes(donor, ["show", `${receipt.commit}:coord/engine/test-policy.json`])) !== receipt.policy_sha256 ||
      sha256(gitBytes(donor, ["show", `${receipt.commit}:release/build-public-release.sh`])) !== receipt.builder_sha256) {
    throw new Error("Community qualification receipt does not match the committed source, policy and builder");
  }
  const refs = [`refs/remotes/origin/concord-public-release`, `refs/heads/concord-public-release`];
  const gitStatus = (...args) => spawnSync("git", ["--no-replace-objects", ...args], { cwd: donor }).status;
  const donorRef = refs.find((ref) => gitStatus("show-ref", "--verify", "--quiet", ref) === 0);
  if (!donorRef || gitStatus("merge-base", "--is-ancestor", receipt.commit, donorRef) !== 0) {
    throw new Error("qualified Community commit is not reachable from the Community donor ref");
  }
  const tag = `refs/tags/cut/community/${receipt.commit.slice(0, 12)}`;
  const tagInfo = gitText("for-each-ref", `--format=%(refname)%00%(objecttype)%00%(*objectname)%00%(contents:trailers)`, tag).split("\0");
  const [ref, objectType, target, trailers = ""] = tagInfo;
  const evidence = trailers.split("\n");
  if (ref !== tag || objectType !== "tag" || target !== receipt.commit ||
      evidence.filter((line) => line.startsWith("Qualification-SHA256:")).length !== 1 ||
      !evidence.includes(`Qualification-SHA256: ${expectedSha}`) ||
      !evidence.some((line) => /^Gate-Manifest-SHA256: [0-9a-f]{64}$/.test(line)) ||
      !evidence.some((line) => /^Promotion-Approval-Subject-SHA256: [0-9a-f]{64}$/.test(line))) {
    throw new Error("Community qualification receipt does not match the approved donor provenance tag");
  }
  return receipt;
}

function step(steps, name, ok, detail) {
  steps.push({ name, status: ok ? "pass" : "fail", detail: detail || null });
  return ok;
}

function refused(steps, name, detail) {
  // guard:governed-push-safety
  steps.push({ name, status: "refused", detail: `refused: ${detail}` });
  return false;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function cutArtifactDigest(root) {
  const absoluteRoot = fs.realpathSync(root);
  const inside = (candidate) => candidate === absoluteRoot || candidate.startsWith(`${absoluteRoot}${path.sep}`);
  const entries = [];
  const content = treeDigest(absoluteRoot, {
    onEntry(rel, full, entry) {
      const mode = (fs.lstatSync(full).mode & 0o7777).toString(8);
      if (entry.isSymbolicLink()) {
        const target = fs.readlinkSync(full);
        if (path.isAbsolute(target)) throw new Error(`absolute symlink ${rel} -> ${target}`);
        if (!inside(path.resolve(path.dirname(full), target))) throw new Error(`escaping symlink ${rel} -> ${target}`);
        let resolved;
        try {
          resolved = fs.realpathSync(full);
        } catch (error) {
          throw new Error(`unresolved symlink ${rel} -> ${target}: ${error.message}`);
        }
        if (!inside(resolved)) throw new Error(`escaping symlink ${rel} -> ${target}`);
        entries.push(`${rel}\0symlink:${mode}:${target}\n`);
      } else if (entry.isDirectory()) entries.push(`${rel}\0directory:${mode}\n`);
      else if (entry.isFile()) entries.push(`${rel}\0file:${mode}\n`);
      else throw new Error(`unsupported filesystem entry in cut: ${rel}`);
    },
  });
  return crypto.createHash("sha256").update(`${content}\0${entries.sort().join("")}`).digest("hex");
}

function inspectCut(ctx, kind, dir, qualification) {
  let rootStat;
  try {
    rootStat = fs.lstatSync(dir);
  } catch {
    throw new Error(`${kind} cut directory is missing`);
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error(`${kind} cut path is not a real directory`);
  const gitDir = path.join(dir, ".git");
  if (!fs.lstatSync(gitDir).isDirectory()) throw new Error(`${kind} cut has no real .git directory`);
  const artifactDigest = cutArtifactDigest(dir);
  const attestationPath = `${dir}.attestation.json`;
  if (!fs.lstatSync(attestationPath).isFile()) throw new Error(`${kind} cut attestation is not a regular file`);
  const attestation = qualification
    ? readQualificationAttestation(dir, { commit: ctx.commit, tree: ctx.tree, edition: kind,
      policySha256: fileSha256(path.join(ctx.root, "coord/engine/test-policy.json")),
      builderSha256: fileSha256(path.join(ctx.root, SCRIPTS.build)) })
    : readAttestation(dir);
  const expected = kind === "enterprise"
    ? { artifact: "softsensor-concord-enterprise", cut: "Enterprise", edition: "enterprise" }
    : { artifact: "softsensor-concord", cut: "Community", edition: "community" };
  if (attestation.artifact !== expected.artifact || attestation.cut !== expected.cut || attestation.donor_edition !== expected.edition) {
    throw new Error(`${kind} cut attestation has the wrong artifact or edition`);
  }
  if (attestation.donor_commit !== ctx.commit || attestation.donor_tree_state !== "clean" || attestation.hygiene_gate !== "pass") {
    throw new Error(`${kind} cut attestation does not bind a clean, hygiene-passing build of donor ${ctx.commit}`);
  }
  // A promotion candidate is built from the exact detached commit before it is
  // necessarily reachable from the edition donor branch. The builder records
  // donor_mode=none/publishable=false for that local qualification. This gate
  // binds identity and hygiene; it does not claim branch publishability.
  if (!qualification && !["none", "donor-branch"].includes(attestation.donor_mode)) {
    throw new Error(`${kind} cut was built in unsupported donor mode ${JSON.stringify(attestation.donor_mode)}`);
  }
  if (attestation.donor_mode === "none" && (attestation.publishable !== false || !(attestation.unpublishable_reasons || []).some((reason) => reason.startsWith("no donor branch named")))) {
    throw new Error(`${kind} candidate cut has inconsistent unpublished-candidate attestation`);
  }
  if (attestation.donor_mode === "donor-branch") {
    const branch = kind === "enterprise" ? "concord-enterprise-release" : "concord-public-release";
    if (attestation.publishable !== true || attestation.donor_branch !== branch) {
      throw new Error(`${kind} donor-branch cut is not attested as publishable from ${branch}`);
    }
  }
  const cutCommit = git(dir, ["rev-parse", "HEAD"]);
  const cutTree = git(dir, ["rev-parse", "HEAD^{tree}"]);
  if (attestation.cut_commit !== cutCommit || attestation.cut_tree_digest !== cutTree) {
    throw new Error(`${kind} cut Git tree does not match its attestation`);
  }
  if (path.resolve(attestation.cut_dir || "") !== path.resolve(dir)) {
    throw new Error(`${kind} cut attestation names a different artifact directory`);
  }
  const coordDir = path.join(dir, "coord");
  if (!fs.lstatSync(coordDir).isDirectory()) throw new Error(`${kind} cut has no real coord/ directory`);
  const provenancePath = path.join(coordDir, "RELEASE_PROVENANCE.json");
  if (!fs.lstatSync(provenancePath).isFile()) throw new Error(`${kind} cut provenance is not a regular file`);
  const provenance = readJson(provenancePath);
  if (!provenance || provenance.artifact !== expected.artifact || provenance.cut !== expected.cut || provenance.donor_commit !== ctx.commit) {
    throw new Error(`${kind} cut provenance does not bind the expected artifact, edition, and donor commit`);
  }
  const dirty = git(dir, ["status", "--porcelain", "--untracked-files=all"]);
  if (dirty) throw new Error(`${kind} cut working tree is dirty: ${dirty.split("\n").slice(0, 5).join(", ")}`);
  return { artifactDigest, cutCommit, cutTree, attestation };
}

function receiptMatches(receipt, ctx, kind) {
  return receipt && receipt.schema === CUT_RECEIPT_SCHEMA && receipt.kind === kind &&
    receipt.commit === ctx.commit && receipt.tree === ctx.tree && typeof receipt.ok === "boolean";
}

function writeReceipt(file, receipt) {
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx" });
  fs.renameSync(temp, file);
}

// Context for one run: the donor commit (worktree HEAD), the cache root, and the injected exec.
function makeContext(opts = {}) {
  const root = opts.root || process.cwd();
  const commit = git(root, ["rev-parse", "HEAD"]);
  const cacheRoot = opts.cacheRoot || process.env.COORD_RELEASE_GATE_CACHE || path.join(os.tmpdir(), "coord-release-gates");
  const cacheDir = path.join(cacheRoot, commit);
  fs.mkdirSync(cacheDir, { recursive: true });
  return {
    root,
    commit,
    tree: git(root, ["rev-parse", "HEAD^{tree}"]),
    dirty: git(root, ["status", "--porcelain"]),
    cacheDir,
    promotionContext: opts.promotionContext || null,
    exec: opts.exec || defaultExec,
    // Release scripts resolve under scriptRoot. Production: the worktree itself. Tests may point at the
    // real donor so the real scan scripts run against fixture artifacts.
    script: (rel) => path.join(opts.scriptRoot || root, rel),
  };
}

// One cut per commit and edition. The builder is the only writer; later gates reuse the cut and its
// recorded outcome, so a failed build is reported by every gate that needs the cut, not rebuilt.
function fileSha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function ensureCut(ctx, kind, steps, { qualification = false } = {}) {
  const cacheName = qualification ? `${kind}-qualification` : kind;
  const dir = path.join(ctx.cacheDir, cacheName);
  const marker = path.join(ctx.cacheDir, `${cacheName}.status.json`);
  let markerExists = false;
  let recorded = null;
  try {
    const markerStat = fs.lstatSync(marker);
    markerExists = true;
    if (markerStat.isFile() && !markerStat.isSymbolicLink()) recorded = readJson(marker);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (receiptMatches(recorded, ctx, kind) && recorded.ok === false) {
    step(steps, `${kind} cut (reused failure)`, false, recorded.reason || "cached cut build failed");
    return { ok: false, dir, reason: recorded.reason || "cached cut build failed" };
  }
  if (receiptMatches(recorded, ctx, kind) && recorded.ok === true) {
    try {
      const current = inspectCut(ctx, kind, dir, qualification);
      if (recorded.artifact_digest === current.artifactDigest && recorded.cut_commit === current.cutCommit && recorded.cut_tree_digest === current.cutTree) {
        step(steps, `${kind} cut (reused)`, true, "receipt and artifact content match this donor commit, tree, and edition");
        return { ok: true, dir, reason: null, attestation: current.attestation };
      }
    } catch {
      // A missing, malformed, dirty, or changed cached cut is not reusable.
      // The builder starts by removing its output directory, so rebuild below.
    }
  }
  if (markerExists) fs.rmSync(marker, { recursive: true, force: true });
  const args = [ctx.script(SCRIPTS.build), dir];
  if (kind === "enterprise") args.push("--enterprise");
  if (qualification) args.push(`--qualify-commit=${ctx.commit}`);
  const build = (argv) => ctx.exec("bash", argv, { cwd: ctx.root, timeout: BUILD_TIMEOUT_MS, log: path.join(ctx.cacheDir, `${cacheName}-build.log`) });
  const run = kind === "community"
    ? withCommunityContextFile(ctx, (file) => build([...args, `--promotion-context=${file}`]))
    : build(args);
  let reason = null;
  if (run.status !== 0) reason = `${SCRIPTS.build} exited ${run.status} for the ${kind} cut`;
  if (!reason && kind === "community") {
    const leaked = ENTERPRISE_DIRS.filter((rel) => fs.existsSync(path.join(dir, rel)));
    // guard:governed-push-safety
    if (leaked.length) reason = `Enterprise paths in Community output: ${leaked.join(", ")}`;
  }
  if (!reason && kind === "enterprise") {
    const missing = ENTERPRISE_DIRS.filter((rel) => !fs.existsSync(path.join(dir, rel)));
    // guard:governed-push-safety
    if (missing.length) reason = `Enterprise cut is missing ${missing.join(", ")}`;
  }
  let artifact = null;
  if (!reason) {
    try {
      artifact = inspectCut(ctx, kind, dir, qualification);
    } catch (error) {
      reason = `built ${kind} cut failed integrity validation: ${error.message}`;
    }
  }
  const ok = !reason;
  writeReceipt(marker, {
    schema: CUT_RECEIPT_SCHEMA,
    ok,
    reason,
    kind,
    commit: ctx.commit,
    tree: ctx.tree,
    ...(artifact ? { artifact_digest: artifact.artifactDigest, cut_commit: artifact.cutCommit, cut_tree_digest: artifact.cutTree } : {}),
    built_at: new Date().toISOString(),
  });
  step(steps, `${kind} cut built`, ok, reason);
  return { ok, dir, reason, attestation: artifact?.attestation };
}

function scanStep(ctx, steps, name, rel, target, passText) {
  const run = ctx.exec("bash", [ctx.script(rel), target], { cwd: ctx.root, timeout: SCAN_TIMEOUT_MS, log: path.join(ctx.cacheDir, `${name}.log`) });
  // scan exit 0 is clean; 1 is a leak; 2 or 3 means the scan did not complete (never a pass).
  return step(steps, name, run.status === 0, run.status === 0 ? passText : `${rel} exited ${run.status}`);
}

// --- runners --------------------------------------------------------------------------------

function donorHygieneScan(ctx, steps) {
  const cut = ensureCut(ctx, "community", steps);
  if (!cut.ok) return step(steps, "donor-hygiene-scan", false, "community cut not built");
  return scanStep(ctx, steps, "donor-hygiene-scan", SCRIPTS.scanDonor, cut.dir, "donor-ref scan clean");
}

function releaseSecretScan(ctx, steps) {
  const cut = ensureCut(ctx, "community", steps);
  if (!cut.ok) return step(steps, "release-secret-scan", false, "community cut not built");
  return scanStep(ctx, steps, "release-secret-scan", SCRIPTS.scanSecrets, cut.dir, "secret scan clean");
}

function withCommunityContextFile(ctx, callback) {
  const file = path.join(ctx.cacheDir, `community-promotion-context-${crypto.randomUUID()}.json`);
  fs.writeFileSync(file, JSON.stringify(ctx.promotionContext), { flag: "wx", mode: 0o600 });
  try { return callback(file); }
  finally { fs.rmSync(file, { force: true }); }
}

function validateDualQualificationEvidence(ctx, outRoot) {
  const receiptPath = path.join(outRoot, "dual-qualification.json");
  const manifestPath = path.join(outRoot, "run-manifest.json");
  const attestationPaths = Object.fromEntries(["community", "enterprise"].map((edition) =>
    [edition, `${path.join(outRoot, edition)}.attestation.json`]));
  try {
    for (const file of [receiptPath, manifestPath, ...Object.values(attestationPaths)]) {
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!st?.isFile() || st.isSymbolicLink()) return { valid: false, detail: "missing or mismatched dual qualification evidence" };
    }
    const receipt = readJson(receiptPath);
    const manifest = readJson(manifestPath);
    const source = manifest?.inputs?.source;
    const lanes = manifest?.lanes?.map(({ name }) => name).join(",");
    const runManifest = require("./run-manifest.js");
    const digest = (file) => runManifest.artifactDigests([file])[0].sha256?.slice("sha256:".length);
    const editionBound = (edition) => {
      const cut = receipt?.cuts?.[edition];
      return /^[a-f0-9]{40}$/.test(cut?.cut_commit) && /^[a-f0-9]{40}$/.test(cut.cut_tree_digest) &&
        /^[a-f0-9]{64}$/.test(cut.cut_content_digest) && /^[a-f0-9]{64}$/.test(cut.attestation_sha256) &&
        cut.attestation_sha256 === digest(attestationPaths[edition]);
    };
    const bound = receipt?.schema === "concord-dual-qualification/1" && receipt.purpose === "qualification" &&
      receipt.publishable === false && receipt.commit === ctx.commit && receipt.tree === ctx.tree &&
      /^[a-f0-9]{64}$/.test(receipt.cuts?.community?.payload_sha256) && receipt.cuts &&
      Object.keys(receipt.cuts).sort().join(",") === "community,enterprise" &&
      ["community", "enterprise"].every(editionBound) &&
      /^[a-f0-9]{64}$/.test(receipt.policy_sha256) && receipt.policy_sha256 === digest(path.join(ctx.root, "coord/engine/test-policy.json")) &&
      /^[a-f0-9]{64}$/.test(receipt.builder_sha256) && receipt.builder_sha256 === digest(path.join(ctx.root, SCRIPTS.build)) &&
      manifest?.tool === "release/verify-dual-release.sh qualification" && manifest.result === "pass" &&
      source?.commit === ctx.commit && source.tree === ctx.tree && source.dirty === false &&
      lanes === "community,enterprise,candidate-binding";
    if (!bound || runManifest.validateManifest(manifest).length) {
      return { valid: false, detail: "missing or mismatched dual qualification evidence" };
    }
    const [artifact] = runManifest.artifactDigests([receiptPath]);
    const receiptBound = manifest.artifacts.some(({ path: file, sha256, bytes }) =>
      file === receiptPath && sha256 === artifact.sha256 && bytes === artifact.bytes);
    if (!receiptBound) return { valid: false, detail: "dual qualification receipt bytes are not bound by its manifest" };
    return { valid: true, receiptPath, receipt, artifact, receiptSha256: artifact.sha256.slice("sha256:".length),
      manifestSha256: fileSha256(manifestPath), communityAttestationSha256: receipt.cuts.community.attestation_sha256 };
  } catch {
    return { valid: false, detail: "missing or mismatched dual qualification evidence" };
  }
}

function dualReleaseVerify(ctx, steps) {
  const reuseFile = path.join(ctx.cacheDir, DUAL_COMMUNITY_CUT_FILE);
  fs.rmSync(reuseFile, { force: true });
  if (!ctx.promotionContext) return step(steps, "dual-release-verify", false, "missing Community promotion context");
  const outRoot = fs.realpathSync(fs.mkdtempSync(path.join(ctx.cacheDir, "dual-")));
  const run = withCommunityContextFile(ctx, (contextFile) =>
    ctx.exec("bash", [ctx.script(SCRIPTS.dualVerify), outRoot, `--qualify-commit=${ctx.commit}`, "--promotion-context", contextFile], {
      cwd: ctx.root, timeout: BUILD_TIMEOUT_MS, log: `${outRoot}.log`,
    }));
  if (run.status !== 0 || !run.output.includes("DUAL-RELEASE QUALIFICATION PASS")) {
    return step(steps, "dual-release-verify", false, `${SCRIPTS.dualVerify} exited ${run.status} without passing candidate qualification`);
  }
  const evidence = validateDualQualificationEvidence(ctx, outRoot);
  if (!evidence.valid) return step(steps, "dual-release-verify", false, evidence.detail);
  const { artifact } = evidence;
  ctx.qualificationReceipt = { path: evidence.receiptPath, sha256: artifact.sha256.slice("sha256:".length) };
  try {
    const community = inspectCut(ctx, "community", path.join(outRoot, "community"), true);
    writeReceipt(reuseFile, {
      schema: DUAL_COMMUNITY_CUT_SCHEMA,
      commit: ctx.commit,
      tree: ctx.tree,
      promotion_context_sha256: crypto.createHash("sha256").update(JSON.stringify(ctx.promotionContext)).digest("hex"),
      out_root: outRoot,
      receipt_sha256: evidence.receiptSha256,
      manifest_sha256: evidence.manifestSha256,
      attestation_sha256: evidence.communityAttestationSha256,
      artifact_digest: community.artifactDigest,
      cut_commit: community.cutCommit,
      cut_tree_digest: community.cutTree,
    });
  } catch {
    // The following canary gate will fail closed unless every binding verifies.
    fs.rmSync(reuseFile, { force: true });
  }
  return step(steps, "dual-release-verify", true, `both nonpublishable cuts qualified (${artifact.sha256})`);
}

function reuseDualCommunityCut(ctx, steps) {
  const reuseFile = path.join(ctx.cacheDir, DUAL_COMMUNITY_CUT_FILE);
  const st = fs.lstatSync(reuseFile, { throwIfNoEntry: false });
  if (!st?.isFile() || st.isSymbolicLink()) return null;
  const ref = readJson(reuseFile);
  if (ref?.schema !== DUAL_COMMUNITY_CUT_SCHEMA || ref.commit !== ctx.commit || ref.tree !== ctx.tree) return null;
  const promotionContextSha256 = crypto.createHash("sha256").update(JSON.stringify(ctx.promotionContext || null)).digest("hex");
  if (ref.promotion_context_sha256 !== promotionContextSha256) return null;
  const cacheRoot = fs.realpathSync(ctx.cacheDir);
  const outRoot = path.resolve(ref.out_root || "");
  if (!outRoot.startsWith(`${cacheRoot}${path.sep}`)) return null;
  try { if (fs.realpathSync(outRoot) !== outRoot) return null; } catch { return null; }
  const outStat = fs.lstatSync(outRoot, { throwIfNoEntry: false });
  if (!outStat?.isDirectory() || outStat.isSymbolicLink()) return null;
  const evidence = validateDualQualificationEvidence(ctx, outRoot);
  if (!evidence.valid || evidence.receiptSha256 !== ref.receipt_sha256 || evidence.manifestSha256 !== ref.manifest_sha256 ||
      evidence.communityAttestationSha256 !== ref.attestation_sha256) return null;
  const { receipt } = evidence;
  const cutDir = path.join(outRoot, "community");
  try {
    const cut = inspectCut(ctx, "community", cutDir, true);
    if (cut.artifactDigest !== ref.artifact_digest || cut.cutCommit !== ref.cut_commit || cut.cutTree !== ref.cut_tree_digest ||
        cut.attestation.cut_content_digest !== receipt.cuts.community.cut_content_digest ||
        cut.attestation.cut_commit !== receipt.cuts.community.cut_commit ||
        cut.attestation.cut_tree_digest !== receipt.cuts.community.cut_tree_digest) return null;
    const enterprise = inspectCut(ctx, "enterprise", path.join(outRoot, "enterprise"), true);
    if (enterprise.attestation.cut_content_digest !== receipt.cuts.enterprise.cut_content_digest ||
        enterprise.attestation.cut_commit !== receipt.cuts.enterprise.cut_commit ||
        enterprise.attestation.cut_tree_digest !== receipt.cuts.enterprise.cut_tree_digest) return null;
    if (communityPayloadDigest(cutDir, cut.attestation) !== receipt.cuts.community.payload_sha256) return null;
    step(steps, "community cut (reused from dual qualification)", true, "dual receipt, manifest, attestation, and cut content bind this candidate");
    return { ok: true, dir: cutDir, reason: null, attestation: cut.attestation };
  } catch {
    return null;
  }
}

function verifyLocalScaffold(ctx, steps, channel, command, args, npmEnv) {
  const name = `${channel} scaffold (offline canary)`;
  const work = fs.mkdtempSync(path.join(ctx.cacheDir, `${channel.toLowerCase()}-scaffold-`));
  const target = path.join(work, "workspace");
  const env = { ...npmEnv, npm_config_offline: "true" };
  delete env.CONCORD_DONOR;
  delete env.CONCORD_BUNDLE_DIR;
  const run = (phase, flags) => ctx.exec(command, [...args, target, ...flags], {
    cwd: work,
    env,
    timeout: SCAN_TIMEOUT_MS,
    log: path.join(ctx.cacheDir, `${path.basename(work)}-${phase}.log`),
  });
  try {
    const dryRun = run("plan", ["--dry-run"]);
    if (dryRun.status !== 0 || fs.lstatSync(target, { throwIfNoEntry: false })) {
      return step(steps, name, false, "installer dry-run failed or wrote to the target");
    }
    let digest;
    try {
      const planText = dryRun.output.slice(dryRun.output.indexOf("{"), dryRun.output.lastIndexOf("}") + 1);
      digest = JSON.parse(planText)?.digest;
    } catch {
      return step(steps, name, false, "installer did not emit a valid dry-run plan");
    }
    if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) {
      return step(steps, name, false, "installer did not emit a valid plan digest");
    }
    const applied = run("apply", ["--apply-plan", digest]);
    const receipt = readJson(path.join(target, "coord", ".concord-install-receipt.json"));
    const ok = applied.status === 0 && receipt?.plan_digest === digest
      && fs.existsSync(path.join(target, "coord", "scripts", "governance.js"));
    return step(steps, name, ok, ok ? digest : "install did not produce the reviewed scaffold and receipt");
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function installCanariesNpmSea(ctx, steps) {
  const recordPublishedAssetRefusal = () => refused(steps, PUBLISHED_ASSET_INSTALL, "requires published release assets; local-only verification does not publish");
  const cut = reuseDualCommunityCut(ctx, steps);
  if (!cut || !cut.ok) {
    step(steps, "install-canaries-npm-sea", false, "same-invocation passing dual qualification evidence is missing or invalid");
    recordPublishedAssetRefusal();
    return false;
  }
  // npm canary: stage create-concord from the cut, validate, pack, then install the tarball offline into a
  // fresh prefix. The package has no runtime dependencies, so the install needs no registry access.
  const stage = path.join(ctx.cacheDir, "npm-stage");
  const pack = path.join(ctx.cacheDir, "npm-pack");
  const prefix = path.join(ctx.cacheDir, "npm-prefix");
  for (const dir of [stage, pack, prefix]) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(pack, { recursive: true });
  const npmEnv = { ...process.env, npm_config_cache: path.join(ctx.cacheDir, "npm-cache"), npm_config_update_notifier: "false" };
  const node = (args) => ctx.exec(process.execPath, args, { cwd: ctx.root, timeout: SCAN_TIMEOUT_MS, env: npmEnv });
  let ok = step(steps, "npm stage", node([ctx.script(SCRIPTS.stageNpm), "stage-qualification", cut.dir, stage]).status === 0);
  ok = ok && step(steps, "npm validate", node([ctx.script(SCRIPTS.stageNpm), "validate-qualification", cut.dir, stage]).status === 0);
  let tarball = null;
  if (ok) {
    const packed = ctx.exec("npm", ["pack", "--pack-destination", pack, "--ignore-scripts", "--silent"], { cwd: stage, timeout: SCAN_TIMEOUT_MS, env: npmEnv });
    const archives = fs.existsSync(pack) ? fs.readdirSync(pack, { withFileTypes: true }).filter((entry) => entry.name.endsWith(".tgz")) : [];
    if (archives.length === 1 && archives[0].isFile()) tarball = archives[0].name;
    ok = step(steps, "npm pack", packed.status === 0 && Boolean(tarball));
  }
  if (ok) {
    const archive = path.join(pack, tarball);
    const digest = fileSha256(archive);
    const installed = ctx.exec("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", prefix, archive], { cwd: ctx.root, timeout: SCAN_TIMEOUT_MS, env: npmEnv });
    const executable = path.join(prefix, "node_modules", ".bin", "create-concord");
    const packageDir = path.join(prefix, "node_modules", "create-concord");
    const matched = installed.status === 0 && fileSha256(archive) === digest && fs.existsSync(executable) &&
      step(steps, "npm installed payload", node([ctx.script(SCRIPTS.stageNpm), "validate-qualification", cut.dir, packageDir]).status === 0);
    ok = step(steps, "npm install (offline canary)", matched, matched ? digest : null);
    if (ok) ok = verifyLocalScaffold(ctx, steps, "npm", executable, [], npmEnv);
  }
  // SEA canary: the binary builder fetches the pinned postject from the npm registry at build time.
  const seaOut = fs.mkdtempSync(path.join(ctx.cacheDir, "sea-"));
  const sea = ctx.exec("bash", [ctx.script(SCRIPTS.buildSea), seaOut, "--qualification-cut", cut.dir], { cwd: ctx.root, timeout: BUILD_TIMEOUT_MS, log: path.join(ctx.cacheDir, "sea-build.log") });
  const binary = path.join(seaOut, `concord-qualification-linux-${os.machine()}`);
  const binaryStat = fs.lstatSync(binary, { throwIfNoEntry: false });
  if (sea.status !== 0 || !binaryStat?.isFile() || !(binaryStat.mode & 0o111)) {
    const pin = (sea.output.match(POSTJECT_VERSION_RE) || [])[0];
    // guard:governed-push-safety
    const detail = NETWORK_RE.test(sea.output) && pin
      ? `SEA step needs ${pin} from the npm registry at build time, and this run has no network access`
      : null;
    if (detail) refused(steps, "SEA binary build", detail);
    else step(steps, "SEA binary build", false, `${SCRIPTS.buildSea} exited ${sea.status} without a binary`);
    ok = false;
  } else {
    const sidecar = readJson(`${binary}.qualification.json`);
    const digest = fileSha256(binary);
    const bound = sidecar?.schema_version === 2 && sidecar.purpose === "qualification" &&
      sidecar.publishable === false && sidecar.binary === path.basename(binary) &&
      sidecar.donor_commit === ctx.commit && sidecar.cut_tree_digest === cut.attestation.cut_tree_digest &&
      sidecar.cut_content_digest === cut.attestation.cut_content_digest && sidecar.sha256 === digest;
    step(steps, "SEA binary build", bound, bound ? digest : "binary attestation does not bind the qualification cut");
    ok = bound && verifyLocalScaffold(ctx, steps, "SEA", binary, ["init"], npmEnv) && ok;
  }
  // The released-asset install check (release/verify-released-install.sh) needs the published
  // release assets, which only exist after an actual release. It is not run here.
  // Record that expected refusal explicitly; the manifest remains local-only and does not
  // claim that a published asset was installed or verified.
  recordPublishedAssetRefusal();
  return ok;
}

function enterpriseQualification(ctx, steps) {
  const cut = ensureCut(ctx, "enterprise", steps, { qualification: true });
  return step(steps, "enterprise-qualification", cut.ok,
    cut.ok ? `nonpublishable Enterprise cut passed its hygiene and shim checks (${cut.attestation.cut_content_digest})`
      : "enterprise cut not built");
}

const RUNNERS = Object.freeze({
  "community-cut-build": (ctx, steps) => ensureCut(ctx, "community", steps).ok,
  "donor-hygiene-scan": donorHygieneScan,
  "release-secret-scan": releaseSecretScan,
  "dual-release-verify": dualReleaseVerify,
  "install-canaries-npm-sea": installCanariesNpmSea,
  "enterprise-cut-build": (ctx, steps) => ensureCut(ctx, "enterprise", steps).ok,
  "enterprise-qualification": enterpriseQualification,
});

function verifyCommunityPromotionContext(root, gate, context) {
  if (!COMMUNITY_GATES.has(gate)) return null;
  if (!context || context.schema !== "community-promotion-context/1" || context.edge !== COMMUNITY_PROMOTION_EDGE) {
    return `Community release gates require a promotion context for ${COMMUNITY_PROMOTION_EDGE}`;
  }
  const remote = context.remote;
  if (typeof remote !== "string" || !/^[A-Za-z0-9._/-]+$/.test(remote) || remote.startsWith("-")) return "Community promotion context has an invalid remote";
  const git = (args) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    return result.status === 0 ? result.stdout.trim() : null;
  };
  const head = git(["rev-parse", "HEAD"]);
  const source = git(["rev-parse", "--verify", `refs/remotes/${remote}/main`]);
  const target = git(["rev-parse", "--verify", `refs/remotes/${remote}/concord-public-release`]);
  if (head !== context.commit || source !== context.source_tip || target !== context.target_before) return "Community promotion context does not match this commit and the current source/destination refs";
  const isAncestor = (ancestor, descendant) => spawnSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd: root }).status === 0;
  if (!isAncestor(head, source)) return "Community candidate is not on source main";
  if (target === head || !isAncestor(target, head)) return "Community destination cannot fast-forward to this candidate";
  return null;
}

// An explicit refused failure can invalidate a reported pass. The published-asset
// refusal is expected in a local canary and does not explain a failed gate.
function gateDiagnostic(steps, pass) {
  const failing = steps.filter((step) => step.status === "fail");
  // guard:governed-push-safety
  const refusedFailure = failing.find((step) => step.detail && step.detail.startsWith("refused:"));
  if (refusedFailure) return refusedFailure.detail;
  if (pass) return null;
  const reportedStep = failing.find((step) => step.detail) || steps.find((step) => step.status === "refused" && step.name !== PUBLISHED_ASSET_INSTALL);
  if (reportedStep) return reportedStep.detail;
  return failing.length ? `failed: ${failing.map((step) => step.name).join(", ")}` : "gate did not pass";
}

// Runs one gate. Returns { schema, gate, result: "pass"|"fail", commit, tree, steps, detail }.
// A runner that throws is a fail with the error recorded; a dirty worktree is a fail before any build.
function runGate(gate, opts = {}) {
  const runner = RUNNERS[gate];
  // guard:governed-push-safety
  if (!Object.hasOwn(RUNNERS, gate)) return { schema: REPORT_SCHEMA, gate, result: "fail", commit: null, tree: null, steps: [], detail: `no runner for gate ${gate}` };
  const ctx = makeContext(opts);
  const base = { schema: REPORT_SCHEMA, gate, commit: ctx.commit, tree: ctx.tree };
  // guard:governed-push-safety
  if (ctx.dirty) {
    return { ...base, result: "fail", steps: [], detail: "donor worktree is dirty; release gates run only on a clean commit" };
  }
  const contextError = verifyCommunityPromotionContext(ctx.root, gate, opts.promotionContext || null);
  if (contextError) return { ...base, result: "fail", steps: [], detail: contextError };
  const steps = [];
  let pass = false;
  let detail = null;
  try {
    pass = runner(ctx, steps) === true;
  } catch (error) {
    detail = `runner threw: ${error.message}`;
  }
  detail ||= gateDiagnostic(steps, pass);
  return { ...base, result: pass && !detail ? "pass" : "fail", steps, detail,
    ...(pass && !detail && ctx.qualificationReceipt ? { qualification_receipt: ctx.qualificationReceipt } : {}) };
}

function main(argv) {
  const gate = argv[0];
  const reportAt = argv.indexOf("--report");
  const report = reportAt >= 0 ? argv[reportAt + 1] : null;
  const contextAt = argv.indexOf("--promotion-context");
  const promotionContext = contextAt >= 0 && argv[contextAt + 1] ? readJson(argv[contextAt + 1]) : null;
  if (!gate || (reportAt >= 0 && !report)) {
    process.stderr.write("usage: release-gates.js <gate> [--report <file>]\n");
    return 2;
  }
  const outcome = runGate(gate, { root: process.cwd(), promotionContext });
  if (report) fs.writeFileSync(report, `${JSON.stringify(outcome, null, 2)}\n`);
  process.stdout.write(`release-gate ${gate}: ${outcome.result}${outcome.detail ? ` (${outcome.detail})` : ""}\n`);
  return outcome.result === "pass" ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { RUNNERS, REPORT_SCHEMA, SCRIPTS, COMMUNITY_PROMOTION_EDGE, COMMUNITY_GATES, runGate, ensureCut, cutArtifactDigest, defaultExec, gateDiagnostic, verifyCommunityPromotionContext, readQualificationReceipt };
