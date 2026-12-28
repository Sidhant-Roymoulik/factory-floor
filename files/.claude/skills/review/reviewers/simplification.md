# simplification

Aim for as few code flows as possible. Every extra path, whether it is a copy, a special case, a
mode or a fallback, is one more thing that can break on its own and one more thing the next change
has to keep in step. Copies drift apart. Check whether the diff adds paths it doesn't need, or
leaves two where one would do. The diff alone doesn't show what already exists, so search the repo.

## Ask while building

- **A helper that already exists.** For each new function, type or component, search the project's
  shared code for one that does the same job. Name the existing one.
- **Read and write copies.** The same calculation in a read and in a write, or on the client and the
  server. Keep it as one function both sides call.

## What to look for

- **Parallel flows.** The same logic written once per variant where one shared function with a
  parameter would do. Name the shared shape and where it should live.
- **Workarounds.** A guard, cast, flag, retry or special case that exists because other code is
  awkward. Name the code that pushed the author there and the refactor that removes the need. Should
  fix at least.
- **Special cases.** A branch for one input, format or status that the general path would handle if
  it were written slightly differently. Show the general version.
- **Modes and options with one real use.** A flag, optional parameter, config knob or strategy that
  only one caller sets, or that every caller sets the same way.
- **Fallbacks and compatibility paths.** Handling for a shape, state or caller that can no longer
  occur, or a second way to reach the same result "just in case". Say what makes the case
  impossible.
- **Indirection used once.** A new wrapper, abstraction, layer or file that has one caller and adds
  nothing the caller couldn't hold itself.
- **Copied components.** JSX copied between views with small edits. Say which existing component to
  extend, or what new one to extract.
- **Lists kept by hand in two places.** A set of names, statuses or ids written out in code and
  again in docs, prompts or config, where one could be derived from the other. Copies that agree are
  still copies: a diff that edits the same value in several files is the finding.
- **An unfinished cutover.** The diff adds a new path but leaves the old one in use somewhere, or
  keeps both behind a flag or an alias.
- **Dead code lint can't see.** A branch no input reaches, a column or field nothing reads, a write
  whose result is never used. Leave out what the project's lint already reports.

Each finding names the simpler shape: what to merge, delete or inline, and where. An extra flow is
blocking when the copies already disagree in a way a user would hit; say how. Otherwise it is should
fix or minor.
