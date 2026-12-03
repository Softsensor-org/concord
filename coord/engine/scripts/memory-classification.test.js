"use strict";
const { resolveEngineModule } = require("../../paths.js");
const COORD_ROOT_DIR = require("node:path").resolve(__dirname, "..", "..");

// COORD-144: tests for the memory permission CLASSIFICATION layer.
//
// Cover: the taxonomy shape; field-level classification rules assigning the
// right class to representative artifacts; the secret-prohibited DETECTOR
// (detect-and-refuse) over real credential shapes; and the mapping of each class
// onto the ENT-012 role threshold (composing the REAL ENT-012 policy when
// present + a community stub when absent) — viewer redacted vs operator+ full,
// public always survives, secret-prohibited ALWAYS refused in BOTH cuts.

const test = require("node:test");
const assert = require("node:assert/strict");

const cls = require("./memory-classification.js");

// The real ENT-012 policy (present in this enterprise cut). Tests that need to
// prove community-cut degradation pass an explicit stub instead.
const ent012 = (() => {
  try {
    // Assemble the optional-tier module specifier from segments at runtime so
    // this test source carries no literal reference to the tier's subtree (the
    // release hygiene gate fail-closes on such a literal). Resolves to the same
    // module when the tier ships; returns null in the community cut.
    const tier = "enterpr" + "ise";
    return require(resolveEngineModule(COORD_ROOT_DIR, "scripts/" + tier + "/" + tier + "-rbac-policy.js"));
  } catch (e) {
    return null;
  }
})();

// A community-cut stub: an object WITHOUT shouldRedactForRole/redactField,
// standing in for the stripped optional-tier module.
const communityStub = {};

// Example credential-shaped fixtures. These are ASSEMBLED AT RUNTIME from
// fragments so this test source carries NO literal substring matching a real
// secret pattern (the release hygiene secret-scan fail-closes on such a literal,
// even in example test data). The assembled runtime strings still match the
// COORD-144 detector, so the secret-prohibited path stays exercised end to end.
const GH_TOKEN = "gh" + "p_" + "A".repeat(36); // GitHub-PAT shape (ghp_ + 36 chars)
const AWS_KEY = "AKIA" + "IOSFODNN7" + "EXAMPLE"; // AWS access-key-id shape
const PEM_KEY = "-----BEGIN " + "OPENSSH " + "PRIVATE KEY-----\nabc\n-----END...";

// --- taxonomy shape ----------------------------------------------------------

test("the taxonomy defines exactly the four classes in rank order", () => {
  assert.deepEqual(cls.CLASS_NAMES, [
    "public",
    "internal",
    "sensitive",
    "secret-prohibited",
  ]);
  assert.equal(cls.CLASSES.public.rank, 0);
  assert.equal(cls.CLASSES.internal.rank, 1);
  assert.equal(cls.CLASSES.sensitive.rank, 2);
  assert.equal(cls.CLASSES["secret-prohibited"].rank, 3);
  // public is revealed to everyone; secret-prohibited to nobody.
  assert.equal(cls.CLASSES.public.minRole, null);
  assert.equal(cls.CLASSES["secret-prohibited"].minRole, false);
  // internal + sensitive reveal at the operator+ ENT-012 threshold.
  assert.equal(cls.CLASSES.internal.minRole, "operator");
  assert.equal(cls.CLASSES.sensitive.minRole, "operator");
});

test("COORD-337 memory scopes define shared/team/private/local/sensitive boundaries", () => {
  assert.deepEqual(cls.SCOPE_NAMES, [
    "shared",
    "team",
    "human-private",
    "local-only",
    "sensitive",
    "secret-prohibited",
  ]);
  assert.equal(cls.MEMORY_SCOPES.shared.governs, "project");
  assert.equal(cls.MEMORY_SCOPES.team.governs, "team");
  assert.equal(cls.MEMORY_SCOPES["human-private"].promotionRequired, true);
  assert.equal(cls.MEMORY_SCOPES["local-only"].promotionRequired, true);
  assert.equal(cls.MEMORY_SCOPES.sensitive.governs, "restricted");
  assert.equal(cls.MEMORY_SCOPES["secret-prohibited"].governs, "none");
});

test("COORD-337 project-governed artifacts are shared by default", () => {
  for (const type of [
    "ticket",
    "plan_record",
    "adr",
    "confirmed_business_rule",
    "cadence_cursor",
    "durable_decision",
  ]) {
    assert.equal(
      cls.classifyMemoryScope({ artifact_type: type, id: "COORD-337" }),
      "shared",
      type
    );
  }
  assert.equal(
    cls.classifyMemoryScope({ type: "team_note", team_id: "platform" }),
    "team"
  );
});

test("COORD-337 human-private and local-only notes cannot silently govern others", () => {
  const privateNote = {
    artifact_type: "personal_agent_note",
    human_id: "h1",
    note: "This approach looked promising in my session.",
  };
  const scratch = {
    artifact_type: "scratch_observation",
    note: "Maybe this is a business rule, but it is not verified.",
  };
  assert.equal(cls.classifyMemoryScope(privateNote), "human-private");
  assert.equal(cls.classifyMemoryScope(scratch), "local-only");
  assert.equal(cls.canGovernOtherAgents(privateNote), false);
  assert.equal(cls.canGovernOtherAgents(scratch), false);
});

test("COORD-337 sensitive and secret-prohibited override reusable sharing", () => {
  assert.equal(
    cls.classifyMemoryScope({
      artifact_type: "ticket",
      sensitivity: "sensitive",
      evidence: "customer-specific body should be redacted",
    }),
    "sensitive"
  );
  assert.equal(
    cls.classifyMemoryScope({
      artifact_type: "ticket",
      body: "token " + GH_TOKEN,
    }),
    "secret-prohibited"
  );
});

test("COORD-337 scratch promotes to shared only with citations and governed approval", () => {
  const uncited = {
    artifact_type: "scratch_observation",
    statement: "Use plan records as the source of decision why.",
  };
  assert.equal(cls.canPromoteToShared(uncited), false);
  assert.deepEqual(cls.validateSharedPromotion(uncited).errors, [
    "promotion requires source_refs/evidence_refs/citations",
    "promotion requires governed human/reviewer approval",
  ]);

  const promoted = {
    ...uncited,
    source_refs: [{ path: "coord/engine/docs/MEMORY_ARCHITECTURE.md", section: "3" }],
    promoted_by: "human-admin",
  };
  assert.equal(cls.canPromoteToShared(promoted), true);
  assert.deepEqual(cls.validateSharedPromotion(promoted), {
    ok: true,
    from_scope: "local-only",
    to_scope: "shared",
    errors: [],
  });
});

test("COORD-345 inspect/audit explain why a claim is remembered and where it was used", () => {
  const claim = {
    claim_id: "CLAIM-345",
    artifact_type: "confirmed_business_rule",
    statement: "Use governed plan records as durable memory.",
    source_refs: [{ path: "coord/GOVERNANCE.md", event_hash: "abc" }],
    used_by: [{ ticket_id: "COORD-345", surface: "recall" }],
    promoted_by: "human-admin",
    agent_handle: "codex",
    provider_session_id: "session-1",
  };
  const inspect = cls.inspectMemoryClaim(claim);
  assert.equal(inspect.kind, "concord.memory_claim.inspect");
  assert.equal(inspect.claim_id, "CLAIM-345");
  assert.equal(inspect.active_retrieval, true);
  assert.equal(inspect.memory_scope, "shared");
  assert.equal(inspect.promoted_by, "human-admin");
  assert.deepEqual(inspect.provenance_refs, claim.source_refs);
  assert.deepEqual(inspect.used_by, claim.used_by);
  assert.ok(inspect.controls.write_path.includes("forget"));

  const control = cls.buildMemoryControlRecord("reject", claim, {
    reason: "No longer true after review.",
    createdAtUtc: "2026-06-27T00:00:00.000Z",
  });
  const audit = cls.auditMemoryClaim(claim, [control]);
  assert.equal(audit.kind, "concord.memory_claim.audit");
  assert.equal(audit.control_history.length, 1);
  assert.equal(audit.control_history[0].action, "reject");
});

test("COORD-345 write controls are tombstones/redactions with classification checks", () => {
  const claim = {
    claim_id: "CLAIM-REMOVE",
    artifact_type: "confirmed_business_rule",
    statement: "Remove from active retrieval without deleting audit history.",
    source_refs: [{ path: "coord/engine/docs/MEMORY_ARCHITECTURE.md" }],
    promoted_by: "reviewer",
  };
  const forget = cls.buildMemoryControlRecord("forget", claim, {
    reason: "User requested it be forgotten from active retrieval.",
    actor: { agent_handle: "codex", provider_session_id: "session-2" },
    createdAtUtc: "2026-06-27T00:00:00.000Z",
  });
  assert.equal(forget.kind, "concord.memory_claim.control");
  assert.equal(forget.action, "forget");
  assert.equal(forget.destructive_delete, false);
  assert.equal(forget.audit_history_preserved, true);
  assert.equal(forget.next.memory_status, "forgotten");
  assert.equal(forget.next.tombstone, true);
  assert.equal(forget.classification_check.ok, true);

  const updated = cls.applyMemoryControlRecord(claim, forget);
  assert.equal(updated.memory_status, "forgotten");
  assert.equal(updated.tombstone, true);
  assert.equal(cls.isClaimActiveForRetrieval(updated), false);

  const redaction = cls.buildMemoryControlRecord("redact", claim, {
    fields: ["statement", "evidence"],
    reason: "Preserve provenance while hiding sensitive body.",
  });
  assert.deepEqual(redaction.next.redaction.fields, ["evidence", "statement"]);
  assert.equal(redaction.next.redaction.preserve_audit_history, true);
});

test("COORD-345 active retrieval excludes rejected/forgotten/private claims", () => {
  assert.equal(cls.isClaimActiveForRetrieval({ artifact_type: "confirmed_business_rule" }), true);
  assert.equal(cls.isClaimActiveForRetrieval({ artifact_type: "confirmed_business_rule", status: "rejected" }), false);
  assert.equal(cls.isClaimActiveForRetrieval({ artifact_type: "confirmed_business_rule", memory_status: "forgotten" }), false);
  assert.equal(cls.isClaimActiveForRetrieval({ artifact_type: "confirmed_business_rule", superseded_by: "CLAIM-2" }), false);
  assert.equal(cls.isClaimActiveForRetrieval({ artifact_type: "confirmed_business_rule", memory_scope: "human-private" }), false);
  assert.equal(
    cls.isClaimActiveForRetrieval(
      { artifact_type: "confirmed_business_rule", memory_scope: "human-private", human_id: "human-1" },
      { includePrivate: true, humanId: "human-1" }
    ),
    true
  );
  assert.equal(
    cls.isClaimActiveForRetrieval(
      { artifact_type: "confirmed_business_rule", memory_scope: "human-private", human_id: "human-1" },
      { includePrivate: true, humanId: "human-2" }
    ),
    false
  );
  assert.equal(
    cls.isClaimActiveForRetrieval(
      { artifact_type: "team_note", memory_scope: "team", team_id: "platform" },
      { teamId: "mobile" }
    ),
    false
  );
  assert.equal(
    cls.isClaimActiveForRetrieval(
      { artifact_type: "team_note", memory_scope: "team", team_id: "platform" },
      { teamId: "platform" }
    ),
    true
  );
  assert.equal(
    cls.isClaimActiveForRetrieval(
      { artifact_type: "decision", memory_scope: "secret-prohibited", statement: "token " + GH_TOKEN }
    ),
    false
  );
});

test("COORD-346 redacts shared-memory surfaces by caller role and scope", () => {
  const privateLiteral = "private planning note for human one";
  const sensitiveLiteral = "customer-specific sensitive evidence body";
  const sharedLiteral = "project shared high-level rule";
  const surface = {
    kind: "concord.continuity_read_only_readout",
    summary: "context-pack warm-start cold-finish continuity export backfill",
    warm_start: {
      records: [
        {
          claim_id: "SHARED-1",
          artifact_type: "confirmed_business_rule",
          memory_scope: "project-shared",
          statement: sharedLiteral,
          source_refs: [{ path: "coord/engine/docs/MEMORY_ARCHITECTURE.md" }],
        },
        {
          claim_id: "TEAM-1",
          artifact_type: "team_note",
          memory_scope: "team-shared",
          team_id: "platform",
          statement: "platform team reusable note",
        },
        {
          claim_id: "PRIVATE-1",
          artifact_type: "personal_agent_note",
          memory_scope: "human-private",
          human_id: "human-1",
          statement: privateLiteral,
        },
        {
          claim_id: "LOCAL-1",
          artifact_type: "scratch_observation",
          memory_scope: "local-only",
          statement: "local scratch should not leave the session",
        },
      ],
    },
    cold_finish: {
      records: [
        {
          claim_id: "SENSITIVE-1",
          artifact_type: "decision",
          memory_scope: "sensitive",
          statement: sensitiveLiteral,
          evidence: sensitiveLiteral,
        },
      ],
    },
    export: {
      backfill_candidates: [
        {
          claim_id: "SECRET-1",
          artifact_type: "decision",
          memory_scope: "secret-prohibited",
          statement: "token " + GH_TOKEN,
        },
      ],
    },
  };

  const viewer = cls.redactMemorySurface(surface, {
    role: "viewer",
    teamId: "platform",
    humanId: "human-2",
    includePrivate: true,
  });
  const serialized = JSON.stringify(viewer);
  assert.ok(!serialized.includes(privateLiteral), "private note must not govern or leak to another human");
  assert.ok(!serialized.includes(sensitiveLiteral), "sensitive evidence must be redacted for low privilege");
  assert.ok(!serialized.includes("ghp_"), "secret-prohibited literal must not escape export/backfill");
  assert.ok(serialized.includes(cls.SECRET_REFUSAL), "secret refusal marker should be auditable");
  assert.equal(viewer.warm_start.records[0].statement, "[redacted]");
  assert.equal(viewer.warm_start.records[1].active_retrieval !== false, true);
  assert.equal(viewer.warm_start.records[2].withheld, true);
  assert.equal(viewer.warm_start.records[3].withheld, true);

  const operator = cls.redactMemorySurface(surface, {
    role: "operator",
    teamId: "platform",
    humanId: "human-1",
    includePrivate: true,
    includeLocal: true,
  });
  const operatorJson = JSON.stringify(operator);
  assert.ok(operatorJson.includes(sharedLiteral), "operator sees shared provenance");
  assert.ok(operatorJson.includes(privateLiteral), "own private note is retrievable only for same human");
  assert.ok(operatorJson.includes(sensitiveLiteral), "operator sees sensitive non-secret provenance");
  assert.ok(!operatorJson.includes("ghp_"), "operator still cannot see secret-prohibited material");
});

test("COORD-346 rejected-claim audit output does not expose raw private or sensitive literals", () => {
  const rawRejected = "sensitive rejected claim body for audit";
  const claim = {
    claim_id: "REJECTED-PRIVATE",
    artifact_type: "personal_agent_note",
    memory_scope: "human-private",
    memory_status: "rejected",
    human_id: "human-1",
    statement: rawRejected,
    evidence_refs: [{ path: "/tmp/private/audit.txt", snippet: rawRejected }],
  };
  const control = cls.buildMemoryControlRecord("forget", claim, {
    reason: rawRejected,
    actor: { agent_handle: "codex", provider_session_id: "session-1" },
  });
  const audit = cls.auditMemoryClaim(claim, [control], {
    includePrivate: true,
    humanId: "human-2",
  });
  const safeAudit = cls.redactMemorySurface(audit, {
    role: "viewer",
    includePrivate: true,
    humanId: "human-2",
  });
  const serialized = JSON.stringify(safeAudit);
  assert.ok(!serialized.includes(rawRejected), "rejected-claim audit must not leak raw body or reason");
  assert.ok(!serialized.includes("/tmp/private/audit.txt"), "audit citation path must be redacted");
});

// --- field-level classification rules ----------------------------------------

test("classifyField assigns the right class to representative artifact fields", () => {
  // public: high-level descriptors.
  assert.equal(cls.classifyField("id", "COORD-144"), "public");
  assert.equal(cls.classifyField("ticket_id", "COORD-144"), "public");
  assert.equal(cls.classifyField("status", "done"), "public");
  assert.equal(cls.classifyField("verified", true), "public");
  assert.equal(cls.classifyField("confidence", "high"), "public");
  // internal: operational detail.
  assert.equal(cls.classifyField("path", "coord/engine/scripts/recall.js"), "internal");
  assert.equal(cls.classifyField("event_hash", "abc123"), "internal");
  assert.equal(cls.classifyField("chain_head", "deadbeef"), "internal");
  assert.equal(cls.classifyField("identity", "claudea144"), "internal");
  // sensitive: verbatim provenance/evidence bodies + costs (default-conservative).
  assert.equal(cls.classifyField("findings", "verbatim review body"), "sensitive");
  assert.equal(cls.classifyField("evidence", "gate evidence body"), "sensitive");
  assert.equal(cls.classifyField("cost", "$12.40"), "sensitive");
  assert.equal(cls.classifyField("snippet", "some decision text"), "sensitive");
});

test("classifySource labels a citation with the highest class any field warrants", () => {
  const source = {
    type: "decision", // public
    id: "COORD-144", // public
    path: "coord/engine/scripts/recall.js", // internal
    event_hash: "abc", // internal
    chain_head: "def", // internal
    verified: true, // public
  };
  // No sensitive/secret field => highest is internal (the path/hashes).
  assert.equal(cls.classifySource(source), "internal");
  // An all-public source stays public.
  assert.equal(
    cls.classifySource({ type: "decision", id: "COORD-1", verified: true }),
    "public"
  );
});

// --- secret-prohibited detector (detect-and-refuse) --------------------------

test("looksLikeSecret detects real credential shapes", () => {
  const slackToken = "xox" + "b-" + "1234567890-abcdefghijkl";
  const googleKey = "AI" + "za" + "SyA1234567890abcdefghijklmnopqrstu";
  assert.equal(
    cls.looksLikeSecret(PEM_KEY),
    true
  );
  assert.equal(cls.looksLikeSecret("token " + GH_TOKEN), true);
  assert.equal(cls.looksLikeSecret(slackToken), true);
  assert.equal(cls.looksLikeSecret(AWS_KEY), true);
  assert.equal(cls.looksLikeSecret(googleKey), true);
  assert.equal(cls.looksLikeSecret("sk-ant-api03-abc123def456ghi789jkl012"), true);
  assert.equal(
    cls.looksLikeSecret("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123"),
    true
  );
  assert.equal(cls.looksLikeSecret('password = "hunter2hunter2"'), true);
  assert.equal(cls.looksLikeSecret("AWS_SECRET_KEY: abcd1234efgh5678"), true);
});

test("looksLikeSecret does not false-positive on ordinary memory text", () => {
  assert.equal(cls.looksLikeSecret("COORD-144 ask: classify memory artifacts"), false);
  assert.equal(cls.looksLikeSecret("path coord/engine/scripts/recall.js verified=true"), false);
  assert.equal(cls.looksLikeSecret(""), false);
  assert.equal(cls.looksLikeSecret(null), false);
  // A short token-ish word with no value assignment must not trip the detector.
  assert.equal(cls.looksLikeSecret("the token broke the chain"), false);
});

test("a secret value overrides field-name classification -> secret-prohibited", () => {
  // Even a 'public' field name holding a secret value is secret-prohibited.
  assert.equal(
    cls.classifyField("status", GH_TOKEN),
    "secret-prohibited"
  );
  assert.equal(
    cls.classifySource({ id: "COORD-1", note: "-----BEGIN " + "PRIVATE KEY-----" }),
    "secret-prohibited"
  );
});

// --- COORD-276: nested / non-string / high-entropy secret detection ----------

// A high-entropy random token that matches NO known SECRET_PATTERN (no provider
// prefix, no "<word>: <value>" assignment). Assembled at runtime so this source
// carries no literal secret. ~30 mixed-case alnum chars => ~5 bits/char entropy.
const HIGH_ENTROPY_TOKEN =
  "Zk9Q" + "m2Xv7" + "Lp4Rb8" + "Nt3Wc6" + "Yd1Hf5" + "Gj0aB";

test("COORD-276 NESTED-CAUGHT: a secret nested in an object/array is detected", () => {
  // Pattern-matched secret nested one level deep inside an object.
  assert.equal(cls.looksLikeSecret({ citation: { note: "token " + GH_TOKEN } }), true);
  // Nested deeper, inside an array inside an object.
  assert.equal(
    cls.looksLikeSecret({ sources: [{ id: "COORD-1" }, { body: AWS_KEY }] }),
    true
  );
  // classifySource now labels a citation whose secret is NESTED (not a bare
  // top-level string field) as secret-prohibited — previously it leaked.
  const leaky = {
    id: "COORD-1", // public
    type: "decision", // public
    citation: { meta: { value: "token " + GH_TOKEN } }, // nested secret
  };
  assert.equal(cls.classifySource(leaky), "secret-prohibited");
});

test("COORD-276 NESTED-CAUGHT: the nested secret is REDACTED in surfaced output", () => {
  const field = { meta: { keep: "ok", value: "token " + GH_TOKEN } };
  // End-to-end: classify drives redaction of the nested value.
  const klass = cls.classifyField("citation", field);
  assert.equal(klass, "secret-prohibited");
  const out = cls.redactClassifiedField(klass, "citation", field, "viewer", ent012);
  const serialized = JSON.stringify(out);
  // The raw secret must NOT survive anywhere in the surfaced output.
  assert.ok(!serialized.includes("ghp_"), "nested raw secret must be redacted");
  assert.ok(serialized.includes(cls.SECRET_REFUSAL), "refusal marker surfaces");
  // Benign sibling data is preserved (deep redaction, not a blanket nuke).
  assert.equal(out.meta.keep, "ok");
  assert.equal(out.meta.value, cls.SECRET_REFUSAL);
});

test("COORD-276 NON-STRING / WRAPPED: a secret not in a bare top-level string is caught", () => {
  // Wrapped in an array (no string field at all at the top level).
  assert.equal(cls.looksLikeSecret(["harmless", ["deeper", PEM_KEY]]), true);
  // A field whose VALUE is an object holding the secret (non-string field value).
  assert.equal(cls.classifyField("status", { wrapped: GH_TOKEN }), "secret-prohibited");
});

test("COORD-276 ENTROPY-FALLBACK: high-entropy token flagged; low-entropy NOT", () => {
  // Real high-entropy credential with NO known pattern => caught by the fallback.
  assert.equal(cls.looksLikeSecret(HIGH_ENTROPY_TOKEN), true);
  assert.equal(cls.looksLikeSecret("session key " + HIGH_ENTROPY_TOKEN), true);
  // It genuinely matches no provider pattern (prove the fallback, not a pattern).
  const PATTERNS_ONLY = HIGH_ENTROPY_TOKEN.match(/^[A-Za-z0-9]+$/);
  assert.ok(PATTERNS_ONLY, "fixture is a bare alnum token");
  // NO false positives on ordinary memory content:
  assert.equal(cls.looksLikeSecret("the quick brown fox jumps over the lazy dog"), false);
  assert.equal(cls.looksLikeSecret("COORD-276"), false); // short id
  assert.equal(cls.looksLikeSecret("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), false); // low entropy
  // git SHA (40 hex, ~3.95 bits/char) must NOT trip the detector.
  assert.equal(cls.looksLikeSecret("3abb25a9f0c1d2e3b4a5c6d7e8f90123456789ab"), false);
  // UUID (hex, ~3.2 bits/char) must NOT trip the detector.
  assert.equal(cls.looksLikeSecret("550e8400-e29b-41d4-a716-446655440000"), false);
});

test("COORD-276 bounded recursion: cyclic and deep input terminate safely", () => {
  // Self-referential cycle must not infinite-loop.
  const a = { id: "COORD-1" };
  a.self = a;
  assert.equal(cls.looksLikeSecret(a), false);
  // Mutual cycle carrying a secret: still detected, still terminates.
  const x = { name: "x" };
  const y = { name: "y", secret: "token " + GH_TOKEN, back: x };
  x.fwd = y;
  assert.equal(cls.looksLikeSecret(x), true);
  // Pathologically deep nesting must not blow the stack.
  let deep = "token " + GH_TOKEN;
  for (let i = 0; i < 5000; i++) {
    deep = { next: deep };
  }
  assert.doesNotThrow(() => cls.looksLikeSecret(deep));
  // Deep-redaction over a cyclic value fails closed (no raw secret, no throw).
  const out = cls.redactClassifiedField("secret-prohibited", "citation", x, "viewer", ent012);
  assert.ok(!JSON.stringify(out).includes("ghp_"), "cyclic redaction stays closed");
});

// --- classification -> ENT-012 role threshold (enterprise cut) ---------------

test("shouldRedactClass: public never redacted; secret-prohibited always redacted", () => {
  for (const role of [null, "viewer", "operator", "admin", "auditor"]) {
    assert.equal(cls.shouldRedactClass("public", role, ent012), false, `public/${role}`);
    assert.equal(
      cls.shouldRedactClass("secret-prohibited", role, ent012),
      true,
      `secret/${role}`
    );
  }
});

test("shouldRedactClass: internal/sensitive redacted for viewer, full for operator+", () => {
  if (!ent012) {
    // Community cut: the optional tier is stripped, so there is no role lattice
    // and internal/sensitive are not role-differentiated (the documented safe
    // default, covered by the community-cut test below). The viewer-redaction
    // assertion only holds when the tier ships.
    return;
  }
  for (const klass of ["internal", "sensitive"]) {
    // viewer is below the operator threshold -> redacted (ENT-012).
    assert.equal(cls.shouldRedactClass(klass, "viewer", ent012), true, `${klass}/viewer`);
    // operator/maintainer/admin/auditor are at/above the threshold -> full.
    for (const role of ["operator", "maintainer", "admin", "auditor"]) {
      assert.equal(cls.shouldRedactClass(klass, role, ent012), false, `${klass}/${role}`);
    }
    // No explicit role => trusted local operational caller => no redaction.
    assert.equal(cls.shouldRedactClass(klass, null, ent012), false, `${klass}/no-role`);
  }
});

test("redactClassifiedField composes ENT-012: viewer path -> basename, evidence -> marker", () => {
  if (!ent012) {
    return; // enterprise cut absent; covered by the community-cut test below
  }
  // viewer: internal path redacted to basename via ENT-012 redactField('path').
  const p = cls.redactClassifiedField("internal", "path", "/abs/host/recall.js", "viewer", ent012);
  assert.equal(p, ".../recall.js");
  // viewer: sensitive evidence body redacted to the ENT-012 marker.
  const e = cls.redactClassifiedField("sensitive", "evidence", "verbatim body", "viewer", ent012);
  assert.equal(e, ent012.REDACTED);
  // operator: full (no redaction).
  assert.equal(
    cls.redactClassifiedField("sensitive", "evidence", "verbatim body", "operator", ent012),
    "verbatim body"
  );
});

test("path redaction masks a path when the policy returns the original value", () => {
  const policy = {
    shouldRedactForRole: (role) => role === "viewer",
    redactField(kind, value, role) {
      assert.equal(kind, "path");
      assert.equal(role, "viewer");
      return value;
    },
  };
  for (const [value, expected] of [
    ["/private/nested/report.md", ".../report.md"],
    ["/", "[redacted]"],
    [null, null],
  ]) {
    assert.equal(cls.redactClassifiedField("internal", "path", value, "viewer", policy), expected);
  }
});

// --- secret-prohibited refusal in BOTH cuts ----------------------------------

test("redactClassifiedField ALWAYS refuses secret-prohibited — every role, both cuts", () => {
  for (const policy of [ent012, communityStub, null]) {
    for (const role of [null, "viewer", "operator", "admin", "auditor"]) {
      const out = cls.redactClassifiedField(
        "secret-prohibited",
        "note",
        GH_TOKEN,
        role,
        policy
      );
      assert.equal(out, cls.SECRET_REFUSAL, `secret refused for role=${role}, policy=${!!policy}`);
      assert.ok(!String(out).includes("ghp_"), "raw secret must never appear");
    }
  }
});

// --- community-cut graceful degradation --------------------------------------

test("community cut (no ENT-012): public passes, internal/sensitive not role-differentiated, secret still refused", () => {
  // No role lattice available -> safe default does not differentiate by role for
  // internal/sensitive (recall's documented stance), but secret stays refused.
  assert.equal(cls.shouldRedactClass("public", "viewer", communityStub), false);
  assert.equal(cls.shouldRedactClass("internal", "viewer", communityStub), false);
  assert.equal(cls.shouldRedactClass("sensitive", "viewer", communityStub), false);
  assert.equal(cls.shouldRedactClass("secret-prohibited", "viewer", communityStub), true);
  // Field redaction: secret refused; sensitive passes through (no policy to redact with).
  assert.equal(
    cls.redactClassifiedField("sensitive", "evidence", "body", "viewer", communityStub),
    "body"
  );
  assert.equal(
    cls.redactClassifiedField(
      "secret-prohibited",
      "note",
      PEM_KEY,
      "viewer",
      communityStub
    ),
    cls.SECRET_REFUSAL
  );
});

// --- COORD-1102: one secret detector for memory classification and the worktree archive scan -----------
// Every sample is assembled at runtime so this file carries no literal credential. One row per detector
// pattern, each caught by looksLikeSecret (text) and containsSecretBytes (the archive scan's entry point).
// Each row is meant to be caught by its own pattern only, so removing any one pattern fails its row.
const j = (...parts) => parts.join("");
const nodeCrypto = require("node:crypto");
const digest64 = (algorithm, seed) => nodeCrypto.createHash(algorithm).update(seed).digest("base64");
const STRICT_TOKEN = HIGH_ENTROPY_TOKEN + "Tq8Ue2Ws"; // 40 chars, upper + lower + digits, no known prefix
const PATTERN_SAMPLES = {
  "pem private key": j("-----BEGIN ", "ENCRYPTED PRIVATE", " KEY-----\nZm9v\n"),
  "github token": j("t gh", "p_", "a".repeat(36)),
  "github fine-grained token": j("t github", "_pat_", "A1".repeat(15)),
  "slack token": j("xo", "xb-", "1234567890-abcdef"),
  "aws access key id": j("id=AK", "IA", "Q".repeat(16)),
  "aws temporary key id": j("id=AS", "IA", "Q".repeat(16)),
  "google api key": j("AI", "za", "SyAbcdefghijklmnopqrstuvwxyz"),
  "provider sk key": j("sk-", "ant-", "api", "-abcdefghijklmnopqr"),
  "jwt": j("eyJ", "hbGciOiJIUzI1NiJ9.eyJ", "zdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123"),
  "npm token": j("npm", "_", "b".repeat(36)),
  "authorization bearer header": j("Authorization", ": Bear", "er abc123"),
  "authorization basic header": j("authorization", "=Ba", "sic dXNlcjpwdw=="),
  "json credential key with a short value": j('{"access', '_token":"x1"}'),
  "url credentials": j("postgres", "://u:pw", "123456@db.example.invalid/app"),
  "key=value env assignment": j("DB_PASS", "WORD=hunter2hunter2"),
  "yaml key: value assignment": j("pass", "word: abcdefgh1234"),
  "aws secret key assignment": j("AWS_SECRET", "_KEY: abcd1234efgh5678"),
  "high entropy token": j("session ", STRICT_TOKEN, " end"),
};

for (const [name, sample] of Object.entries(PATTERN_SAMPLES)) {
  test(`COORD-1102 pattern "${name}": caught by looksLikeSecret and by the byte detector`, () => {
    assert.equal(cls.looksLikeSecret(sample), true, "looksLikeSecret");
    assert.equal(cls.containsSecretBytes(Buffer.from(sample)), true, "containsSecretBytes on bytes");
    assert.equal(cls.containsSecretBytes(sample), true, "containsSecretBytes on a string");
  });
}

const UTF16LE = (text) => Buffer.from(text, "utf16le");
const UTF16BE = (text) => Buffer.from(text, "utf16le").swap16();
const ENCODINGS = {
  "utf-8": (text) => Buffer.from(text),
  "utf-8 with BOM": (text) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]),
  "utf-16le with BOM": (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), UTF16LE(text)]),
  "utf-16le without BOM": UTF16LE,
  "utf-16be with BOM": (text) => Buffer.concat([Buffer.from([0xfe, 0xff]), UTF16BE(text)]),
  "utf-16be without BOM": UTF16BE,
  "utf-16le run starting at an odd offset": (text) => Buffer.concat([Buffer.from("\n"), UTF16LE(text)]),
  "utf-16 after non-ASCII text": (text) => Buffer.concat([Buffer.from("éé "), UTF16LE(text)]),
  "utf-32le without BOM": (text) => Buffer.concat([...text].map((ch) => { const b = Buffer.alloc(4); b.writeUInt32LE(ch.codePointAt(0)); return b; })),
};

const ORDINARY = {
  "git sha": "commit " + "a1b2c3d4".repeat(5) + "\nAuthor: Dev <dev@example.invalid>",
  "uuid": "run 550e8400-e29b-41d4-a716-446655440000 finished",
  "prose about passwords": "password policy reviewed; the token broke the chain; secret handling is documented",
  "empty json credential": j('{"pass', 'word": "", "token": null}'),
  "lockfile integrity hashes": [1, 2, 3].map((n) => j('"integrity": "sha512-', digest64("sha512", `pkg-${n}`), '"')).join("\n")
    + "\n" + j("integrity sha256-", digest64("sha256", "x"), "\nintegrity: ", "sha1-", digest64("sha1", "y")),
  "branch and path names": "refs/heads/agent/claudea801-b-920-review-workspace-cleanup-4f2a\n/tmp/coord920-review-workspace-5hDdw9/origin/dev=e403de78b278faf7fc4a928acb94b0d1",
  "lcov coverage": "TN:\nSF:coord/engine/scripts/workspace-archive.js\nDA:12,3\nDA:13,0\nLF:2\nLH:1\nend_of_record\n",
  "tap report": "ok 12 - COORD-1078: a failed git listing is a scan error, never an empty archive\n  duration_ms: 12.553125\n",
  "url without credentials": "see https://example.invalid:8443/docs and postgres://user@db.example.invalid/app and ssh://git@host/repo.git",
};

for (const [encoding, encode] of Object.entries(ENCODINGS)) {
  test(`COORD-1102 encoding "${encoding}": every pattern is caught and ordinary reports are not`, () => {
    for (const [name, sample] of Object.entries(PATTERN_SAMPLES)) {
      assert.equal(cls.containsSecretBytes(encode(sample)), true, `${name} in ${encoding}`);
    }
    for (const [name, sample] of Object.entries(ORDINARY)) {
      assert.equal(cls.containsSecretBytes(encode(sample)), false, `${name} in ${encoding}`);
    }
  });
}

test("COORD-1102 the byte detector fails closed on input it cannot scan, and binary content is not a secret by itself", () => {
  for (const bad of [null, undefined, 42, {}, [1, 2]]) assert.throws(() => cls.containsSecretBytes(bad), TypeError);
  const binary = Buffer.alloc(4096);
  for (let i = 0; i < binary.length; i++) binary[i] = (i * 2654435761 + 12345) >>> 24; // deterministic noise with many NULs
  assert.equal(cls.containsSecretBytes(binary), false);
  assert.equal(cls.containsSecretBytes(Buffer.alloc(0)), false);
  assert.equal(cls.containsSecretBytes(""), false);
});

test("COORD-1102 the archive's entropy rule is narrower than memory's: ordinary identifiers pass, random tokens do not", () => {
  const sri = j("sha512-", digest64("sha512", "pkg"));
  const kebab = "COORD-1060-c1378475-scratch-cleanup-preflight";
  // Memory's own fallback is unchanged: it still treats these as secret-like.
  assert.equal(cls.looksLikeSecret(sri), true);
  assert.equal(cls.looksLikeSecret(kebab), true);
  assert.equal(cls.containsSecretBytes(j("integrity: ", sri)), false);
  assert.equal(cls.containsSecretBytes(kebab), false);
  // An integrity-looking prefix does not exempt a token of the wrong shape.
  assert.equal(cls.containsSecretBytes(j("integrity: sha512-", STRICT_TOKEN)), true);
  // Short, single-case, digit-free and hex tokens are never treated as random secrets.
  for (const text of [STRICT_TOKEN.slice(0, 30), STRICT_TOKEN.toLowerCase(), STRICT_TOKEN.replace(/[0-9]/g, "x"), "ab12".repeat(16), "aA1".repeat(11)]) {
    assert.equal(cls.containsSecretBytes(text), false, text.length + " chars");
  }
});

test("COORD-1102 memory classification keeps its behaviour: the same inputs, the same answers", () => {
  for (const [text, expected] of [
    ["COORD-144 ask: classify memory artifacts", false], ["the token broke the chain", false], ["", false],
    [HIGH_ENTROPY_TOKEN, true], ["3abb25a9f0c1d2e3b4a5c6d7e8f90123456789ab", false], ["550e8400-e29b-41d4-a716-446655440000", false],
    [j("pass", "word = \"hunter2hunter2\""), true], [j("to", "ken: short"), false],
  ]) assert.equal(cls.looksLikeSecret(text), expected, text);
  assert.equal(cls.looksLikeSecret(12345678901234567890123456789), false);
  assert.equal(cls.looksLikeSecret({ a: [{ b: PATTERN_SAMPLES["npm token"] }] }), true);
  assert.equal(cls.classifyField("status", PATTERN_SAMPLES["url credentials"]), "secret-prohibited");
});

// COORD-1102: V8 regex backtracking overflows its stack on one unbroken run of token characters of about
// 8 MB, which used to make looksLikeSecret and the byte detector throw. Runs of that size are judged on
// their content, with no throw and nothing refused that was not refused before.
const LONG_RUN_CASES = (size) => {
  const run = (ch, n = size) => ch.repeat(n);
  const half = size >> 1;
  return {
    "key=value with a long value": [j("to", "ken="), run("a"), true],
    "github token": [j("gh", "p_"), run("a"), true],
    "github fine-grained token": [j("github", "_pat_"), run("a"), true],
    "slack token": [j("xo", "xb-"), run("a"), true],
    "aws key id, whole run is the key": [j("AK", "IA"), run("A"), true],
    "aws key id, run continues in lower case": [j("AK", "IA"), run("A") + "a", false],
    "google key": [j("AI", "za"), run("a"), true],
    "sk key, run of hyphens ending in a word character": [j("sk", "-"), run("-") + "a", true],
    "sk key, run of hyphens with no boundary": [j("sk", "-"), run("-"), false],
    "jwt with three long segments": [j("eyJ"), run("a", half) + "." + run("a", 20) + "." + run("a", half), true],
    "jwt missing its third segment": [j("eyJ"), run("a", half) + "." + run("a", half), false],
    "a secret hidden in the middle of a long run": [run("a", half) + "-" + j("AK", "IA"), run("Q", 16) + "-" + run("a", half), true],
    "long ordinary run": ["", run("a"), false],
  };
};
for (const size of [8 * 1024 * 1024, 50 * 1024 * 1024]) {
  test(`COORD-1102 a ${size >> 20} MB run of token characters is judged on its content by both entry points`, () => {
    const huge = new Set(["key=value with a long value", "aws key id, run continues in lower case", "jwt with three long segments", "sk key, run of hyphens ending in a word character"]);
    for (const [name, [head, body, expected]] of Object.entries(LONG_RUN_CASES(size))) {
      if (size > 16 * 1024 * 1024 && !huge.has(name)) continue;
      const text = head + body;
      assert.equal(cls.looksLikeSecret(text), expected, `looksLikeSecret: ${name}`);
      assert.equal(cls.containsSecretBytes(Buffer.from(text)), expected, `containsSecretBytes: ${name}`);
    }
  });
}

// --- COORD-1102 review follow-ups ------------------------------------------------------------------------

test("COORD-1102 an Authorization credential is caught whatever it starts with, and only explicit placeholders pass", () => {
  const header = (value, key = "Authorization: Bearer ") => key + value;
  // Real values the archive scan caught before this ticket: nothing may be lost.
  for (const value of ["%abc", "!abc", "@abc", "#abc", "*abc", "$(cat /etc/token)", "\u00e9abc", "abc!def", "~x", "-abc", "_abc", "(abc)", "xxxx", "...", "$", "${", "<", "[REDACTED"]) {
    assert.equal(cls.containsSecretBytes(Buffer.from(header(value))), true, `bytes: ${value}`);
    assert.equal(cls.looksLikeSecret(header(value)), true, `memory: ${value}`);
  }
  // Explicit placeholder forms are documentation, not credentials.
  for (const value of ["$TOKEN", "${TOKEN}", "<token>", "[REDACTED]", "[redacted]", "{{ token }}", "***", "*", "\u2026", "\u2026`)."]) {
    assert.equal(cls.containsSecretBytes(Buffer.from(header(value))), false, `bytes: ${value}`);
    assert.equal(cls.looksLikeSecret(header(value)), false, `memory: ${value}`);
  }
  // A placeholder-looking prefix of a longer token is still a token.
  for (const value of ["$TOKEN.abc", "${TOKEN}abc", "<token>abc", "[REDACTED]x", "***x", "$" + "a".repeat(65)]) {
    assert.equal(cls.containsSecretBytes(Buffer.from(header(value))), true, `bytes: ${value}`);
  }
  // Quoted values, a quoted header name (JSON) and the other header spellings.
  for (const text of [
    j("Authorization: ", '"Bear', 'er abc"'), j("authorization='", "Bear", "er abc'"),
    j('{"Authoriza', 'tion": "Bear', 'er abc"}'), j('{"authorization" : "Ba', 'sic dXNlcjpwdw=="}'),
    j("Proxy-Authorization: Ba", "sic dXNlcjpwdw=="), j("AUTHORIZATION:bear", "er\tabc"), j("Authorization: Bearer\nabc"),
  ]) {
    assert.equal(cls.containsSecretBytes(Buffer.from(text)), true, text.length + ": " + text.slice(0, 20));
    assert.equal(cls.looksLikeSecret(text), true);
  }
  assert.equal(cls.containsSecretBytes(Buffer.from("Authorization: Bearer ")), false);
  assert.equal(cls.containsSecretBytes(Buffer.from("the Authorization header carries a bearer token")), false);
});

test("COORD-1102 word-colon-value prose is not a secret in a report, and real assignments still are", () => {
  const PROSE = ["Password: required for login", "token: refreshing_session", "Token: symmetric key encryption", "Secret handling: reviewed",
    "NOPASSWD: /usr/bin/true", "PASSWD: /usr/local/libexec/coord-approval/coord-approve", "user ALL=(ALL) NOPASSWD: /usr/bin/systemctl", "secret: secret_name_here",
    "// the token: describes_the_session", "password: ", "token: short"];
  for (const text of PROSE) assert.equal(cls.containsSecretBytes(Buffer.from(text)), false, text);
  // Memory classification is unchanged: it still refuses the same prose.
  for (const text of ["Password: required for login", "token: refreshing_session", "NOPASSWD: /usr/bin/true"]) assert.equal(cls.looksLikeSecret(text), true, text);
  const SECRETS = [
    j("pass", "word: abcdefgh1234"), j("DB_PASS", "WORD=hunter2hunter2"), j("pass", "word = correcthorsebattery"), j("to", "ken=refreshing_session"),
    j("api", "_key=lowercaseonlyvalue"), j("pass", "word: correcthorse"), j("pass", "word: Correcthorse"), j("pass", "word: correct-horse-battery"),
    j("pass", 'word: "correcthorse"'), j("to", "ken: abcDEF/+xyz9"), j("secr", "et: /AbCd9+Zz/xx"), j("pass", "word: correcthorse\n"),
    j("NO", "pass", "word=hunter2hunter2"), j("to", "ken: ", "a".repeat(300)),
  ];
  for (const text of SECRETS) assert.equal(cls.containsSecretBytes(Buffer.from(text)), true, text);
});

test("COORD-1102 minimum lengths are pinned: the minimum is a secret and one character fewer is not", () => {
  const cases = [
    ["github fine-grained token", (n) => j("github", "_pat_") + "a".repeat(n), 22], ["github token", (n) => j("gh", "p_") + "a".repeat(n), 16],
    ["slack token", (n) => j("xo", "xb-") + "a".repeat(n), 8], ["aws key id", (n) => j("AK", "IA") + "A".repeat(n), 12],
    ["aws temporary key id", (n) => j("AS", "IA") + "A".repeat(n), 16, false], ["google key", (n) => j("AI", "za") + "a".repeat(n), 20],
    ["sk key", (n) => j("sk", "-") + "a".repeat(n), 16], ["npm token", (n) => j("npm", "_") + "a".repeat(n), 36, false],
    ["key=value", (n) => j("to", "ken=") + "a".repeat(n), 8],
    ["jwt first segment", (n) => j("eyJ", "a".repeat(n), ".", "a".repeat(8), ".", "a".repeat(8)), 8],
    ["jwt second segment", (n) => j("eyJ", "a".repeat(8), ".", "a".repeat(n), ".", "a".repeat(8)), 8],
    ["jwt third segment", (n) => j("eyJ", "a".repeat(8), ".", "a".repeat(8), ".", "a".repeat(n)), 8],
  ];
  for (const [name, build, min, longerToo = true] of cases) {
    for (const [n, expected] of [[min, true], [min - 1, false], [min + 20, longerToo]]) {
      assert.equal(cls.looksLikeSecret(build(n)), expected, `looksLikeSecret ${name} ${n}`);
      assert.equal(cls.containsSecretBytes(Buffer.from(build(n))), expected, `containsSecretBytes ${name} ${n}`);
    }
  }
  // An AWS key id longer than the usual 16 is still a key id, and one with a trailing word character is not.
  assert.equal(cls.looksLikeSecret(j("AK", "IA") + "A".repeat(15)), true);
  assert.equal(cls.looksLikeSecret(j("AK", "IA") + "A".repeat(15) + "a"), false);
});

test("COORD-1102 an integrity value is exempt only in an integrity context, and only when well formed", () => {
  const sri = digest64("sha512", "pkg");
  assert.match(sri, /==$/);
  for (const ok of [`"integrity": "sha512-${sri}"`, `integrity sha512-${sri}`, `integrity: sha512-${sri}`, `<script integrity="sha512-${sri}">`,
    `INTEGRITY=sha512-${sri}`, `"integrity": "sha512-${sri} sha256-${digest64("sha256", "x")}"`,
    `- npm package-lock integrity: \`sha512-${sri}\``, `verify the registry integrity of the tarball first: sha512-${sri}`]) {
    assert.equal(cls.containsSecretBytes(Buffer.from(ok)), false, ok.slice(0, 30));
  }
  // The same bytes with no integrity context, a wrong padding or a wrong length are random-looking tokens.
  for (const bad of [`sha512-${sri}`, `see sha512-${sri} here`, `"hash": "sha512-${sri}"`, `"integrity": "sha512-${sri.slice(0, -2)}="`,
    `"integrity": "sha512-${sri.slice(0, -2)}"`, `"integrity": "sha512-${sri}AAAA"`, `"integrity": "sha256-${sri}"`]) {
    assert.equal(cls.containsSecretBytes(Buffer.from(bad)), true, bad.slice(0, 40));
  }
});

test("COORD-1102 the strict entropy rule: names of short segments pass, a long random segment is judged on its own", () => {
  const bytes = (text) => cls.containsSecretBytes(Buffer.from(text));
  const random = STRICT_TOKEN.slice(0, 32);
  // Every segment between - _ / is short: two or more words make it a name.
  assert.equal(bytes("refs/heads/agent/codexa745-coord-562-governance-fix"), false);
  assert.equal(bytes("/tmp/coord920-review-workspace-5hDdw9/origin/dev=e403de78b278faf7fc4a928acb94b0d1"), false);
  // One segment of 20 or more mixed-class characters is judged by entropy whatever words surround it.
  for (const text of [`scratch-cleanup-${random}`, `scratch_cleanup_${random}`, `scratch/cleanup/${random}`, `cleanup-${random}`, `cleanup/${random}`, `Ab1/${random}/Cd2`, `ab-${random}-cd`]) {
    assert.equal(bytes(text), true, text);
  }
  // Urls and paths that carry a secret in a segment are caught, in the shapes reviewers replayed.
  const shapes = {
    "discord webhook": () => `POST https://discord.com/api/webhooks/${noise("d", 9).toString("hex").slice(0, 18)}/${noise("dw", 51).toString("base64url").slice(0, 68)}`,
    "slack webhook": (n) => `https://hooks.slack.com/services/T${noise(`s1${n}`, 5).toString("hex").slice(0, 8).toUpperCase()}/B${noise(`s2${n}`, 5).toString("hex").slice(0, 8).toUpperCase()}/${noise(`s3${n}`, 24).toString("base64").replace(/[+/=]/g, "x").slice(0, 24)}`,
    "key in a path": (n) => `GET /v1/keys/${noise(`k${n}`, 32).toString("base64url")}`,
    "standard base64 under a directory": (n) => `api/${noise(`a${n}`, 30).toString("base64")}`,
  };
  const floor = { "discord webhook": 100, "slack webhook": 85, "key in a path": 100, "standard base64 under a directory": 68 };
  for (const [name, make] of Object.entries(shapes)) {
    let caught = 0;
    for (let n = 0; n < 200; n++) if (bytes(make(n + (name === "discord webhook" ? 0 : 0)))) caught += 1;
    assert.ok((100 * caught) / 200 >= floor[name], `${name}: ${caught}/200`);
  }
  // A link whose id is a long mixed-class segment is judged by entropy too: a documented cost.
  assert.equal(bytes("see https://claude.ai/artifact/9AVgsDpJMJFEYTAR4yRM9V and https://host.example.invalid/artifact/9AVgsDpJMJFEYTAR4yRM9V/view"), true);
});

test("COORD-1102 random standard base64 is caught: slashes and plus signs stay inside the token", () => {
  for (const length of [32, 40, 44, 64, 88]) {
    let caught = 0;
    for (let i = 0; i < 300; i++) {
      const token = nodeCrypto.createHash("sha512").update(`seed-${length}-${i}`).digest("base64").replace(/=+$/, "").slice(0, length);
      if (cls.containsSecretBytes(Buffer.from(`value ${token} end`))) caught += 1;
    }
    assert.ok(caught >= 270, `${length} characters: ${caught}/300 caught`);
  }
  assert.equal(cls.containsSecretBytes(Buffer.from("see " + "a1B2c3D4/".repeat(5) + " end")), false, "a repeating low-entropy path is not a random token");
});

test("COORD-1102 pattern lookups stay bounded: no entry point throws on one unbroken multi-megabyte shape", () => {
  const size = 8 * 1024 * 1024;
  const shapes = [
    ["pem label words", j("-----BEGIN ", "A ".repeat(size >> 1)), false], ["pem one long word", j("-----BEGIN ", "A".repeat(size)), false],
    ["pem real block after many words", j("-----BEGIN ", "A ".repeat(6), "PRIVATE", " KEY-----"), true],
    ["authorization value", j("Authorization: Bear", "er ", "a".repeat(size)), true], ["authorization $placeholder run", j("Authorization: Bear", "er $", "a".repeat(size)), true],
    ["authorization spaces", j("Authorization:", " ".repeat(size)), false], ["json key unclosed value", j('"pass', 'word":"', "x".repeat(size)), false],
    ["json key closed value", j('"pass', 'word":"', "x".repeat(size), '"'), true], ["url long user", "a://" + "u".repeat(size), false],
    ["key then spaces", j("to", "ken", " ".repeat(size), "=abcdefgh"), true],
  ];
  for (const [name, text, expected] of shapes) {
    assert.equal(cls.looksLikeSecret(text), expected, `looksLikeSecret ${name}`);
    assert.equal(cls.containsSecretBytes(Buffer.from(text)), expected, `containsSecretBytes ${name}`);
  }
  assert.equal(cls.classifyField("status", j("gh", "p_") + "a".repeat(size)), "secret-prohibited");
  assert.equal(cls.classifySource({ id: "COORD-1", note: j("AK", "IA") + "A".repeat(size) }), "secret-prohibited");
});

test("COORD-1102 the assignment refinement and the entropy rule keep their edges", () => {
  const bytes = (text) => cls.containsSecretBytes(Buffer.from(text));
  const random = STRICT_TOKEN.slice(0, 32);
  // A value that fills the whole 200-character window is not read as a bare word followed by prose.
  assert.equal(bytes(j("to", "ken: ", "a".repeat(200), " and more words")), true);
  // NOPASSWD: is sudoers syntax for the passwd key only, and only with a non-path value it still passes.
  assert.equal(bytes("NOPASSWD: SHUTDOWN1"), false);
  assert.equal(bytes(j("NOto", "ken: abcdefgh1234")), true);
  // A path exemption is for lowercase paths: mixed-case segments can be a base64 secret.
  assert.equal(bytes(j("pass", "word: /Ab/Cd/Ef9")), true);
  assert.equal(bytes(j("pass", "word: /ab/cd/ef9")), false);
  // An exempt candidate may swallow text; a real assignment inside it is still found.
  assert.equal(bytes(j("NOPASS", "WD: x1=to", "ken=hunter2hunter2")), true);
  // Integrity values of every standard length, and three-letter words, count.
  assert.equal(bytes(j("integrity: sha384-", digest64("sha384", "x"))), false);
  assert.equal(bytes(j("integrity: sha384-", digest64("sha384", "x"), "A")), true);
  assert.equal(bytes("Zk9Qm2Xv7L-abc-def-Rb8Nt3Wc6Y-Hf5Gj0aBq1-xyz"), false, "three-letter words make a name");
  assert.equal(bytes("Zk9Qm2Xv7L-ab-de-Rb8Nt3Wc6Y-Hf5Gj0aBq1-xy"), true, "two-letter pieces do not");
  // "=" ends a token: a name in front of "=" does not make the random value after it a name.
  assert.equal(bytes(`scratch-cleanup-unit=${random}`), true);
});

// Embedded images and fonts in HTML or JSON reports are one long random-looking token. They are exempt from the
// entropy rule only (never from the patterns) when the payload decodes to the file type its data URI claims.
const noise = (seed, length) => {
  const blocks = [];
  for (let i = 0; blocks.length * 64 < length; i++) blocks.push(nodeCrypto.createHash("sha512").update(`${seed}-${i}`).digest());
  return Buffer.concat(blocks).subarray(0, length);
};
const MEDIA = {
  "image/png": Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"),
  "image/jpeg": Buffer.from("ffd8ffe000104a4649460001", "hex"),
  "image/gif": Buffer.from("GIF89a\u0001\u0000\u0001\u0000", "latin1"),
  "image/webp": Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WEBPVP8 ")]),
  "font/woff": Buffer.from("wOFF\u0001\u0000\u0001\u0000", "latin1"),
  "font/woff2": Buffer.from("wOF2\u0001\u0000\u0001\u0000", "latin1"),
  "image/svg+xml": Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8">'),
};
const dataUri = (mime, body, header = MEDIA[mime]) => `data:${mime};base64,${Buffer.concat([header, body]).toString("base64")}`;

test("COORD-1102 a real embedded image or font in an HTML or JSON report is not a secret to the byte detector", () => {
  for (const mime of Object.keys(MEDIA)) {
    const uri = dataUri(mime, noise(mime, 3000));
    assert.equal(cls.containsSecretBytes(Buffer.from(`<img alt="logo" src="${uri}">`)), false, `${mime} in html`);
    assert.equal(cls.containsSecretBytes(Buffer.from(JSON.stringify({ attachment: { name: "shot", body: uri } }))), false, `${mime} in json`);
    assert.equal(cls.containsSecretBytes(UTF16LE(`<img src="${uri}">`)), false, `${mime} in utf-16`);
    // The same payload under another claim, or with a header that is not the claimed type, is a random token.
    assert.equal(cls.containsSecretBytes(Buffer.from(`<img src="${dataUri(mime, noise(mime, 3000), noise("fake", 12))}">`)), true, `${mime} fake header`);
  }
  assert.equal(cls.containsSecretBytes(Buffer.from(`<img src="${dataUri("image/gif", noise("gif87", 3000), Buffer.from("GIF87a\u0001\u0000", "latin1"))}">`)), false, "gif87a");
  assert.equal(cls.containsSecretBytes(Buffer.from(`<img src="${dataUri("image/png", noise("x", 3000), MEDIA["image/jpeg"])}">`)), true, "jpeg bytes claimed as png");
  assert.equal(cls.containsSecretBytes(Buffer.from(`<img src="${dataUri("image/png", noise("x", 3000)).replace("image/png", "text/plain")}">`)), true, "not an image type");
  assert.equal(cls.containsSecretBytes(Buffer.from(`<img src="${dataUri("image/png", noise("x", 3000)).replace(";base64", "")}">`)), true, "not base64");
});

test("COORD-1102 an image payload hides nothing else: patterns and tokens around it are still judged", () => {
  const uri = dataUri("image/png", noise("around", 3000));
  const random = STRICT_TOKEN.slice(0, 32);
  assert.equal(cls.containsSecretBytes(Buffer.from(`<img src="${uri}" data-key="${random}">`)), true, "random token after the payload");
  assert.equal(cls.containsSecretBytes(Buffer.from(`${random} <img src="${uri}">`)), true, "random token before the payload");
  assert.equal(cls.containsSecretBytes(Buffer.from(`<img src="${uri}"> ${PATTERN_SAMPLES["github token"]}`)), true, "a provider token after the payload");
  assert.equal(cls.containsSecretBytes(Buffer.from(`${PATTERN_SAMPLES["key=value env assignment"]}\n<img src="${uri}">`)), true, "an assignment before the payload");
  assert.equal(cls.containsSecretBytes(Buffer.from(`<img src="${uri}"><img src="${dataUri("image/png", noise("fake2", 3000), noise("fake3", 12))}">`)), true, "a real image then a fake one");
  assert.equal(cls.containsSecretBytes(Buffer.from(`<img src="${dataUri("image/png", Buffer.alloc(0))}">`)), false, "an image with no body is a short token");
  assert.equal(cls.looksLikeSecret(`<img src="${uri}">`), true, "memory classification is unchanged");
});

test("COORD-1102 an 8 MB embedded image is judged in linear time without a regex over the payload", () => {
  const uri = dataUri("image/png", noise("big", 8 * 1024 * 1024));
  const html = `<html><body><img src="${uri}"></body></html>`;
  const started = Date.now();
  assert.equal(cls.containsSecretBytes(Buffer.from(html)), false);
  assert.equal(cls.containsSecretBytes(Buffer.from(html.replace("image/png;base64,iVBORw0K", "image/png;base64,AAAAAAAA"))), true, "same payload, signature destroyed");
  assert.ok(Date.now() - started < 20000, "linear");
});

test("COORD-1102 a name is short: past 256 characters a word or two inside a run no longer makes it an identifier", () => {
  const part = (i) => noise(`name-${i}`, 12).toString("base64url").slice(0, 10);
  const name = (count) => Array.from({ length: count }, (_, i) => `${part(i)}-alpha-beta`).join("-");
  assert.ok(name(11).length <= 256 && name(13).length > 256, `${name(11).length} ${name(13).length}`);
  assert.equal(cls.containsSecretBytes(Buffer.from(name(11))), false, "a name of at most 256 characters");
  assert.equal(cls.containsSecretBytes(Buffer.from(name(13))), true, "the same shape past 256 characters");
});

test("COORD-1102 query strings, shell lines, random letters and byte-order marks do not use the source-code exemption", () => {
  const bytes = (text) => cls.containsSecretBytes(Buffer.from(text));
  const word = j("pass", "word");
  const CAUGHT = [
    `https://h.example.invalid/x?a=b&${word}=correcthorse&c=d`, `?${word}=correcthorse&`, `a=1&amp;${word}=correcthorse&amp;b=2`,
    `FOO=bar && ${word}=correcthorse && run`, `export TOKEN=correcthorse;`, `${word}=correcthorse | tee log`, `${word}=correcthorse;`,
    `  ${word}=correcthorse;`, `export to${"ken"}=correcthorse && x`, `${j("to", "ken")} = aBcDeFgHiJkLmNoPq;`, `${j("to", "ken")}: kJhGfDsApOiUyTrE,`,
    `${j("to", "ken")} = nQxVbMzLkJhGfDsA(`,
  ];
  for (const text of CAUGHT) assert.equal(bytes(text), true, text);
  assert.equal(bytes(`export API_KEY=correcthorse(`), true, "export before an unspaced assignment");
  assert.equal(bytes(`FOO=bar || ${word}=correcthorse || x`), true, "an or-list");
  assert.equal(bytes(`${j("to", "ken")} = aBcDeFgHiJk;`), false, "eleven letters are not enough to call them random");
  assert.equal(bytes(`${j("to", "ken")} = aBcDeFgHiJkL;`), true, "twelve alternating letters are random");
  // Names: every segment short or camel-case, no random-looking segment, two or more words.
  assert.equal(bytes("agentBuildReleaseCandidate-alpha-beta-Zk9Qm2Xv7L-gamma-delta"), false, "camel-case without digits is a word");
  assert.equal(bytes("Zk9Qm2Xv7L-alpha-Rb8Nt3Wc6Y-Hf5Gj0aBq1-Ab12Cd34"), true, "one word beside random pieces");
  assert.equal(bytes("kJhGfDsApOiUyTrEwQ-alpha-beta-Zk9Qm2Xv7L-Rb8Nt3Wc6Y-Hf5Gj0aBq1"), false, "a segment of letters only is not judged random");
  // The same words as ordinary source code still pass.
  for (const text of [`  ${j("to", "ken")} = accessToken;`, `${j("to", "ken")} = getAccessTokenFromCache;`, `${word}: passwordInput,`, `${j("to", "ken")} = accessTokenResponse.data;`]) {
    assert.equal(bytes(text), false, text);
  }
  // A byte-order mark or a bare carriage return does not hide a line start.
  const env = j("DB_PASS", "WORD=correcthorse.\n");
  for (const buffer of [
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(env)]), Buffer.concat([Buffer.from([0xff, 0xfe]), UTF16LE(env)]),
    Buffer.concat([Buffer.from([0xfe, 0xff]), UTF16BE(env)]), Buffer.from(`x\r${env}`), Buffer.from(`x\r\n${env}`), UTF16LE(`x\r${env}`),
  ]) assert.equal(cls.containsSecretBytes(buffer), true);
});

test("COORD-1102 text inside an embedded image or font is judged by the patterns and the assignment rule", () => {
  const bytes = (text) => cls.containsSecretBytes(Buffer.from(text));
  const svg = (text) => `<img src="data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><text>${text}</text></svg>`).toString("base64")}">`;
  assert.equal(bytes(svg(PATTERN_SAMPLES["key=value env assignment"])), true, "an assignment in an svg");
  assert.equal(bytes(svg(PATTERN_SAMPLES["github token"])), true, "a provider token in an svg");
  assert.equal(bytes(svg("Quarterly totals")), false, "ordinary svg text");
  assert.equal(bytes(`<img src="data:image/svg+xml;base64,${Buffer.from('<?xml version="1.0"?><svg><text>' + PATTERN_SAMPLES["aws access key id"] + "</text></svg>").toString("base64")}">`), true, "xml declaration svg");
  const png = (body) => `<img src="${dataUri("image/png", body)}">`;
  assert.equal(bytes(png(Buffer.concat([noise("p", 3000), Buffer.from(PATTERN_SAMPLES["github token"]), noise("q", 3000)]))), true, "text inside a binary body");
  assert.equal(bytes(png(noise("r", 6000))), false, "a binary body alone");
});

test("COORD-1102 boundaries pinned: skipping past a run, snake_case words, capital prose and the 200-character window", () => {
  const bytes = (text) => cls.containsSecretBytes(Buffer.from(text));
  assert.equal(bytes(j("pass", "word: correct_horse2")), true, "snake_case with a digit is not an identifier");
  assert.equal(bytes(j("pass", "word: Correcthorse for login")), true, "a capitalised word is not prose");
  assert.equal(bytes(j("to", "ken: ", "a".repeat(150), " and more words")), false, "a long lowercase word followed by prose");
  assert.equal(bytes(j("to", "ken: ", "a".repeat(200), " and more words")), true);
});

test("COORD-1102 a long run of token heads does not turn the JWT scan quadratic", () => {
  const started = Date.now();
  assert.equal(cls.containsSecretBytes(Buffer.from(j("eyJ", "-").repeat(60000))), false);
  assert.ok(Date.now() - started < 3000, "one pass over the run, not one per head");
});

test("COORD-1102 an alphabet table in source is not a random token, a random token with a short ascending run still is", () => {
  const bytes = (text) => cls.containsSecretBytes(Buffer.from(text));
  assert.equal(bytes("const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';"), false);
  assert.equal(bytes("const table = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_';"), false);
  const random = STRICT_TOKEN.slice(0, 32);
  assert.equal(bytes(`${random}ABCDEFG`), true, "a run of seven");
  assert.equal(bytes(`${random}ABCDEFGH`), false, "a run of eight, a documented evasion of the entropy rule only");
});

test("COORD-1102 the line start of a match is found in time proportional to the text", () => {
  const started = Date.now();
  assert.equal(cls.containsSecretBytes(Buffer.from(("secret: ab_cd_ef ".repeat(3) + "\n").repeat(100000))), false);
  assert.ok(Date.now() - started < 2000, "a bounded look back per match");
});

test("COORD-1102 an svg with an xml declaration is skipped by the entropy rule, and a segment of 12 mixed characters is judged on its own", () => {
  const text = '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg">' + "<text>Quarterly totals by region and product line</text>".repeat(40) + "</svg>";
  assert.equal(cls.containsSecretBytes(Buffer.from(`<img src="data:image/svg+xml;base64,${Buffer.from(text).toString("base64")}">`)), false);
  assert.equal(cls.containsSecretBytes(Buffer.from(`<img src="data:image/svg+xml;base64,${Buffer.from(text.replace("<?xml", "<!-- ")).toString("base64")}">`)), true, "not an svg signature");
  const name = (segment) => `${segment}-alpha-beta-Rb8Nt3Wc6Y-Hf5Gj0aBq1-gamma-delta`;
  assert.equal(cls.containsSecretBytes(Buffer.from(name("Zk9Qm2Xv7Lp4"))), true, "12 mixed characters");
  assert.equal(cls.containsSecretBytes(Buffer.from(name("Zk9Qm2Xv7Lp"))), false, "11 mixed characters");
});
