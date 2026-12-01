# Porting map (phase 1)

Rust source of truth: the `relie` repo at `C:\Users\jorge\source\repos\relie\server\src`.
Read the Rust file listed for your module, port its SQL and behaviour faithfully, and **edit only the files your module owns**.

Rules for every module:
- ESM (`.mjs`), no npm dependencies, `node:sqlite` `DatabaseSync` only.
- Every function takes `db` (a `DatabaseSync`) as its first argument. Timestamps are RFC 3339 strings passed in as `now` (default `new Date().toISOString()`), like the Rust code.
- Never `CREATE`/`ALTER`/`DROP`. The desktop owns the schema.
- Tests use `createFixture()` from `test/fixtures/schema.mjs` (in-memory DB, schema v1). Run with `node --test test/<module>.test.mjs`.
- Row objects use camelCase keys matching the JSON the Rust `*_json` helpers return.

## 1. DB foundation (owns `src/infra/db/mod.mjs`, `src/domain/paths.mjs`, `test/db.test.mjs`)
Port from `infra\db\mod.rs` `open()` (read only, no migrations).
- `SUPPORTED_SCHEMA = 1`
- `openDb(path, { readonly = false } = {})`: opens, sets `PRAGMA busy_timeout = 5000` and `foreign_keys = ON`. Reads `PRAGMA user_version`; if it is greater than `SUPPORTED_SCHEMA`, a writable open throws `SchemaTooNewError` (a readonly open is still allowed).
- `findWorkspace({ env = process.env, cwd = process.cwd() })`: `RELIE_WORKSPACE`, else walk up from `cwd` looking for `relie.db`, else `%USERPROFILE%\source\relie-workspace`. Returns the absolute path or `null`.
- `dbPath(ws)` returns `join(ws, 'relie.db')`.

## 2. Sessions + projects (owns `src/infra/db/sessions.mjs`, `src/infra/db/projects.mjs`, `test/sessions.test.mjs`)
Port from `infra\db\sessions.rs`.
- sessions.mjs: `createSession(db,{id,title,engine,project,now})`, `getSession(db,id)`, `listSessions(db,{open,q,limit=50})`, `getTurns(db,id)`, `addTurn(db,{session,role,text,now})`, `setStatus(db,id,status,now)`, `setCliId(db,id,cliId)`, `setSessionProject(db,id,project)`, `counts(db)`.
- projects.mjs: `listProjects(db)`, `listProjectMeta(db)` (name, category, archived), `projectActivity(db)`, `projectTree(db)` returning `[{category, projects:[{name, archived, sessions:[...]}]}]` (empty category shows as `Uncategorized`), `projectItemsOf(db,project)`, `tagProjectItem(db,{kind,ref,project})`.

## 3. Goals (owns `src/infra/db/goals.mjs`, `src/domain/goals.mjs`, `test/goals.test.mjs`)
Port from `infra\db\goals.rs`.
- domain/goals.mjs: `GOAL_STATUSES`, `isClosed(status)`, `isOpen(goal)`, and transition rules that match the Rust ones.
- infra goals.mjs: `addGoal(db,{project,title,doneWhen,nonGoals,now})`, `getGoal(db,id)`, `listGoals(db)`, `updateGoal(db,id,fields,now)`, `addEvent(db,{goal,kind,session,data,now})`, `goalEvents(db,goal,{since,limit})`, `setGoalStatus(db,id,to,{session,reason,now})` (writes a `status` event `from→to`), `closeGoal`, `reopenGoal`, `lessons(db,project,limit)`, `addNote(db,goal,text,now)` (event kind `note`).

## 4. Board (owns `src/infra/db/board.mjs`, `test/board.test.mjs`)
Port from `infra\db\proposals.rs` and the parked functions in `infra\db\goals.rs`.
- `listProposals(db)`, `listPendingItems(db,project)`, `takeProposal(db,id)`, `setProposalGoal(db,id,goal)`, `addDeclined(db,{project,text,now})`, `declinedSince(db,project,since)`, `addParked(db,{project,goal,session,text,now})`, `listParked(db)`, `takeParked(db,id)`.
- `decide(db,id,'accept'|'decline'|'park',now)`: accept = take and return it; decline = take plus `addDeclined`; park = take plus `addParked`.

## 5. Brief + CLI (wave 2; owns `src/app/brief.mjs`, `src/api/cli/*.mjs`, `bin/relie.mjs`, `test/cli.test.mjs`)
Port `app\brief.rs` `build()`/`Opts` into `buildBrief(db,{project,goal,only,since,all,tldr})`. The output text must match the Rust format.
CLI (`node:util` `parseArgs`): `relie ls`, `relie sessions [--open] [-q]`, `relie session <id>`, `relie goal list|show <id>|add <title> [--project]|status <id> <to>|note <id> <text>`, `relie board`, `relie decide <id> accept|decline|park`, `relie brief [--project] [--goal] [--only] [--since]`. Every command accepts `--json`, `--db <path>` and `--workspace <path>`.

## 6. Cockpit (wave 2; owns `src/app/cockpit.mjs`, `src/app/resume.mjs`, `test/cockpit.test.mjs`)
- resume.mjs: `resumeCommand(session)` returns `{cmd:'claude', args:['--resume', session.cliId]}` for engine `claude` with a `cliId`, else `null`. `runResume(session,{spawn})` uses `stdio:'inherit'` in the same terminal. No hidden windows and no `shell:true`.
- cockpit.mjs: `runCockpit({db,stdin,stdout,spawn})`, built on readline and ANSI only. It shows the `projectTree` (category → project → sessions, with ● for running). ↑/↓ moves, Enter resumes, `q` quits. Keep the rendering in a pure `render(state)` so tests can snapshot it.
