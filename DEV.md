# DEV.md

## Setup

```sh
mise trust && mise bootstrap
```

## Commands

Run these through mise. Each task does more than the tool it wraps, and `mise tasks` lists the rest.

- `mise run check`: the full verification gate. Runs Biome, `tsc`, the workflow lint, a build, and the lockfile, README, and changelog checks.
- `mise run fix`: applies Biome's fixes and fixes the workflows.
- `mise run build`: installs the locked packages, then compiles `swb` with the code each harness's line needs.
- `mise run e2e [FILE]`: builds `dist/swb`, which the tests run, then runs that file. Without a file, it runs the whole suite, then the latency tests alone.
- `mise run evidence -- TAPE`: builds, then records the tape against a disposable swb.

Let running tests finish before starting `build`, `check`, `e2e`, or `evidence`, since each one replaces `dist/swb`.

## Layout

- `packages/cli`: the `swb` CLI and TUI (pi-tui). May take any dependency, pending approval from the user.
- `packages/lines/claude/plugin`: the Claude Code plugin with a mod, which `swb` embeds. `claude plugin validate` must pass on it.
- `packages/cli/src/codex`: the Codex line, compiled into `swb`.
- `packages/cli/src/harness`: one module per harness, registered in `HARNESS`: how swb starts, resumes, and reads each one.
- `packages/shared`: anything that should be shared between packages.
- tmux server: `tmux -L swb`, suffixed `-<SWB_INSTANCE>` when that is set, as tests always do.

## Elsewhere

- The e2e suite's workers, shards, pinned harnesses, and faux provider: `test/e2e/README.md`
- Timing what a person or agent waits for (`mise run perf`, `SWB_TRACE`): `test/perf/README.md`
- Where swb keeps its state on disk, the slow db call log among it: `docs/data-locations.md`

## Code style

- Name tools and args for the call you want the model to make; the name outweighs its description. snake_case for both.
- `swb` owns the schema and its migrations; a line only asserts the exact version it expects
- Every line shares one way to record, read messages, and describe its tools, in `@swb/shared`; none keeps its own copy
- Store facts, derive states: Live, Cut off, Unseen, Inactive, Snoozed, and Archived are computed at read time, never persisted. A state a SQL query asks about is defined once, in `@swb/shared/states`; queries use that, never their own copy
- The roster's thread never waits on the disk or a process

## Testing

- **Never write unit tests.** Every test is an end-to-end test of a real workflow: real interactive harnesses inside private tmux servers, the real lines, db, and `swb`. A scenario runs on Codex unless it names its harnesses.
- **Exception: Tear model & property tests (`test/tear/`).** Stateful model tests (`*.tear.ts`) and property-based tests (`*.pbt.ts`) using `@anomaly/tear` are allowed for exploring multi-step interleavings, races, and parser/codec invariants against real SQLite, real files, and real sockets. They run explicitly via `mise run tear` rather than by default.
- Fix a test that flakes on a race; rerun one that only hit a slow CI runner. When the behavior it checks wouldn't matter to a person or an agent, relax the test instead of adding production code to satisfy it.
- Drive the Deck the way a human would, through `swb drive` (keys in, screen captured out) and `swb deck state --json`
- Every change ships with visual proof I can look at: a VHS recording (`mise run evidence`), or a PNG from a tape's `Screenshot` command.

<!-- swb:pi -->

## pi

pi is an optional dependency: `scripts/drop-pi.ts` deletes it, and this section, from a copy of swb. So pi stays where the drop can find it:

- `packages/lines/pi`, its extension. Use dependencies judiciously. Pi provides `@earendil-works/*` and `typebox` at runtime, so they are peer dependencies, never bundled.
- `packages/cli/src/harness/pi`, its harness module.
- `test/e2e/pi`, every test and tape that needs it: `test/e2e/README.md`
- Anywhere else, only on lines ending in `// swb:pi`, or in a doc between `swb:pi` markers.

Leave `mise run without-pi` to CI, since it runs the whole suite again. When a Without pi job fails, `mise run without-pi -- <command>` reruns just the command that failed.

<!-- /swb:pi -->
