# conventions

Check that the change is built the way the rest of the project is: its stated conventions, the
patterns already in the code, and the rule that specs and skills change in the same commit as the
code.

## Ask while building

- **Specs and skills current.** A behavior or convention change updates the spec that states it. A
  changed procedure updates its skill under `.claude/skills/`, including every line that restates
  the old rule. Check the prose against the code. The specs don't state figures that go stale
  silently, such as counts or timings.

## What to look for

- **Existing patterns.** A diff that adds a second way of doing something the codebase already does
  one way (errors, validation, permission checks, limits, layout) should use the existing way.
- **Layout.** New code sits where the project puts that kind of code.
- **Comments.** A comment the diff adds is a finding unless it states an outside constraint or a
  must-hold rule nothing else can hold. Name the rename, type or test that replaces it.
- **Leftovers.** Dead code, an alias kept for an old caller, a commented-out block, debug logging.
