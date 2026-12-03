# Practical Testing Baseline

This document declares the per-repo testing baseline that the coverage-floor
tool (`coord/engine/scripts/check-testing-baseline.js`) enforces. Each row names a
product repo, the canonical CI command that establishes its coverage floor, the
proof that command must produce, and the current source of that coverage.

The canonical command for a repo MUST NOT use `--forceExit` (it masks
open-handle leaks and lets a passing run hide a broken teardown). The checker
fails if any `test:ci*` script in the repo uses `--forceExit`.

> This table describes the template donor's two default product repositories.
> Downstream projects register their own repositories and commands in the
> project-owned `coord/project.config.js`; they do not edit the engine's
> `check-testing-baseline.js` or its `EXPECTED_BASELINE` map. For composable
> component profiles, stage mappings, shared workflows and exclusions, see
> [Composable downstream testing profiles](TESTING_PROFILES.md).

| Repo | Baseline command | Required proof | Current source |
| --- | --- | --- | --- |
| `backend/` | `npm run test:ci` | Backend regression suite passes with zero failures and no open-handle leaks. | Reference backend tests. |
| `frontend/` | `npm run test:ci` | Frontend test suite passes with zero failures. | Reference frontend tests and the optional governance UI tests when the app is present. |

## Governance harness baseline (this template repo)

The coord governance harness itself is exercised by the Node test suite:

```
node coord/scripts/test-runner.js
```

This is the live coverage floor for the template repo today and must stay green
before any ticket lands on the integration branch.
