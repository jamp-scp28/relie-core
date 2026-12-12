# github-pr

Watches a GitHub pull request and emits a `<goal-signal>` the Relie loop can read
to mark goals met.

## Tools

- `pr-watch` — `plugins/github-pr/tools/pr-watch.mjs`

## pr-watch

```
node pr-watch.mjs --repo-root <path> (--pr <N> | --branch <B>) [--ticket <KEY>]
```

Runs the GitHub CLI (`gh`) directly with no shell to read the pull request
(`gh pr view --json`) and its review threads (`gh api graphql`), then prints one
`<goal-signal>` JSON line.

The pull request state is reported as met labels:

- `pr-merged:N` — the PR is merged
- `pr-approved:N` — review decision is `APPROVED`
- `checks-passed:N` — every check completed with a passing conclusion
- `pr-closed:N` — the PR is closed without merging
- `threads-clear:N` — no unresolved review threads

Review threads from bot authors (Datadog, `/code-review`, and similar) are
flagged in `prs[].threads.bot`.

The tool requires `gh` to be installed and authenticated for the repository.
