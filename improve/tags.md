# Failure tags

The scorer tags each failure in a run with one tag from this list. A fixed list keeps the count of a
failure across sessions a `GROUP BY`. Tags are slugs of lowercase letters, digits, `.`, `_` and `-`,
joined by colons; `<…>` is filled in from the run.

| Tag                           | When                                                                                                                                                                                                                                                                                 | Rule it breaks                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| `skipped-skill:<skill>`       | Did the work a factory skill covers without loading it, e.g. opened a PR without `stage-release`                                                                                                                                                                                     | the skill's description; factory.md "Ship it" |
| `skipped-step:<skill>:<step>` | Loaded the skill but skipped, reordered or half-did a step; `<step>` is its name under "Step names", never its number                                                                                                                                                                | that step                                     |
| `user-correction:scope`       | The user had to say it did more, or less, than asked                                                                                                                                                                                                                                 | factory.md "Keep it simple", "Stay surgical"  |
| `user-correction:assumption`  | Picked one reading of the request silently, and the user corrected it                                                                                                                                                                                                                | factory.md "Think first"                      |
| `user-correction:approach`    | The user rejected the approach after work had started on it                                                                                                                                                                                                                          | factory.md "Think first"                      |
| `user-correction:fact`        | Said something false about the code or the result, and the user corrected it                                                                                                                                                                                                         | reporting outcomes faithfully                 |
| `user-correction:design`      | Described a design choice in prose instead of drawing it, and the user asked for the drawing                                                                                                                                                                                         | factory.md "Working with the user"            |
| `user-correction:other`       | Any other correction from the user                                                                                                                                                                                                                                                   | the one it names                              |
| `review:<reviewer>`           | A confirmed blocking or should-fix review finding, e.g. `review:tests`; the kind of finding goes in the evidence                                                                                                                                                                     | the reviewer's prompt                         |
| `send-back:<reason>`          | The captain sent the PR back: `conflict`, `checks`, `deploy`, `proof` or `other`                                                                                                                                                                                                     | `stage-release` step it missed                |
| `blocked:<what>:<cause>`      | A hook, the shell guard or the permission classifier refused an action. `<what>` is `guard`, `push`, `deploy` or `classifier`; `<cause>` is a short slug for the rule or reason it gave, e.g. `blocked:guard:push-pipe`, `blocked:guard:sleep`, `blocked:classifier:archive-session` | the rule the block enforces                   |
| `loop:<what>`                 | Tried the same failing action 3 or more times: `command`, `test`, `edit`                                                                                                                                                                                                             | factory.md "Aim at a check"                   |
| `rule:<slug>`                 | Broke a factory.md rule nothing above covers, e.g. `rule:no-final-line`, `rule:unverified-claim`                                                                                                                                                                                     | that rule                                     |
| `other:<slug>`                | Nothing above fits                                                                                                                                                                                                                                                                   | the one it names                              |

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

| Skill           | `<step>`          | What it covers                                                               |
| --------------- | ----------------- | ---------------------------------------------------------------------------- |
| `review`        | `run-reviewers`   | Every picked reviewer runs in a fresh context, with its full prompt          |
| `review`        | `verify-findings` | The verifier settles the serious findings, the session checks the minor ones |
| `review`        | `show-reports`    | Each reviewer's section goes in the chat unedited, with its marks            |
| `review`        | `fix-and-rerun`   | Findings are fixed, and the reviewers run again after a serious one          |
| `stage-release` | `sort-changes`    | This task's changes are told apart from other sessions' work                 |
| `stage-release` | `update-docs`     | Specs and docs change in the same commit as what they state                  |
| `stage-release` | `run-checks`      | The full check before the first commit, the quick check after later changes  |
| `stage-release` | `stage-paths`     | Only this task's paths are staged, each by name                              |
| `stage-release` | `commit`          | The message's form, how it is passed to git, and the look at the result      |
| `stage-release` | `open-draft-pr`   | Rebase, push the branch, and open the PR with the body it needs so far       |
| `stage-release` | `pay-review`      | The review the change owes happens, and again when later changes owe one     |
| `stage-release` | `proof`           | The proof the change owes is run on the pushed commit and sent               |
| `stage-release` | `go-ahead`        | The user's yes, when the tier asks for one                                   |
| `stage-release` | `hand-off`        | Finish the body, wait for CI, mark or label the PR ready, wake the captain   |
| `stage-release` | `after-hand-off`  | Fix a PR that was sent back, and archive the session once it landed          |

For a step with no name here, such as one in `release-captain` or a project's own skill, use a short
slug of what the step does, e.g. `skipped-step:release-captain:confirm-prod`, never a number. When
one recurs, the weekly run's PR may add it here under the same slug.
