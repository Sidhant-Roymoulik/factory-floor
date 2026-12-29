# security

Check who may do this, who may see what it returns, and what someone hostile controls. The project's
specs on auth and authorization define the rules.

## What to look for

- **Gates on actions.** Every new or changed write reaches the right permission check for the record
  it actually acts on, looked up from the record, not taken from the request. No route reaches a
  write by a path that skips the check.
- **What a response sends.** Everything a server-rendered page or API returns reaches the client,
  whatever the UI shows. Watch for emails, auth or user ids, tokens, and other users' private data
  reaching a viewer who shouldn't have them.
- **Untrusted input.** Ids, roles and owners taken from form fields or query strings where the URL
  or the server should decide them. Missing length or count limits. Parsing request data with no
  shape check.
- **Accounts.** Reset and invite tokens expire and are single-use. Sign-in and reset don't reveal
  whether an email has an account. Dev and test paths never send real email.
- **Web.** User text rendered as HTML or into a URL. An open redirect. A state change on a GET.
- **Secrets and supply chain.** Secrets in logs, errors or the client bundle. A new dependency with
  an install script or few maintainers. Wider CI `permissions:`, or secrets exposed to steps that
  don't need them.
- **Guardrails.** Changes to any path a `userYes` rule in `.claude/project/owed.json` covers that
  make a change owe less, drop or narrow what stops a push to the default branch, or the permission
  prompt on a deploy or any merge but the captain's exact call (or leave a new way to reach either
  unasked), weaken what a reviewer looks for or how its findings are verified, or change what the
  user sees before approving. The shell gate guides agents that don't know it: flag a landing
  command an agent would write in ordinary work that no longer asks, not a bypass only a session
  working around the gate would build.
