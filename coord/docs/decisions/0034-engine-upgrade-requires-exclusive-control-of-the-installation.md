# ADR 0034: Engine upgrade and recovery require exclusive control of the installation

- **Status:** Accepted
- **Ticket:** COORD-516
- **Date:** 2026-12-01
- **Decision status:** Decided by the human admin on 2026-12-01. The human admin was offered three options and chose option A (below). The human admin gave no reasons. Everything under Rationale, Alternatives Rejected and Consequences is the record author's analysis, drawing on the independent review of commit `9fb1e7d2b` (`27c8d3b2d`), and is not the human admin's reasoning.
- **Linked scope:** `coord/engine/scripts/coord-upgrade.js`, `upgrade-engine-tree.js`, `upgrade-lock.js`, `engine-pin.js`, `tree-fingerprint.js`, `coord/engine-pin.json`, `coord/GOVERNANCE.md` section 3.

## Context

COORD-516 replaces the per-file engine pin with a schema-2 pin: one deterministic digest over the complete `coord/engine/` tree plus the template manifest fingerprint. An upgrade replaces the engine tree wholesale, verifies it against the pin and, on failure, restores the exact prior bytes. Version-1 pins stay readable.

The upgrade writes through ordinary pathnames: the installation root, the managed paths, and the transaction journal, backup and lock files under `coord/.runtime`. The independent review (`27c8d3b2d`, finding F2) recorded that write confinement remains open when an unrelated filesystem writer can rename or replace managed entries during the transaction. It stated that closing F2 needs either a design that enforces the isolation or a maintainer decision on a supported installation contract, and that such a contract would have to cover the root, managed prefixes, transaction contents and their parent directory entries throughout mutation and recovery.

A native-helper candidate exists on `review/COORD-516-native-packaging-candidate` (tip `e696f8dab`). Earlier research on the `investigation/coord-516-*` branches also included a Linux-only descriptor-relative adapter. The review found F2 still open for uncoordinated writers with the native candidate.

## Linked Scope

- Governing ticket: COORD-516. COORD-1002 created-directory rollback is carried only because the transaction journal needs it.
- The F1 static symlink refusals (`validateTargetCoordRoot`, managed-path inspection) stay in force.

## Decision Criteria

- The contract can be stated, and an operator can check that it holds.
- The documentation does not claim protection the code does not provide.
- Ordinary-file rollback does not report success after restoring altered bytes (review finding 2).

## Options Evaluated

The options put to the human admin were:

- **A. A contract only.** No native binaries. The ordinary-backup digest fix is included. The symlink and rename race is documented, not prevented. (Recommended.)
- **B.** The same contract plus seven native helpers.
- **C.** Require isolation: no upgrade ships until it is safe against any concurrent writer, so COORD-516 stays blocked.

## Decision

The human admin chose **A**.

1. The product ships no native binaries, helpers, native build inputs or native CLI routing. `coord upgrade` runs the portable Node implementation.
2. Upgrade, and recovery of an interrupted upgrade, require exclusive control by the operator of the installation root, the managed paths, the transaction files (journal, backups, lock, receipts) and the parent directory entries of each of these, for the whole of the mutation and the whole of recovery. Concurrent writers are unsupported.
3. **The symlink and rename race is documented and not prevented.** The F1 static refusals reject links that exist when the engine looks. They do not stop a link or rename that appears afterwards, and the upgrade lock excludes only other upgrade commands. **F2 is not fixed by this decision.**
4. Recovery restores an ordinary backup only after verifying it against the SHA-256 digest recorded at capture. A mismatch is refused and the transaction is retained for manual recovery.

## Alternatives Rejected

Not chosen by the human admin; the notes below are the record author's.

- **B** adds seven prebuilt binaries to every cut. The independent review found F2 still open for uncoordinated writers with the native candidate. The review also listed platform, transport, power-loss and floor qualification as separate unfinished evidence.
- **C** is not a decision to reject F2; it keeps COORD-516 blocked until a design enforces isolation. That remains possible later (see Revisit Trigger).
- The Linux-only descriptor-relative adapter exists only as prior research on the investigation branches.

## Adopted Instead

Option A, chosen by the human admin on 2026-12-01.

## Rationale

Record author's analysis, following the review: an operator-held exclusive-control contract is something that can be stated and checked, and it avoids shipping code whose protection the review found incomplete for uncoordinated writers.

## Consequences

- Upgrade help, `coord/GOVERNANCE.md` section 3 and this record state the requirement. A concurrent writer is outside the contract, and rollback does not cover damage from such a race.
- The native work is preserved on `review/COORD-516-native-packaging-candidate` (`e696f8dab`) and the `investigation/coord-516-*` branches. Nothing there ships.
- This record closes no F2 acceptance item.

## Revisit Trigger

- A supported installation needs concurrent writers during upgrade.
- A design that enforces isolation is proposed and independently reviewed (option C's condition).

## Approval State

Decided 2026-12-01 by the human admin (option A).
