# coord-template duplication audit

The snapshot is Git tree 379ddc8ab65cea6ec728ebd84abba074436bfa01, the local merge candidate based on dev commit 1eb22a89. All 3,757 tracked blobs were independently verified against the tree. The audit covers this repository’s templates, demo and release tooling. External repositories, ignored files and generated release archives are outside this snapshot.

| Pass | Result | Interpretation |
|---|---:|---|
| Git blob identity | 9 groups, 20 paths | Includes four empty placeholders, two board schemas, three gate policy/schema pairs, a formatter config, a demo copy and an archived decision. |
| Repeated text | 1,819 groups | Includes within-file and cross-file matches. Trim outer whitespace, skip lines without word characters, require eight remaining consecutive lines and 120 combined characters. Comments and prose count. Report longest shared run for each occurrence set where prior lines differ, including matching subsets. Overlapping groups can cover the same lines. |
| Structural JS/TS functions | 143 groups | All 1,357 JS/TS-family files parsed. Compared 15,577 function bodies spanning at least six physical lines and 700 serialized syntax-tree characters. Ignored comments, locations and formatting and normalized selected identifiers. Retained literals, member keys and direct callee names. Arguments and enclosing scope can differ. |
| Existing architecture audit | 0 groups | Its scope and matching method differ. See engine-audit.json for the actual configuration. |

Of the 1,819 text groups, 1,182 occur entirely in governance records or prompts, 230 in tests, 156 in other tracked content, 133 in source and scripts, 56 in fixtures and baselines, 12 in docs, three in vendor code, and 47 across categories. These are path-based labels. For example the source category includes generated gate scripts. The three passes overlap and their totals cannot be added to estimate engineering work.

## Reviewed findings

1. Public and enterprise publish scripts duplicate remote repository, branch and tag preflight and dry-run setup. A 54-line match starts at release/publish-public-release.sh line 191 and release/publish-enterprise-release.sh line 171. A shared shell helper should accept edition-specific inputs. Preserve current outcomes for absent refs, failed queries, existing tags, and fast-forward versus replacement.
2. The engine and installer each define witnessWorkspaceContainer. See coord/engine/scripts/workspace-container-witness.js line 89 and create-concord/lib/install-plan.js line 1297. This is a packaging-boundary decision. A shared fixture matrix exercising both entry points would protect their contract even if each ships independently. A related intentional mirror is the release-stage refused-path policy and the installer's isSecretPath.
3. The UI evidence dossier and ticket explanation separately read the landing index and normalize PR references. See frontend/apps/coord-ui/lib/evidence.ts lines 173 and 188 and ticket-explain.ts lines 258 and 250. One typed board reader can serve both views. Preserve missing-index defaults and abbreviated commit SHAs.
4. Three requirements modules build the same requirement index. See coord/engine/scripts/requirements-conformance.js line 75, requirements-evidence-policy.js line 385, and requirements-sequencing.js line 49. Compare defaults and key handling before sharing. These short functions illustrate what the existing detector misses.
5. Governance-session tests repeat a 34-line setup beginning at lines 1104 and 1205. Four plan-command cases share a 27-line run. Shared construction and environment restoration can reduce fixture drift while leaving scenario assertions local.
6. Agent role guides repeat the procedure for filing findings. Compare .claude/commands/business-analyst.md line 121 and designer.md line 156. A shared procedure is worthwhile if every role still receives the instructions at runtime.
7. The demo board and canonical board share a run of 152 matching lines, starting at examples/demo/coord/board/board.js line 1063 and coord/board/board.js line 1240. Release materialization is documented in coord/product/DEMO_PACKAGING.md. Check checkout-mode demo behavior independently before changing the tracked copy. Backend and frontend gate scripts also repeat text by design. Both gate renderers passed their drift checks in the audited snapshot.

## Reading the inventories

blocks.json stores each matching-line count and its list of [path, first physical line, last physical line]. functions.json stores [path, first line, last line, name] per occurrence. identical.json lists whole-file matches. Use these inventories to review individual candidates. Method matches do not establish behavioral equivalence or justify deleting historical evidence. Modified algorithms, reworded policies, and implementations in different languages can escape all three automated passes.

## COORD-1073 execution

The ticket shares the publication preflight, UI landing and PR projections, and requirements index. Two session tests now share the environment fixture and four plan-command tests share their governed setup. The edition-specific reviewed-head check stays in the public publisher. The existing donor-only workspace witness parity suite exercises the installer and engine. Generated demo and gate files, archived evidence, and standalone role instructions were retained.

A source-only replay on the audited tree measured 1,814 repeated-text groups and 141 structural function groups, down from 1,819 and 143. The replay includes the two new source files and excludes the report, inventory and regenerated pins for comparability. Groups can overlap. These totals do not count the number of defects removed.

The ticket branch passed 228 focused tests and the UI typecheck. A mocked comparison of both editions covered 384 remote preflight cases, including query errors and a mismatched public reviewed commit. Exit codes and output matched the prior entry points throughout.

The adjacent COORD-1073-duplication-inventory.zip contains the original per-location inventories and scanner sources.
