# Dependency review — 2026-12-09 (Dependabot PR #16)

The static supply-chain review behind the dependency update on `build/deps-2026-12`. The owner's
decision of 2026-12-09 on Dependabot PR #16 (opened 2026-11-30, head `647516e`): **"Adopt tools,
hold hyparquet"** — review the dev-tool updates and adopt them; keep `hyparquet`, the runtime parquet
reader, at 1.32.0 through the fantasy playoffs, with a reminder to lift the hold after the season.
A newer patch or minor release of the same packages could be taken if reviewed at the exact version;
never a major.

## Method

Nothing downloaded was executed. Before anything was installed, the new lockfile was resolved in a
scratch copy of `package.json`, `package-lock.json` and `.npmrc` with
`npm install --package-lock-only --save-exact` (metadata only), and every added or changed lockfile
entry was reviewed against it. For each entry:

- the registry's version document was fetched, and the lockfile's `resolved` URL and `integrity`
  compared with it (57 of 57 match);
- the new tarball (and the old one for a changed entry) was downloaded, its bytes checked against
  the lockfile's sha512 (57 of 57 match), and unpacked without links or paths outside its folder;
- the manifests were compared: lifecycle scripts (`preinstall`, `install`, `postinstall`, `prepare`),
  `bin`, `gypfile` and `binding.gyp`, `os`/`cpu`, dependencies, publisher, maintainers, trusted
  publishing and provenance attestations;
- the code was compared old against new for process spawning (`child_process`, `spawn`, `fork`,
  `exec*`), network modules and `fetch`, dynamic code (`eval`, `new Function`, `vm`), dynamic
  `require`/`import`, native or WASM loading (`.node`, `process.dlopen`, `WebAssembly.*`,
  `napi-postinstall`), environment reads and home-directory access — matched by content, so a bundle
  whose chunks are renamed each release compares fairly — and every new occurrence was read.

The install then ran script-free (`.npmrc` `ignore-scripts=true`) and produced a lockfile
byte-identical to the one reviewed.

## Verdicts — the packages PR #16 proposes

| Package | Locked | PR #16 | Adopted | Verdict and reason |
|---|---|---|---|---|
| `hyparquet` (runtime) | 1.32.0 | 1.33.2 | — | **Hold** (the owner's decision): the runtime parquet reader stays at 1.32.0 through the fantasy playoffs. Dependabot ignore rule (minor and patch), **re-check 2027-01-11**. The newest release then (1.35.0 today) gets its own review. |
| `@types/node` | 24.19.2 | 24.19.4 | 24.19.4 | **Adopt.** Declarations only (`.d.ts`), no code; same publisher. 24.19.4 is the newest 24.x. |
| `vitest`, `@vitest/coverage-v8` | 5.0.5 | 5.1.2 | 5.1.2 | **Adopt** (together). No install scripts; trusted publishing with provenance; same maintainers. New: vitest forks a small watchdog from its own `dist/workers/watchdog.js` that kills the test workers if the main process dies (Windows: `taskkill`). Brings vite 8.4.2 and rolldown 1.4.0 (below). |
| `eslint` | 10.13.0 | 10.15.0 | 10.16.0 | **Adopt** the newest. minimatch `^11.0.5`, which clears the two moderate dev-tree advisories on minimatch 10 (GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4). No new capability; publisher `eslintbot`, no provenance, as before. |
| `eslint-plugin-import-x` | 4.17.1 | 4.18.1 | 4.18.1 | **Adopt.** Its resolver (`lib/node-resolver.js`) is byte-identical to 4.17.1's, and its `unrs-resolver ^1.9.2` stays at the locked 1.12.2, which never downloads on macOS or Linux (below). New dependencies `es-module-lexer` 3 and `cjs-module-lexer` 2: lexers that compile a WASM module embedded in their own tarball, no network, no native code. Its `node:vm` use is the `dynamic-import-chunkname` rule, present in 4.17.1 and not enabled here. |
| `eslint-plugin-import-x` | — | — | (4.19.0 declined) | **Decline 4.19.0**, hold below it, **re-check 2027-01-11**: it requires `unrs-resolver ^1.13.0`, which can download and load a native binary from outside the lockfile at lint time (below). |
| `fast-check` | 4.10.2 | 4.11.0 | 4.11.0 | **Adopt.** No capability change; trusted publishing with provenance. |
| `prettier` | 3.9.10 | 3.10.1 | 3.10.2 | **Adopt** the newest. Same file list; no capability change (its CLI's dynamic import of its own entry and the WASM flow parser were in 3.9.10); trusted publishing, no attestation, as before. It reformats no file in this repository. |
| `typescript-eslint` | 8.72.1 | 8.74.0 | 8.75.0 | **Adopt** the newest (ten packages). New: an experimental `tsgo` backend, off unless the `EXPERIMENTAL_backend` option or `TYPESCRIPT_ESLINT_EXPERIMENTAL_BACKEND=tsgo` asks for it and the optional peer `@typescript/native` is installed (it is not). `no-deprecated` now reports zod's deprecated `message` parameter: 33 sites now use `error`, which zod treats identically (`normalizeParams` maps one onto the other). |

### The lint-time download in `unrs-resolver` 1.13 (why 4.19.0 is declined)

`eslint.config.js` resolves imports through `createNodeResolver` from `eslint-plugin-import-x`, which
loads `unrs-resolver`, a native addon, every time ESLint runs.

- **`unrs-resolver` 1.12.2 (locked now, and kept by 4.17.1 and 4.18.1).** It loads the platform
  binding `@unrs/resolver-binding-<platform>` that the lockfile pins with its integrity
  (darwin-arm64 on the development machine, linux-x64-gnu in CI). Its only runtime fallback,
  `napi-postinstall/fallback`, runs only inside a StackBlitz WebContainer
  (`process.versions.webcontainer`), never under Node on macOS or Linux. Its install-time download
  (`postinstall`) never runs, because lifecycle scripts are off.
- **`unrs-resolver` 1.13.0 (required by `eslint-plugin-import-x` 4.19.0).** The `postinstall` is gone
  and the fallback moved to `require` time on every platform: whenever the locked binding does not
  load (npm's optional-dependency bug, an install with `--omit=optional`, a libc mismatch),
  `napi-postinstall/fallback` (0.3.7 or later) starts `node napi-postinstall/cli unrs-resolver 1.13.0`,
  which runs `npm install` for `@unrs/resolver-binding-<platform>` in a scratch folder or, failing
  that, fetches its tarball from the registry over HTTPS and extracts the `.node` file with no
  integrity check at all — either way outside the lockfile — and then `require`s it. It is on by
  default; `SKIP_UNRS_RESOLVER_FALLBACK=1` turns it off. `eslint-plugin-import-x`'s own resolver code
  is the same in 4.18.1 and 4.19.0: the new behaviour comes only from the `^1.13.0` floor.
- **Not affected by the hold:** 4.17.1 and 4.18.1 both allow 1.13.0 through `^1.9.2`, so the lockfile
  is what keeps 1.12.2. `tests/lint/dependency-holds.test.ts` fails if any locked copy of
  `unrs-resolver` reaches 1.13.0 or `eslint-plugin-import-x` reaches 4.19.0, and Dependabot ignores
  both from those versions.
- **Re-check trigger:** 2027-01-11 (the test above fails from that day), or earlier if a
  `unrs-resolver` release verifies a downloaded binding against a pinned integrity or turns the
  fallback off by default, an `eslint-plugin-import-x` release no longer needs 1.13, or an advisory
  names 4.18.1 or `unrs-resolver` 1.12.2. Another way to take 4.19.0 is to set
  `SKIP_UNRS_RESOLVER_FALLBACK=1` wherever ESLint runs (the `lint` script and CI); it was not chosen,
  because a forgotten variable in one shell restores the download silently.

## The lockfile diff, entry by entry

5 entries added, none removed, 52 changed (the root's pins aside). All are dev-only. Every `resolved`
URL and `integrity` matches the registry, every tarball matches its integrity, and none has an
install script in its manifest or tarball (`npm` would not run one anyway).

| Entry | Change | Why it moves | Finding |
|---|---|---|---|
| `@isaacs/nonrecursive-glob-match` | added 1.1.0 | minimatch 11's matcher | Pure JS; BlueOak-1.0.0; published by `isaacs` without provenance. Its `prepare` script runs only for a git install, never for a registry tarball. |
| `cjs-module-lexer` | added 2.3.0 | `eslint-plugin-import-x` 4.18 | A Node.js project package; WASM embedded in the tarball, compiled in-process. |
| `napi-windows-process-start-time` | added 0.1.0 (optional) | vite 8.4 | A Windows-only native addon (`os: win32`): not installed on macOS or on the Linux CI runners. Its binary is in the tarball; trusted publishing with provenance. Used only by vite's own CLI. |
| `@rolldown/binding-wasm32-wasi` | added 1.4.0 (optional) | rolldown 1.4 | `cpu: wasm32`: npm never installs it on a real platform. Trusted publishing with provenance. |
| `vitest/node_modules/es-module-lexer` | added 2.3.2 | vitest keeps 2.x | The same tarball as the old top-level copy (identical integrity), moved under vitest. |
| `es-module-lexer` | 2.3.2 → 3.0.5 | `eslint-plugin-import-x` 4.18 | Same lexer, same embedded WASM; now trusted publishing with provenance (was a manual publish). |
| `minimatch` | 10.2.6 → 11.0.12 | eslint, typescript-estree, @eslint/config-array | A major of a transitive package. Same maintainer; now trusted publishing with provenance. No capability change. Clears both moderate minimatch advisories; 11.0.12 is past GHSA-cf2h-pxjq-68xw's range (11.0.0–11.0.6). |
| `@eslint/config-array` | 0.23.5 → 0.23.7 | eslint 10.16 | minimatch 11. |
| `@typescript-eslint/*` (9) | 8.72.1 → 8.75.0 | typescript-eslint | See above; `typescript-estree` reads one more environment variable (the opt-in backend). |
| `ignore` (under the TS plugin) | 7.0.14 → 7.0.17 | patch | No capability change. |
| `@vitest/mocker`, `@vitest/spy` | 5.0.5 → 5.1.2 | vitest | The mocker bundles one more copy of es-module-lexer's embedded WASM. |
| `@vitest/istanbul-lib-coverage`, `@vitest/istanbul-lib-report` | 1.0.2 → 2.1.1 | coverage-v8 5.1 | Vitest's own forks; the HTML report gains a font and a theme script. No capability change. |
| `ast-v8-to-istanbul` | 1.0.7 → 1.0.8 | coverage-v8 | No capability change. |
| `vite` | 8.3.5 → 8.4.2 | vitest 5.1 | New: a "command lock" in vite's CLI reads a process's start time (`/proc` on Linux, `ps -p <pid> -o lstart=` on macOS, the Windows addon or PowerShell) — only in the `vite` command, which this repository never runs (vitest uses vite's API). Bundled `ws` uses `node:http`'s mask helper; the WASM helper it emits into bundles was refactored. Maintainer `sapphi-red` added (Vite core team, already a rolldown maintainer). |
| `rolldown` | 1.2.16 → 1.4.0 | vite 8.4 | Native bundler; its binding loader is unchanged apart from version strings: the platform binding from the lockfile, and a fallback that runs only inside a WebContainer. |
| `@rolldown/binding-*` (15) | 1.2.16 → 1.4.0 | rolldown | Native binaries, one per platform; the darwin-arm64 and linux-x64-gnu packages (the ones installed here and in CI) were compared: a `.node` file, `package.json`, licence and readme, no scripts. Trusted publishing with provenance. |
| `@rolldown/pluginutils` | 1.0.1 → 1.1.2 | rolldown | No capability change. |
| `@oxc-project/types` | 0.156.0 → 0.161.0 | rolldown | Type declarations. |
| `postcss` | 8.5.32 → 8.5.34 | vite | No capability change. |
| `source-map-js` | 1.2.2 → 1.3.0 | postcss | Two `new Function` uses removed. |
| `tinyexec` | 1.3.1 → 1.5.1 | vitest | A process-runner library by design; same capability (no shell unless asked), a synchronous variant added. |
| `tinybench` | 6.2.2 → 6.2.5 | vitest | No capability change. |
| `js-tokens` | 10.0.0 → 10.0.2 | ast-v8-to-istanbul | No capability change. |
| `@jridgewell/resolve-uri` | 3.1.2 → 3.1.3 | patch | No capability change. |

`unrs-resolver` (1.12.2), `napi-postinstall` (0.3.4) and `cross-spawn` (7.0.6) are unchanged.

## Checks after the install

- `npm audit --omit=dev --audit-level=high`: 0 vulnerabilities.
- `npm audit signatures`: 169 packages with verified registry signatures, 79 with verified
  attestations.
- `check:runtime-tree` (committed allow-list, `hyparquet` 1.32.0), `check:no-scripts` and
  `check:licenses`: ok, five runtime packages as before.
- Full-tree `npm audit` (report only in CI): before, 11 (10 moderate on minimatch 10 and its
  dependants, 1 critical); after, 1 — `cross-spawn` 7.0.6 (GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh,
  GHSA-w3gc-668g-rf8f; Windows only), in the dev tree through `eslint` and
  `@modelcontextprotocol/client`. Dependabot PR #18 (`cross-spawn` 7.1.2, opened 2026-12-09) is
  outside this decision and needs its own review.

## Holds

| Rule (`.github/dependabot.yml`) | Re-check | Reason | What it does not stop |
|---|---|---|---|
| `hyparquet`, minor and patch | 2027-01-11 | the owner's hold through the fantasy playoffs | minor and patch version updates only: a Dependabot security update or a major release still opens a PR, which needs the owner's decision during the hold |
| `eslint-plugin-import-x` `>=4.19.0` | 2027-01-11 | the lint-time download above | — it stops security updates to those versions too |
| `unrs-resolver` `>=1.13.0` | 2027-01-11 | the same, should it arrive on its own | — the same |

The two kinds of rule differ for security updates, which are on for this repository (QA-2-019).
Dependabot applies only `versions` to a security update (dependabot-core,
`IgnoreCondition#ignored_versions` returns `versions` alone when `security_updates_only`), so the
`update-types` rule on `hyparquet` lets a security update through, while the two `versions` rules
stop one: an advisory fixed only in `eslint-plugin-import-x` 4.19.0 or later, or `unrs-resolver`
1.13.0 or later, opens no PR. The Dependabot alert and CI's full-tree `npm audit` still report it,
and that is the earlier re-check trigger above.

`tests/lint/dependency-holds.test.ts` lists each hold with its date: from that date (UTC) it fails
and names the rule to revisit, and until then it checks that the date is a real YYYY-MM-DD day (a
mistyped date fails at once; `Date.parse` would make it never expire), that the rule is in
`dependabot.yml`, that its comment carries the same date and, for an `update-types` rule, says what
the rule does not stop, and that the lockfile keeps the held version. 2027-01-11 is a Monday, so the
weekly scheduled `ci` run fails that morning if the holds are still in place.

## Review of the branch

A supply-chain review of `build/deps-2026-12` at `81b4474` found three low items, each reproduced
and fixed on the branch:

| Id | Finding | Fix |
|---|---|---|
| SC-1 | The hold test passed forever if a re-check date was mistyped: `Date.parse("2027-1-11T00:00:00.000Z")` is NaN and `now >= NaN` is always false, so with the clock moved to 2028-06-01 the `hyparquet` hold still passed all its tests; `2027-02-30` would have expired on 2 March. | `expired()` throws unless the date parses and prints back as the same day; each hold has a case for its date, and a unit case refuses eight malformed or impossible dates (`2027-1-11`, `2027-13-01`, `2027/01/11`, `2027-02-30`, `2027-02-29` and three more) and accepts 2028-02-29. A typo now fails at once, before the date. Three mutants red (no check, no round trip, no finite check). |
| SC-2 | The `hyparquet` rule does not stop a security update or a major release, and the records called it a hold without saying so. | The rule's comment, the table above, `CHANGELOG.md` and `docs/HANDOFF.md` say so; the test requires an `update-types` hold's comment to name both. The rule is unchanged (minor and patch, as decided): a security fix for the runtime parser surfaces as a PR for the owner's decision. Two mutants red (the caveat removed; the major release removed). |
| SC-3 | `docs/HANDOFF.md` dated PR #12's closure 2026-11-02 (it was 2026-11-09, superseded by the next weekly group) and its checklist still asked to rebase and merge it, with no item for this round's open steps. | Corrected; the checklist closes #12 and lists the merge of this branch with PRs #16 and #19, PR #18's review and the 2027-01-11 re-check. |
