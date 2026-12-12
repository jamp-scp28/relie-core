# Loop templates

## ticket-to-prod

`ticket-to-prod.json` is a loop template for taking a Jira ticket to a merged PR (or stack).

- Every step declares `effects`. Steps that open PRs or branches run `relie goal prs` first and push to the existing PR or stack.
- `plan` asks for `**Layers:**` and `**Size Budget:**` when the work is a stack.
- `code-review` runs `claude -p "/code-review medium --max-findings all --comment <PR>"`; `feedback` fixes and replies to every open thread, human or bot.
- Jobs: `pr-watch` (every 5 min, from `draft-pr` through merge) and `jira-watch` (every 15 min, the whole goal; it hangs on the first step).
- Cycles, each capped at 3 rounds: `pre-pr` [pre-pr-review, pre-pr-fix], `code-review` [code-review, feedback] (exit `no_new_important`), `e2e` [e2e-plan, e2e-implement, e2e-run] (exit `passed`).

### Apply it

Create the loop, then set its steps, cycles and other fields from the file (bash):

```sh
relie loop add ticket-to-prod
relie loop edit ticket-to-prod \
  --description "$(jq -r .description docs/loops/ticket-to-prod.json)" \
  --done-when "$(jq -r .doneWhen docs/loops/ticket-to-prod.json)" \
  --hard-stops "$(jq -c .hardStops docs/loops/ticket-to-prod.json)" \
  --steps "$(jq -c .steps docs/loops/ticket-to-prod.json)" \
  --cycles "$(jq -c .cycles docs/loops/ticket-to-prod.json)"
```

Edit an existing loop the same way; `loop edit` validates the cycles against the steps. Then `relie loop attach <goalId> ticket-to-prod`.
