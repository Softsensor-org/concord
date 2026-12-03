# ADR 0036: Pull-request CI runs the Node 22 direct-impact radius; full tests run at promotion

- **Status:** Accepted
- **Ticket:** COORD-1099
- **Date:** 2026-12-01
- **Decision status:** Accepted on 2026-12-01. The human admin authorized the CI change on 2026-12-01 ("update the CI; i am admin"), restated that full tests run only when promoting dev to staging to main to release ("we updated our CI so tht we dont run full tests till we are promoting the branches from dev to staging to main to release"), and then accepted this ADR ("accept ADR 0036"). The human admin gave no reasons for accepting; all rationale in this record is the record author's.
- **Linked scope:** `coord/engine/test-policy.json` (stage `pr`, `direct_impact`, `full_suite_triggers`), `coord/engine/scripts/direct-impact.js`, `coord/engine/scripts/test-policy.js`, `coord/engine/scripts/test-policy-run.js`, `.github/workflows/governance-suite.yml`, GOVERNANCE 7.1, `coord/product/TESTING_AND_GATES.md`.

## Context

GOVERNANCE 7.1 gives each branch edge its gate: a PR into `dev` runs the impact radius on Node 22; `dev -> staging` runs the full suite sharded on Node 22; `staging -> main` runs the full suite on Node 22 plus the coverage ratchet; `main -> concord-public-release` runs the full suite on Node 22 and Node 24 and the public release gates; `main -> concord-enterprise-release` runs the Enterprise cut build and Enterprise qualification.

ADR 0025 (accepted 2026-11-15) states that its acceptance "does not by itself switch the PR gate". `test-policy.json` therefore reported the ADR 0025 full-suite triggers only. The PR stage still listed `t2-change` and `selection-fallback` in `full_on`, so a PR whose change touched a T2 surface ran the full suite with the coverage ratchet.

Observed on PR 428 (hosted run 46572619193, about 87 minutes): `gov test-policy run --stage pr` printed `decision=full`, `full because: t2-change: T2 changes always run the full relevant gate`, with selector fallbacks `t2_surface`, `core_surface` and `always_enforced_guard`. The counter, radius and core triggers fired but are reported only (`enforced: false`) and did not decide. The escalation came from the `on_demand_full` rules `t2-change` and `selection-fallback`.

## Linked Scope

- Amends ADR 0025 for the PR stage into `dev`: decision 1 (PR stage, every tier) is now enforced for T2 as well, and decision 2 (full-suite triggers) stays reported and is not enforced at that stage. ADR 0025 decision 2(c) (promotion and nightly) is unchanged.
- Does not change ADR 0021 tiers, ADR 0022 sharding, ADR 0028 edges or the coverage baselines and thresholds.
- Governing ticket: COORD-1099. Related: COORD-966 and COORD-974 (the trigger reporting), COORD-1036 (the gate-manifest producer), COORD-1090 and COORD-1091 (hosted CI de-duplication).

## Decision Criteria

- The human admin's instruction: the PR stage into `dev` runs the Node 22 impact radius; full tests run only at promotion.
- Fail closed: a check must never pass with nothing run for a code change.
- A PR must not be able to reduce what runs on that same PR by accident; review is the backstop for a PR that changes its own workflow and checks.
- No threshold, coverage baseline or required promotion check is loosened.

## Options Evaluated

1. Keep the full suite on a T2 PR: the status quo that the instruction reverses.
2. Run the existing module-graph selection at the PR stage. It selected 352 of 469 suites on PR 428 and falls back to the full suite on the same T2 surfaces.
3. Run the direct-impact radius (changed tests, direct requirers with one transitive hop, exact-path namers, regenerated-file checkers and doc, ADR, guard-registry and CLI-integration checkers), versioned in the repository.

## Decision

1. **PR into `dev`.** `gov test-policy run --stage pr` runs the Node 22 direct-impact radius plus the existing mandatory checks (always-required suites, documentation checks, pinned-file checks). The decision is `direct-impact`. There is no full suite and no coverage ratchet. The ADR 0025 triggers (counter, radius, core, unknown) are still evaluated and printed, `enforced: false`, and never change the decision. `urgent-release` still runs the full qualification.
2. **Selection is versioned in the repository** as `coord/engine/scripts/direct-impact.js`, a port of the human-admin direct-impact selector (ruling 2026-11-12, one transitive hop since 2026-11-14), with the same selection semantics. The measured parity on the PR 428 change set (f81e3fef8..968f56984): 233 of 469 suites, the same suites and reasons as the original selector.
3. **Fail closed.** An unresolvable base, an unparsable diff, an empty change, an incomplete inventory (an unreadable suite, or a changed test the runner inventory should list but does not; a test outside the runner inventory, such as a product repository's, is not an error) and zero suites for a code change are errors. A change with no code that no suite reaches is reported as `NOTHING SELECTED` and only the mandatory checks run. The run refuses a direct-impact plan that selected nothing for a code change, carries the full suite, or executed no test. A failing selected suite fails the check. No `--base` keeps the full suite.
4. **A PR cannot reduce its own selection by accident; it can still change its own workflow and checks, so review is the backstop.** The selector, the `pr` mode and the protected paths and suites are read from the BASE revision. The lists of mandatory suites are the union of the base policy's and the head policy's lists, and the check definitions come from the head. Both the base selector and the head selector run on the head tree and the PR runs the union, plus the protected suites when it touches a protected path (the selector, the policy, the runner, promote, the workflow, ADRs 0025, 0028, 0036). A PR that empties, deletes or loosens the selector or the policy still runs what the base would have run.
5. **Bootstrap.** When the base revision carries no pinned selector, the PR stage keeps the old behavior (`full_on_without_pinned_selector`: `t2-change` and `selection-fallback` run the full suite). This PR itself is in that case: it runs the old full gate. It is not special-cased.
6. **Other bases.** The workflow runs the PR stage only for a PR whose base is `dev`. A PR into any other branch runs the stricter promotion stage (full suite and coverage ratchet).
7. **Promotion edges are unchanged** and proven by tests on the promotion policy and the `gov promote` verb (`promotion-ladder.test.js`).

## Known limits

- There is no hosted run on pushes to `dev`, `staging` or the release branches. The workflow triggers on pushes to `main` only; main runs the promotion stage after the push, unless a verified `staging -> main` receipt already proves it.
- There is no hosted Node 24 lane. Node 24 runs only at `main -> concord-public-release`, through the local gate-manifest producer.
- The `dev -> staging`, `staging -> main` and release gates are enforced locally by `gov promote` (a journaled gate manifest from `gov test-policy promotion-manifest`). Rulesets that stop direct pushes to promoted branches are not yet created (GOVERNANCE 7.1).
- A PR that edits the workflow runs its own edited workflow. The repository cannot prevent that from inside; branch protection and review are the backstop. The workflow does not use `pull_request_target`.
- Base-revision pinning covers the selector, the policy and the check lists. The resolver code (`test-policy.js`, `test-policy-run.js`) running on a PR is the PR's own; the protected suites for those files run on every PR that touches them.
- The direct-impact radius is narrower than the module-graph selection. A regression reachable only through a path the radius does not see is caught at promotion, not on the PR.

## Alternatives Rejected

- **Enforce the ADR 0025 triggers at the PR stage:** the instruction is that full tests run only at promotion.
- **Take the selector from the head only:** an accidental change to the selector could then reduce the run of the PR that makes it.
- **Special-case this PR:** it uses the bootstrap path like any PR whose base lacks the selector.

## Consequences

- A PR into `dev` no longer pays the full suite and ratchet for a T2 change.
- The old module-graph selection is still computed, to report the triggers.
- Engine production size grows by two modules (`direct-impact.js` and `test-file-census-reporter.js`); the architecture ratchet carries COORD-1099 growth records for the module count and the production lines.

## Revisit Trigger

- A regression that the radius misses is found at promotion.
- Promoted-branch rulesets or a hosted promotion lane are created.

## Approval State

Accepted. On 2026-12-01 the human admin accepted this ADR ("accept ADR 0036") and gave no reasons. Also on 2026-12-01 the human admin directed a correction ("0036: correct it") to the claim that a PR cannot reduce its own run, choosing the wording "A PR cannot reduce its own selection by accident; it can still change its own workflow and checks, so review is the backstop." Decision 4's headline, the Decision Criteria, the Alternatives Rejected line and decision 3's unlisted-test clause were corrected to match; nothing else changed. The rationale above is the record author's, not the human admin's. On 2026-12-01 the human admin directed these two factual corrections ("0036: fix the two facts"): the Consequences module count and the Decision 4 sentence on what is read from the base revision. Review by agents is not human approval.
