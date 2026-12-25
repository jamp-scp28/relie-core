# Batch planning and acceptance

## Plan

1. Preserve the original request and the approved plan together. Require the planner to map each requirement to a task and a concrete check. Read every wave table. Reject incomplete mappings before starting work.
2. Share plan enrichment across the web, CLI, cockpit and worker. Persist task instructions, verification and source requirements at launch. Give workers the relevant outcomes and reproduction details.
3. Before automatic landing, run an independent review of the integrated changes against the source request. Require evidence for each requirement. Route actionable failures to a bounded correction wave, then review again. Return unresolved work for human review.
4. Replay batch 95 and earlier plans read-only. Test multiple tables, incomplete coverage, worker context, failed reviews and successful delivery with isolated fixtures.

## Regression case

Batch 95 launched eight tasks. Parsing returned five of eight rows. The prompt visibility requirement became eligibility in the acceptance table. A valid review must check actual rendered prompts with production-like checks and competing rules, and distinguish simulated enforcement from live verification.

## Implemented behavior

- Use one wave row per next step. Each row needs an expected outcome and verification. Put requirement IDs such as [R1] in the Expected Result bullets, task outcomes and next steps. Plans without numbered requirements must be revised before launch. Use exactly one `## Expected Result` or `<bullets title="Expected Result">` section. The runner rejects duplicate sections, draft objectives that differ from the source plan, and explicit target goals that differ from the launch goal.
- The runner reads the source plan again at launch and stores the request, plan, outcomes and checks in preflight_json. The task extra_context contains its outcome, verification, goal and source request. A partial selection with a different row count must be replanned before launch.
- Planned automatic batches get a fresh review session in the integration checkout. The reviewer receives the original request, full plan and worker summaries. The branch must be clean and unchanged during review. Each requirement ID and task ID needs its own PASS line with an observation, followed by a passing RESULT. This validates the format. The reviewer remains responsible for the truth of the observations and semantic completeness.
- Explicit NEEDS_FIX allows one automatic corrective wave, then another review. Missing evidence, failed review or repeated rejection stops automatic landing. Review details are stored with the batch. Manual and automatic landing both require a passing acceptance review for a planned batch. A changed integration commit needs fresh review. Legacy reviews without a recorded commit need to run again. The old override flag cannot bypass this gate. Standalone tasks without plans keep their previous behavior.

## Following a request across turns

The planner receives prior user turns in this session with stable IDs and the structured questions preceding answers. Workers and reviewers can receive that text across engines. Start a new session for unrelated or sensitive work.

For example, suppose [U11] requests three working engines and [U13] rejects launching a native helper. Preserve both decisions in the same plan.

- [R1] [U11] Each of the three engines completes the same live interaction.
- [R2] [U13] Relie starts no native helper.

If the proposed architecture cannot satisfy both, ask for a decision before emitting tasks. A disabled engine fails R1. For an unrelated turn, include a separate line such as `[U14] UNRELATED - earlier request concerned a separate billing page`. Every earlier turn needs a mapping or an explanation. The reviewer must supply evidence for each source ID, citing its mapped requirement IDs or justifying UNRELATED, plus separate requirement and task evidence. These checks enforce traceability. The reviewer still has to judge whether the evidence is accurate.

Replaying batch 100 recovers seven original turns and R1 through R7. The launch fails without mappings. The parser ignores the later heading about fixing Expected Result parsing.

## Validation

Replaying the recorded source of batch 95 recovered all eight outcomes and checks plus the original 3,314-character request. Among batches 81 through 95, five matched the full stored task list. Ten flagged mismatches or missing fields. Historical tasks can include later additions, so a mismatch alone does not establish that the original plan was wrong.

The automated Git fixture uses a local temporary repository and simulated workers. It verifies that a first attempt showing eligibility is rejected, a correction makes the result visible, and the reviewed change reaches the base branch. It does not measure live model judgment.
