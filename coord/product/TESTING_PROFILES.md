# Composable downstream testing profiles

Use these recipes to describe what a downstream repository must prove and to
configure the commands Concord can run today. A profile is a reusable set of
component targets, native commands, expected guarantees, stage mappings and
reasoned exclusions. Profiles compose by combining their targets in the single
`testPolicy.repoMaps.<repo>` map for each repository. The profile names and
guarantees are project-owned documentation; Concord does not interpret a new
profile plugin schema.

The engine consumes the existing `repos` and `testPolicy` configuration only.
This keeps onboarding in downstream configuration and workflow files, without
editing engine code. The resolver runs the map's commands, records its normal
stage decision, and falls back to the repository's full gate when impact is
unknown. A profile's guarantee is established only by its configured command
and the evidence that command actually produces; naming a guarantee alone does
not make it verified. See [Stage-Aware Test Policy](TESTING_AND_GATES.md#stage-aware-test-policy-coord-936)
for resolver and fallback behavior.

## Configuration-only onboarding

1. Register each product repository and its native full-suite command in the
   project's `coord/project.config.js`.
2. Choose one or more recipes below for each repository. Copy their component
   targets into that repository's one `testPolicy.repoMaps` entry. Keep target
   IDs unique. Add a shared workflow as one target and connect consumers with
   `depends_on`; do not repeat the shared command under each profile.
3. Map workflow stage names to the base stages (`developer`, `pr`, `nightly`,
   `promotion`) with `testPolicy.stageMap`. Add only checks and smoke commands
   allowed by the existing policy. Alias names are lower-case letters, digits
   and hyphens, so use `pull-request` rather than `pull_request`.
4. Record expected guarantees and exclusions beside the project configuration
   (for example in the repository's testing README). Each exclusion needs the
   exact component or path, affected stages, reason, owner and review date.
5. From the coordination workspace, preview a change containing a mapped path
   with `coord/scripts/gov test-policy resolve --stage pr --repo <code> --base
   <ref>` and inspect the selected target and command. Repeat with an unmapped
   path and confirm it chooses the full gate.

There is one map per repository, not one map per profile. Composing profiles
means merging their targets into that map. A component's release unit is its
target ID; a release unit can have multiple checks by using a project-owned
wrapper command. A shared workflow has one target ID and one command owner.
Consumers depend on it so changes to shared workflow files select consumers,
while a single resolver plan executes the shared command once.

## Copyable policy shape

This example composes all six profile families in one monorepo. In a project
with separate repositories, keep one map per repository and copy only the
targets that belong there. Native commands remain the product's own commands.

```js
module.exports = {
  repos: {
    C: {
      path: "product",
      integrationBranch: "dev",
      ticketPrefixes: ["PRODUCT"],
      testCommand: "npm run test:ci",
    },
  },
  testPolicy: {
    stageMap: { "pull-request": "pr", staging: "promotion", main: "nightly" },
    repoMaps: {
      C: {
        updated_at: "2026-11-27",
        full_gate: { commands: ["npm run test:ci"] },
        targets: [
          {
            id: "cli-release-unit",
            files: ["packages/cli/"],
            command: "npm run verify:cli-release",
            depends_on: ["shared-build"],
          },
          {
            id: "library-release-unit",
            files: ["packages/sdk/"],
            command: "npm run verify:sdk-release",
            depends_on: ["shared-build"],
          },
          { id: "template", files: ["templates/"], command: "npm run test:templates" },
          {
            id: "shared-build",
            files: ["scripts/build/", "package-lock.json"],
            command: "npm run build:shared",
          },
          { id: "web-app", files: ["apps/web/"], command: "npm run test:web" },
          { id: "mobile-offline", files: ["apps/mobile/"], command: "./gradlew test offlineCheck" },
          { id: "api-data-service", files: ["services/api/"], command: "pytest tests/contracts tests/service" },
          { id: "worker-pipeline", files: ["workers/pipeline/"], command: "pytest tests/worker tests/pipeline_contract" },
          { id: "infrastructure", files: ["infra/"], command: "terraform fmt -check && terraform validate" },
        ],
      },
    },
  },
};
```

The CLI release unit can state its project guarantee as “published CLI package
is installable and its public command behavior passes smoke tests.” Its
evidence is the output from `npm run verify:cli-release`, plus the ordinary
test-policy run manifest. Both CLI and library targets depend on the same
`shared-build` target. That target has one command owner and one map entry.

## Profile recipes

Each recipe lists an expected guarantee, native commands and an exclusion
example. Replace paths and commands with the downstream project's real layout.
Keep the full gate at least as strong as the union of component checks.

| Profile | Component release units and native checks | Expected guarantee | Example reasoned exclusion |
| --- | --- | --- | --- |
| CLI / library / template | `cli`: `npm run test:cli`; `library`: `npm run test:sdk`; `template`: `npm run test:templates`; shared package build: `npm run build:shared` | Published APIs and generated starter projects install and pass their contract tests. | `examples/experimental/` is excluded from stable-package claims because it is an unpublished prototype; owner: SDK team; review before each release. |
| Web application | `web-unit`: `npm run test:unit`; `web-build`: `npm run build`; optional `web-a11y`: `npm run test:a11y` | Changed routes build and meet configured interaction and accessibility checks. | `design/archive/` is reference material, not shipped route code; owner: web team; review quarterly. |
| Mobile / offline | `mobile-unit`: `./gradlew test`; `mobile-offline`: `./gradlew connectedCheck -PofflineFixtures=true` (or the platform's simulator command) | Supported offline flows use the local cache and reconcile after reconnect. | `ios/LegacyApp/` is out of support and not a release unit; owner: mobile lead; retain separate archival checks if it remains buildable. |
| API / data service | `api-contract`: `pytest tests/contracts`; `service`: `pytest tests/service`; migrations: `npm run test:migrations` or the native migration checker | Public request/response contracts hold and schema changes migrate forward and backward as declared. | `ops/one-off-backfills/` is not part of routine deploy qualification; each backfill has a separately reviewed runbook and rehearsal. |
| Worker / pipeline | `worker`: `pytest tests/worker`; `pipeline-contract`: `pytest tests/pipeline_contract`; replay: `pytest tests/replay` | Retries are idempotent, checkpoints resume safely, and declared input/output contracts hold. | `pipelines/adhoc/` is analyst-owned and not production-scheduled; each promoted job must move under the certified pipeline registry first. |
| Infrastructure | `infra-validate`: `terraform fmt -check && terraform validate`; `policy`: `npm run test:infra-policy`; plan smoke: project-owned plan validation | Infrastructure changes validate against policy and produce a reviewable plan before apply. | Live apply, DNS mutation and secret rotation are excluded from PR checks because they have external effects; run only under the separately approved deployment procedure. |

These recipes can coexist in one repository. For example, a web repository
that ships a CLI can combine both sets of component targets in one repo map,
then keep `web` and `cli` as independently named release units. A shared
lockfile or generated-client check should be a single target with explicit
consumers.

## Guarantees, stages and exclusions

Keep the project record for each profile concise and reviewable:

```text
profile: mobile-offline
repository: M
components: mobile-app, offline-sync
release units: mobile-app, offline-sync
shared workflows: mobile-build (owner: mobile-platform)
guarantees:
  - offline reads use cached state
  - reconnect applies queued writes once
stage mapping: pull-request -> pr; staging -> promotion; main -> nightly
exclusions:
  - ios/LegacyApp/**; PR/nightly; unsupported since 2025-01; owner: mobile lead
review: 2026-11-27
```

This project record explains applicability and ownership. The executable
commands and stage mapping belong in `project.config.js`; profile metadata
does not override engine policy or suppress a required gate. Do not record an
exclusion without a scoped reason and named owner. Recheck exclusions when the
component, release boundary or support status changes. A path outside all map
targets is unknown impact and runs the full gate, regardless of a written
exclusion.

The profile guide does not create a second test runner or alter evidence
formats. A passing command is evidence for its covered behavior only. Use the
test-policy report and run manifest to establish what was selected and
executed; the maturity evidence contract defines how behavioral claims are
scored against those reports.
