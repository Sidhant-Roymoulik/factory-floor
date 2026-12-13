# tests

Passing tests prove only that they pass. Check that they still guard behavior after this diff,
and that they guard the behavior the diff changed.

## What to look for

- **Weakened tests.** Deleted or loosened assertions, a `.skip` or `.only`, an expected value
  changed to match new output without a reason, a looser matcher, a case removed from a table.
- **Regenerated baselines.** A changed snapshot or golden file needs a reason in the diff or the
  commit message that accounts for the difference. Each changed line should follow from the code
  change rather than bake in a regression.
- **Missing coverage.** For each behavior the diff changes, find the test that would fail
  without the change. If there is none and the behavior is a rule, a boundary, a state
  transition or an error a user could hit, say which test to add and where. Pure presentation
  doesn't need one.
- **Tests that prove nothing.** Tests of wiring, of a mock echoing its setup, of source text, or
  of incidental defaults. Tautologies, assertions that something merely didn't throw, and
  "length grew" checks.
- **Determinism and isolation.** A dependence on the current time, randomness, test order or
  shared state another test leaves behind. A test that hits the network or sends email.
- **Code no suite reaches.** New logic outside the paths the test runner includes has no tests
  at all, whatever its neighbours have.
