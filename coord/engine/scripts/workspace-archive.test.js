"use strict";

// COORD-1078: the scan and copy mechanics behind analysis-outcome release. The decision about
// what a scan permits is tested in workspace-release.test.js; here the facts and the copy are real.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { gitFixture } = require("./test-git-fixture.js");
const { isPathCommittable, DEFAULT_ARCHIVE_POLICY, resolveArchivePolicy, scanWorkspaceArchive, archiveWorkspace } = require("./workspace-archive.js");

function makeWorktree(t, files) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "workspace-archive-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const worktree = path.join(root, "wt");
  fs.mkdirSync(worktree);
  gitFixture(worktree, ["init", "-q", "."]);
  fs.writeFileSync(path.join(worktree, ".gitignore"), "reports/\ncoverage/\nnode_modules/\n.env\nscratch.bin\n.DS_Store\nlinked\n");
  gitFixture(worktree, ["add", ".gitignore"]);
  gitFixture(worktree, ["commit", "-q", "-m", "init"]);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(worktree, name)), { recursive: true });
    fs.writeFileSync(path.join(worktree, name), content);
  }
  return { root, worktree };
}

test("COORD-1078: the scan sorts ignored files into archive, dependency, disposable, secret and unclassified", (t) => {
  const { worktree } = makeWorktree(t, {
    "reports/audit.md": "findings", "coverage/lcov.info": "TN:", "node_modules/dep/index.js": "dep",
    ".env": "TOKEN=1", "scratch.bin": "??", ".DS_Store": "x",
  });
  const scan = scanWorkspaceArchive({ worktreePath: worktree });
  assert.deepEqual(scan.errors, []);
  assert.deepEqual(scan.files.map((file) => file.path), ["coverage/lcov.info", "reports/audit.md"]);
  assert.deepEqual(scan.secrets, [".env"]);
  assert.deepEqual(scan.unclassified, ["scratch.bin"]);
  assert.equal(scan.disposable, 1);
  assert.deepEqual(scan.dependency_dirs_skipped, ["node_modules"]);
  assert.equal(scan.file_count, 2);
});

test("COORD-1078: symlinks are reported unsafe and never followed or archived", (t) => {
  const { root, worktree } = makeWorktree(t, { "reports/audit.md": "findings" });
  fs.mkdirSync(path.join(root, "outside"));
  fs.writeFileSync(path.join(root, "outside", "private.md"), "must not be archived");
  fs.symlinkSync(path.join(root, "outside"), path.join(worktree, "linked"), "dir");
  fs.symlinkSync(path.join(root, "outside", "private.md"), path.join(worktree, "reports", "leak.md"));
  // A dependency directory that is itself a link is a dependency link: skipped, not followed.
  fs.symlinkSync(path.join(root, "outside"), path.join(worktree, "node_modules"), "dir");
  const scan = scanWorkspaceArchive({ worktreePath: worktree });
  assert.deepEqual(scan.unsafe.map((entry) => [entry.path, entry.reason]).sort(), [["linked", "symlink"], ["reports/leak.md", "symlink"]]);
  assert.deepEqual(scan.files.map((file) => file.path), ["reports/audit.md"]);
  const archive = path.join(root, "evidence", "T-1");
  const result = archiveWorkspace({ worktreePath: worktree, scan, evidenceRoot: path.join(root, "evidence"), evidenceDir: archive, archiveName: "worktree-archive-x" });
  assert.equal(result.file_count, 1);
  assert.equal(fs.existsSync(path.join(archive, "worktree-archive-x", "reports", "leak.md")), false);
  assert.equal(JSON.stringify(fs.readdirSync(path.join(archive, "worktree-archive-x"), { recursive: true })).includes("private"), false);
});

test("COORD-1078: paths that escape the worktree are reported unsafe", (t) => {
  const { worktree } = makeWorktree(t, {});
  const escaping = ["../outside.md", "reports/../../outside.md", "/etc/passwd"];
  const gitTry = () => ({ status: 0, stdout: `${escaping.join("\0")}\0` });
  const scan = scanWorkspaceArchive({ worktreePath: worktree, gitTry });
  assert.deepEqual(scan.unsafe.map((entry) => entry.reason), ["path_escapes_worktree", "path_escapes_worktree", "path_escapes_worktree"]);
  assert.deepEqual(scan.files, []);
});

test("COORD-1078: a failed git listing is a scan error, never an empty archive", (t) => {
  const { worktree } = makeWorktree(t, {});
  const scan = scanWorkspaceArchive({ worktreePath: worktree, gitTry: () => ({ status: 128, stderr: "fatal: broken" }) });
  assert.match(scan.errors[0], /fatal: broken/);
});

test("COORD-1078: the archive is verified byte for byte and leaves nothing behind when it cannot be", (t) => {
  const { root, worktree } = makeWorktree(t, { "reports/audit.md": "findings", "coverage/lcov.info": "TN:" });
  const scan = scanWorkspaceArchive({ worktreePath: worktree });
  const evidenceRoot = path.join(root, "evidence");
  const evidenceDir = path.join(evidenceRoot, "T-1");
  const call = (overrides = {}) => archiveWorkspace({ worktreePath: worktree, scan, evidenceRoot, evidenceDir, archiveName: "worktree-archive-abc", ...overrides });

  // A file that changed after the scan is refused.
  fs.writeFileSync(path.join(worktree, "reports", "audit.md"), "changed after scan");
  assert.throws(() => call(), /changed size/);
  assert.deepEqual(fs.readdirSync(evidenceDir), [], "no partial archive is left");
  fs.writeFileSync(path.join(worktree, "reports", "audit.md"), "findings");

  // A new ignored file appearing during the copy is refused.
  assert.throws(() => call({ rescan: () => scanWorkspaceArchive({ worktreePath: worktree, gitTry: () => ({ status: 0, stdout: "" }) }) }), /changed during archiving/);
  assert.deepEqual(fs.readdirSync(evidenceDir), []);

  const result = call();
  assert.equal(result.file_count, 2);
  const finalDir = path.join(evidenceDir, "worktree-archive-abc");
  assert.equal(fs.readFileSync(path.join(finalDir, "reports/audit.md"), "utf8"), "findings");
  assert.match(fs.readFileSync(path.join(finalDir, "MANIFEST.sha256"), "utf8"), /^[0-9a-f]{64} {2}8 {2}reports\/audit\.md$/m);

  // Re-running accepts the completed archive; a tampered one is refused and never overwritten.
  assert.equal(call().manifest_sha256, result.manifest_sha256);
  fs.writeFileSync(path.join(finalDir, "reports/audit.md"), "tampered");
  assert.throws(() => call(), /mismatch|size/);
  assert.equal(fs.readFileSync(path.join(finalDir, "reports/audit.md"), "utf8"), "tampered");
});

test("COORD-1078: an evidence folder that resolves outside the evidence root is refused", (t) => {
  const { root, worktree } = makeWorktree(t, { "reports/audit.md": "findings" });
  const scan = scanWorkspaceArchive({ worktreePath: worktree });
  const evidenceRoot = path.join(root, "evidence");
  fs.mkdirSync(evidenceRoot);
  fs.mkdirSync(path.join(root, "elsewhere"));
  fs.symlinkSync(path.join(root, "elsewhere"), path.join(evidenceRoot, "T-1"), "dir");
  assert.throws(() => archiveWorkspace({ worktreePath: worktree, scan, evidenceRoot, evidenceDir: path.join(evidenceRoot, "T-1"), archiveName: "worktree-archive-abc" }), /outside the evidence root/);
  assert.deepEqual(fs.readdirSync(path.join(root, "elsewhere")), []);
});

test("COORD-1078: a project overrides the archive policy, but never the secret floor", () => {
  assert.equal(resolveArchivePolicy(undefined), DEFAULT_ARCHIVE_POLICY);
  const policy = resolveArchivePolicy({ archiveDirs: ["findings"], secretNames: ["*.token"], maxFiles: 10 });
  assert.deepEqual([...policy.archiveDirs], ["findings"]);
  assert.ok(policy.secretNames.includes(".env") && policy.secretNames.includes("*.token"));
  assert.equal(policy.maxFiles, 10);
  assert.throws(() => resolveArchivePolicy({ unknownKey: [] }), /not a known policy key/);
  assert.throws(() => resolveArchivePolicy({ archiveDirs: ["a/b"] }), /without path separators/);
  assert.throws(() => resolveArchivePolicy({ maxFiles: 0 }), /positive integer/);
  assert.throws(() => resolveArchivePolicy([]), /must be an object/);
});

test("COORD-1078: the evidence folder's git tracking is checked before a secret is judged", (t) => {
  const { worktree } = makeWorktree(t, {});
  const target = path.join(worktree, "evidence", "T-1", "worktree-archive-x", ".env");
  assert.equal(isPathCommittable({ repoRoot: worktree, targetPath: target }), false, ".env is ignored by the fixture's .gitignore");
  assert.equal(isPathCommittable({ repoRoot: worktree, targetPath: path.join(worktree, "evidence", "T-1", "notes.md") }), true);
  assert.equal(isPathCommittable({ repoRoot: path.dirname(worktree), targetPath: target }), null, "a folder outside any repository is unknown, not safe");
});

test("COORD-1078: a file swapped for a symlink after the scan is refused, not followed", (t) => {
  const { root, worktree } = makeWorktree(t, { "reports/audit.md": "findings" });
  const scan = scanWorkspaceArchive({ worktreePath: worktree });
  fs.writeFileSync(path.join(root, "secret.md"), "findings");
  fs.rmSync(path.join(worktree, "reports", "audit.md"));
  fs.symlinkSync(path.join(root, "secret.md"), path.join(worktree, "reports", "audit.md"));
  const evidenceRoot = path.join(root, "evidence");
  assert.throws(() => archiveWorkspace({ worktreePath: worktree, scan, evidenceRoot, evidenceDir: path.join(evidenceRoot, "T-1"), archiveName: "worktree-archive-abc" }), /ELOOP|symbolic|not a regular/i);
  assert.deepEqual(fs.readdirSync(path.join(evidenceRoot, "T-1")), []);
});

test("COORD-1078: a secret name on any path segment is a secret, but never beneath a real dependency directory", (t) => {
  const { worktree } = makeWorktree(t, {
    "secrets/db.json": "{}", ".env.d/x.json": "{}", "reports/credentials/report.md": "x", "reports/ok.md": "fine",
    "node_modules/pkg/.env": "dependency content", "node_modules/pkg/credentials/a.json": "dependency content",
    "secrets-node_modules/x.js": "x", "reports/node_modules/.env": "dependency content",
  });
  fs.appendFileSync(path.join(worktree, ".gitignore"), "secrets\n.env.d\nsecrets-node_modules\n");
  const scan = scanWorkspaceArchive({ worktreePath: worktree });
  assert.deepEqual(scan.errors, []);
  assert.deepEqual([...scan.secrets].sort(), [".env.d", "reports/credentials", "secrets", "secrets-node_modules"]);
  assert.deepEqual(scan.files.map((file) => file.path), ["reports/ok.md"]);
  assert.deepEqual(scan.dependency_dirs_skipped.sort(), ["node_modules"]);
  // A directory that --directory returns whole is still judged by its own name.
  const listed = scanWorkspaceArchive({ worktreePath: worktree, gitTry: () => ({ status: 0, stdout: "secrets/\0" }) });
  assert.deepEqual(listed.secrets, ["secrets"]);
  // A file listed individually (its directory is only partly ignored) is judged by every ancestor segment too.
  const filed = scanWorkspaceArchive({ worktreePath: worktree, gitTry: () => ({ status: 0, stdout: "secrets/db.json\0.env.d/x.json\0reports/credentials/report.md\0" }) });
  assert.deepEqual(filed.secrets, ["secrets/db.json", ".env.d/x.json", "reports/credentials/report.md"]);
});

test("COORD-1078: glob metacharacters other than * are literal", (t) => {
  const { worktree } = makeWorktree(t, { "reports/a.md": "x" });
  const policy = resolveArchivePolicy({ disposableNames: ["file?.tmp", "a+b", "(x)", "[y]"] });
  const calls = [];
  for (const name of ["fileX.tmp", "file?.tmp", "aab", "a+b", "x", "(x)", "y", "[y]"]) {
    const scan = scanWorkspaceArchive({ worktreePath: worktree, policy, gitTry: () => ({ status: 0, stdout: `reports/${name}\0` }) });
    calls.push([name, scan.disposable]);
  }
  // reports/ is an archive directory, so a name under it is archivable; test the matcher at top level instead.
  const top = (name) => scanWorkspaceArchive({ worktreePath: worktree, policy, gitTry: () => ({ status: 0, stdout: `${name}\0` }) });
  fs.writeFileSync(path.join(worktree, "file?.tmp"), "x");
  fs.writeFileSync(path.join(worktree, "fileX.tmp"), "x");
  assert.equal(top("file?.tmp").disposable, 1, "the literal name matches");
  assert.equal(top("fileX.tmp").disposable, 0, "? is not a wildcard");
  assert.deepEqual(top("fileX.tmp").unclassified, ["fileX.tmp"]);
});

test("COORD-1078: a project cannot defeat the floor with catch-all or protected-name patterns", () => {
  for (const key of ["dependencyDirs", "disposableNames", "archiveDirs", "archiveExtensions", "secretNames"]) {
    for (const pattern of ["*", "**", "*?", "?*", "***"]) {
      assert.throws(() => resolveArchivePolicy({ [key]: [pattern] }), /catch-all|exact names|must look like/, `${key} ${pattern}`);
    }
  }
  // Not a catch-all, but it would cover ".env", so it cannot be a dependency or disposable pattern.
  assert.throws(() => resolveArchivePolicy({ dependencyDirs: ["*.*"] }), /protected name/);
  assert.throws(() => resolveArchivePolicy({ disposableNames: ["*.*"] }), /protected name/);
  for (const [key, pattern] of [["dependencyDirs", ".env"], ["dependencyDirs", ".env.*"], ["dependencyDirs", "*secret*"], ["dependencyDirs", "credentials*"],
    ["dependencyDirs", "reports"], ["dependencyDirs", "coverage"], ["disposableNames", "*.pem"], ["disposableNames", "id_rsa*"],
    ["disposableNames", "logs"], ["disposableNames", "*.key"], ["disposableNames", ".npmrc"], ["dependencyDirs", "my-secret"]]) {
    assert.throws(() => resolveArchivePolicy({ [key]: [pattern] }), /protected name/, `${key} ${pattern}`);
  }
  // A project's own secret names are protected too.
  assert.throws(() => resolveArchivePolicy({ secretNames: ["*.token"], disposableNames: ["*.token"] }), /protected name/);
  assert.throws(() => resolveArchivePolicy({ archiveExtensions: ["md"] }), /must look like/);
  assert.throws(() => resolveArchivePolicy({ archiveDirs: ["rep*"] }), /exact names/);
  assert.doesNotThrow(() => resolveArchivePolicy({ dependencyDirs: ["vendor"], disposableNames: ["*.swp"], archiveDirs: ["findings"], archiveExtensions: [".md"] }));
});

test("COORD-1078: scan limits, special files and unusable inputs fail closed", (t) => {
  const { root, worktree } = makeWorktree(t, { "reports/a.md": "aaaa", "reports/b.md": "bbbb", "reports/c.md": "cccc" });
  assert.match(scanWorkspaceArchive({ worktreePath: "relative/path" }).errors[0], /unavailable/);
  assert.match(scanWorkspaceArchive({ worktreePath: worktree, policy: resolveArchivePolicy({ maxFiles: 1 }) }).errors[0], /more than 1 ignored entries/);
  const big = scanWorkspaceArchive({ worktreePath: worktree, policy: resolveArchivePolicy({ maxFileBytes: 3 }) });
  assert.deepEqual(big.unsafe.map((entry) => entry.reason), ["file_too_large", "file_too_large", "file_too_large"]);
  assert.match(scanWorkspaceArchive({ worktreePath: worktree, policy: resolveArchivePolicy({ maxTotalBytes: 5 }) }).errors[0], /exceeds 5 bytes/);
  const fifo = path.join(worktree, "reports", "pipe.md");
  require("node:child_process").execFileSync("mkfifo", [fifo]);
  assert.deepEqual(scanWorkspaceArchive({ worktreePath: worktree }).unsafe, [{ path: "reports/pipe.md", reason: "special_file" }]);
  const scan = { errors: [], files: [], digest: "x" };
  const evidenceRoot = path.join(root, "evidence");
  for (const archiveName of ["", "../x", ".hidden"]) {
    assert.throws(() => archiveWorkspace({ worktreePath: worktree, scan, evidenceRoot, evidenceDir: evidenceRoot, archiveName }), /invalid archive name/);
  }
  assert.throws(() => archiveWorkspace({ worktreePath: worktree, scan: { errors: ["bad"], files: [] }, evidenceRoot, evidenceDir: evidenceRoot, archiveName: "ok" }), /scan is unavailable/);
  assert.equal(isPathCommittable({ repoRoot: worktree, targetPath: path.join(worktree, "x"), gitTry: () => { throw new Error("no git"); } }), null);
});

// COORD-1078 review follow-up. Markers are assembled at runtime so no literal credential lives in this file.
const join = (...parts) => parts.join("");
const MARKERS = {
  "private key block": join("-----BEGIN ", "RSA PRIVATE", " KEY-----\nabc\n"),
  "aws access key id": join("id=AK", "IA", "ABCDEFGHIJKLMNOP", "\n"),
  "github token": join("tok gh", "p_", "a".repeat(36)),
  "github fine-grained token": join("github", "_pat_", "A".repeat(30)),
  "npm token": join("npm", "_", "b".repeat(36)),
  "slack token": join("xo", "xb-", "1234567890-abcdef"),
  "bearer header": join("Authorization: ", "Bearer", " abc123"),
  "basic header": join("authorization: ", "basic", " dXNlcjpwdw=="),
  "access token json": join('{"access', '_token": "ya29.x"}'),
  "private key json": join('{"private', '_key": "k"}'),
  "password json": join('{ "pass', 'word" :"hunter2" }'),
};
const markerLog = (name) => `logs/${name.replace(/ /g, "-")}.log`;

test("COORD-1078: credential-bearing file names are secrets, ordinary report names still archive", (t) => {
  const secretNames = ["auth.json", "google-services.json", "service-account.json", "service_account_prod.json", "token.json", "tokens.txt",
    "access_token.txt", "refresh-token.json", "github.token", "password.txt", "passwords.csv", "db_password.log", "api_key.txt", "api-key.json",
    "apikey.txt", "prod.tfvars", "terraform.tfstate", "terraform.tfstate.backup", ".pgpass", ".htpasswd", "kubeconfig", "dev.kubeconfig",
    "GoogleService-Info.plist", "keystore.jks", ".git-credentials", "AuthKey_ABC.p8"];
  const ordinary = ["author-notes.md", "tokenizer-report.json", "password-policy.md", "authentication-review.md", "keyboard-map.txt", "api-overview.md"];
  const files = {};
  for (const name of secretNames) files[`reports/${name}`] = "x";
  for (const name of secretNames) files[name] = "x";
  for (const name of ordinary) files[`reports/${name}`] = "fine";
  const { worktree } = makeWorktree(t, files);
  fs.appendFileSync(path.join(worktree, ".gitignore"), `${secretNames.join("\n")}\n`);
  const scan = scanWorkspaceArchive({ worktreePath: worktree });
  assert.deepEqual(scan.errors, []);
  const archived = new Set(scan.files.map((file) => file.path));
  for (const name of secretNames) {
    assert.ok(scan.secrets.includes(`reports/${name}`), `reports/${name} must be a secret`);
    assert.ok(scan.secrets.includes(name), `${name} must be a secret`);
    assert.ok(!archived.has(`reports/${name}`) && !archived.has(name), `${name} must not be archived`);
  }
  for (const name of ordinary) assert.ok(archived.has(`reports/${name}`), `reports/${name} must still archive`);
});

test("COORD-1078: file contents with high-confidence credential markers keep the worktree, naming only the path", (t) => {
  const files = { "reports/clean.md": "# findings\nno credentials here\n", "reports/settings-empty.json": join('{"pass', 'word": ""}') };
  for (const [name, content] of Object.entries(MARKERS)) files[markerLog(name)] = `before\n${content}\nafter\n`;
  files["reports/note.md"] = MARKERS["bearer header"];
  const { worktree } = makeWorktree(t, files);
  fs.appendFileSync(path.join(worktree, ".gitignore"), "logs/\n");
  const scan = scanWorkspaceArchive({ worktreePath: worktree });
  assert.deepEqual(scan.errors, []);
  assert.deepEqual(scan.files.map((file) => file.path), ["reports/clean.md", "reports/settings-empty.json"]);
  assert.deepEqual([...scan.secrets].sort(), [...Object.keys(MARKERS).map(markerLog), "reports/note.md"].sort());
  assert.ok(!JSON.stringify(scan).includes("hunter2") && !JSON.stringify(scan).includes("abc123"), "the scan never reports contents");
});

test("COORD-1078: a file that cannot be read for the credential scan makes the scan unusable", (t) => {
  const { worktree } = makeWorktree(t, { "reports/audit.md": "findings" });
  const failing = { ...fs, openSync: (target, ...rest) => {
    if (String(target).endsWith("audit.md")) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    return fs.openSync(target, ...rest);
  } };
  const scan = scanWorkspaceArchive({ worktreePath: worktree, fileSystem: failing });
  assert.ok(scan.errors.length > 0, "an unreadable file is a scan error, never a clean file");
  assert.match(scan.errors.join("\n"), /reports\/audit\.md/);
});

test("COORD-1078: the bytes that get copied are the bytes that were checked", (t) => {
  const { root, worktree } = makeWorktree(t, { "reports/audit.md": "findings-ok" });
  const scan = scanWorkspaceArchive({ worktreePath: worktree });
  assert.deepEqual(scan.secrets, []);
  fs.writeFileSync(path.join(worktree, "reports", "audit.md"), MARKERS["bearer header"]);
  scan.files[0].size = fs.statSync(path.join(worktree, "reports", "audit.md")).size;
  const evidenceRoot = path.join(root, "evidence");
  let message = "";
  try { archiveWorkspace({ worktreePath: worktree, scan, evidenceRoot, evidenceDir: path.join(evidenceRoot, "T-1"), archiveName: "worktree-archive-abc" }); }
  catch (error) { message = String(error.message); }
  assert.match(message, /credential/i);
  assert.match(message, /reports\/audit\.md/);
  assert.ok(!message.includes("abc123"), "the error never carries the contents");
  assert.deepEqual(fs.readdirSync(path.join(evidenceRoot, "T-1")), []);
});

test("COORD-1078: a parent directory swapped for a symlink after the scan is refused, not followed", (t) => {
  const { root, worktree } = makeWorktree(t, { "reports/audit.md": "findings" });
  const scan = scanWorkspaceArchive({ worktreePath: worktree });
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "audit.md"), "findings");
  fs.renameSync(path.join(worktree, "reports"), path.join(root, "reports-moved"));
  fs.symlinkSync(outside, path.join(worktree, "reports"));
  const evidenceRoot = path.join(root, "evidence");
  assert.throws(() => archiveWorkspace({ worktreePath: worktree, scan, evidenceRoot, evidenceDir: path.join(evidenceRoot, "T-1"), archiveName: "worktree-archive-abc" }), /symbolic link|symlink/i);
  assert.deepEqual(fs.readdirSync(path.join(evidenceRoot, "T-1")), []);
});

// COORD-1078: one row per alternative of every content marker, each alone in its own file, so removing
// any single alternative from the scanner fails this test. Everything is assembled at runtime.
test("COORD-1078: every credential content marker alternative is detected on its own", (t) => {
  const pem = (kind) => join("-----BEGIN ", kind, "PRIVATE", " KEY", kind.startsWith("PGP") ? " BLOCK" : "", "-----\nZm9v\n");
  const rows = {
    "pem plain": pem(""), "pem rsa": pem("RSA "), "pem ec": pem("EC "), "pem encrypted": pem("ENCRYPTED "), "pem openssh": pem("OPENSSH "),
    "pem pgp block": join("-----BEGIN ", "PGP ", "PRIVATE", " KEY", " BLOCK", "-----\nZm9v\n"),
    "aws AKIA": join("k=AK", "IA", "Q".repeat(16)), "aws ASIA": join("k=AS", "IA", "Q".repeat(16)),
    "github ghp": join("t=gh", "p_", "a".repeat(36)), "github gho": join("t=gh", "o_", "a".repeat(36)), "github ghu": join("t=gh", "u_", "a".repeat(36)),
    "github ghs": join("t=gh", "s_", "a".repeat(36)), "github ghr": join("t=gh", "r_", "a".repeat(36)),
    "github fine-grained": join("t=github", "_pat_", "A1".repeat(15)),
    "npm": join("t=npm", "_", "c".repeat(36)),
    "slack xoxa": join("t=xo", "xa-", "1234567890-ab"), "slack xoxb": join("t=xo", "xb-", "1234567890-ab"), "slack xoxp": join("t=xo", "xp-", "1234567890-ab"),
    "slack xoxo": join("t=xo", "xo-", "1234567890-ab"), "slack xoxs": join("t=xo", "xs-", "1234567890-ab"), "slack xoxr": join("t=xo", "xr-", "1234567890-ab"),
    "authorization bearer colon": join("Authorization", ": Bear", "er zzz9"), "authorization basic colon": join("Authorization", ": Ba", "sic zzz9"),
    "authorization bearer equals": join("authorization", "=Bear", "er zzz9"), "authorization basic equals": join("authorization", "=Ba", "sic zzz9"),
  };
  for (const key of ["access_token", "refresh_token", "id_token", "private_key", "client_secret", "secret_key", "api_key", join("pass", "word")]) {
    rows[`json ${key}`] = `{"${key}": "v4lue"}`;
  }
  const files = { "reports/clean.md": "# no credentials\n" };
  const paths = new Map();
  Object.entries(rows).forEach(([name, content], index) => {
    const file = `logs/row-${index}.log`;
    files[file] = `line before\n${content}\nline after\n`;
    paths.set(name, file);
  });
  const { worktree } = makeWorktree(t, files);
  fs.appendFileSync(path.join(worktree, ".gitignore"), "logs/\n");
  const scan = scanWorkspaceArchive({ worktreePath: worktree });
  assert.deepEqual(scan.errors, []);
  for (const [name, file] of paths) assert.ok(scan.secrets.includes(file), `${name} must be detected`);
  assert.deepEqual(scan.files.map((entry) => entry.path), ["reports/clean.md"]);
});

// COORD-1102: the scan and the copy use the one detector that memory classification owns. These rows
// run every sample through the real scan, in ordinary report folders, and name only the path.
const ARCHIVE_SECRETS = {
  "key=value env assignment": ["logs/env.log", join("DB_PASS", "WORD=hunter2hunter2")],
  "yaml key: value assignment": ["reports/config.md", join("pass", "word: abcdefgh1234")],
  "authorization bearer header": ["logs/http.txt", join("Authorization", ": Bear", "er abc")],
  "github token": ["logs/gh.log", join("gh", "p_", "a".repeat(36))],
  "aws access key id": ["logs/aws.log", join("AK", "IA", "A".repeat(16))],
  "npm token": ["logs/npm.log", join("npm", "_", "a".repeat(36))],
  "json credential key with a short value": ["reports/short.json", join('{"access', '_token":"x1"}')],
  "url credentials": ["logs/db.log", join("postgres", "://u:pw123456", "@host/db")],
  "google api key": ["logs/google.log", join("AI", "za", "SyAbcdefghijklmnopqrstuvwxyz")],
  "jwt": ["logs/jwt.log", join("eyJ", "hbGciOiJIUzI1NiJ9.eyJ", "zdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123")],
};
for (const [name, [file, content]] of Object.entries(ARCHIVE_SECRETS)) {
  test(`COORD-1102 archive pattern "${name}": keeps the worktree, names the path only, and is refused at copy time`, (t) => {
    const { root, worktree } = makeWorktree(t, { "reports/clean.md": "# findings\npassword policy reviewed\n", [file]: `before\n${content}\nafter\n` });
    fs.appendFileSync(path.join(worktree, ".gitignore"), "logs/\n");
    const scan = scanWorkspaceArchive({ worktreePath: worktree });
    assert.deepEqual(scan.errors, []);
    assert.deepEqual(scan.secrets, [file]);
    assert.ok(!scan.files.some((entry) => entry.path === file));
    assert.ok(!JSON.stringify(scan).includes(content.slice(-12)), "the scan never reports contents");
    // Swapped in after a clean scan: the copy refuses the same bytes without echoing them.
    const clean = scanWorkspaceArchive({ worktreePath: worktree, gitTry: () => ({ status: 0, stdout: "reports/clean.md\0" }) });
    fs.writeFileSync(path.join(worktree, "reports", "clean.md"), content);
    clean.files[0].size = Buffer.byteLength(content);
    const evidenceRoot = path.join(root, "evidence");
    const refused = (error) => /credential marker/.test(error.message)
      && error.message.includes("reports/clean.md")
      && !error.message.includes(content.slice(-12));
    assert.throws(() => archiveWorkspace({
      worktreePath: worktree, scan: clean, evidenceRoot, evidenceDir: path.join(evidenceRoot, "T-1"), archiveName: "worktree-archive-abc",
    }), refused);
    assert.deepEqual(fs.readdirSync(path.join(evidenceRoot, "T-1")), []);
  });
}

test("COORD-1102: UTF-16 logs, with and without a BOM, keep the worktree; ordinary UTF-16 reports still archive", (t) => {
  const secret = join("DB_PASS", "WORD=hunter2hunter2");
  const le = (text) => Buffer.from(text, "utf16le");
  const files = {
    "logs/le-bom.log": Buffer.concat([Buffer.from([0xff, 0xfe]), le(`start\r\n${secret}\r\n`)]),
    "logs/le.log": le(`start\r\n${secret}\r\n`),
    "logs/be.log": le(`start\r\n${secret}\r\n`).swap16(),
    "logs/be-bom.txt": Buffer.concat([Buffer.from([0xfe, 0xff]), le(`start\r\n${secret}\r\n`).swap16()]),
    "logs/ok-le.log": Buffer.concat([Buffer.from([0xff, 0xfe]), le("Tests: 12 passed\r\npassword policy reviewed\r\n")]),
    "logs/ok-be.log": le("Tests: 12 passed\r\n").swap16(),
  };
  const { worktree } = makeWorktree(t, files);
  fs.appendFileSync(path.join(worktree, ".gitignore"), "logs/\n");
  const scan = scanWorkspaceArchive({ worktreePath: worktree });
  assert.deepEqual(scan.errors, []);
  assert.deepEqual([...scan.secrets].sort(), ["logs/be-bom.txt", "logs/be.log", "logs/le-bom.log", "logs/le.log"]);
  assert.deepEqual(scan.files.map((entry) => entry.path), ["logs/ok-be.log", "logs/ok-le.log"]);
});

test("COORD-1102: ordinary reports, lockfiles, git SHAs and prose about passwords still archive", (t) => {
  const crypto = require("node:crypto");
  const integrity = (n) => `"integrity": "sha512-${crypto.createHash("sha512").update(`p${n}`).digest("base64")}"`;
  const lcov = Array.from({ length: 60 }, (_, n) => `SF:coord/engine/scripts/mod-${n}.js\nFNF:3\nFNH:2\nDA:1,${n}\nLF:9\nLH:7\nBRF:4\nBRH:3\nend_of_record`).join("\n");
  const files = {
    "coverage/lcov.info": `TN:\n${lcov}\n`,
    "reports/package-lock.json": `{\n${[1, 2, 3, 4].map(integrity).join(",\n")}\n}`,
    "reports/tap.txt": "TAP version 13\nok 1 - COORD-1102 tap line\n  ---\n  duration_ms: 1.2\n  ...\n# pass 1\n",
    "reports/git.log": [
      `commit ${"a1b2c3d4".repeat(5)}`, "Merge agent/claudea801-b-920-review-workspace-cleanup into dev",
      `commit ${crypto.createHash("sha1").update("c").digest("hex")}`, "",
    ].join("\n"),
    "reports/prose.md": "The password policy was reviewed. Token handling: see the secret rotation notes. api key storage is documented.\n",
    "reports/ids.json": JSON.stringify({
      run: "550e8400-e29b-41d4-a716-446655440000",
      head: crypto.createHash("sha256").update("h").digest("hex"),
      branch: "refs/heads/agent/codexa745-coord-562-governance-fix",
    }),
    "reports/settings-empty.json": join('{"pass', 'word": ""}'),
    "reports/image.png": Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 2654435761 + 12345) >>> 24)),
  };
  const { worktree } = makeWorktree(t, files);
  const scan = scanWorkspaceArchive({ worktreePath: worktree });
  assert.deepEqual(scan.errors, []);
  assert.deepEqual(scan.secrets, []);
  assert.deepEqual(scan.files.map((entry) => entry.path), Object.keys(files).sort());
});

test("COORD-1102: a detector failure is a scan error and a copy failure, never a clean file", (t) => {
  const { root, worktree } = makeWorktree(t, { "reports/audit.md": "findings" });
  const memoryClassification = require("./memory-classification.js");
  const original = memoryClassification.containsSecretBytes;
  memoryClassification.containsSecretBytes = () => { throw new TypeError("detector broke"); };
  t.after(() => { memoryClassification.containsSecretBytes = original; });
  const scan = scanWorkspaceArchive({ worktreePath: worktree });
  assert.ok(scan.errors.length > 0 && scan.files.length === 0 && scan.secrets.length === 0);
  assert.match(scan.errors.join("\n"), /reports\/audit\.md/);
  const evidenceRoot = path.join(root, "evidence");
  const ok = { files: [{ path: "reports/audit.md", size: 8 }], errors: [] };
  assert.throws(() => archiveWorkspace({
    worktreePath: worktree, scan: ok, evidenceRoot, evidenceDir: path.join(evidenceRoot, "T-1"), archiveName: "worktree-archive-abc",
  }), /detector broke/);
  assert.deepEqual(fs.readdirSync(path.join(evidenceRoot, "T-1")), []);
});

test("COORD-1102: the scan check and the copy-time check see exactly the bytes that end up in the archive", (t) => {
  const { root, worktree } = makeWorktree(t, {
    "reports/audit.md": Buffer.from("findings \u00e9\r\n", "latin1"),
    "reports/utf16.txt": Buffer.from("Tests: 12 passed\r\n", "utf16le"),
  });
  const memoryClassification = require("./memory-classification.js");
  const original = memoryClassification.containsSecretBytes;
  const seen = [];
  memoryClassification.containsSecretBytes = (data) => { seen.push(data); return original(data); };
  t.after(() => { memoryClassification.containsSecretBytes = original; });
  const scan = scanWorkspaceArchive({ worktreePath: worktree });
  const scanned = seen.splice(0);
  const evidenceRoot = path.join(root, "evidence");
  archiveWorkspace({ worktreePath: worktree, scan, evidenceRoot, evidenceDir: path.join(evidenceRoot, "T-1"), archiveName: "worktree-archive-abc" });
  assert.equal(scanned.length, 2);
  assert.equal(seen.length, 2);
  for (const [index, file] of ["reports/audit.md", "reports/utf16.txt"].entries()) {
    const archived = fs.readFileSync(path.join(evidenceRoot, "T-1", "worktree-archive-abc", file));
    assert.ok(Buffer.isBuffer(scanned[index]) && Buffer.isBuffer(seen[index]), "raw bytes, not decoded text");
    assert.ok(scanned[index].equals(archived) && seen[index].equals(archived), `${file}: checked bytes equal archived bytes`);
  }
});

test("COORD-1102: Authorization credentials in a log keep the worktree, placeholders and prose about passwords do not", (t) => {
  const bearer = (value) => join("Authorization: Bear", "er ", value);
  const secrets = ["%abc", "!abc", "@abc", "#abc", "*abc", "$(cat /etc/token)", "\u00e9abc"];
  const files = {
    "reports/placeholders.md": ["$TOKEN", "${TOKEN}", "<token>", "[REDACTED]", "{{ token }}", "***", "\u2026"].map(bearer).join("\n"),
    "reports/prose.md": "Password: required for login\ntoken: refreshing_session\nuser ALL=(ALL) NOPASSWD: /usr/bin/true\nSecret handling: reviewed\n",
    "logs/json-header.log": join('{"Authoriza', 'tion": "Bear', 'er abc123"}'),
  };
  secrets.forEach((value, index) => { files[`logs/auth-${index}.log`] = bearer(value); });
  const { worktree } = makeWorktree(t, files);
  fs.appendFileSync(path.join(worktree, ".gitignore"), "logs/\n");
  const scan = scanWorkspaceArchive({ worktreePath: worktree });
  assert.deepEqual(scan.errors, []);
  assert.deepEqual(scan.files.map((entry) => entry.path), ["reports/placeholders.md", "reports/prose.md"]);
  assert.deepEqual([...scan.secrets].sort(), Object.keys(files).filter((name) => name.startsWith("logs/")).sort());
});

// COORD-1113: fallbacks and fail-closed branches of the scan, the copy and the verifier.
test("COORD-1113: a scan with no git answer, an unnamed failure or an odd thrown value is an error, never a clean scan", (t) => {
  const { worktree } = makeWorktree(t, { "reports/audit.md": "findings" });
  assert.deepEqual(scanWorkspaceArchive({ worktreePath: worktree, gitTry: () => null }).errors, ["git could not list ignored files"]);
  assert.deepEqual(scanWorkspaceArchive({ worktreePath: worktree, gitTry: () => ({ status: 1 }) }).errors, ["git could not list ignored files"]);

  // A thrown value that is not an Error and has no message or code is still reported by name.
  const throwing = (method, value) => ({ ...fs, [method]: () => { throw value; } });
  assert.deepEqual(
    scanWorkspaceArchive({ worktreePath: worktree, fileSystem: throwing("openSync", undefined) }).errors,
    ["could not scan reports/audit.md for credentials (scan failed)"],
  );
  assert.deepEqual(scanWorkspaceArchive({ worktreePath: worktree, fileSystem: throwing("lstatSync", "boom") }).errors, ["boom"]);
});

test("COORD-1113: scanned files and directory entries are reported in sorted order whatever order git and the disk give", (t) => {
  const { worktree } = makeWorktree(t, { "reports/b.md": "b", "reports/a.md": "a", "reports/c.md": "c" });
  const unsorted = { ...fs, readdirSync: (dir, options) => fs.readdirSync(dir, options).reverse() };
  assert.deepEqual(scanWorkspaceArchive({ worktreePath: worktree, fileSystem: unsorted }).files.map((file) => file.path), ["reports/a.md", "reports/b.md", "reports/c.md"]);
  const gitTry = () => ({ status: 0, stdout: "reports/z.md\0reports/a.md\0" });
  fs.writeFileSync(path.join(worktree, "reports", "z.md"), "z");
  assert.deepEqual(scanWorkspaceArchive({ worktreePath: worktree, gitTry }).files.map((file) => file.path), ["reports/a.md", "reports/z.md"]);
});

test("COORD-1113: a copy source that is not a regular file, shrinks while read, or escapes the worktree is refused and leaves nothing", (t) => {
  const { root, worktree } = makeWorktree(t, { "reports/audit.md": "findings", "reports/sub/inner.md": "inner" });
  const evidenceRoot = path.join(root, "evidence");
  const evidenceDir = path.join(evidenceRoot, "T-1");
  const copy = (files, fileSystem) => archiveWorkspace({
    worktreePath: worktree, scan: { errors: [], files, digest: "d" }, evidenceRoot, evidenceDir, archiveName: "worktree-archive-abc", fileSystem,
  });
  const none = () => assert.deepEqual(fs.readdirSync(evidenceDir), [], "no partial archive is left");

  assert.throws(() => copy([{ path: "reports/sub", size: 4096 }]), /is not a regular file/);
  none();
  assert.throws(() => copy([{ path: "reports/audit.md", size: 8 }], { ...fs, readSync: () => 0 }), /ended early/);
  none();
  assert.throws(() => copy([{ path: "../outside.md", size: 1 }]), /escapes the worktree/);
  none();
});

test("COORD-1113: the verifier refuses a different file set, a non-regular entry and a manifest that does not match", (t) => {
  const { root } = makeWorktree(t, {});
  const entries = [{ path: "a.md", size: 1, sha256: require("node:crypto").createHash("sha256").update("a").digest("hex") }];
  const build = (name, files) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), content);
    return dir;
  };
  const { verifyArchive } = require("./workspace-archive.js");
  const manifest = `${entries[0].sha256}  1  a.md\n`;

  assert.match(manifest, /a\.md/);
  assert.ok(verifyArchive(build("good", { "a.md": "a", "MANIFEST.sha256": manifest }), entries), "a faithful archive verifies");
  assert.throws(() => verifyArchive(build("renamed", { "b.md": "a", "MANIFEST.sha256": manifest }), entries), /file set differs/);
  assert.throws(() => verifyArchive(build("extra", { "a.md": "a", "b.md": "a", "MANIFEST.sha256": manifest }), entries), /file set differs/);
  assert.throws(() => verifyArchive(build("badmanifest", { "a.md": "a", "MANIFEST.sha256": "tampered\n" }), entries), /manifest does not match/);
  const linked = build("linked", { "a.md": "a", "MANIFEST.sha256": manifest });
  fs.symlinkSync(path.join(linked, "a.md"), path.join(linked, "alias.md"));
  assert.throws(() => verifyArchive(linked, entries), /non-regular entry alias\.md/);
});

test("COORD-1113: an archive that fails verification after it was moved into place is removed again", (t) => {
  const { root, worktree } = makeWorktree(t, { "reports/audit.md": "findings" });
  const scan = scanWorkspaceArchive({ worktreePath: worktree });
  const evidenceRoot = path.join(root, "evidence");
  const evidenceDir = path.join(evidenceRoot, "T-1");
  const tampering = { ...fs, renameSync: (from, to) => {
    fs.renameSync(from, to);
    fs.writeFileSync(path.join(to, "reports", "audit.md"), "tampered after rename");
  } };
  assert.throws(() => archiveWorkspace({ worktreePath: worktree, scan, evidenceRoot, evidenceDir, archiveName: "worktree-archive-abc", fileSystem: tampering }), /mismatch|size/);
  assert.deepEqual(fs.readdirSync(evidenceDir), [], "neither the final archive nor the partial copy remains");
});
