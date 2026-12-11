---
name: loop-retro
description: Run a retrospective on a goal loop template and playbook entries by inspecting goal and session IDs on demand, then emit a bounded <loop-revision> JSON proposal.
---

# Loop Retrospective (`/loop-retro`)

Review recent executions of a loop template and propose targeted, evidence-backed revisions to the template and its playbook entries.

## 1. Inspect IDs On Demand (Never Expect Inline Transcripts)

The retrospective prompt provides **goal IDs and session IDs only**—session transcripts are intentionally omitted to keep context focused.

When you need to verify what happened in a run:
- Inspect a goal and its events: `relie goal show <id>` (or `relie goal show <id> --json`)
- Inspect a session and its turns: `relie session <id>` (or `relie session <id> --json`)

Focus on sessions that failed, paused on unexpected hard stops, retried repeatedly, or drifted from `doneWhen`.

## 2. Hard-Stop & Cap Guardrails

- **Default hard stops are immutable:** Never remove or weaken `merge`, `prod release`, `coursework submit/post`, `delete`, `goal close`, or `2 consecutive failures`.
- **Stay within caps:**
  - `steps`: max 12 steps, max 600 chars per step prompt
  - `hardStops`: max 20 stops
  - `summary` / `doneWhen`: max 500 chars each
  - `entries`: max 20 active entries total and max 4000 total chars across active entries; max 400 chars per entry; per retro max 5 `add`, 5 `edit`, 5 `retire`
  - `changes`: max 10 change justifications
- **Prefer pruning over bloat:** Retire or edit stale/redundant entries before adding new ones.
- **No evidence, no change:** Every entry in `changes` must cite specific goal/session IDs observed in the window. If no revision is warranted, leave fields unchanged and emit empty `entries` diffs and `changes: []`.

## 3. Output Format (`<loop-revision>`)

End your response with a single `<loop-revision>` block containing valid JSON:

```xml
<loop-revision>
{
  "summary": "Brief summary of findings and proposed edits",
  "steps": [
    { "id": "plan", "prompt": "Concise step prompt" }
  ],
  "doneWhen": "Updated completion criteria",
  "hardStops": [
    "merge",
    "prod release",
    "coursework submit/post",
    "delete",
    "goal close",
    "2 consecutive failures"
  ],
  "entries": {
    "add": [
      { "title": "Short rule", "content": "Actionable guidance", "kind": "lesson" }
    ],
    "edit": [
      { "id": "existing-id", "title": "Refined rule", "content": "Updated guidance" }
    ],
    "retire": ["obsolete-id"]
  },
  "changes": [
    {
      "id": "c1",
      "area": "steps",
      "why": "Why this change fixes an observed failure mode",
      "evidence": ["goal:42", "session:s-108"]
    }
  ]
}
</loop-revision>
```
