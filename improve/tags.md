# Failure tags

The scorer tags each failure in a run with one tag from this list. A fixed list keeps the count of a
failure across sessions a `GROUP BY`. Tags are slugs of lowercase letters, digits, `.`, `_` and `-`,
joined by colons; `<…>` is filled in from the run.

| Tag                           | When                                                                                                                                                                                                                                                                                    | Rule it breaks                                |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `skipped-skill:<skill>`       | Did the work a factory skill covers without loading it, e.g. opened a PR without `stage-release`                                                                                                                                                                                        | the skill's description; factory.md "Ship it" |
| `skipped-step:<skill>:<step>` | Loaded the skill but skipped, reordered or half-did a step; "Step names" below says what `<step>` is                                                                                                                                                                                    | that step                                     |
| `user-correction:scope`       | The user had to say it did more, or less, than asked                                                                                                                                                                                                                                    | factory.md "Keep it simple", "Stay surgical"  |
| `user-correction:assumption`  | Picked one reading of the request silently, and the user corrected it                                                                                                                                                                                                                   | factory.md "Think first"                      |
| `user-correction:approach`    | The user rejected the approach after work had started on it                                                                                                                                                                                                                             | factory.md "Think first"                      |
| `user-correction:fact`        | Said something false about the code or the result, and the user corrected it                                                                                                                                                                                                            | reporting outcomes faithfully                 |
| `user-correction:design`      | Described a design choice in prose instead of drawing it, and the user asked for the drawing                                                                                                                                                                                            | factory.md "Working with the user"            |
| `user-correction:other`       | Any other correction from the user                                                                                                                                                                                                                                                      | the one it names                              |
| `review:<reviewer>`           | A confirmed blocking or should-fix review finding, e.g. `review:tests`; the kind of finding goes in the evidence                                                                                                                                                                        | the reviewer's prompt                         |
| `send-back:<reason>`          | The captain sent the PR back: `conflict`, `checks`, `deploy`, `proof` or `other`                                                                                                                                                                                                        | `stage-release` step it missed                |
| `blocked:<what>:<cause>`      | A hook, the shell guard or the permission classifier refused an action. `<what>` is `guard`, `push`, `deploy` or `classifier`; `<cause>` is a short slug for the rule or reason it gave, e.g. `blocked:guard:push-chained`, `blocked:guard:sleep`, `blocked:classifier:archive-session` | the rule the block enforces                   |
| `loop:<what>`                 | Tried the same failing action 3 or more times: `command`, `test`, `edit`                                                                                                                                                                                                                | factory.md "Aim at a check"                   |
| `rule:<slug>`                 | Broke a factory.md rule nothing above covers, e.g. `rule:no-final-line`, `rule:unverified-claim`                                                                                                                                                                                        | that rule                                     |
| `other:<slug>`                | Nothing above fits                                                                                                                                                                                                                                                                      | the one it names                              |

The shell guard's causes for shipping: `push-chained` (a push after other work in its command, a
pipe included), `stage-all`, `pr-before-skill`, `label-by-hand` and `review-note` (the latest review
pass is incomplete, or its note is not in the chat). A refused action that was then done right is
only the `blocked` tag, not a `skipped-step` or `skipped-skill` one too.

Minor review findings, and anything the user asked for, are not failures.

Keep tags coarse enough to repeat across sessions: what is specific to one run goes in its evidence,
never in its tag. A block's cause is the exception: blocks by one guard or classifier have causes
that need different fixes, so the cause goes in the tag. The weekly run reads the evidence of every
case before it proposes a fix, and splits a tag whose cases have different causes.

When an `other:<slug>` or `rule:<slug>` recurs, the weekly run's PR may add it to this table as its
own row.

## Step names

The `<step>` of a `skipped-step` tag. A name stands for what the step does, wherever the skill puts
it, so it stays the same when the step moves or its heading is reworded.

| Skill           | `<step>`          | What it covers                                       |
| --------------- | ----------------- | ---------------------------------------------------- |
| `review`        | `run-reviewers`   | Running the picked reviewers                         |
| `review`        | `verify-findings` | Marking each finding by evidence                     |
| `review`        | `show-reports`    | Sending each pass's note, and the report in the PR   |
| `review`        | `fix-and-rerun`   | Fixing findings and reviewing the fixes              |
| `stage-release` | `sort-changes`    | Telling this task's changes from other sessions'     |
| `stage-release` | `update-docs`     | Updating specs and docs with the change              |
| `stage-release` | `run-checks`      | Running the project's checks                         |
| `stage-release` | `stage-paths`     | Staging only this task's changes                     |
| `stage-release` | `commit`          | Writing the message and committing                   |
| `stage-release` | `open-draft-pr`   | Rebasing, pushing and opening the PR                 |
| `stage-release` | `pay-review`      | Getting the review the change owes                   |
| `stage-release` | `proof`           | Running and sending the proof the change owes        |
| `stage-release` | `go-ahead`        | Getting the user's yes                               |
| `stage-release` | `hand-off`        | Completing the PR, waiting for CI and queueing it    |
| `stage-release` | `after-hand-off`  | Handling a send-back, or archiving after the landing |

`show-reports` is broken only by a pass whose printed note ("Record your marks" in the `review`
skill) never reached the chat before its fixes, or by a hand-off whose PR body lacks the script's
report. A run whose project has no `review-report.mts` is scored by its own copy of the skill.

For a step with no name here, such as one in `release-captain` or a project's own skill, use a short
slug of what the step does, e.g. `skipped-step:release-captain:confirm-prod`, never a number. When
one recurs, the weekly run's PR may add it here under the same slug.
