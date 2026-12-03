# Governance and release maturity assessment

This contract-v1 assessment covers four critical workflows in the coordination template at `460e847de28dc59cffba8318f85314c89799b225`. The scope covers recovery after a real merge, initial integration ownership, risk-based test selection, and installation and upgrade of published packages. The integration coordinator assessed the candidate on Linux with Node 22.8 on November 28, 2026 UTC.

Three of the four workflow guarantees have passing behavioral evidence for all the cases defined below. Published installation and upgrade have partial evidence. Nine named cases executed, with nine passes and zero skips. The TAP transcript records the exact case names and outcomes. [Run evidence](COORD-1069-460e847d.tap)

| Guarantee and risk | Required case and assertion | Disposition |
|---|---|---|
| Interrupted closeout, high | Kill a real child after the workspace merge, recover and retry. The journal records the original merge SHA, one provider merge occurs, and the recovered event chain is valid. TAP case 4. | Verified for this crash window |
| Initial integration authority, high | Race two sessions in an empty domain, once using explicit claim and once using an integration verb. Each race leaves one holder and one grant. Cases 5 and 6. | Verified for both initial grant paths |
| Affected-test selection, high | A valid T0/T1 selected manifest is accepted. T2 refuses selected evidence. A comparison that detects a missed failure records it and suspends the affected category. Cases 1–3. | Verified for these policy decisions |
| Published-package install and upgrade, high | Same-version byte mismatch must refuse publication. First publish must verify registry integrity. The upgrade bridge must use the release CLI. Cases 7–9 exercised simulated registry responses and bridge command structure. A live install and upgrade of the specified published bytes on an adopter remains unwitnessed. | Partial |

## Scope of the inventory

These counts use tracked files at the assessed SHA. The suite column counts filenames ending in `.test` or `.spec` followed by a JavaScript or TypeScript extension, including JSX and TSX variants. Each row remains in the inventory even when it contributed no behavioral evidence. Product-specific services, downstream repositories and actual publication are outside this local run.

| Tracked area | Files | Suite files | Evidence in this assessment |
|---|---:|---:|---|
| coord/engine | 923 | 377 | Three engine workflows exercised |
| coord/scripts | 332 | 32 | Compatibility entrypoints counted |
| coord/board | 7 | 1 | Board paths counted |
| release | 92 | 40 | Simulated package verification and bridge structure |
| create-concord | 15 | 8 | Installer paths counted. Published installation remains open |
| frontend/apps/coord-ui | 139 | 14 | No browser, visual, keyboard or performance assertions in this run |
| .github/workflows | 5 | 0 | Hosted qualification tracked separately |

## Worked gating assessment

The fresh T0/T1 fixture binds its selected evidence to its review inputs. The T2 fixture must fall back to full qualification. The comparison fixture demonstrates a confirmed miss for one synthetic case. The three fixtures establish the selector's behavior. They supply no production miss rate, comparison window or denominator for all pull requests.

For the actual integration candidate the policy resolver chose full T2 qualification against dev. The decision named engine changes, mandatory guards and changes to the selector. Board validation, template sync and architecture checks passed. A final hosted receipt is required before granting full qualification. The local selected fixtures give this candidate no promotion or same-artifact publication credit. [Candidate workflow](https://github.com/Softsensor-org/coord-template/actions/runs/46086501723)

## November findings and historical scores

The November audit identified missing real-process crash evidence. COORD-950 landed in `fd908600`; case 4 now demonstrates one named window. COORD-965 landed operator documentation corrections in `ee50ebcf`, and COORD-969 landed the protected-branch hook change in `c07437d8`. This run did not re-audit those instructions, browser accessibility, visual regressions, clock skew, or subsystem-wide performance. Their earlier findings retain their original scope.

The June baseline was 68/100. November used a different method and reported 62/100 across its code dimensions, plus 19/35 documentation items verified. This assessment reports workflow guarantees over a denominator of four. It supplies neither a new C13 score nor a numeric trend across those methods. [Historical tracker](../../TEST_MATURITY.md) · [Assessment contract](../../product/MATURITY_ASSESSMENT.md)

## Reproduction

In a clean checkout of the assessed SHA, run the following with Node 22.8.0. The attached TAP output has SHA-256 `da1dfda218af38569d16cd37c88289f5cfa95ba790b17a397570b761425d262b`. Durations can vary on replay.

```bash
GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 node --test --test-reporter=tap \
  --test-name-pattern='kill after a real workspace merge commit|two sessions racing the first|a T0/T1 selected-suite run|T2 changes need the full gate|a full-run comparison journals a miss|an existing version with different bytes|first publication is accepted only after registry integrity verification|verify script applies with the release tree' \
  coord/engine/scripts/{crash-window,integration-authority,affected-landing}.test.js \
  release/{publish-npm-package,verify-upgrade-bridge}.test.js
```
