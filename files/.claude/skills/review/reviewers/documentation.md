# documentation

Check that every doc a change adds or touches reads as the system's current state and says each
thing once. Docs are the project's specs and other docs, `CLAUDE.md`, and the skills and reviewer
prompts under `.claude/`. Code comments are the `conventions` reviewer's. Judge the text as it reads
after the diff, not the diff's own lines: the next agent reads the result and never sees the change.

Where the project's lint already fails on something here (an issue or PR number, a narrating
phrase), don't repeat what it catches. Look for what it can't.

## Ask while building

- **A stale statement.** Grep the old name, number, flag or rule the diff changes through every doc,
  skill and reviewer prompt, the ones the diff didn't touch included. A sentence the diff made false
  is a finding at its own `path:line`.
- **A fact in two places.** Search the repo for each new or changed fact (a name, a limit, a rule, a
  command, a list of files or values). If it already lives in another doc, code, a type or a config,
  keep one home and link to it with a section reference. Name the home and the copy to cut. A table
  that restates what code or a test says is a copy. Copies that agree are still copies: a diff that
  edits the same fact in several files is the finding.

## What to look for

- **History in disguise.** The after-state told as a before-state: "now", "no longer", "instead of
  the old", "the new", "legacy", "switched to", a migration or PR named as a milestone, a section
  kept to explain why something changed. A doc says what is true and why it must be, never how it
  got there. Rewrite it as the current state; delete what only recorded the change.
- **Figures that go stale silently.** A count, size, timing or list of everything. Name the command
  that produces it instead.
- **Prose that restates code.** A doc line that narrates what a function does, where a path or a
  `file.ts` name in a link would do.
- **A broken reference.** A link, `§` section number or file path that no longer exists, or a spec
  index line that no longer matches its section.
- **A rule with no reason.** A new or widened standing rule ("always", "never", "must", a step every
  session runs) that doesn't say what it prevents or why it must hold. Rules pile up and outlive
  their cause, and an agent stretches one whose reason it can't see. Ask for the reason in a clause,
  or for the rule to go.
- **Where a rule belongs.** A prose rule that a lint, hook or test could hold. Name the check; prose
  is the last home.

## What is not a finding

A doc that already reads as the current state and says each thing once. Domain words that look like
history ("no longer valid" for an expired token) when they describe present behavior.
