# Worktree hygiene (COORD-1079)

Releasable worktrees must not pile up silently. The engine checks limits at `gov start` and `gov claim`,
`gov doctor` reports counts, and one command cleans up on request. None of it is prompt or skill text; the
rules live in the release core (`coord/engine/scripts/workspace-release.js`).

Human ruling, 2026-12-01: cleanup runs only when a named session runs the command, and is never scheduled.
Nothing here is driven by cron, a timer, a hook, a CI job, `gov doctor --fix` or any other automatic trigger.
`gov doctor` and `gov workspaces status` only report.

## Policy: `worktreeHygiene` in `coord/project.config.js`

Engine defaults are all off. A project opts in. There is no key that schedules or enables a removal.

| Key | Meaning | Engine default |
| --- | --- | --- |
| `warnReleasable` | `gov start` and `gov claim` warn when the claiming handle has MORE releasable worktrees than this | `null` (off) |
| `refuseReleasable` | the same, but the verb refuses | `null` (off) |
| `warnFreeDiskMb` / `refuseFreeDiskMb` | warn / refuse when free space on the worktree filesystem is BELOW this | `null` (off) |
| `doctorReport` | `gov doctor` prints releasable and retained counts by reason | `false` |

`refuseReleasable` must not be below `warnReleasable`; `refuseFreeDiskMb` must not be above
`warnFreeDiskMb`. A reading that cannot be taken (probe failure, no disk reading) is reported and never
refuses. Re-binding your own in-flight ticket with `gov claim` only warns; refusing it would strand running work.
This repository sets warn limits only and has doctor print the counts.

## The cleanup command

```
coord/scripts/gov workspaces hygiene --dry-run   # lists what would go, and why each other checkout is kept
coord/scripts/gov workspaces hygiene             # does it, as the session that runs it
coord/scripts/gov cleanup-helpers <repo> --yes   # only the helper family of the same run
```

A run that removes anything must be made by a named, active session. With no session the verb refuses
before it evaluates or removes anything, and every removal it journals carries that session's owner and
session id (`run_by` names it in the output). `--dry-run` removes nothing and needs no session.

It covers two families through the one release core:

1. ticket worktrees and registered review checkouts, exactly as `gov workspaces release`;
2. helper and detached checkouts (formerly `gov cleanup-helpers`, which force-removed every one), now the same decision path.

A checkout is kept when any keep rule of the project's cleanup policy holds (next sections): uncommitted or hidden edits;
commits whose changes are on no remote branch; git lock; live or unknown ticket lease; recent tracked-file change;
registered gate process; a process whose cwd is inside, or one the probe cannot rule out; another worktree's `node_modules`
pointing into it; an operation in progress; for helpers, a ticket that is not done or superseded or a checkout that cannot be
attributed to exactly one ticket; and, under `strict`, reflog-only commits and ignored files. An unregistered non-ticket
checkout is reported and never removed, whatever its branch name says. Folder mtime is never used. Every removal is
journaled, names the policy and what it gave up, and is re-checked under the governance mutation lock.

The hook (`runtime-authority-hook.js`) allows these governed verbs and denies raw `rm -rf` and
`git worktree remove`, including a quoted spelling such as `git "worktree" "remove" x`. A subcommand built
through a shell variable or substitution cannot be read without running the shell and is not covered.

## Running processes: the process probe

Whether a process could be working inside a checkout is decided by one module, `worktree-process-probe.js`
(taken from COORD-1101, probe only; none of that ticket's other parts is included), through one rule,
`processCwdKeep` in `workspace-release.js`. The probe reads `/proc`:

- a readable working directory inside the checkout (the path or its real path) keeps it;
- other users' processes are skipped;
- a same-user process whose working directory cannot be read is excluded only by structure, never by name,
  and only when nothing about it could be an agent or a tool it runs: a detached childless process with no
  terminal (ssh-agent shape), a childless process whose parent is readable and outside the checkout, or a
  session monitor all of whose children are readable and outside (sshd shape). Anything else, including
  anything with a controlling terminal, stays unknown and keeps the checkout;
- no readable process table is "unknown", which keeps the checkout.

Known limits. Each is covered, if at all, only by the other keep rules (lease, recent tracked-file change,
gate processes, dirty, unpushed, ignored files, the fresh remote check):

- an agent whose working directory is the repository root, outside the checkout, is not seen;
- a detached, childless, terminal-less process in the checkout whose directory cannot be read is treated as
  a harmless helper, and so is a childless process whose parent is outside;
- other users' processes are skipped;
- no `/proc` means unknown, so nothing is removed.

`worktree-process-probe.test.js` pins these, including the real-path case (a checkout reached through a
symlink is the same place), and `workspace-release-cli.test.js` shows that with an agent at the repository
root each trace it leaves in a checkout is caught by its own rule, and that a checkout with no trace at all
is not protected by the process rule. On a host where the probe cannot rule out some process, nothing is
removed: look for `process_cwd_unreadable` in `gov workspaces hygiene --dry-run`.

## Branches and refs

Cleanup removes worktrees; it does not touch refs. `gov workspaces hygiene` and `gov workspaces release` never
delete or move a branch, tag or remote ref, never push, never fetch with pruning, and never run `gc` or
`prune`; `git worktree prune` removes only worktree registrations. A helper is removed only when a branch the
remote reports now contains its HEAD, so a commit that a remote branch holds (such as an immutable source
commit that a release build needs) stays reachable through that branch. The one exception is dev's explicit
`gov cleanup-helpers <repo> --yes --delete-branch`, which also deletes the removed helper's own LOCAL branch
(never a remote one). `workspace-release-cli.test.js` pins both: with a commit held only by a remote branch,
a run of both verbs leaves every local ref, remote ref and tag identical; and `--delete-branch` removes
exactly the helper's own local branch.

## The cleanup policy: `worktreeCleanup.keep`

Human ruling, 2026-12-01: "it is ok to lose some work but this kind of swell is dangerous". The project chooses, once, how
much a cleanup may give up. The choice is made at setup (`coord init --wizard --cleanup-keep <reclaim|strict>`; the
generated `coord/project.config.js` carries it) and lives in `coord/project.config.js`:

```js
worktreeCleanup: { keep: "reclaim" },   // or "strict"; anything else is refused before a cleanup evaluates anything
```

A project that has not chosen gets `reclaim`. This repository states `reclaim`. One decision path serves both policies:
`strict` adds keep checks on top of what `reclaim` keeps and nothing else differs. The choices are defined once, in
`worktree-hygiene.js`. Facts that name no policy are read as `strict`.

**reclaim** keeps a worktree only for:

1. uncommitted tracked changes, including assume-unchanged, skip-worktree and sparse-excluded edits (`git ls-files -v`
   flags other than `H`);
2. commits on the worktree's current branch or HEAD whose changes are on no remote branch. This is judged by changes, not
   ids: a commit counts as preserved when a branch the remote reports right now contains it, or `git cherry` finds an
   equivalent patch in one (a rebase or cherry-pick), or it is contained in the PR head of a squash-merged PR that the
   remote proves (see below). The integration branch and the checkout's own branch are tried first and at most 40
   branches are compared; a commit still unproven keeps the checkout;
3. a live process, live lease, running gate, git lock, or an operation in progress (rebase, merge, bisect,
   cherry-pick, revert, sequencer);
4. anything the remote cannot answer (an unreachable origin, an unreadable listing): nothing is guessed.

**reclaim gives up, and says so:** commits that only the HEAD reflog, `refs/worktree`, `refs/bisect`, `refs/rewritten`,
`ORIG_HEAD`, `FETCH_HEAD` and the like hold; other branches' reflogs; every ignored file (`.env`, caches, build output, a
nested `node_modules`); and a remote branch tip that was never fetched when the patch is otherwise proven. Every removal
names the policy and what it gave up in its journal event and in the command output:

```json
{ "keep_policy": "reclaim", "given_up": { "reflog_only_commits": 2, "reflog_only_commit_ids": ["<sha>", "<sha>"], "ignored_files": [".env", "dist/"], "ignored_file_count": 2 } }
```

(`ignored_files` lists up to 200 paths as git reports them; the count is exact; `null` means the probe could not say.)
Refs, tags and remote branches are never touched. Issue and analysis tickets keep their own archive rules for their
ignored reports.

**strict** also keeps for commits held only by the reflog, per-worktree refs or `ORIG_HEAD` and the like (every commit
must be contained in a remote branch by id), and for any ignored file except a top-level `node_modules/`. Choose it when
losing a local-only commit or a `.env` is not acceptable; it leaves much dead work in place.

### The checkout's own git state

The probe scans every top-level file of the worktree's git directory whose name is upper-case letters, digits and
underscores (`ORIG_HEAD`, `FETCH_HEAD`, `MERGE_HEAD`, and any name a tool or a person made), the HEAD reflog, and the
per-worktree refs (`refs/worktree`, `refs/bisect`, `refs/rewritten`). Under `strict` any commit they hold that no remote branch
contains keeps the checkout. Under `reclaim` those commits are given up and counted in `given_up.reflog_only_commits`.
A lower-case file name is not scanned.

### Remote calls are bounded

Every call to the remote (`git ls-remote`, `gh pr list`, `gh pr view`) made by the release probes has a 30 second timeout
and never prompts. A timeout is an unanswered question: the probe records an error and the checkout is kept. `gov start`
and `gov claim` never wait on the remote at all: their releasable count (the `warnReleasable` and `refuseReleasable`
limits) comes from the last complete report (`gov doctor`, `gov workspaces hygiene` with or without `--dry-run`), kept in
`coord/.runtime/worktree-hygiene-counts.json` for 24 hours. With no recent report the count is skipped and only the
free-disk limits apply.

### Close-time removal is separate

Removing a worktree when a ticket closes (`cleanupClosedTicketWorkspace`, which calls `removeGovernedWorktree` with its
default `allowForce`) does not use these shared rules and is not changed by this ticket (COORD-1108 covers it).

### The removal repeats the decision's proof

The decision and the removal use the same proof. When a worktree is removed (under the governance mutation lock, right
after the decision is made again from fresh facts), the removal recomputes it against the remote as it is at that
moment: the remote branches, patch equivalence against them, the PR head when the remote proves it, and under `strict` the
by-id rule on the checkout's own git state. A decision that is still valid removes; one that changed (a new commit, a ref
that moved, a remote that no longer answers) refuses. The old by-id check (`rev-list HEAD --not --remotes`) is used only by
removals that have no such proof to repeat. Without this a rebased or squash-merged branch, which the decision rightly
clears, would be refused at the moment of removal by a clone that pruned the deleted branch.

A removal that is refused or fails never ends the run: it is reported in the output as `removal_refused` with the reason,
journaled (`workspace_removal_refused`, under the session that ran it), and the next candidate is processed. Helper
checkouts report `helper_removal_failed` the same way.

### What a removal gives up is named

`given_up.reflog_only_commits` is the exact count and `given_up.reflog_only_commit_ids` lists up to 20 of those commits by
id, in the journal event and in the command output, so a lost commit can still be found with `git cat-file` until git
collects it.

### A squash-merged PR whose branch was deleted

The PR head counts as preserved only when the host says the PR is merged and `git ls-remote origin refs/pull/<n>/head`
returns exactly the PR's head sha right now, and only for the commits that head contains. A commit made on the branch after
the PR head, a missing ref, another sha or an unanswered host keeps the checkout.

### Dead work that stays under each policy

- Under both: worktrees with uncommitted, assume-unchanged or skip-worktree edits; commits on the current branch that are
  on no remote branch; an open bisect, rebase, merge or cherry-pick; a live process, lease or gate.
- Under `strict` only: worktrees that were ever amended, rebased, reset or force-pushed (the reflog holds the old commits
  until gc expires it or the owner drops it with `git reflog expire --expire=now --expire-unreachable=now --all` and
  removes `ORIG_HEAD`), and worktrees with `.env`, reports, caches, build output or a nested `node_modules/`.
`gov workspaces hygiene --dry-run` names the reason for each.

Hook limit: the barrier reads executable text, so a harmless command that merely contains the words `git worktree
remove` unquoted (for example `echo git worktree remove x`, or those words in a shell comment) is also denied. Quote the
text or put it in a file.

## What `cleanup-helpers` now keeps that dev removed

Dev removed every helper-looking worktree with `git worktree remove --force`. It is now kept when it is: dirty or has a
hidden edit; has commits on its HEAD whose changes are on no remote branch; git-locked; not attributable to exactly one
ticket (none, or several); of a ticket that is not done or superseded; has a live lease or recent tracked-file change; has
a registered gate process; has a dependent `node_modules`; has a process working inside it or a process the probe cannot
rule out; has an operation in progress; an unregistered non-ticket checkout; when the remote cannot answer; or when no named
session runs it. Under `strict` it is also kept for reflog-only commits and ignored files. Under both policies a removal
names what it gave up.
