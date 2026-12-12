---
name: jira-watch
description: Watch a Jira issue and report its status and whether someone replied as a goal signal.
---

Run the Jira watcher to report an issue's current status and latest replies as a
`<goal-signal>` line.

Use it when a goal's "done when" depends on a Jira ticket moving to a status or
receiving a reply.

Invoke the tool with:

```
node plugins/jira/tools/jira-watch.mjs --key <ISSUE-KEY>
```

The tool reads credentials from `secrets/plugins/jira-api.json` under the
workspace.
