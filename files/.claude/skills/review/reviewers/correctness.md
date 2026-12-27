# correctness

Check that the change does what the project's specs say for every input it can get and every order
things can happen in. Tests cover the cases someone thought of; the useful findings here are the
ones nobody did.

## Ask while building

- **Edge inputs.** None, one, two, an odd count, a count that doesn't divide evenly, the caps, empty
  strings, ties, and dates at the edges of a day or a time zone.
- **Races.** A check made before a write, outside the transaction that writes: two users acting at
  once, a double-submitted form, a delete racing an insert. The check and the write belong in one
  transaction, or behind a constraint.

## What to look for

- **The rules.** The spec sections for the behavior the change touches say what the code must do.
  Compare the code with them directly. When code and spec disagree, report it and say which one you
  think is wrong.
- **State transitions.** The change has to behave in every state its records can be in, not only the
  one it was built for, and handle every status value.
- **Prod data.** A migration or a changed read has to handle the data prod already has: nulls in old
  rows, rows written under an earlier shape, a stored JSON missing a newer key. A migration that
  drops or rewrites a column or table has to be safe on the rows prod holds.
- **Deploy.** A change to the build or deploy config must not strand or lose prod data on the next
  deploy.
- **Errors.** A failure surfaces as an error the user sees, not as a silent no-op, a 500, or a write
  that half-happened.
- **Read and write agreement.** A preview, read model or client calculation has to match what the
  write side does. They should share one function, or agree exactly.
