"use strict";

// COORD-1105: direct coverage for the moved `agents recover-lease-registry` command layer.
// The public-CLI behaviour (signed approval, refusal digests, evidence) stays covered by the
// COORD-824 tests in agent-commands.test.js; these tests pin the parser and the wiring.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createLeaseRegistryRecovery } = require("./lease-registry-recovery.js");

function build(overrides = {}) {
  const calls = { journal: [], logged: [], recover: [] };
  const deps = {
    fail(message) { throw new Error(message); },
    state: { RUNTIME_DIR: "/runtime" },
    identityV2: {
      recoverRegistry(runtimeDir, request, hooks) {
        calls.recover.push({ runtimeDir, request, hooks });
        return { recovered: true };
      },
    },
    withGovernanceMutation(mutation, fn) { calls.mutation = mutation; return fn(); },
    withAgentStateLock(fn) { calls.locked = true; return fn(); },
    appendGovernanceEvent(event) { calls.journal.push(event); },
    ensureCurrentAgentIdentity(options) {
      calls.identityOptions = options;
      return { agent: { handle: "alice" }, session: { session_id: "s1" } };
    },
    readAgentsRegistry: () => [{ handle: "alice" }, { handle: "bob" }],
    ...overrides,
  };
  return { deps, calls, recovery: createLeaseRegistryRecovery(deps, () => null) };
}

test("COORD-1105 recover-lease-registry parser maps each flag to its option", () => {
  const { recovery } = build();
  assert.deepEqual(
    recovery.parseLeaseRecoveryFlags(["--registry", "r.json", "--expect-sha256", "abc", "--restore-from", "good.json",
      "--human-admin-override", "-- see ticket", "--approve-empty"]),
    { registry: "r.json", expectSha256: "abc", restoreFrom: "good.json", humanAdminOverride: "-- see ticket", approveEmpty: true });
});

test("COORD-1105 recover-lease-registry parser refuses unknown, repeated and valueless flags", () => {
  const { recovery } = build();
  assert.throws(() => recovery.parseLeaseRecoveryFlags(["--bogus"]),
    /agents recover-lease-registry: unknown argument "--bogus"\./);
  assert.throws(() => recovery.parseLeaseRecoveryFlags(["--registry", "a", "--registry", "b"]),
    /agents recover-lease-registry: --registry was given more than once; name each flag once\./);
  assert.throws(() => recovery.parseLeaseRecoveryFlags(["--registry"]), /^Error: --registry requires a value\.$/);
  assert.throws(() => recovery.parseLeaseRecoveryFlags(["--registry", "--expect-sha256"]),
    /--registry requires a value, not the flag "--expect-sha256"\./);
});

test("COORD-1105 recover-lease-registry hands the registry library the actor, reason and journal", (t) => {
  const { deps, calls, recovery } = build();
  const lines = [];
  t.mock.method(console, "log", (line) => lines.push(line));
  recovery.recoverOwnerLeaseRegistry({ registry: "r.json", humanAdminOverride: "why" });
  assert.equal(calls.mutation.command, "agents-recover-lease-registry");
  assert.deepEqual(calls.identityOptions, { allowAutoClaim: false, touchSession: false });
  assert.equal(calls.locked, true, "the agent-state lock serializes the recovery");
  const [{ runtimeDir, request, hooks }] = calls.recover;
  assert.equal(runtimeDir, "/runtime");
  assert.deepEqual(request, { registry: "r.json", humanAdminOverride: "why", reason: "why",
    actor: { handle: "alice", session_id: "s1" } });
  assert.deepEqual(hooks.knownHandles, ["alice", "bob"]);
  hooks.journal({ command: "x" });
  assert.equal(deps.state.RUNTIME_DIR, "/runtime");
  assert.equal(calls.journal.length, 1);
  assert.match(calls.journal[0].ts, /^\d{4}-\d\d-\d\dT/);
  assert.equal(calls.journal[0].command, "x");
  assert.equal(lines.length, 1);
  assert.equal(lines[0], JSON.stringify({ recovered: true }, null, 2));
});

test("COORD-1105 recover-lease-registry turns a library or approval error into a refusal", () => {
  const { recovery } = build({
    identityV2: { recoverRegistry() { throw new Error("registry changed since the digest"); } },
  });
  assert.throws(() => recovery.recoverOwnerLeaseRegistry({ registry: "r.json" }), /registry changed since the digest/);
});
