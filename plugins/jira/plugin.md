# jira

Watches a Jira issue and emits a `<goal-signal>` with its current status and
whether someone has replied.

## Tools

- `jira-watch` — `plugins/jira/tools/jira-watch.mjs`

## Credentials

Reads Jira Cloud credentials from `<workspace>/secrets/plugins/jira-api.json`:

```json
{
  "baseUrl": "https://example.atlassian.net",
  "email": "you@example.com",
  "apiToken": "your-api-token"
}
```

## jira-watch

```
node jira-watch.mjs --key <ISSUE-KEY>
```

Calls the Jira REST API with `fetch` and prints one `<goal-signal>` JSON line
with the met labels:

- `jira-status:<KEY>=<status>` — the issue's current status
- `jira-reply:<KEY>` — someone other than the configured account has commented
