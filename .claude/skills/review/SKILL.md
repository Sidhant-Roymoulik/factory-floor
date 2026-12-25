---
name: review
description: "Reviews a change's diff before it lands: one reviewer subagent per concern (performance, correctness, security, conventions, tests, simplification, documentation, and visual, which reads screenshots at each of the project's widths, plus any the project adds), picked by the paths changed, runs in parallel, a fresh verifier proves the serious findings by running code, and a summary in the chat lists every finding with its mark. Use when the owed hook says a change owes a review (stage-release step 7)."
allowed-tools: Bash(node "${CLAUDE_PROJECT_DIR}/.claude/hooks/local.mts" *)
---

# Review

A change owes a review of its diff since the default branch, by the reviewers `owed.mts --print`
lists. Show it in the chat before the PR is labeled `ready-to-ship` (`stage-release` step 7). Run it
on the draft PR once every commit is pushed: `git status --short` is clean, and `git rev-parse HEAD`
equals the PR's head commit. The release captain instead runs it on its unpushed `ship/<N>`, and
fixes nothing: it sends the PR back on a blocking verdict and only lists minor findings
(`release-captain` step 3). Each reviewer covers one concern the checks can't judge.

## 1. Run the reviewers

Run the reviewers `.claude/project/owed.json` picks for the paths changed, as this prints them with
the path that picked each:

```sh
node .claude/hooks/owed.mts --print
```

Spawn one `reviewer` subagent per picked reviewer, all in one message so they run in parallel. A
reviewer's prompt is, in order:

1. `.claude/skills/review/reviewers/common.md` (the shared rules and output format), then the
   project's `common.local.md`;
2. `.claude/skills/review/reviewers/<name>.md`, then the project's `<name>.local.md`. A reviewer
   with only a project `<name>.md` is the project's own.

The project's files are under "The project's reviewer prompts" at the end of this skill, which
Claude Code fills from `.claude/project/reviewers/` as the skill loads. Paste each one the reviewer
gets into its task verbatim, under its file name; give the factory files as paths. A file the
project lacks is left out.

Its section is `## <name>`. Give each one those, the checkout path, the range
`git diff $(git merge-base origin/<default branch> HEAD) HEAD`, and the path that picked it. Give
the `visual` reviewer the PNG paths of the affected screens at each of the project's widths
(`owed.proofWidths` in `.claude/factory.json`), from the project's proof, or say that no screen
changed.

A picked reviewer with nothing in scope says so in a line and passes. Name the reviewers you skipped
above the summary. The value is in fresh contexts that each start from one concern, so the main
conversation, whose change this is, doesn't review it itself.

## 2. Verify every finding

The change is yours, whoever typed it, so you don't judge the serious findings against it. Give
every **blocking** and **should fix** finding of the pass to one `verifier` subagent: the project's
`verifier.local.md` verbatim, if it has one, the findings unedited, the checkout, the range and a
scratch directory. It settles each by a run and returns the evidence. Delete any `zz-verify-*` file
it left.

You check the **minor** ones, and the visual reviewer's of any severity: open the cited line or
screenshot. Either way, the mark is one of:

- **Confirmed:** reproduced, or seen in the code.
- **Rejected:** with the evidence that the code doesn't do what it says. Without evidence it isn't
  rejected.
- **Unverified:** not settled either way, with what was tried.

A finding about a real problem that the reviewer graded too high or too low keeps its own severity,
and you note the one you'd give it.

## 3. Show a summary

On every pass, not only the last, show the chat a summary that has:

- one line per reviewer with its verdict, and the overall verdict: blocking if any confirmed or
  unverified finding is blocking or should fix, otherwise pass. A blocking verdict means the label
  is held, not that a finding is graded blocking;
- every finding from every reviewer, minor and rejected ones included, so the user can overrule you:
  its reviewer, its severity (and the one you'd give it, if different), what is wrong in a line, its
  mark, the reason or evidence for the mark, and, for a minor one you decline (step 4), why.
  Findings that several reviewers raised can share one entry that names them all. A reviewer with no
  findings needs only its verdict line.

## 4. Act on it

Act on every confirmed and unverified finding, on every pass, by its severity below. Rejected ones
need nothing unless the user disagrees. When the fixes are big enough to hand off
(`.claude/rules/factory.md`, "Handing work to the builder"), give a pass's fixes to a new `builder`
as one batch: the findings unedited with their marks, and how to fix any that leaves a choice. Then
read the diff and push; `stage-release` step 3 says when its quick check counts.

- **Blocking or should fix:** these hold the `ready-to-ship` label. Fix them, run the quick check
  (`stage-release` step 3), commit, push to the PR branch, and review the new diff again with each
  reviewer that raised one of them, any reviewer a newly changed path now picks, and `correctness`
  and `security` when the fix changed a path that picks them, since a fix for any concern can break
  behavior or open access. Give each its previous section so it can confirm the fix. Repeat until a
  pass has none left. If a finding comes back unchanged after you fixed it, or an unverified one
  can't be settled, stop and ask the user rather than running another pass.
- **Minor:** fix it in the same commit when that leaves the code better. Decline it when the fix
  costs more than the problem, such as an abstraction with one caller or a guard for an input that
  can't occur; lack of time is no reason, and one you'd grade higher than minor is never declined.
  It doesn't hold the label. A pass whose only findings are minor ends the review: fix the ones you
  didn't decline, run the quick check, commit, push, and go on to `stage-release` step 8 without
  another round.
- **A rebase** that needed conflict fixes changes the diff, so it owes a review again.

# The project's reviewer prompts

!`node "${CLAUDE_PROJECT_DIR}/.claude/hooks/local.mts" .claude/project/reviewers`
