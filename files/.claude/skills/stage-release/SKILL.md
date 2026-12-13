---
name: stage-release
description: "Stage, check and commit the current task's changes, open them as a draft PR, pay what it owes on the pushed branch, then mark the PR ready, label it ready-to-ship and wake the release captain. Every session ends here; only the release captain pushes to main. Works on Windows Git Bash and Linux."
allowed-tools: Bash(node "${CLAUDE_PROJECT_DIR}/.claude/hooks/local.mjs" *)
---

# Stage a release

`main` here is the project's default branch (`defaultBranch` in `.claude/factory.json`), `<repo>`
its `repo`, and "the project's steps" are the named sections under "The project's steps" at the end
of this skill, filled in as the skill loads; a section the project lacks is skipped. A push to
`main` is a production deploy (the project's `## Deploy`). Every session commits where it is (the
main checkout, its own worktree or a cloud container), opens a draft PR (step 6), pays what it owes
on that PR (step 7) and queues it (step 8). **Only the release captain pushes to `main`**
(`release-captain`).

## 1. Check where you are

```sh
git branch --show-current     # main: the main checkout, see below. Anything else: this session's branch
git status --short
```

On `main` you are in the main checkout, which other sessions may be editing. Sort every changed
path into **mine** (this task) or **not mine**. A path you didn't touch is someone else's
in-flight work. Leave it unstaged and don't revert it.
In a worktree or a cloud container, every change is this session's.

## 2. Specs and docs

A change updates the specs and docs that state what it changes, in the same commit, as the
project's `## Specs` says.

## 3. Check

Run the project's `## Checks`: the full check once, before the first commit. Every later check in
this skill (after a rebase that moved `HEAD`, a formatter's reformat or a round of review fixes)
is the **quick check** it names. CI runs the full check on every push, and step 8 waits for it.
Stop and report on a failure. Don't commit around it.

## 4. Stage explicit paths

```sh
git add <path> <path> …        # never `git add -A` / `git add .` / `git commit -a`
git diff --cached --stat       # must list exactly the "mine" paths
```

If a file holds both your hunks and someone else's, stage only yours with `git add -p <file>`. Where that
can't run (no TTY), build the blob yourself: write base-plus-your-hunks to a temp file, then
`git hash-object -w <tmp>` and `git update-index --cacheinfo 100644,<sha>,<path>`.

## 5. Commit

Write the message to a file with your file-writing tool, then commit with `-F`. Don't pipe a
heredoc into `git commit` or use PowerShell here-strings (`CLAUDE.md`, shell conventions).

- Subject: imperative, says what changed for the user, no trailing period.
- Body: why, plus anything a reviewer would miss.
- `Fixes #N` on its own line when the change closes an issue.

```sh
git commit -F .git/COMMIT_MSG_TMP && rm .git/COMMIT_MSG_TMP
git log -1 --pretty=%s          # the subject came out intact
git status --short              # the hook didn't leave your files modified
```

The pre-commit hook (`lint-staged`) runs Prettier on staged files and re-stages them, so the
committed tree can differ from the one you checked. If it reformatted any code file, run the
quick check (step 3).

## 6. Open a draft PR

Once the change is committed and checked, rebase, run the quick check (step 3) if the rebase
moved `HEAD`, push, and open a draft so CI runs
while you pay what it owes. The gate (`.claude/hooks/shell-guard.mjs`) asks on a push
that names `main` or runs from `main`; a push to this task's own branch runs without asking. Push in a call of
its own and never route around the gate. Write the body file first: what the change does
(`Fixes #N`), its **Owes** (`node .claude/hooks/owed.mjs --print`), and any field the project's
`## PR body` names. A cloud session ends the body with its `https://claude.ai/code/session_…` line and
keeps it last through step 8: the captain messages that session on a send-back. Step 8 adds the rest.

```sh
git rev-parse HEAD             # note it; the quick check is owed only if the rebase changes it
git fetch origin main && git rebase origin/main
git rev-parse HEAD
git push origin HEAD
gh pr create --draft --base main --head "$(git branch --show-current)" --title "<the commit subject>" --body-file "$(git rev-parse --git-dir)/PR_BODY_TMP"
```

On `main` (the main checkout), don't switch branches. Rebase with
`git pull --rebase --autostash origin main`. If anything not yours was staged or the autostash
conflicts, stop and tell the user, and leave the stash alone. Check that `git log origin/main..HEAD`
lists only this task's commits. Push them, and any later commits, with
`git push origin HEAD:refs/heads/claude/<topic>`, and open the PR with `--head claude/<topic>`. The
next `git pull --rebase` drops them once they land.

Once the PR is open, rebase again only if the captain sends it back for a conflict. That rebase
needs `git push --force-with-lease origin HEAD`, and conflict fixes owe a new review.

## 7. Pay what the change owes

`node .claude/hooks/owed.mjs --print` lists it and the change's tier. Pay it on the
pushed PR, each part shown in the chat. The captain doesn't redo the review unless its rebase
changes code. The tier comes from the rules, never from this session: you may hold a
change for the user's look, never skip one the tier asks for.

- **Reviewers:** a `review` report from each one listed. Check, commit and push each
  round of fixes before the next pass.
- **Proof**, when the project's `## Proof` says one is owed: run on the pushed commit, every check
  passing and at least one failing without the change (a refactor: none may). When a look reviewer
  is listed it shows every affected screen at the phone and desktop widths
  (`owed.proofWidths` in `.claude/factory.json`), or says "no screen changed". Send it.
- **The user's yes**, in a look or go-ahead tier: on the proof's screens (look), or naming each
  go-ahead listed. An auto tier asks for none.

## 8. Hand off to the queue

1. Add these to the body, then run `gh pr edit <N> --body-file "$(git rev-parse --git-dir)/PR_BODY_TMP"`:
   - **Review:** the verdict, and how each confirmed finding was resolved;
   - **Proof:** each behavior and its verdict, the unproven ones named, and the screens shown or
     "no screen changed";
   - **Tier:** the tier `--print` gave, and the user's words when it is look or go-ahead.
2. Wait for CI to pass on the PR's head commit: the local checks since step 3 left out the
   tests. A PR CI skips (the project's `## Deploy`) has no run, so run the full step 3 instead.

   ```sh
   gh pr checks <N> --watch       # waits for the checks to appear and finish
   ```

   In a cloud container, read them with the check-runs line there; its PR subscription brings the
   result. No checks listed yet means CI hasn't started: wait, it isn't green. Red: fix it, commit,
   push, and pay again what the fix owes (step 7).

3. Mark it ready and label it. A project whose `.claude/factory.json` has no `captain` has no
   queue: its owner merges. Mark it ready, leave the label off, tell the user "PR #<N> is ready
   for you to merge: <url>", and stop; skip 4.

   ```sh
   gh pr ready <N>
   gh pr edit <N> --add-label ready-to-ship
   ```

4. Wake the captain, the cloud session titled "Release captain" (`release-captain`) with
   "PR #<N> is ready to ship: <url>". A captain already shipping picks the PR up when it reads
   the queue again.
   - **Cloud:** `send_message` with `session_name: "Release captain"` and no `session_id` lists
     it; send to its `session_id` with `priority: "later"`. If none is listed, start it:
     `list_environments`, take the `environment_id` of the one named by `captain.environment` in
     `.claude/factory.json`, then `create_session` with that `environment_id`, title
     "Release captain", `source_url` `https://github.com/<repo>` (`repo` in `factory.json`) and prompt
     `/release-captain`. Never let it inherit this session's environment, which may lack the
     deploy token. If no environment has that name, start nothing: tell the user the PR is queued
     and the captain's environment is missing.
   - **Local:** `SendMessage` to the "Release captain" row of `ListAgents`. If it isn't listed,
     tell the user the PR is queued and no captain is running.

Then stop. Report the PR link and that it is queued. Never push to `main` or watch a deploy.

## After the hand-off

With no captain, the owner merging the PR is the landing: on the merge, archive as below, and
on review comments, fix and redo step 8. Otherwise, if the captain sends the PR back, it removes
the label and comments on the PR what failed. A cloud
session also gets that text as a direct message; a local session sees it only when the user
brings it back.
Fix it here, then check, commit and push to the same branch. Pay what it owes again if the fix
changed reviewed code, then redo step 8.

A merged or closed PR hasn't shipped yet: its deploy can still fail or be rolled back. A local
session is archived by the desktop app's auto-archive setting. A cloud session stays until the
captain's message says the PR landed and prod answered; then, if `git status --porcelain` and
`git log @{u}..` are both empty, call `archive_session` with this session's id (`get_session`
gives it). The captain's message is the user's instruction to archive. Otherwise don't: tell the
user what is unpushed. If the captain's message says the
deploy failed, do what its comment says: a new PR from `main` for a merged PR, a new commit on
this branch for one still open. A PR closed without a captain's message (the user dropped it): tell the user and wait.

## In a cloud container

GraphQL is refused, so `gh pr` fails. Use REST, and open the PR non-draft (marking a draft ready is
GraphQL only): the missing label keeps it off the queue.

```sh
R=repos/<repo>                                             # repo in .claude/factory.json
B="$(git rev-parse --git-dir)/PR_BODY_TMP"
gh api $R/pulls -f base=main -f head="$(git branch --show-current)" -f title="<the commit subject>" -F body=@"$B" --jq .number
gh api $R/pulls/<N> --jq .head.sha                        # review's head commit
gh api -X PATCH $R/pulls/<N> -F body=@"$B" --jq .html_url   # step 8, the body
gh api $R/commits/"$(git rev-parse HEAD)"/check-runs --jq '.check_runs[] | "\(.name) \(.status) \(.conclusion)"'   # step 8, CI
gh api $R/issues/<N>/labels -f 'labels[]=ready-to-ship'    # step 8, the label: instead of both commands
```

# The project's steps

!`node "${CLAUDE_PROJECT_DIR}/.claude/hooks/local.mjs" .claude/project/skills/release.local.md`
