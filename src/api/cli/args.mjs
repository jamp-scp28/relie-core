import { resolve } from 'node:path';
import { parseArgs as nodeParseArgs } from 'node:util';
import { dbPath, findWorkspace } from '../../domain/paths.mjs';
import { CLI_COMMANDS, formatHelp as configFormatHelp, parseArgs } from './config-args.mjs';

export { CLI_COMMANDS, parseArgs };

export class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

export const HELP_TEXT = `Usage: relie <command> [options]

Commands:
  ls                                     Show category -> project -> session tree
  sessions [--open|--closed] [-q <text>] List sessions
  session <id> [--full]                  Show session details and turns
  session effort <id> <level>            Set reasoning effort for subsequent turns
  session set <id> [--effort <l>] [--engine <e>] [--model <m>] [--next-turn]
                                         Configure subsequent turn execution settings
  resume <id>                            Resume a Claude session in this terminal
  goal list                              List goals and groups
  goal show <id>                         Show goal details and recent events
  goal add <title> [--project <name>]    Create a new goal
  goal status <id> <to> [--reason <txt>] Transition goal status
  goal pause <id> [--reason <txt>]       Pause a goal's loop / autopilot
  goal resume <id>                       Resume a paused or blocked goal
  goal step <id> <stepId>                Jump a goal's loop to a step
  goal facts <id>                        Show facts recorded for a goal
  goal wait <id> --for <label>           Wait on a label before advancing
  goal rounds <id>                       Show review-cycle rounds for a goal
  goal prs <id>                          List PRs tracked for a goal
  goal pr add|supersede <id>             Track or supersede a goal PR
  goal rules <id> <text>                 Set enforced rules/context for a goal
  goal note <id> <text>                  Add a note event to a goal
  board                                  Show open proposals and parked items
  decide <id> accept|decline|park        Act on a proposal
  batch list [--goal <id>]               List parallel batches
  batch show <id>                        Show batch details, tasks, and reviews
  batch start --goal <id> [--plan <file>] [--branch <name>] [--concurrency <n>] [--engine <claude|agy|codex|deepseek>] [--model <id>] [--auto] [--pr]
                                         Start a batch from a goal's batch plan (--auto: resolve conflicts and land without stopping;
                                         --pr: land by pushing the branch and opening a GitHub PR instead of merging into base)
  batch auto <id> on|off                 Switch a batch between auto (resolves and lands itself) and manual
  batch finish <id> merge|pr|stack       Choose how a batch lands: merge into base, push + open one PR, or open stacked PRs per wave
  batch restack <id>                     Rebase and update stacked wave branches / PRs
  batch merge|pr|cancel <id> Merge, open a PR for, or cancel a batch (planned batches require passing acceptance)
  batch resolve <id> [--engine <e>] [--model <id>]
                                         Launch a resolver for failed/conflicted tasks (optionally on another engine)
  batch retry <id> [--engine <e>] [--model <id>] [--tasks <id,id>]
                                         Relaunch failed tasks, e.g. on another engine after a credit/rate-limit error
  batch review <id> [--profile <name>]   Start a review on a batch
  batch fix <id> [--review <id>] [--engine <e>] [--model <id>]
                                         Spawn a fix wave for a batch
  step approve|dismiss <id>              Approve or dismiss a step proposal
  delegate --cleanup-writer <child>       Remove a clean, reviewed writer checkout
  delegate [--return-result] [--review-of <child>] [--repo <checkout> --own <path> ...] [--role <search|plan|execute|review>] [--goal <id>] [--engine <e>] [--model <m>] [--effort <l>] [--dedupe-key <k>] "<question>"
  reassign <id> [--engine <e>] [--model <m>] [--effort <l>] [--reason <txt>] [--override] [--no-fallback]
                                         Reassign a session or batch task to another route/effort
  usage [--refresh] [--engine <e>] [--account <id>] [--pool <p>] [--scope <subscription|context>] [--check-readiness]
                                         Inspect provider quota usage, cooldowns, and blocked routes
  route [explain] [--role <r>] [--difficulty <d>] [--engine <e>] [--model <m>] [--effort <l>] [--pool <p>] [--account <id>]
                                         Explain effective routing and blocked decisions
  acp install
  job list|add|approve|pause|resume|rm|archive
                                         Manage scheduled background jobs
  loop list|show|add|edit|rm|attach <goalId> <loop>|retro <loop> [--goals N] [--sessions N] [--limit N]|retro-apply <retroId> [--all]|revisions <loop>|restore <loop> <rev>
                                         Manage loop templates, retros, revisions, and goal loops
  retro list|show <id>|evidence <id>|goal <goalId>|run [--goal <id>|--loop <l>|--project <p>] [--goals N] [--sessions N]|collect [<id>]|apply <id> [--all]|issues|auto-applies
                                         Inspect loop retrospectives, issues, and auto-applies
  playbook list|add|edit|retire          Manage playbook rules and pitfalls
  postmortem list|add|edit|evaluate|rm   Alias for playbook (writes to Playbook)
  brain list|add|approve [--revive]|retire|inbox|log|dismiss|distill [--run]|redistill --goal <id>|rescan <session>|collapse|stats|adaptive-stats|explain [<id>]|policy [show|set]|learning [status|on|off]|budget [show|set]|export [file] [--all]|import <file> [--dry-run]
                                         Manage local learning brain, adaptive routing, budgets, and portable rules
  hook review --engine codex             Open Codex to review Relie's hook in /hooks (--json previews only)
  hook --engine <claude|agy|codex>       Unified stdin/stdout hook adapter for Claude Code, Antigravity CLI, and Codex CLI
  worker [--once]                        Run unattended autopilot and scheduled jobs
  brief [--project <p>] [--goal <id>]    Print the agent brief
        [--only <list>] [--since <days>] [--all] [--tldr]
  link list|add|add-each|set|rm          Manage folder links (@name -> path)
  project list|add|set|rename|rm|link|unlink
                                         Manage projects and item associations
  note list|add|edit|rm                  Manage workspace notes
  reminder list|add|done|rm              Manage reminders and tasks
  settings show|set                      Manage workspace permission modes & models
  memory list|save|rm                    Manage persistent memories

Global options:
  --json                 Output JSON
  --db <path>            Path to relie.db
  --workspace <path>     Path to workspace containing relie.db
  -h, --help             Show this help
`;

const CLI_OPTIONS = {
  json: { type: 'boolean', default: false },
  db: { type: 'string' },
  workspace: { type: 'string' },
  help: { type: 'boolean', short: 'h', default: false },
  open: { type: 'boolean', default: false },
  closed: { type: 'boolean', default: false },
  full: { type: 'boolean', default: false },
  q: { type: 'string', short: 'q' },
  limit: { type: 'string' },
  goals: { type: 'string' },
  sessions: { type: 'string' },
  session: { type: 'string' },
  project: { type: 'string', short: 'p' },
  'done-when': { type: 'string' },
  'non-goals': { type: 'string' },
  rules: { type: 'string' },
  reason: { type: 'string' },
  goal: { type: 'string', short: 'g' },
  only: { type: 'string' },
  since: { type: 'string' },
  all: { type: 'boolean', default: false },
  tldr: { type: 'boolean', default: false },
  concurrency: { type: 'string' },
  engine: { type: 'string' },
  model: { type: 'string' },
  profile: { type: 'string' },
  review: { type: 'string' },
  tasks: { type: 'string' },
  every: { type: 'string' },
  prompt: { type: 'string' },
  once: { type: 'boolean', default: false },
  description: { type: 'string' },
  steps: { type: 'string' },
  'hard-stops': { type: 'string' },
  name: { type: 'string' },
  loop: { type: 'string' },
  repo: { type: 'string' },
  step: { type: 'string' },
  kind: { type: 'string' },
  status: { type: 'string' },
  title: { type: 'string' },
  body: { type: 'string' },
  content: { type: 'string' },
  text: { type: 'string' },
  summary: { type: 'string' },
  lesson: { type: 'string' },
  plan: { type: 'string' },
  branch: { type: 'string' },
  role: { type: 'string' },
  auto: { type: 'boolean', default: false },
  pr: { type: 'boolean', default: false },
  tool: { type: 'string' },
  args: { type: 'string' },
  'ttl-days': { type: 'string' },
  for: { type: 'string' },
  cycles: { type: 'string' },
  url: { type: 'string' },
  number: { type: 'string' },
  ticket: { type: 'string' },
  base: { type: 'string' },
  'stack-key': { type: 'string' },
  by: { type: 'string' },
  state: { type: 'string' },
  applies: { type: 'string' },
  'does-not-apply': { type: 'string' },
  keywords: { type: 'string' },
  triggers: { type: 'string' },
  always: { type: 'boolean', default: false },
  'drop-legacy': { type: 'boolean', default: false },
  'dry-run': { type: 'boolean', default: false },
  run: { type: 'boolean', default: false },
  approve: { type: 'boolean', default: false },
  revive: { type: 'boolean', default: false },
  effort: { type: 'string' },
  difficulty: { type: 'string' },
  account: { type: 'string' },
  pool: { type: 'string' },
  task: { type: 'string' },
  decision: { type: 'string' },
  'max-depth': { type: 'string' },
  'max-concurrency': { type: 'string' },
  'max-cost': { type: 'string' },
  'max-tokens': { type: 'string' },
  'max-duration-ms': { type: 'string' },
  'max-retries': { type: 'string' },
  reserve: { type: 'string' },
  'stale-ms': { type: 'string' },
  enable: { type: 'boolean', default: false },
  disable: { type: 'boolean', default: false },
  'strict-budget': { type: 'boolean', default: false },
  'no-strict-budget': { type: 'boolean', default: false },
  weights: { type: 'string' },
  prior: { type: 'string' },
  'half-life-ms': { type: 'string' },
  'policy-version': { type: 'string' },
  'allow-fallback': { type: 'boolean', default: false },
  'no-fallback': { type: 'boolean', default: false },
  'pin-engine': { type: 'boolean', default: false },
  'pin-model': { type: 'boolean', default: false },
  parent: { type: 'string' },
  'cleanup-writer': { type: 'string' },
  'review-of': { type: 'string' },
  own: { type: 'string', multiple: true },
  'return-result': { type: 'boolean' },
  'dedupe-key': { type: 'string' },
  'permission-mode': { type: 'string' },
  scope: { type: 'string' },
  refresh: { type: 'boolean', default: false },
  'next-turn': { type: 'boolean', default: false },
  override: { type: 'boolean', default: false },
  'check-readiness': { type: 'boolean', default: false },
};

/** Formats help text globally or for a specific config command. */
export function formatHelp(command) {
  if (command && CLI_COMMANDS[command]) {
    return configFormatHelp(command);
  }
  return HELP_TEXT;
}

/** Parses CLI argv using `node:util` `parseArgs`. */
export function parseCliArgs(argv) {
  try {
    const { values, positionals } = nodeParseArgs({
      args: argv,
      options: CLI_OPTIONS,
      allowPositionals: true,
      strict: true,
    });
    return { values, positionals };
  } catch (err) {
    throw new CliError(err.message);
  }
}

/** Resolves the SQLite database path from `--db`, `--workspace`, or `findWorkspace`. */
export function resolveDbPath({ db, workspace, env = process.env, cwd = process.cwd() }) {
  if (db) {
    return resolve(cwd, db);
  }
  if (workspace) {
    return dbPath(resolve(cwd, workspace));
  }
  const ws = findWorkspace({ env, cwd });
  if (!ws) {
    throw new CliError(
      'No Relie workspace found. Pass --workspace <path> or --db <path>, or set RELIE_WORKSPACE.',
    );
  }
  return dbPath(ws);
}
