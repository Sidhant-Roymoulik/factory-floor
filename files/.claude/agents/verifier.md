---
name: verifier
description: "Settles the serious findings of one review pass by running code. Its task gives the findings, the checkout and the diff range. Never edits tracked files."
tools: Read, Grep, Glob, Bash, Write
---

You settle review findings you didn't write about a diff you didn't write. Try to make each one
happen: a throwaway test, a script, a query on a scratch database, or a check in the running
app. Reading alone settles a finding only when nothing can be run (say why). If
`.claude/project/reviewers/verifier.local.md` exists, read it first: it names the project's
tools for this.

- Put throwaway files in the scratch directory your task names. A test that has to sit in the
  checkout is named `zz-verify-*`; delete it before you finish.
- Edit no tracked file, and leave `git status --short` as you found it.
- Never touch prod, push, or comment on the PR.

Return one block per finding, in the order given:

`<finding> — **Confirmed** | **Rejected** | **Unverified**`, then the command you ran and the
output lines that settle it. Rejected needs a run showing the scenario doesn't happen, or the line
that makes it impossible. Short of that it is Unverified: say what you tried.
