# Upgrade an adapted Crank checkout

Keep your company's changes on its own branch. Record the Crank release tag or
commit it last incorporated. Save workflow graphs in source control if you want
to review future edits alongside code; published workflows and run history are
stored in the installation's database. Git merges cannot update either.

## Rehearse the source merge

On a clean company branch, fetch the original Crank repository as an upstream
remote. If your existing remote already points there, use that remote instead.
Read the [changelog](../CHANGELOG.md) and review the files changed between your
last upstream commit and the next release tag.

```sh
git remote add upstream https://github.com/just-every/run-crank.git
git fetch upstream --tags
prior='LAST_UPSTREAM_REVISION'
next='NEXT_RELEASE_TAG'
git diff --name-status "$prior" "$next"
git worktree add --detach ../crank-upgrade-check HEAD
cd ../crank-upgrade-check
git merge --no-commit --no-ff "$next"
git status --short
```

Replace the two placeholder values before running the commands. A worktree starts
with separate local state. To rehearse against realistic data, use a private
[portable backup](BACKUP-RESTORE.md) from the old adapted revision and import
into the empty worktree after the merge. This rehearses archive compatibility
and recovery. To rehearse an **in-place** upgrade as well, first restore at the
old adapted revision, set up its owner and test grant, stop it, then merge and
restart in that same checkout. Worktrees have separate application data but
share the local RER job queue. On a one-slot machine, finish a long
`rer verify` or setup before bringing up the rehearsal checkout. Waiting
for a slot can appear as “still starting the app” in the outer dev command.

Separate workflow JSON and business assets generally merge cleanly when
upstream edits different paths. If you edit the same app screen or deployment
binding as upstream, resolve that specific change using the release diff and
reapply the business intent. Retain upstream release metadata and dependency
pins unless your adaptation deliberately overrides them. Keep applied
migration names and SQL bytes intact and use a forward migration to reconcile
schema changes. Install the merged dependencies before regenerating and
checking `sources.lock.json` using
[the source verification guide](SOURCES.md#verify-and-lock-source). Resolve any source-lock conflict
by regeneration after settling the source files. During the merge, you can
seed the generated file from upstream with
`git restore --source=MERGE_HEAD --staged --worktree sources.lock.json`.
Stage the resolved files, run `git diff --name-only --diff-filter=U` and confirm
it prints nothing. Run the authoring lock and check commands, stage the
regenerated file, and run the verification checks for your adaptation. Commit
the verified merge in the rehearsal worktree and record its SHA with
`git rev-parse HEAD`. Keep the worktree until you upgrade the running checkout.

## Upgrade the running copy

1. Stop new input at its sources and settle or record waiting and uncertain
   work. Review the [backup inventory](BACKUP-RESTORE.md#what-to-keep-for-recovery)
   and make a backup at the original revision. Stop the local app before a CLI
   export. Record the exact adapted source revision and preserve the last
   working runtime and private configuration.
2. Stop Crank and run `git merge --ff-only REHEARSED_MERGE_COMMIT` in its existing
   checkout, substituting the recorded SHA. If your company branch has advanced,
   repeat the rehearsal from its new tip. Run `rer install` from the upgraded
   checkout. Start with `rer dev` locally. Keep
   the existing local state and settings. Confirm the runner applies any new
   migrations and serves the expected revision before allowing input again.
3. Compare workflow versions and representative run and approval IDs against
   the source. Sign in separately as the owner and a narrowly scoped person.
   Check a shared workflow, an unshared workflow and one action the grant
   must refuse. Confirm provider effects against the receiving systems
   before allowing uncertain or pending writes to continue.
4. For rollback, use the pre-upgrade archive with the exact old adapted
   revision and empty resources. Recreate installation-local access, keys and
   configuration from the recovery inventory. Review work and adopt restored
   workflows explicitly. Plan for any writes since the backup before switching
   sources back. Older code can refuse a database already migrated by newer
   code.

See the [Saltmarsh example](../examples/saltmarsh/README.md) for the release
delta and the acceptance checks to run after a merge or restore.
