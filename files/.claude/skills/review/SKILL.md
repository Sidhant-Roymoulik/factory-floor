---
name: review
description: "Reviews a change's diff before it lands: reviewers by concern (performance, correctness, security, conventions, tests, simplification, documentation, and visual, which reads screenshots at each of the project's widths, plus any the project adds), picked by the paths changed, run in parallel subagents, a fresh verifier proves the serious findings by running code, and a script builds the report of every finding for the PR body. Use when the owed hook says a change owes a review (stage-release step 7)."
allowed-tools: Bash(node "${CLAUDE_SKILL_DIR}/../../hooks/local.mts" *)
---

# Review

A change owes a review of its diff since the default branch, by the reviewers `owed.mts --print`
lists, and its report in the PR body before the PR is labeled `ready-to-ship`. Run it on the draft
PR once every commit is pushed: `git status --short` is clean, and `git rev-parse HEAD` equals the
PR's head commit. The release captain instead runs it as `release-captain` step 3 says. Each
reviewer covers one concern the checks can't judge.

## 1. Run the reviewers

Run the reviewers `.claude/project/owed.json` picks for the paths changed, as this prints them with
the path that picked each:

```sh
node .claude/hooks/owed.mts --print
```

Spawn the `reviewer` subagents all in one message so they run in parallel. Whichever of `tests`,
`conventions`, `simplification` and `documentation` are picked share one subagent, which returns a
section for each: one context for all four costs less than half as much and, replayed on merged PRs,
found as much. Every other reviewer gets its own, since sharing one found less. A subagent's prompt
is, in order:

1. `.claude/skills/review/reviewers/common.md` (the shared rules and output format), then the
   project's `common.local.md`;
2. for each reviewer it holds, in the order above, `.claude/skills/review/reviewers/<name>.md`, then
   the project's `<name>.local.md`. A reviewer with only a project `<name>.md` is the project's own.

The project's files are under "The project's reviewer prompts" at the end of this skill, which
Claude Code fills from `.claude/project/reviewers/` as the skill loads. Paste each one the subagent
gets into its task verbatim, under its file name; give the factory files as paths. A file the
project lacks is left out.

A reviewer's section is `## <name>`. Give each subagent those, the names of the reviewers it holds,
the checkout path, the range `git diff $(git merge-base origin/<default branch> HEAD) HEAD`, and the
path that picked each reviewer. Give the `visual` reviewer the PNG paths of the affected screens at
each of the project's widths (`owed.proofWidths` in `.claude/factory.json`), from the project's
proof, or say that no screen changed.

A picked reviewer with nothing in scope says so in a line and passes. The value is in fresh contexts
that start from the concerns, so the main conversation, whose change this is, doesn't review it
itself.

Then take their reports in. The script reads them from the subagents' transcripts, numbers each
finding (`F1`, `F2`, …) and names whatever is missing, here and after every step below:

```sh
node .claude/skills/review/review-report.mts collect
```

It knows a report by its agent's type and by the checkout path in its task. In a session that has no
`reviewer` or `verifier` type, use a general one whose task opens with
`Read .claude/agents/reviewer.md`, or `verifier.md`, in those words. If it still can't find a report
that was returned, save the section to a file, unedited, and add `--from <file>`.

## 2. Verify every finding

The change is yours, whoever typed it, so you don't judge the serious findings against it. Give
every **blocking** and **should fix** finding of the pass to one `verifier` subagent: the project's
`verifier.local.md` verbatim, if it has one, the findings unedited with their ids, the checkout, the
range and a scratch directory. It settles each by a run. Delete any `zz-verify-*` file it left, and
run `collect` again to take its marks in.

You check the **minor** ones, and the visual reviewer's of any severity: open the cited line or
screenshot. Either way, the mark is one of:

- **Confirmed:** reproduced, or seen in the code.
- **Rejected:** with the evidence that the code doesn't do what it says. Without evidence it isn't
  rejected.
- **Unverified:** not settled either way, with what was tried.

## 3. Record your marks

Write yours to a JSON file in your scratch directory and run `review-report.mts note <file>`:

```json
{
  "F2": { "mark": "Confirmed", "evidence": "a.ts:12 sorts by name only", "declined": "why" },
  "F3": { "same": "F1" },
  "F4": { "mark": "Rejected", "evidence": "b.ts:40 returns first" }
}
```

- `same`: the same problem as another finding, whose mark and outcome it takes. One the verifier
  settles can only share a finding the verifier settled and didn't reject.
- `grade`: the severity you'd give a real problem the reviewer graded too high or too low.
- An outcome, once there is one (step 4): `fixed` (the commit that fixed it, or `PR body`),
  `declined` (why), or `accepted` (the user's words, when they choose to leave a finding as it is).
- `private`: `true` keeps a finding's details out of the PR body. The script already does so for a
  security finding that was there before the diff or isn't fixed.

Once every finding has its mark, the script prints the pass's note. Send it in the chat as printed,
before any fix, on every pass.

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
  behavior or open access. Those that share a subagent in step 1 share one here too. Give each its
  previous section so it can confirm the fix. Repeat until a pass has none left. If a finding comes
  back unchanged after you fixed it, or an unverified one can't be settled, stop and ask the user
  rather than running another pass.
- **Minor:** fix it in the same commit when that leaves the code better. Decline it when the fix
  costs more than the problem, such as an abstraction with one caller or a guard for an input that
  can't occur; lack of time is no reason, and one you'd grade higher than minor is never declined.
  It doesn't hold the label. A pass whose only findings are minor ends the review: fix the ones you
  didn't decline, run the quick check, commit, push, and go on to `stage-release` step 8 without
  another round.
- **A rebase** that needed conflict fixes changes the diff, so it owes a review again.

## 5. Put the report in the PR body

`stage-release` step 7 runs `review-report.mts report <body file>`, also when no reviewer is owed.
It writes every reviewer's verdicts and every finding, with its evidence and outcome, and refuses
while something is missing. Never edit the block it writes, which could hide a finding from the
user: note what is wrong and run it again.

# The project's reviewer prompts

!`node "${CLAUDE_SKILL_DIR}/../../hooks/local.mts" .claude/project/reviewers`
