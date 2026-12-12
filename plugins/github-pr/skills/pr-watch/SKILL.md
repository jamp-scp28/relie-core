---
name: pr-watch
description: Watch a GitHub pull request and report its merge, approval, check, and review-thread state as a goal signal.
---

Run the GitHub pull request watcher to report a PR's current state as a
`<goal-signal>` line.

Use it when a goal's "done when" depends on a pull request being merged,
approved, passing checks, or having its review threads resolved.

Invoke the tool with:

```
node plugins/github-pr/tools/pr-watch.mjs --repo-root <path> --pr <N>
```

Use `--branch <B>` instead of `--pr <N>` to look up the PR by head branch, and
`--ticket <KEY>` to attach a ticket key to the signal.
