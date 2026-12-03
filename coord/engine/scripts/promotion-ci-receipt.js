"use strict";

// COORD-1090: signed evidence that a successful staging -> main promotion already
// ran the exact gates for the exact source and destination ref transition.
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const SCHEMA = "promotion-ci-receipt/1";
const EDGE = "staging->main";
const TAG_PREFIX = "refs/tags/governance-ci/staging-to-main/";
const LOCAL_RECEIPT_PREFIX = "refs/coord-ci-receipts/staging-to-main/";
const POLICY_PATH = "coord/engine/test-policy.json";

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function git(repo, args, { allowFailure = false, env = process.env } = {}) {
  const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", env });
  if (result.status !== 0 && !allowFailure) {
    throw new Error((result.stderr || result.stdout || `git ${args.join(" ")} failed`).trim());
  }
  return { status: result.status, stdout: (result.stdout || "").trim(), stderr: (result.stderr || "").trim() };
}

function gitDiagnostic(result) {
  return [result.stderr, result.stdout].filter(Boolean).join("\n");
}

function trustedSignersFile(file) {
  if (!file || typeof file !== "string") return null;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0) return null;
    return fs.realpathSync(file);
  } catch {
    return null;
  }
}

function signatureArgs(signersFile) {
  return ["-c", "gpg.format=ssh", "-c", `gpg.ssh.allowedSignersFile=${signersFile}`];
}

function createSignedReceiptTag(repo, receipt, signersFile) {
  const allowed = trustedSignersFile(signersFile);
  if (!allowed) return { tag_object: null, ref: null, reason: "trusted SSH allowed-signers file is unavailable" };
  const signingKey = git(repo, ["config", "--get", "user.signingkey"], { allowFailure: true }).stdout;
  if (!signingKey) return { tag_object: null, ref: null, reason: "SSH signing key is not configured" };
  const ref = `${TAG_PREFIX}${receipt.after}`;
  if (git(repo, ["show-ref", "--verify", "--quiet", ref], { allowFailure: true }).status === 0) {
    return { tag_object: null, ref: null, reason: "local receipt tag name is already occupied" };
  }

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "coord-promotion-ci-receipt-"));
  const message = path.join(temp, "receipt.json");
  fs.writeFileSync(message, `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  let tagCreated = false;
  let tagObject = null;
  try {
    const create = git(repo, ["-c", "gpg.format=ssh", "-c", `user.signingkey=${signingKey}`,
      "tag", "-s", "--cleanup=verbatim", "-F", message, ref.slice("refs/tags/".length), receipt.after], { allowFailure: true });
    if (create.status !== 0) return { tag_object: null, ref: null, reason: `SSH receipt signing unavailable: ${gitDiagnostic(create)}` };
    tagCreated = true;
    tagObject = git(repo, ["rev-parse", ref]).stdout;
    const verify = git(repo, [...signatureArgs(allowed), "verify-tag", ref], { allowFailure: true });
    if (verify.status !== 0) return { tag_object: null, ref: null, reason: `receipt signature is not trusted: ${gitDiagnostic(verify)}` };
    return { tag_object: tagObject, ref, reason: null };
  } finally {
    if (tagCreated) {
      tagObject ||= git(repo, ["rev-parse", ref], { allowFailure: true }).stdout;
      if (tagObject) git(repo, ["update-ref", "-d", ref, tagObject]);
    }
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function parseTagObject(raw) {
  const split = raw.indexOf("\n\n");
  if (split < 0) throw new Error("signed receipt tag has malformed headers");
  const headers = raw.slice(0, split).split("\n");
  const fields = {};
  for (const line of headers) {
    const at = line.indexOf(" ");
    if (at < 1) throw new Error("signed receipt tag has malformed headers");
    const key = line.slice(0, at);
    if (Object.hasOwn(fields, key)) throw new Error(`signed receipt tag has duplicate ${key} header`);
    fields[key] = line.slice(at + 1);
  }
  const body = raw.slice(split + 2);
  const signature = body.indexOf("\n-----BEGIN SSH SIGNATURE-----");
  if (signature < 0) throw new Error("promotion receipt tag is not SSH-signed");
  const payloadText = body.slice(0, signature).trim();
  let receipt;
  try { receipt = JSON.parse(payloadText); }
  catch (error) { throw new Error(`promotion receipt payload is invalid JSON: ${error.message}`); }
  return { fields, receipt };
}

function requiredHostedGates(policy) {
  const gates = policy?.promotion_edges?.[EDGE]?.gates;
  if (!Array.isArray(gates) || !gates.length) throw new Error("promotion candidate has no staging->main gate policy");
  const required = ["full-suite-node22", "coverage-ratchet"];
  const missing = required.filter((gate) => !gates.includes(gate));
  if (missing.length) throw new Error(`promotion candidate staging->main policy omits required hosted gates: ${missing.join(", ")}`);
  return gates;
}

function policyAt(repo, after) {
  const result = spawnSync("git", ["show", `${after}:${POLICY_PATH}`], { cwd: repo, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`promotion candidate is missing ${POLICY_PATH}`);
  const bytes = Buffer.from(result.stdout, "utf8");
  let policy;
  try { policy = JSON.parse(bytes.toString("utf8")); }
  catch (error) { throw new Error(`promotion candidate policy is invalid JSON: ${error.message}`); }
  return { bytes, policy };
}

function verifyPromotionReceipt(repo, { before, after, remote = "origin", allowedSignersFile } = {}) {
  const gitId = /^[a-f0-9]{40}$/;
  if (!gitId.test(before || "") || !gitId.test(after || "")) throw new Error("receipt verification requires full before and after commit IDs");
  if (!/^[A-Za-z0-9._/-]+$/.test(remote) || remote.startsWith("-")) throw new Error("receipt verification remote is invalid");
  const allowed = trustedSignersFile(allowedSignersFile || process.env.COORD_PROMOTION_CI_ALLOWED_SIGNERS_FILE);
  if (!allowed) throw new Error("trusted SSH allowed-signers file is unavailable; full CI qualification is required");
  const sourceFetch = git(repo, ["fetch", "--quiet", "--no-tags", remote,
    `refs/heads/staging:refs/remotes/${remote}/staging`], { allowFailure: true });
  if (sourceFetch.status !== 0) throw new Error(`staging source history is absent or unreadable on ${remote}: ${gitDiagnostic(sourceFetch)}`);
  const remoteRef = `${TAG_PREFIX}${after}`;
  const localRef = `${LOCAL_RECEIPT_PREFIX}${after}/${crypto.randomUUID()}`;
  const fetch = git(repo, ["fetch", "--quiet", "--no-tags", remote, `${remoteRef}:${localRef}`], { allowFailure: true });
  if (fetch.status !== 0) throw new Error(`promotion receipt ${remoteRef} is absent or unreadable: ${gitDiagnostic(fetch)}`);
  let localObject = null;
  try {
    localObject = git(repo, ["rev-parse", localRef]).stdout;
    if (git(repo, ["cat-file", "-t", localRef]).stdout !== "tag") throw new Error("promotion receipt ref is not an annotated tag object");
    const signature = git(repo, [...signatureArgs(allowed), "verify-tag", localRef], { allowFailure: true });
    if (signature.status !== 0) throw new Error(`promotion receipt signature is not trusted: ${gitDiagnostic(signature)}`);
    const raw = git(repo, ["cat-file", "-p", localRef]).stdout;
    const { fields, receipt } = parseTagObject(raw);
    const expectedTag = `${TAG_PREFIX}${after}`.slice("refs/tags/".length);
    if (fields.object !== after || fields.type !== "commit" || fields.tag !== expectedTag) {
      throw new Error("promotion receipt tag target or canonical name does not match the requested commit");
    }
    const tree = git(repo, ["rev-parse", `${after}^{tree}`]).stdout;
    const { bytes: policyBytes, policy } = policyAt(repo, after);
    const policySha = sha256(policyBytes);
    const expectedGates = requiredHostedGates(policy);
    const manifestBytes = Buffer.from(receipt?.gate_manifest_base64 || "", "base64");
    if (!manifestBytes.length || manifestBytes.toString("base64") !== receipt.gate_manifest_base64 || sha256(manifestBytes) !== receipt.gate_manifest_sha256) {
      throw new Error("promotion receipt does not bind the original gate-manifest bytes");
    }
    let manifest;
    try { manifest = JSON.parse(manifestBytes.toString("utf8")); }
    catch (error) { throw new Error(`bound gate manifest is invalid JSON: ${error.message}`); }
    const expectedGateMap = Object.fromEntries(expectedGates.map((name) => [name, "pass"]));
    const sameJson = (a, b) => JSON.stringify(Object.keys(a || {}).sort().map((key) => [key, a[key]])) === JSON.stringify(Object.keys(b).sort().map((key) => [key, b[key]]));
    const beforeAncestry = git(repo, ["merge-base", "--is-ancestor", before, after], { allowFailure: true });
    if (receipt?.schema !== SCHEMA || receipt.edge !== EDGE || receipt.from !== "staging" || receipt.to !== "main" ||
        receipt.before !== before || receipt.after !== after || receipt.tree !== tree || receipt.policy_sha256 !== policySha ||
        !gitId.test(receipt.source_tip || "") || beforeAncestry.status !== 0) {
      throw new Error("signed promotion receipt does not match the requested edge, refs, tree, policy or passing gates");
    }
    const ancestry = git(repo, ["merge-base", "--is-ancestor", after, receipt.source_tip], { allowFailure: true });
    if (ancestry.status !== 0) throw new Error("promoted commit is not contained in the recorded staging source tip");
    if (!manifest || manifest.schema !== "promotion-gate-manifest/1" || manifest.edge !== EDGE || manifest.commit !== after ||
        manifest.tree !== tree || manifest.policy_sha256 !== policySha || !sameJson(manifest.gates, expectedGateMap)) {
      throw new Error("bound promotion gate manifest does not exactly match the signed receipt and candidate");
    }
    return { verified: true, ref: remoteRef, before, after, tree, policy_sha256: policySha, gates: expectedGateMap };
  } finally {
    if (localObject) git(repo, ["update-ref", "-d", localRef, localObject], { allowFailure: true });
  }
}

function main(argv = process.argv.slice(2)) {
  if (argv[0] !== "verify" || argv.length !== 3) {
    process.stderr.write("usage: promotion-ci-receipt.js verify <before> <after>\n");
    return 2;
  }
  try {
    const result = verifyPromotionReceipt(process.cwd(), { before: argv[1], after: argv[2] });
    process.stdout.write(`promotion CI receipt verified: ${result.before}..${result.after} (${result.ref})\n`);
    return 0;
  } catch (error) {
    // guard:governed-push-safety
    process.stderr.write(`promotion CI receipt refused: ${error.message}\n`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = { SCHEMA, EDGE, TAG_PREFIX, LOCAL_RECEIPT_PREFIX, POLICY_PATH, sha256, git, trustedSignersFile, createSignedReceiptTag, parseTagObject, requiredHostedGates, verifyPromotionReceipt, main };
