# performance

Judge the cost the diff adds on a hot path: every query, byte and render costs a user
something, and more so on small hosting.

## What to look for

- **Queries per request.** A handler or read model that queries inside a loop: an N+1. A batch
  query or a join fixes it. Count the queries a request makes before and after the change.
- **Unbounded reads.** A query with no limit or scope, or one that loads a whole table into
  memory. A read should rely on the project's caps, not on a table staying small.
- **Indexes.** A new filter, sort or join column with no index, on a table that grows.
- **Serial awaits.** Independent awaits that run one after another outside a transaction.
- **Payload.** A response that returns more than the page renders: whole rows, data nobody
  shows, data duplicated across fields.
- **Client bundle.** A heavy import pulled into code the client runs.
- **Rendering.** Work redone on every render in large views: sorting, layout or derived maps
  that belong in a memo or the read model. State that re-renders the whole page on a small
  change.
- **Revalidation.** A navigation or action that refetches data already on screen.
