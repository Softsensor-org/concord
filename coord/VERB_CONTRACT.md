# Neutral Verb Contract

Version: 0.1-draft
Updated: 2026-04-14

Status: forward contract with a thin current implementation at `coord/scripts/agent`

Layer label: `forward-contract`

Use this file for:
- what each operator verb is supposed to mean
- which facade verbs are primary versus internal
- the stable mapping expectations between facade, CLI, and MCP

If this file conflicts with `coord/GOVERNANCE.md` on current enforced behavior, `coord/GOVERNANCE.md` wins.

## Purpose

This file defines the small human-facing command surface that sits above the governed CLI and MCP core.

The goal is:

- humans use a tiny set of verbs
- governance owns lifecycle and correctness
- agents keep their native tools and execution style

## Human-Facing Verbs

The default operator surface is:

- `agent bootstrap`
- `agent next`
- `agent do <ticket>`
- `agent review <ticket>`
- `agent resume <ticket>`
- `agent land <ticket>`
- `agent check`

These are the commands humans should normally need.

Current implementation note:

- `coord/scripts/agent` now exists as a thin adapter over `coord/scripts/gov`
- the facade handles simple orchestration such as ticket status probing, governed `start` or `resume`, and `explain`
- it does not replace agent-native UX layers or the underlying governance core

## Internal Facade Verbs

The facade may expose lower-level subcommands for wrappers, agents, or testing:

- `agent do prepare <ticket>`
- `agent do submit <ticket>`
- `agent review prepare <ticket>`
- `agent review record <ticket>`
- `agent status`
- `agent test`
- `agent recover`
- `gov workspaces status`
- `gov workspaces release [--dry-run]`
- `gov workspaces upgrade --ticket ID`

These are internal or advanced surfaces, not the primary operator story.

## Contract Per Verb

Each section below lists the target-state contract for the verb. Bullets marked *(target)* describe behaviors this file commits the facade to eventually deliver; today's thin adapter satisfies the un-marked bullets only. The "Still deferred" list in Current Mapping is the authoritative inventory of which target behaviors have not yet shipped.

### `agent bootstrap`

- the provider-neutral cold-start contract shared by every wrapper (Claude
  `/initiate`, the `CODEX.md` / `GEMINI.md` shims, and the plain shell path)
- binds the session identity via governance (`gov agentid`, assigning only when
  governance reports the session is unbound)
- runs the shared health check (`gov doctor`) and fails visibly when it fails
- recommends the next governed action (`gov pick`)
- must not start, claim, or mutate any ticket

### `agent next`

- returns the next governed ticket or a structured explanation of why nothing is ready
- may orchestrate health checks, counts, and pick logic internally
- must not require the human to reason about raw lock or board state

### `agent do <ticket>`

- resolves readiness, dependencies, and blockers
- creates or refreshes the governed execution context
- dispatches work through the current agent path *(target: selects the best agent path using `coord/AGENT_CAPABILITY_REGISTRY.md`; today the path is the caller's native session)*
- returns an explain payload the caller can use to plan work *(target: returns or records a structured mandate and evidence requirements)*

### `agent review <ticket>`

- prepares review context through `coord/scripts/gov explain <ticket>`
- is expected to route review work through the capability registry once that dispatch ships *(target)*
- is expected to record structured review findings back into governed state *(target: implemented via structured review-record subcommands — currently deferred)*

### `agent resume <ticket>`

- re-enters the governed context for a ticket already in flight
- uses the shared session and lock rules, not provider-specific heuristics

### `agent land <ticket>`

- performs governed closeout and landing checks
- must respect ticket ownership, review requirements, and landing evidence rules

### `agent check`

- reports ticket-scoped governance health by default
- should not hard-block on unrelated foreign state unless strict/global mode is explicitly requested

### Governed workspace release

- `gov workspaces status [--repo CODE] [--ticket ID]` reports the release decision and its evidence for each selected checkout.
- `gov workspaces release [--repo CODE] [--ticket ID] --dry-run` previews the same decisions.
- `gov workspaces release [--repo CODE] [--ticket ID]` removes eligible checkouts and journals each release. Ticket status and ownership follow the repository’s closure policy.
- `gov start ID [--workspace-mode full|lightweight]` gives an issue or analysis ticket a lightweight workspace when `project.config.js` `workspaceModes` allows it: the same complete checkout with no dependency install, recorded as plan `governance.workspace_mode`. `gov workspaces upgrade --ticket ID` makes it a full workspace once the plan outcome is `pr`; it keeps every local change and commit and leaves the workspace lightweight if it cannot finish. The upgrade never deletes, unlinks or overwrites anything in the worktree; the only file it removes is its own marker. The install runs outside the governance mutation (it can take minutes), between a short claim and a short finish that both re-check every precondition, so other gov commands are not blocked. The finish refuses (and the plan stays lightweight) if a resolution file differs from before the install: `package.json`, `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.pnpmfile.cjs`, `yarn.lock`, `.yarnrc`, `.yarnrc.yml`, `.yarn/releases` and `.yarn/plugins`, `.npmrc`, `bunfig.toml`, `bun.lock`, `bun.lockb`, anywhere in the worktree outside `node_modules`, tracked or not; files an install overwrites cannot be restored. Every other change outside `node_modules` (`git status` lines and `git ls-files -v` flags) is only reported by path in the command output, the journal details and the result (`changed_during_install`), never blocking and never reverted, because the operator may have made it; a further change to a file that was already modified before the install keeps its status line and is not seen, and ignored files are not reported. HEAD is not compared for refusal, but a HEAD that moved while the install ran is reported (old and new commit, `head_moved`), so an operator editing or committing during the install does not fail it as long as the workspace is still this ticket's registered worktree. When anything fails after the install started, whatever is on disk stays, the marker stays in the worktree's git directory (not part of `git status`; listed by `gov workspaces status`, `release --dry-run` and `gov doctor`), and the error names what is there and the manual step: inspect `node_modules`, remove it yourself if it is not wanted, remove the marker, and run the upgrade again. A retry reports an install that is still running after its upgrade was killed (by pid, never signalled; an install started by the host dependency-cache builder runs in its own allowlisted environment and is not detected) and refuses while a marker and a `node_modules` are both present (a symbolic link is described as a link, never as a partial install), and when the marker is not provably this ticket, checkout and start cycle. When the repository's dependency strategy installs nothing, the plan still becomes full and the command says that no dependencies were installed.
- For an `analysis` ticket, release first archives the worktree's gitignored reports under `coord/evidence/<ticket>/worktree-archive-<head>`. Dependency directories (`node_modules`, `.venv`, caches and similar) are skipped, never archived, and never block release. The archive is a verified copy only: archived `.json` and other files are not committed by this command, so whether they reach Git depends on the evidence folder's tracking.
- Anything that looks like a credential keeps the worktree and is reported by path only, never by content. A file is a credential by name (tokens, passwords, API keys, service accounts, `auth.json`, `google-services.json`, `.tfvars`, `.tfstate`, `.pgpass`, `.htpasswd`, kubeconfig and similar) or by content (private key blocks, AWS access key ids, GitHub, npm and Slack token prefixes, `Authorization: Bearer|Basic` values, and nonempty `access_token`, `private_key` or `password` JSON values). The content check reads the same bytes that are copied, and an unreadable file keeps the worktree.
- The content check is one shared detector (`memory-classification.js`, also used to classify memory) and is a safety net, not a guarantee. It reads UTF-8 and UTF-16 text and the text inside embedded images and fonts. It also judges long random-looking tokens, with an allowance for lockfile integrity hashes, git SHAs, identifiers and paths made of short words, alphabet tables, and embedded images or fonts whose bytes match their declared type. What it does not catch: an unlabelled token that is only lowercase letters and digits, or only uppercase letters and digits; a lowercase word followed by prose (`password: correcthorse and more`); a value of letters only before code punctuation (`password = correcthorse;`), including mixed-case values of 8 to 11 letters and about half of those of 12 or more; a path-shaped value after a colon, and a snake_case word after a colon; a secret in hexadecimal; a secret in compressed or encrypted data; a bare random token inside an embedded SVG, or after an image or font header; a secret under 32 characters in a path or URL; a token with an ascending run of eight characters (such as `ABCDEFGH`) inside it; and the part of an embedded image past about 1 MiB. What it holds that is not a secret: links with a long id (an artifact link, say), source-code coverage pages that quote a literal such as `token: 'some-value'`, and any file that quotes an AWS documentation example key. A held worktree is kept; nothing is deleted.
- `gov workspaces register-review <path> --pr <github-pull-request-url> [--expires <future date>]` registers a reviewer's checkout made outside coord (a non-ticket worktree) so it can be released once its PR merges or closes, or at the expiry. Unregistered non-ticket worktrees are reported by status, the release dry run and doctor, and are never removed.
- Registration ties the checkout to the PR by commit, never by branch name: the PR's `headRefOid` (fork PRs included) must be the checkout's HEAD or a descendant of it, and the checkout's git directory identity is recorded. At release the checkout must still be that checkout (a checkout recreated at the same path is not) and still contain the registered head. The PR's head must be the registered head or a descendant of it. A force-pushed PR, a head unknown locally or an unrelated one keeps the checkout until it is registered again; a squash-merged PR keeps its head and is released. The pushed check uses the PR's head or a live remote query, not local remote-tracking refs. The tie is commit ancestry only: it is necessary, not proof that the checkout was made for that PR's review. A PR head that has not been fetched keeps the checkout, and a rebased or force-pushed PR keeps it until the new head is checked out and the checkout is registered again.
- A checkout on a detached HEAD cannot be registered; only a checkout on a named branch is released. Local-only commits, a dirty tree, ignored files other than `node_modules/`, and any live lease or gate process keep the checkout.
- MCP exposes status and release preview through the shared CLI implementation. Identity v2 requires the governed CLI for mutation.

### Independent review record

- `gov record-independent-review <ticket-id> --commit <full-sha> --method <text> --verdict <verdict>` records a commit-bound review as the bound reviewer session. It never claims the ticket or changes its owner, status or lock.
- The reviewer must be neither the current owner nor a former author. Authorship is read from the journal, by handle and by thread, for the events `start`, `claim-ticket` (the acting owner, the previous owner and the transfer target), `resume`, `return-doing`, `unstart`, `commit`, `move-review`, `pr-create`, `mark-done` and `land`, counting only those that succeeded. Filing, prompt, plan and PR-reference bookkeeping, heartbeats by non-owners, `recover` and reviews are not authorship. The journal is the source because submit removes the lock that named earlier owners.
- An unreadable journal refuses the review. A missing journal refuses too, unless the ticket is fresh (no owner, lock, plan record or review submission, and no status past todo).
- A ticket whose journal does not show every owner (events naming no handle or thread, no authorship events, or an owner the journal never names) is reported, not guessed: the review is accepted and the gaps are listed as `authorship_gaps` in the command output and in its journal event.
- Existing review records stay valid. A reviewer who is now barred cannot record another, including an identical retry.
- Limit: the thread bar assumes one thread is one agent. Sub-agents of one conversation share the harness session identifier unless each exports its own `COORD_SESSION_ID`, so a reviewer sub-agent that shares a thread with an author, including its orchestrator, is refused as that author. Give each reviewer sub-agent its own `COORD_SESSION_ID` and registered handle.

### Takeover workspace report

- `gov claim <ticket> --transfer-to <handle> --human-admin-override "<reason>"` never creates, moves or removes a worktree. The new owner continues in the previous owner's worktree.
- The receipt, the journal event and `--dry-run` carry one `previous_workspace_retained` report of that worktree (`path`, `branch`, `previous_owner`, `workspace_owner`, `uncommitted_changes`, `unpushed_commits`, `other_worktrees`). A missing-lock takeover reports the worktree it rebuilds the lock from, and `--dry-run` runs the rebuild's own verification: it refuses with the same error, writing nothing, where the real claim refuses (a detached HEAD, a symbolic link, a branch that is not the ticket's). A transfer that has no workspace carries no report.
- A state that cannot be read is `"unknown"` with a `state_reason`: `path_missing`; `not_a_worktree_root` (git says the path is not a repository, or its toplevel is another checkout, or the repository does not list it, so no enclosing repository is read in its place); `probe_failed` (any other git failure, including permission, ownership and submodule errors); or `probe_timeout`. The report's own git probes run without `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY` and `GIT_COMMON_DIR` and with `LC_ALL=C`; each is limited to 5 seconds, killed with SIGKILL together with its process group, and the probes share a 15-second budget, so a probe that times out or is signalled reads unknown, never clean. Not bounded: the verification the missing-lock rebuild and its `--dry-run` run before the report (`verifyTicketWorktree`'s own git calls) and the non-git work (resolving paths). Each probe runs in its own process group, so if `gov` itself is interrupted a hung probe can outlive it until it exits. `other_worktrees` is `"unknown"` when the worktree list cannot be read.
- The report does not include live gate processes or ticket leases; releasing a worktree is `gov workspaces release`, never a takeover.

## Mapping Rule

The facade is orchestration only. It must not duplicate lifecycle logic from the governance core.

The mapping is:

- facade verbs orchestrate
- MCP and CLI adapt transport
- governance core mutates state

## Current Mapping

Current implementation in `coord/scripts/agent`:

- `agent bootstrap` -> `coord/scripts/gov agentid` (then `agentid --assign` only when unbound), `coord/scripts/gov doctor`, `coord/scripts/gov pick --mode general --limit 1`
- `agent next` -> `coord/scripts/gov pick --mode general --limit 1` by default
- `agent do <ticket>` / `agent do prepare <ticket>` -> `ticket`, then `start` for `todo`/`deferred`, `resume` for `doing`/`review`, then `explain`
- `agent do submit <ticket>` -> `coord/scripts/gov submit <ticket> ...`
- `agent review <ticket>` / `agent review prepare <ticket>` -> `coord/scripts/gov explain <ticket>`
- `agent resume <ticket>` -> `coord/scripts/gov resume <ticket>`, then `explain`
- `agent land <ticket>` -> `coord/scripts/gov land <ticket> ...`, or `finalize` when the no-PR flags are supplied
- `agent check [<ticket>]` -> `coord/scripts/gov doctor [--ticket <ticket>]`

Still deferred:

- capability-registry-driven automatic dispatch
- structured review-record subcommands
- richer prepare/submit mandate exchange beyond the current thin adapter

## Non-Goals

- do not replace `coord/scripts/gov` for admin, CI, or break-glass repair
- do not make `agent do` pretend coding is deterministic
- do not flatten Claude, Codex, and Gemini into one workflow model
