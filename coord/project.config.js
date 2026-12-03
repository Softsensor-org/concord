// coord/project.config.js — project-owned config seam (GCV-4 slice 1).
//
// This file is the only seam a project edits to bind coord to its repo
// layout. Engine files (paths.js, scripts/*, board/board.js, schemas) are
// engine-managed and must not be hand-edited; upgrading the engine is the
// supported path of change. See coord/engine/docs/GCV4_ENGINE_CONFIG_SEAM.md.
//
// Rules:
//   - "X" is reserved for cross-repo / coord-only work and MUST NOT appear
//     in `repos`.
//   - Each repo code is a single uppercase letter.
//   - `path` is relative to the project root (one level above coordDir)
//     unless absolute.
//   - `integrationBranch` is the per-repo integration base. The shipped
//     template uses "dev", matching GOVERNANCE.md's integration policy;
//     "main" moves only through a separately approved promotion. The engine
//     fallback is also "dev" (DEFAULT_INTEGRATION_BRANCH in paths.js).
//     A different project branch model requires aligned human-approved policy
//     and configuration; changing this value alone does not change policy.
//   - `startBaseRef` (optional, per-repo) is the base ref new governed work
//     for that repo is branched off when `gov start` cuts a fresh worktree.
//     `defaultStartBaseRef` (optional, top-level) is the project-wide
//     fallback. When BOTH are unset, the base defaults to that repo's
//     `integrationBranch` — today's behavior. Precedence (highest first):
//       1. an explicit `gov start --base <ref>` / plan-record base_ref
//       2. per-repo `startBaseRef`
//       3. top-level `defaultStartBaseRef`
//       4. per-repo `integrationBranch`
//       5. engine default ("dev")
//     `gov start` then FRESHENS the resolved base from origin (fetch +
//     branch from `origin/<base>`) so new work never starts off a stale
//     local checkout; if origin is unreachable it falls back to the local
//     base with a warning (offline workflows are never hard-failed).
//   - `origin` is optional audit/upgrade metadata; it does not replace the
//     local git remote.
//   - `legacyAliases` are historical directory prefixes still accepted
//     when normalizing older proof/audit paths.
//   - `ticketPrefixes` are optional ticket-id prefixes (e.g. "FE", "MSRV")
//     that map a foreign ticket id to this repo code when no canonical board
//     row is available. Unconfigured repos contribute nothing and ticket-id
//     inference falls back to the reserved "X" (coord) code.
//   - `coordTicketPrefix` is the ticket-id prefix for coord/cross-repo ("X")
//     work; defaults to "COORD".
//   - `requirements.path` defaults to "product/REQUIREMENTS.md".
//   - `boardBranch` (optional, COORD-895) is the coord workspace (board) branch:
//     the branch governance closes Repo-X work onto and pushes the board
//     commit to, and the branch the hooks protect as the board. Unset, the
//     engine derives it (origin/HEAD, then the checkout) and its default is
//     "main". This file is project-owned, so `coord upgrade` keeps the value.
//     See coord/product/EXISTING_REPO_ADOPTION_QUICKSTART.md "Board Branch And
//     Push Access" before choosing a non-default branch.
//   - `boardLanding` (optional, COORD-894) is "push" (default) or "pr". "push"
//     pushes the board commit directly (opt-in --push-before-closeout). "pr"
//     publishes it as a governance-only PR (head `coord-board/<ticket>`,
//     auto-merge with a merge commit) and completes closeout only once that PR
//     has merged; the journal records the PR URL and merge commit. Use it when
//     a ruleset requires pull requests on the board branch. The post-sync push
//     (--push-after-sync) uses the same PR path (head `coord-board/<ticket>-sync`).
//     `boardLandingWaitSeconds` (0-3600, default 300) bounds the merge wait; a
//     timeout leaves the PR open and re-running the terminal verb resumes it.
//   - `repos.<code>.dependencyStrategy` is `private` (default, preserves current
//     start behavior) or `link-shared` (an explicit opt-in that installs on
//     `gov start`, using a verified immutable npm cache where the host boundary
//     is configured; all other cases install privately). `declaredEnv` lists
//     extra install environment inputs by name; only their SHA-256 digests are
//     stored in cache metadata. Link-shared without valid host settings is a
//     private install, never a permission-mode-only shared link.
//   - `dependencyInstallCache` contains host-specific settings. Its root and
//     fixed service must match root-owned `/etc/coord/dependency-install-cache.json`;
//     that service runs npm as a separate non-root installer before promotion.
//     The engine does not create users, groups, directories, ACLs, mounts, or
//     permissions. See
//     coord/engine/docs/DEPENDENCY_INSTALL_CACHE.md.
//
// The coord-template default below is intentionally the minimal
// two-repo shape (B=backend, F=frontend). Downstream consumers replace
// this with their own layout (see coord/engine/docs/GCV4_ENGINE_CONFIG_SEAM.md
// "acme should therefore be config, not a custom engine fork").
module.exports = {
  coordTicketPrefix: "COORD",
  // Human-admin decision 2026-11-12: this donor repo integrates on dev, and origin/HEAD
  // (main) is a stale promoted branch. Without this, repo-X ticket worktrees were cut
  // from main and closeout targeted main.
  boardBranch: "dev",
  // COORD-1079: worktree hygiene policy. The engine defaults are all off. Cleanup is never scheduled: it runs
  // only when a named session runs `gov workspaces hygiene` or `gov cleanup-helpers`, and only removes what the
  // release safety rules clear (clean, fully pushed, no lease, lock, gate process, node_modules dependent, or
  // process working inside; unreadable process information keeps it). This repository only WARNS at gov start
  // and gov claim (no refuse limit) and has doctor print the counts. Doctor and status report; they remove nothing.
  //   warnReleasable / refuseReleasable: start/claim warn (refuse) when the claiming handle has MORE
  //     releasable worktrees than this. warnFreeDiskMb / refuseFreeDiskMb: the same for free MB BELOW it.
  //   doctorReport: gov doctor prints releasable and retained counts by reason.
  // Details: coord/engine/docs/WORKTREE_HYGIENE.md.
  worktreeHygiene: {
    warnReleasable: 25,
    warnFreeDiskMb: 20480,
    doctorReport: true,
  },
  // COORD-1079: which worktrees a cleanup may remove, chosen once per project. Human-admin ruling 2026-12-01: "it is
  // ok to lose some work but this kind of swell is dangerous".
  //   "reclaim" (the default): keeps uncommitted changes (including assume-unchanged and skip-worktree edits), commits
  //     on the current branch whose changes are on no remote branch, a live process, lease or gate, and an operation
  //     in progress. It gives up commits only the reflog holds and ignored files (.env, caches, build output), and
  //     says what it gave up in the journal and the output.
  //   "strict": everything "reclaim" keeps, plus commits only the reflog or other per-worktree git state hold, and
  //     any ignored file except a top-level node_modules. Safer, and it leaves much dead work in place.
  worktreeCleanup: { keep: "reclaim" },
  // Optional per-repository deliveryPolicy takes separate delivery and closure
  // milestones: pr_handoff, integration, issue_filed, or analysis_archived.
  // Release and deployment milestones are not supported by the current verifier.
  // Example: deliveryPolicy: { delivery: "pr_handoff", closure: "integration" }.
  // Submit issue or analysis evidence with --evidence. An issue must identify
  // the ticket in its own repository. Archive reports on the coordination board
  // branch at coord/evidence/<ticket>/<file> before submitting their path.
  // Use finalize for non-integration closure. It keeps the worktree available
  // for separately governed release and records the outcome in delivery_index.
  repos: {
    B: {
      path: "backend",
      integrationBranch: "dev",
      origin: null,
      legacyAliases: [],
      ticketPrefixes: ["MSRV"],
      testCommand: "npm run test:ci",
    },
    F: {
      path: "frontend",
      integrationBranch: "dev",
      origin: null,
      legacyAliases: [],
      ticketPrefixes: ["FE"],
      testCommand: "npm run test:ci",
      // COORD-082 (CONTRACT-002): config-driven, CI-safe contract source. The
      // frontend generates its API client from the BACKEND's OpenAPI artifact,
      // resolved through coord's repo-registry path resolution (repoRoots["B"])
      // — NOT a hardcoded sibling path like ../backend/openapi.json. This makes
      // `contract:gen` / `contract:check` work regardless of absolute layout or
      // in CI. The staleness gate (frontend/scripts/gate.sh, full/ci lanes)
      // fails when the committed generated client drifts from this source.
      contract: {
        sourceRepo: "B",
        sourcePath: "contract/openapi.json",
        generatedPath: "src/generated/api-client.js",
      },
    },
  },
  requirements: {
    path: "product/REQUIREMENTS.md",
  },
  // COORD-272: OPTIONAL conformance-attestation trust anchor seam.
  //
  // ENT-010 conformance attestations are ed25519-signed and self-verify against
  // the public key EMBEDDED in the artifact — that proves integrity-vs-bitflips
  // but ZERO authenticity (anyone can re-sign with their own key and embed it).
  // To establish authenticity, pin an org trust root here: list the trusted
  // signing key(s) as a public-key PEM, a path to a PEM file, or a bare sha256
  // fingerprint hex (see `signing_key_fingerprint` in a verify result). When set,
  // `gov conform --verify-attestation <file>` REJECTS any attestation whose
  // signing key is not in this allowlist. When UNSET (the default below — the
  // community self-hosting case), verify still works but honestly reports the
  // result as `authenticity: "self-signed"` (unverified). Per-call override:
  // `--trust-anchor <pem|fingerprint>` or the CONFORMANCE_TRUST_ANCHOR env.
  //
  // conformance: {
  //   trustedAttestationKeys: [
  //     "coord/.runtime/conformance-keys/attestation-signing-key.pub.pem",
  //     "0f2c…<64-hex sha256 fingerprint>…",
  //   ],
  // },
  // COORD-813: shared role prompts exempt from the start-time "## Acceptance"
  // heading rule, beyond the engine-shipped coord/prompts/{implementer,planner,
  // reviewer}.md. Workspace-relative; never a path under coord/prompts/tickets/.
  // promptCoverage: { rolePrompts: ["coord/prompts/designer.md"] },
  // COORD-181: multi-track governance profile (see
  // coord/product/MULTI_TRACK_GOVERNANCE_PROFILE.md). A TRACK is the work-type
  // axis — it selects a gate-proc, a default gate LANE (the existing
  // default/full/ci intensity axis, unchanged), a skill set, a review policy,
  // and an operator persona. Tracks are resolved from a ticket-id prefix by
  // coord/engine/scripts/track-registry.js, which reads THIS block directly (the engine
  // config normalizer does not carry `tracks`, by design — config seam, not
  // engine fork). Any ticket whose prefix matches no track falls back to
  // `development` + the `test` gate, so omitting/removing this block restores the
  // engine's pre-track behavior exactly.
  //
  // Engine ships built-in defaults for these five tracks (track-registry.js
  // BUILTIN_TRACKS); the block below is the explicit, project-tunable shape.
  // Override a field per track (e.g. prefixes, reviewPolicy.approvers) as needed.
  tracks: {
    marketing: { gateProc: "content", defaultLane: "default", prefixes: ["WEB", "DOC"], operator: "marketing", reviewPolicy: { approvers: 1 } },
    development: { gateProc: "test", defaultLane: "default", prefixes: ["DEV", "FE", "MSRV", "BE"], operator: "developer", reviewPolicy: { approvers: 1 } },
    devops: { gateProc: "infra", defaultLane: "full", prefixes: ["OPS"], operator: "devops", reviewPolicy: { approvers: 2 } },
    "product-engineering": { gateProc: "evidence", defaultLane: "default", prefixes: ["PE", "LIVE-MCP"], operator: "product-engineer", reviewPolicy: { approvers: 1 } },
    "data-analytics": { gateProc: "data-contract", defaultLane: "default", prefixes: ["DATA", "ANALYTICS"], operator: "data-engineer", reviewPolicy: { approvers: 1 } },
  },
};
