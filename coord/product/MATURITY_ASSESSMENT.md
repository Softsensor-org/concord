# Maturity assessment contract v1

Freeze the inventory and expected guarantees before looking at results. Record the assessment ID, date, repository and immutable revision, assessor, component or workflow boundary, risk tier and accountable owner. List every in-scope guarantee as an observable outcome with its dimension, applicable conditions and required cases. Retain a row for every inventory item, including omissions. Record the scope rationale so another reviewer can identify components outside the inventory.

For each row, link the exact suite, run, revision, case and assertion that observes the guarantee. Record which required cases executed and their outcomes. Apply these rules in order.

| Disposition | Decision |
|---|---|
| Justified exclusion | The guarantee cannot apply within the declared boundary. Record the reason and supporting evidence. A missing environment is insufficient. |
| Failed | An executed assertion contradicts the guarantee in any applicable case. |
| Verified | All required cases executed at the assessed revision and the relevant behavioral assertions passed. |
| Partial | At least one required case has passing behavioral evidence, with other cases missing or inconclusive. |
| Unverified | No applicable case has conclusive behavioral evidence. Skips, file counts and configured adapters alone receive this disposition. |

Report inventory size, exclusions, applicable rows and counts by disposition. Show verified / applicable by component and risk tier. Keep partial rows visible. If no rows apply, report the denominator as zero and omit the percentage. Alongside each behavioral row record the gate stage, risk tier, enforcement mode, artifact identity and run result. A passing advisory run can establish behavior while leaving release enforcement unverified.

## Worked calibration example

Two reviewers can independently score this synthetic inventory for the CLI import workflow, revision demo-v1, dated 2026-11-21, owned by the import maintainer, high risk. The fixture has three guarantees.

| Guarantee and required cases | Evidence supplied |
|---|---|
| Invalid input preserves the database for malformed JSON and duplicate keys | Run A at demo-v1 checks the database digest before and after malformed JSON and passes. The duplicate-key case skipped. |
| Valid input persists one row on the first import | Run A reads the saved row back and passes. |
| Keyboard focus returns to the import button | The assessed component exposes only a CLI command and has no button. |

Run A was advisory at pre-merge for the high-risk tier. No promoted artifact was exercised. The expected row decisions are partial, verified and justified exclusion respectively. Of three rows, two apply, one is verified (1/2), one is partial, zero failed and zero are unverified. Report promotion enforcement as unverified.

## Score series and mapping

Preserve the June coord 68/100 baseline and the November coord 62/100 baseline under their original methods. The November documentation result has its own denominator of 35. Store contract-v1 counts separately. Never convert percentages or partial-row counts into C13 points.

For an official C13 assessment, retain the official rubric revision, each criterion ID, its published scoring rule, the applicable contract-v1 row IDs, evidence and points awarded. Sum under the official rules and report the result out of 24 alongside the behavioral counts. Record unmapped criteria explicitly. Where the rubric or required evidence is unavailable, record the official assessment as unverified and omit the numeric score.

### C13 v1.1 evidence crosswalk

For adopters using SoftSensor Engineering Part C, C13 v1.1 (18 November 2026), use the following row-order crosswalk. Apply the level descriptions in the adopter's controlled copy of *Template - Test maturity scorecard*. Assess a repository at a named branch and commit. Reassess quarterly or after 25 merged PRs, whichever comes first.

| Official row | Contract-v1 evidence to join before awarding points |
|---|---|
| 1 | Rule inventory, contract assertions and the must-have rule IDs each covers |
| 2 | State-transition table, including rejected transitions |
| 3 | Error catalogue and assertions for documented failures |
| 4 | Role matrix and observed outcomes for permitted and refused actions |
| 5 | Tenant boundary evidence by entity and operation |
| 6 | Retry and replay assertions for side effects |
| 7 | Integration run and evidence of disposable database isolation |
| 8 | UI interactions and observed payloads |
| 9 | Accessibility checks, performance measurements and applicable budgets |
| 10 | Stage, enforcement and identity of tested and promoted artifact |
| 11 | Dated flaky-test incidents, quarantine and repair records |
| 12 | Critical-module inventory, thresholds and mutation or fault-injection results |

Record the supported level (0, 1 or 2) for each official row. A verified workflow provides evidence towards a repository-wide criterion. It earns full credit only when the evidence spans that criterion's required scope. Keep missing evidence distinct from observed level zero. Send justified exclusions to the rubric owner for disposition before publishing a total. Sum twelve adjudicated levels out of 24 and optionally display 100 times the sum divided by 24. Include the three weakest dimensions, target, follow-up tickets and next assessment date.

For a scoring calibration, assume the signed evidence packet at an example repository revision establishes level 1 on each row except gate strength. Its pre-merge check rejects a failing candidate, while deployment can rebuild it. Reviewers should independently assign gate strength level 1 and total 12/24 (50%). If deployment instead rejects the failing candidate and promotes the very artifact that passed, with both receipts in the packet, only row 10 changes, yielding 13/24. Neither result changes a historical coord score.
