# ADR 0033: The human-admin override reason is the approval when no signed record exists

- **Status:** Accepted
- **Ticket:** COORD-1085 (filed by the human admin on 2026-11-24).
- **Date:** 2026-11-24
- **Decision status:** Accepted by the human admin on 2026-11-24 in the orchestrator session ("cancel the adr which is requiring the coordapprove wrapper"). The human admin filed COORD-1085 personally after the agent's attempt to file it was denied by the permission layer.
- **Linked scope:** `coord/engine/scripts/approval-verifier.js` (`requireHumanAdminApproval`, `requireSignedOverride`, `requireHumanAdminApprovalForState`, `approvalRequirement`), `claim-transfer-approval-state.js` (transfer binding), `config-proposals.js` (`config approve`), the callers that journal `approval_verified`, `coord/engine/approval-transition.json` (retired), ADR 0031 and ADR 0029 section 2.

## Context

ADR 0031 (accepted 2026-11-16) made every human-only verb depend on a signed approval record from the `coordapprove` wrapper: a separate OS user, a sudo rule, an Ed25519 key and a single-use login session. COORD-1034 built only the engine verifier. The wrapper, the sudo rule, the store and the trust anchor were never installed on this host. So every human-admin verb failed closed: `approve`, `reject`, `claim --transfer-to`, foreign `recover`, `lock-abandon`, `reconcile`, `config approve` and the rest. Only `integration handoff` and `integration recover --abandon` worked, through a 14-day transition window.

On 2026-11-24 a checkout relocation left 11 ticket locks on stale paths. The repair (COORD-1082) landed, but applying it to tickets owned by other sessions needs a foreign `recover` or a transfer, and both were refused for want of a signed record. The board could not be repaired without each owner's session. The human admin decided to withdraw the wrapper requirement.

## Linked Scope

- Supersedes ADR 0031. Amends ADR 0029 section 2: `config approve` accepts the same approval as every other human-admin verb.
- Governing ticket: COORD-1085. Related: COORD-1034 (verifier), COORD-1082 (relocated-lock repair), COORD-1083 (identity and takeover model, proposed).

## Decision Criteria

- Human-admin verbs must work on a host where the wrapper is not installed.
- Every human-admin approval stays traceable: the verb, ticket, subject digest and reason are journaled.
- A signed record, when a wrapper exists and returns one, keeps its full verification. A forged, tampered, replayed, wrong-key or wrong-scope record is still refused rather than silently downgraded to a reason.
- The change is small and reversible: reinstalling the wrapper requirement is a one-branch change in the central check.

## Options Evaluated

1. **Install the wrapper per the ADR 0031 runbook** (not chosen). It needs a second OS user, a sudo rule and a human-run enrollment. The human admin chose not to require it.
2. **Extend the transition window to every verb, indefinitely** (rejected). It keeps a dated exception in place of a decision and hides that the requirement was withdrawn.
3. **Reason-only approval when no signed record exists, with the signed path kept** (adopted).
4. **Remove the verifier entirely** (rejected). It would also remove the protection against a tampered record once a wrapper is installed, and it is a larger change.

## Decision

Adopt option 3.

- The central check (`requireHumanAdminApproval`) first asks for a signed record, as before. If one verifies, the approval is `mode: "signed"` and is journaled with `human_admin_session`, `approval_record` and `approval_verified: key_id=...`.
- If the refusal means that no signed record exists (`no-session`; `store-unavailable`, for example no trust anchor at `/etc/coord-approval/approval-public.pem`, or a wrapper that cannot be run, crashes or times out; `verb-not-allowed`, a wrapper whose allow-list does not cover the verb), a non-empty `--human-admin-override "<reason>"` is the approval for every verb. It is `mode: "reason"` and is journaled as `override_without_session` with the verb, ticket, subject digest, reason and refusal code. A one-line notice goes to stderr. `verb-not-allowed` is a no-record code because the wrapper checks its allow-list before any session; refusing it would fail closed every verb outside the allow-list, contradicting "every verb".
- Any other refusal (`bad-record`, `scope-mismatch`, `key-mismatch`, `bad-signature`, `record-expired`, `record-stale`, `record-reused`, `bad-request`, and so on) is still refused. A wrapper that returns a bad record is never downgraded to a reason. `session-expired` and `session-used` also still refuse: a human who has logged in a wrapper session is using the signed path, and an expired or spent session is resolved by logging in again, not by silently switching to a reason.
- The reason is always the human's own `--human-admin-override` value; no verb synthesizes one. `promote` gains the flag: its approval file names the approver, edition and commit but is not a reason, so without the flag a release promotion needs a verified signed record.
- An empty reason is refused. The bare `--force` alias stays refused.
- The ADR 0031 transition window (`WINDOW_VERBS`, `transitionWindowOpen`, `readTransitionConfig`) is removed. `coord/engine/approval-transition.json` is no longer read.
- Callers journal `approval_verified` only when a signed record carries a `key_id`. The transfer binding accepts either a verified record or a reason-mode approval.

## Alternatives Rejected

- **Option 2, an indefinite window.** It is the same behaviour with a misleading name and a date that would need renewing.
- **Option 4, deleting the verifier.** It loses the tamper and replay checks for a future wrapper.

## Adopted Instead

- Option 3, adopted 2026-11-24.

## Rationale

The wrapper requirement assumed an installation that never happened, so in practice it removed the human admin's ability to act and did not add a protection the host had. Journaling every reason-mode approval keeps the record of who approved what, which is what the journal can actually guarantee on a shared OS account.

## Consequences

- Human-admin verbs work again with `--human-admin-override "<reason>"`.
- **The COORD-1003 risk returns.** Any process running as the agent OS user can pass the flag. On 2026-11-16 a worker ran `gov approve` under its own identity. Under this ADR such a use succeeds and is visible only in the journal (`override_without_session`), not prevented. Agents must still not use human-admin overrides on their own initiative (`coord/GOVERNANCE.md`); that rule is now enforced by review of the journal, not by the engine.
- Reinstalling the wrapper later restores signed approvals automatically for every verb: a verified record is preferred. Making it mandatory again needs a new ADR.
- ADR 0029 section 2's statement that a reason string alone is refused for `config approve` no longer holds.
- Tests that asserted refusal of a reason-only override now assert its journaled acceptance. Tests of signed-record verification are unchanged.

## Revisit Trigger

- The journal shows an `override_without_session` that the human admin did not authorize.
- The human admin installs the wrapper and wants signed approvals to be mandatory again.
- The agent and the human admin stop sharing an OS account.

## Approval State

Accepted 2026-11-24 by the human admin. ADR 0031 is Superseded (by 0033).
