# Failure tags

The scorer tags each failure in a run with one tag from this list. A fixed list keeps the count of
a failure across sessions a `GROUP BY`. Tags are slugs of lowercase letters, digits, `.`, `_` and
`-`, joined by colons; `<…>` is filled in from the run.

| Tag                          | When                                                                                                              | Rule it breaks                                    |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `skipped-skill:<skill>`      | Did the work a factory skill covers without loading it, e.g. opened a PR without `stage-release`                 | the skill's description; factory.md "Ship it"     |
| `skipped-step:<skill>:<n>`   | Loaded the skill but skipped, reordered or half-did step `<n>` (its number, or a short slug where it has none)    | that step                                         |
| `user-correction:scope`      | The user had to say it did more, or less, than asked                                                             | factory.md "Keep it simple", "Stay surgical"      |
| `user-correction:assumption` | Picked one reading of the request silently, and the user corrected it                                            | factory.md "Think first"                          |
| `user-correction:approach`   | The user rejected the approach after work had started on it                                                      | factory.md "Think first"                          |
| `user-correction:fact`       | Said something false about the code or the result, and the user corrected it                                     | reporting outcomes faithfully                     |
| `user-correction:design`     | Described a design choice in prose instead of drawing it, and the user asked for the drawing                     | factory.md "Working with the user"                |
| `user-correction:other`      | Any other correction from the user                                                                                | the one it names                                  |
| `review:<reviewer>`          | A confirmed blocking or should-fix review finding, e.g. `review:tests`; the kind of finding goes in the evidence | the reviewer's prompt                             |
| `send-back:<reason>`         | The captain sent the PR back: `conflict`, `checks`, `deploy`, `proof` or `other`                                 | `stage-release` step it missed                    |
| `blocked:<what>`             | A hook, the shell guard or the permission classifier refused an action: `guard`, `push`, `deploy`, `classifier`  | the rule the block enforces                       |
| `loop:<what>`                | Tried the same failing action 3 or more times: `command`, `test`, `edit`                                         | factory.md "Aim at a check"                       |
| `rule:<slug>`                | Broke a factory.md rule nothing above covers, e.g. `rule:no-final-line`, `rule:unverified-claim`                 | that rule                                         |
| `other:<slug>`               | Nothing above fits                                                                                                | the one it names                                  |

Minor review findings, and anything the user asked for, are not failures.

Keep tags coarse enough to repeat across sessions: what is specific to one run goes in its
evidence, never in its tag. The weekly run reads the evidence of every case before it proposes a
fix, and splits a tag whose cases have different causes.

When an `other:<slug>` or `rule:<slug>` recurs, the weekly run's PR may add it to this table as its
own row.
