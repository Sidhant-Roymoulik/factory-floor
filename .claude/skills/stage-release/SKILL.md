---
name: stage-release
description: "Stage, check and commit the current task's changes, open them as a draft PR, pay what it owes on the pushed branch, then mark the PR ready and hand it off: labeled ready-to-ship for the release captain, or, in a project with no captain, to its owner to merge. Every session ends here; no session pushes to main. Works on Windows Git Bash and Linux."
allowed-tools: Bash(node "${CLAUDE_SKILL_DIR}/../../hooks/local.mts" *)
---

# Stage a release

`main` here is the project's default branch (`defaultBranch` in `.claude/factory.json`), `<repo>`
its `repo`, and "the project's steps" are the named sections under "The project's steps" at the end
of this skill, filled in as the skill loads; a section the project lacks is skipped. A push to
`main` is a production deploy (the project's `## Deploy`). Every session commits where it is (the
main checkout, its own worktree or a cloud container), opens a draft PR (step 6), pays what it owes
on that PR (step 7) and hands it off (step 8): to the release captain's queue, or, where
`.claude/factory.json` has no `captain`, to the owner, who merges. **No session pushes to `main`**:
only the release captain (`release-captain`) or the owner lands a PR.

## 1. Check where you are

```sh
git branch --show-current     # main: the main checkout, see below. Anything else: this session's branch
git status --short
```

On `main` you are in the main checkout, which other sessions may be editing. Sort every changed path
into **mine** (this task) or **not mine**. A path you didn't touch is someone else's in-flight work.
Leave it unstaged and don't revert it. In a worktree or a cloud container, every change is this
session's.

## 2. Specs and docs

A change updates the specs and docs that state what it changes, in the same commit, as the project's
`## Specs` says.

## 3. Check

Run the project's `## Checks`: the full check once, before the first commit. Every later check in
this skill (after a rebase that moved `HEAD`, a formatter's reformat or a round of review fixes) is
the **quick check** it names. CI runs the full check on every push, and step 8 waits for it. Stop
and report on a failure. Don't commit around it.

A `builder`'s passing run of either check counts as yours when it ran on `HEAD`'s code and
`git status --short` lists none of this task's paths. After its full check, steps 2 to 5 are done:
read the diff and go to step 6.

## 4. Stage explicit paths

```sh
git add <path> <path> …        # never `git add -A` / `git add .` / `git commit -a`
git diff --cached --stat       # must list exactly the "mine" paths
```

If a file holds both your hunks and someone else's, stage only yours with `git add -p <file>`. Where
that can't run (no TTY), build the blob yourself: write base-plus-your-hunks to a temp file, then
`git hash-object -w <tmp>` and `git update-index --cacheinfo 100644,<sha>,<path>`.

## 5. Commit

Write the message to a file with your file-writing tool, then commit with `-F`. Don't pipe a heredoc
into `git commit` or use PowerShell here-strings (`CLAUDE.md`, shell conventions).

- Subject: imperative, says what changed for the user, no trailing period.
- Body: why, plus anything a reviewer would miss.
- `Fixes #N` on its own line when the change closes an issue.

```sh
git commit -F .git/COMMIT_MSG_TMP && rm .git/COMMIT_MSG_TMP
git log -1 --pretty=%s          # the subject came out intact
git status --short              # the hook didn't leave your files modified
```

The pre-commit hook (`lint-staged`) runs Prettier on staged files and re-stages them, so the
committed tree can differ from the one you checked. If it reformatted any code file, run the quick
check (step 3).

## 6. Open a draft PR

Once the change is committed and checked, rebase, run the quick check (step 3) if the rebase moved
`HEAD`, push, and open a draft so CI runs while you pay what it owes. The gate
(`.claude/hooks/shell-guard.mts`) asks on a push that names `main` or runs from `main`; a push to
this task's own branch runs without asking. A push that names no branch is judged by the folder it
runs in (its `cd` or `git -C`), and one the gate can't read asks. Push in a call of its own, after
the checks have run in theirs: never chain it behind a check piped through `tail` or `grep`, whose
failure the pipe hides. Never route around the gate. Write the body file first: what the change does
(`Fixes #N`), its **Owes** (`node .claude/hooks/owed.mts --print`), and any field the project's
`## PR body` names. A cloud session ends the body with its `https://claude.ai/code/session_…` line
and keeps it last through step 8: a send-back reaches that session through it. Step 8 adds the rest.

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

Once the PR is open, rebase again only if it is sent back for a conflict. That rebase needs
`git push --force-with-lease origin HEAD` (on `main`, `HEAD:refs/heads/claude/<topic>`), and
conflict fixes owe a new review.

## 7. Pay what the change owes

`node .claude/hooks/owed.mts --print` lists it and the change's tier. Pay it on the pushed PR, each
part shown in the chat. A captain reviews again only when it adds a commit of its own
(`release-captain` step 3). The tier comes from the rules, never from this session: you may hold a
change for the user's look, never skip one the tier asks for.

- **Reviewers:** a `review` by each one listed. Check, commit and push each round of fixes before
  the next pass, pushing as in step 6.
- **Proof**, when the project's `## Proof` says one is owed: run on the pushed commit, every check
  passing and at least one failing without the change (a refactor: none may). When a look reviewer
  is listed it shows every affected screen at each of the project's widths (`owed.proofWidths` in
  `.claude/factory.json`), or says "no screen changed". Send it. A `builder`'s proof counts when it
  meets all of this and ran on the pushed commit; otherwise run it again.
- **The review's report**, in the PR body before you ask for the user's yes, since it shows what you
  rejected or declined. It names what is missing until it can be written; then upload the body:

  ```sh
  B="$(git rev-parse --git-dir)/PR_BODY_TMP"
  node .claude/skills/review/review-report.mts report "$B"
  gh pr edit <N> --body-file "$B"
  ```

- **The user's yes**, in a look or go-ahead tier: on the proof's screens (look), or naming each
  go-ahead listed. An auto tier asks for none.

## 8. Hand it off

1. Add these to the body:
   - **Proof:** each behavior and its verdict, the unproven ones named, and the screens shown or "no
     screen changed";
   - **Tier:** the tier `--print` gave, and the user's words, in quotes, when it is look or
     go-ahead.

   Check it as CI will (the `review-report` check, where the project runs it), then upload it as in
   step 7:

   ```sh
   node .claude/skills/review/review-report.mts check "$(git rev-parse --git-dir)/PR_BODY_TMP"
   ```

2. Wait for CI to pass on the PR's head commit: the local checks since step 3 left out the tests. A
   PR CI skips (the project's `## Deploy`) has no run, so run the full step 3 instead.

   ```sh
   gh pr checks <N> --watch       # waits for the checks to appear and finish
   ```

   In a cloud container, read them with the check-runs line there; its PR subscription brings the
   result. No checks listed yet means CI hasn't started: wait, it isn't green. Red: fix it, commit,
   push, and pay again what the fix owes (step 7).

3. Mark it ready, then, with a captain, label it: the captain sends back a draft. With none, leave
   the label off: the owner merges.

   ```sh
   gh pr ready <N>
   gh pr edit <N> --add-label ready-to-ship
   ```

4. With a captain, wake it: the cloud session titled "Release Captain (<project>)" (`project` in
   `.claude/factory.json`; `release-captain`) with "PR #<N> is ready to ship: <url>". A captain
   already shipping picks the PR up when it reads the queue again.
   - **Cloud:** `send_message` with that title as `session_name` and no `session_id` lists it; send
     to its `session_id` with `priority: "later"`. If none is listed, start it: `list_environments`,
     take the `environment_id` of the one named by `captain.environment` in `.claude/factory.json`,
     then `create_session` with that `environment_id`, that title, `source_url`
     `https://github.com/<repo>` (`repo` in `factory.json`, in the case GitHub shows, or the captain
     can start without the project's agents) and prompt `/release-captain`. Never let it inherit
     this session's environment, which may lack the deploy token. If no environment has that name,
     start nothing: tell the user the PR is queued and the captain's environment is missing.
   - **Local:** `SendMessage` to that title's row of `ListAgents`. If it isn't listed, tell the user
     the PR is queued and no captain is running.

Then stop. Report the PR link and that it is queued, or, with no captain, "PR #<N> is ready for you
to merge". Never push to `main` or watch a deploy.

## After the hand-off

A PR comes back when the captain sends it back (it removes the label and comments on the PR what
failed, and a cloud session also gets the text as a direct message) or, with no captain, when the
owner asks for changes on it. A local session sees either only when the user brings it back. Fix it
here. If the captain added a commit to the branch, leave it out, since the captain adds it again:
run `git fetch origin <branch>`, and push with `--force-with-lease`. Check, commit and push to the
same branch. Pay what it owes again if the fix changed reviewed code, then redo step 8.

It has landed when the captain's message says the PR landed and prod answered, or, with no captain,
when the owner merges it. Until then a merged PR hasn't shipped: its deploy can still fail or be
rolled back. A local session is archived by the desktop app's auto-archive setting. A cloud session
stays until the PR has landed; then, if `git status --porcelain` and `git log @{u}..` are both
empty, call `archive_session` with this session's id (`get_session` gives it). The landing is the
user's instruction to archive. Otherwise don't: tell the user what is unpushed. If the captain's
message says the deploy failed, do what its comment says: a new PR from `main`. A PR closed without
landing (the user dropped it): tell the user and wait.

## In a cloud container

GraphQL is refused, so `gh pr` fails. Use REST, in place of each `gh pr` command above. The `ccr`
path is the cloud proxy's own, not GitHub's.

```sh
R=repos/<repo>                                             # repo in .claude/factory.json
B="$(git rev-parse --git-dir)/PR_BODY_TMP"
gh api $R/pulls -f base=main -f head="$(git branch --show-current)" -f title="<the commit subject>" -F body=@"$B" -F draft=true --jq .number   # step 6
gh api $R/pulls/<N> --jq .head.sha                        # review's head commit
gh api -X PATCH $R/pulls/<N> -F body=@"$B" --jq .html_url   # steps 7 and 8, the body
gh api $R/commits/"$(git rev-parse HEAD)"/check-runs --jq '[.check_runs[] | select(.name != "review-report")] + ([.check_runs[] | select(.name == "review-report")] | sort_by(.id) | .[-1:]) | .[] | "\(.name) \(.status) \(.conclusion)"'   # step 8, CI
gh api -X POST $R/pulls/<N>/ccr/ready_for_review           # step 8, mark it ready
gh api $R/issues/<N>/labels -f 'labels[]=ready-to-ship'    # step 8, then the label (with a captain)
```

# The project's steps

!`node "${CLAUDE_SKILL_DIR}/../../hooks/local.mts" .claude/project/skills/release.local.md`
