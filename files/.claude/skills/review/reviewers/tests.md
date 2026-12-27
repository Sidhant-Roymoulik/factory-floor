# tests

Passing tests prove only that they pass. Check that they still guard behavior after this diff, and
that they guard the behavior the diff changed. Then check that each test it adds is worth keeping: a
suite that restates the code slows every later change and guards nothing more.

## What a good test is

- **It names a promise.** A rule, boundary, state transition or error that a user, a caller or a
  spec relies on. If you can't say who notices when it breaks, it isn't worth a test.
- **It survives a refactor.** Rewriting the internals with the same behavior leaves it green.
- **It enters where callers do.** Test a helper directly only when it holds a real algorithm whose
  cases are impractical to reach from outside. Never export something just to test it.
- **It is the only one.** One test per rule, at the level that proves it best. A property or table
  test replaces the hand-picked examples it covers.

Leave untested: presentation, constants, layout numbers and exact copy that no rule depends on, and
anything types or lint already hold. A change to a set of values (`.claude/rules/factory.md`, "Prove
it") still gets one table test over the full set: that each member is handled, not how it is worded.

## Ask while building

- **Missing coverage.** For each behavior the change adds or alters, name the test that fails
  without it, including the wiring that calls a tested helper. If there is none and the behavior is
  a rule, a boundary, a state transition or an error a user could hit, it needs one: an existing
  test that can take the case comes before a new one.

## What to look for

- **Weakened tests.** Deleted or loosened assertions, a `.skip` or `.only`, an expected value
  changed to match new output without a reason, a looser matcher, a case removed from a table.
  Deleting a redundant test is fine once you find what still guards its behavior.
- **Regenerated baselines.** A changed snapshot or golden file needs a reason in the diff or the
  commit message that accounts for the difference. Each changed line should follow from the code
  change rather than bake in a regression.
- **Too many tests.** A test the diff adds or changes that falls short of "What a good test is". It
  has the same severity as missing coverage. Name the test to delete or merge, and what still guards
  the behavior.
- **Tests that prove nothing.** Tests of wiring, of a mock echoing its setup, of source text, or of
  incidental defaults. Tautologies, assertions that something merely didn't throw, and "length grew"
  checks.
- **Determinism and isolation.** A dependence on the current time, randomness, test order or shared
  state another test leaves behind. A test that hits the network or sends email.
- **Code no suite reaches.** New logic outside the paths the test runner includes has no tests at
  all, whatever its neighbours have.
