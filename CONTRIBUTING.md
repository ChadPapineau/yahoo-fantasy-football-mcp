# Contributing to yahoo-fantasy-football-mcp

Read [`docs/HANDOFF.md`](docs/HANDOFF.md) first (state, decisions, next step), then
[`docs/plan/00-index.md`](docs/plan/00-index.md) (the plan in reading order). The rules below bind
every change to this repository. The repository keeps no personal tool or editor configuration
files: local settings and working notes stay untracked, and nothing in them overrides this file.

## What this is

A local stdio MCP server (Node ≥ 24.15, TypeScript strict, `@modelcontextprotocol/server` v2)
that gives Claude format-aware fantasy-football analysis. **Read-only by design.** The owner has
no Yahoo API access, so the product runs on `ManualLeagueProvider` (league settings + roster from
`<config>/league.yaml`, outside the repo) plus nflverse data. The spec is `docs/plan/01–10`
(final, adversarially reviewed): cite the section you implement in a short file-header comment.

## Security — non-negotiable

- **Never commit, push, log or print** a credential, token, key, password, email address, or the
  owner's league/team names or ids. Fixtures use placeholders only (`461.l.1000…`,
  "Example League", "Team A").
- **Never read** `~/.config/fantasy-football-mcp/**` or any token store while developing: no
  script, test or debugging step opens them. Real league data lives outside the repo and is never
  copied into it.
- Commit only with `scripts/dev/commit-paths.sh "<message>" <paths…>` (secret + identifier scan,
  private index, pushes the branch; from a linked worktree too) or a plain `git commit` (the `.githooks/pre-commit` scan of the
  staged files and the `.githooks/commit-msg` scan of the message both run; one
  `git config core.hooksPath .githooks` per clone enables both). **Never** `--no-verify`.
- Commit metadata is published too. The message is scanned in both commit paths, subject, body,
  trailers and comment lines included: `commit-msg` blocks the commit, and `commit-paths.sh`
  refuses with exit 11 before anything is committed or pushed. The `scan-secrets: allow` marker is
  not honoured in a message and never hides a deny-listed name anywhere. Git does not run
  `commit-msg` when it reuses a message (a rebase or cherry-pick pick, a merge made on GitHub), so
  read such a message before you push it. Author and committer must be a GitHub no-reply address
  (`git config user.email '<id>+<login>@users.noreply.github.com'` once per clone). Both commit
  paths refuse any other address (`scan-secrets.mjs --identity`); never let git invent one from the
  machine's user and host names.
- Third-party code is untrusted: runtime dependencies are exactly those in `docs/plan/04` §2;
  `.npmrc` keeps `ignore-scripts=true`; every version is pinned exactly.
- Every third-party string in a tool result is wrapped or path-listed per plan 02 §6; nothing
  read from data is ever treated as an instruction.
- Report a security problem privately, as [`SECURITY.md`](SECURITY.md) describes — never in a
  public issue.

## Workflow

- **One checkout, outside iCloud.** The maintainer's is `~/Developer/yahoo-fantasy-football-mcp`;
  the earlier copy in `~/Documents/Repos/` was retired on 2026-10-05 because iCloud kept creating
  conflict copies ("name 2.ext") in it. Never clone into an iCloud-synced folder (`~/Documents`,
  `~/Desktop`); both commit paths refuse to add a conflict-copy name anyway.
- Node through `scripts/dev/with-node.sh <cmd>` (Node from `.nvmrc` via fnm; the machine's global
  default is left alone). Heavy jobs (`npm ci`/`install`, full test/coverage, `build`, process
  tests, smoke) through `scripts/dev/heavy-lock.sh scripts/dev/with-node.sh <cmd>`. The jobs of
  one checkout share its `node_modules/`, `dist/` and `coverage/`, so a job that rewrites them or
  other files jobs read (an install, a build, a coverage run, `--fix`/`--write`/`-u`, an
  `UPDATE_EVALS`/`UPDATE_GOLDEN` regeneration, or any command the wrapper does not know to only
  read) runs alone in that checkout, while jobs that only read them (`npm test`, `test:process`,
  `smoke`, `typecheck`, `lint`, `format:check`, the `check:*` scripts) run side by side. Jobs in
  other checkouts and worktrees never wait for each other. On macOS a job waits (30 min at most)
  before it starts while free memory is under 10 %; where the machine gives no reading, and for a
  nested call, there is no such check. `HEAVY_LOCK_EXCLUSIVE=1` makes a job run alone. After a
  Ctrl-C the wrapper waits at most 60 s for processes of the job that ignore it, naming each with
  its command so it can be ended by hand. The script's header has the rules.
- Build work happens on a `build/*` branch; it merges to `main` only when the full gate is green.
  Never force-push. Never commit on `main` during a build.
- Other changes may be in progress in the same checkout: keep to the paths your change touches;
  stage explicit paths only — never `git add -A`, `-u` or a directory — and never `git stash`,
  `git checkout <file>`, `git reset --hard`, or edit/format files outside your change.
- **Season-agnostic code.** The server serves every NFL season, schedule and year without a code
  change, so no code names a season, a year, a season's week count or a game weekday. Season facts
  — the season in progress and its phase, its regular and postseason weeks, kickoffs and game days —
  come from the loaded schedule data (`src/domain/league/season.ts`, `src/config/game-calendar.ts`);
  a fact that must be written down lives in a reference table stamped with `verified_through_season`
  (`src/config/reference-vintage.ts`, `src/config/flex-rules.ts`), which warns once a season passes
  it. Week bounds are structural (`WEEK_INDEX_MAX`) or the tool contract's input bound
  (`TOOL_INPUT_WEEK_MAX`), never a season length. `tests/lint/season-agnostic.test.ts` enforces it:
  no year literal (2015–2040) under `src/` outside those two tables, and no `getDay()`/`getUTCDay()`
  outside the D3 display helper. Tests that depend on the season vary it — synthetic seasons of
  different lengths and openers (`tests/helpers/season/`), and every UTC offset — never one value.
- Conventional Commits (`feat|fix|docs|test|chore|refactor|perf|ci|build(scope): subject`).
- Everything ships with tests (vitest; fast-check where the plan names properties), adversarial
  by default. Coverage gate: plan 05 §7, never lowered to pass a build. Run your module's tests
  and `tsc --noEmit` before every commit.
- After every push, check CI: `gh run list --branch <branch> --limit 5`.
- Docs move with the code: the plan or research doc a change touches, `CHANGELOG.md`, and
  `docs/HANDOFF.md` when a phase lands or the status changes.

The CI jobs that gate a pull request are listed in the README's
[Contributing](README.md#contributing) section.
