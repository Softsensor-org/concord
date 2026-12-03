"use strict";

// COORD-1105: the `agents recover-lease-registry` verb, moved out of
// agent-commands.js unchanged. It is the governed recovery for a corrupt v2
// owner-lease registry: its own strict flag parser and the recovery mutation
// that hands identity-v2.js's recoverRegistry a signed human-admin authorize hook.
// identity-v2.js stays the registry library; this module is the command layer
// over it and shares no state with the claim verbs.

const approvalVerifier = require(require("../../paths.js").resolveEngineModule(require("node:path").resolve(__dirname, "..", ".."), "scripts/approval-verifier.js"));

function createLeaseRegistryRecovery(deps, resolveHumanAdminOverride) {
  const { fail, state, identityV2, withGovernanceMutation, withAgentStateLock, appendGovernanceEvent,
    ensureCurrentAgentIdentity, readAgentsRegistry } = deps;

  // COORD-824: the governed recovery for the corrupt v2 owner-lease registry
  // that COORD-812 refuses. Its own strict flag set: nothing here is shared
  // with the lifecycle verbs, and an unknown flag must never be ignored.
  const LEASE_RECOVERY_FLAGS = Object.freeze({
    "--registry": "registry",
    "--expect-sha256": "expectSha256",
    "--restore-from": "restoreFrom",
    "--human-admin-override": "humanAdminOverride",
  });

  // Only this verb's own flags are refused as a value; any other text, even
  // text that starts with "--", is a value (a reason may begin "-- see ticket").
  function isLeaseRecoveryFlag(arg) {
    return arg === "--approve-empty" || Object.hasOwn(LEASE_RECOVERY_FLAGS, arg);
  }

  function parseLeaseRecoveryFlags(args) {
    const options = {};
    const seen = new Set();
    for (let index = 0; index < args.length; index += 1) {
      const flag = args[index];
      const value = args[index + 1];
      if (!isLeaseRecoveryFlag(flag)) {
        fail(`agents recover-lease-registry: unknown argument "${flag}".`);
      } else if (seen.has(flag)) {
        fail(`agents recover-lease-registry: ${flag} was given more than once; name each flag once.`);
      }
      seen.add(flag);
      if (flag === "--approve-empty") {
        options.approveEmpty = true;
      } else if (value === undefined || isLeaseRecoveryFlag(value)) {
        fail(`${flag} requires a value` + (value === undefined ? "." : `, not the flag "${value}".`));
      } else {
        index += 1;
        options[LEASE_RECOVERY_FLAGS[flag]] = value;
      }
    }
    return options;
  }

  function recoverOwnerLeaseRegistry(options) {
    const mutation = { command: "agents-recover-lease-registry" };
    return withGovernanceMutation(mutation, () => {
      const identity = ensureCurrentAgentIdentity({ allowAutoClaim: false, touchSession: false });
      mutation.identity = identity;
      const request = {
        ...options,
        reason: options.humanAdminOverride,
        actor: { handle: identity.agent.handle, session_id: identity.session.session_id },
      };
      let event;
      try {
        // The agent-state lock serializes this against claim/handoff writers.
        event = withAgentStateLock(() => identityV2.recoverRegistry(state.RUNTIME_DIR, request, {
          journal: (details) => appendGovernanceEvent({ ts: new Date().toISOString(), ...details }),
          knownHandles: readAgentsRegistry().map((agent) => agent.handle),
          authorize: (record) => {
            // The record timestamp is intentionally excluded from the signed state so an admin
            // can inspect a refusal digest and approve the same exact recovery on retry. All
            // authority-relevant inputs are included: corrupt bytes, replacement, actor and mode.
            const stableRecord = { ...record };
            delete stableRecord.recorded_at;
            delete stableRecord.human_admin_override_reason;
            const approval = approvalVerifier.requireSignedOverride({
              commandName: "agents recover-lease-registry", ticketId: "owner-lease-registry",
              row: { ...stableRecord, request: {
                registry: options.registry, expect_sha256: options.expectSha256,
                restore_from: options.restoreFrom || null, approve_empty: options.approveEmpty === true,
              } },
              options, deps: { ...deps, runtimeDir: state.RUNTIME_DIR, resolveHumanAdminOverride },
            }).approval;
            mutation.details = {
              approval_record: approval.record_id,
              approval_verified: approvalVerifier.approvalVerifiedField(approval),
              approval_subject_sha256: approval.subject_sha256,
              human_admin_session: approval.session_id,
            };
            return {
              record_id: approval.record_id,
              key_id: approval.key_id,
              subject_sha256: approval.subject_sha256,
              human_admin_session: approval.session_id,
            };
          },
        }));
      } catch (error) {
        return fail(error.message);
      }
      console.log(JSON.stringify(event, null, 2));
    });
  }

  return { parseLeaseRecoveryFlags, recoverOwnerLeaseRegistry };
}

module.exports = { createLeaseRegistryRecovery };
