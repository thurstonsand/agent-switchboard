// Runs a command in a copy of this checkout with pi dropped by scripts/drop-pi.ts: by default `mise run check`, then
// the e2e suite, which is how CI proves pi stays optional. The copy holds this checkout's files, tracked and untracked
// but not ignored, in SWB_WITHOUT_PI_DIR or a new scratch directory; one a command failed in is kept for its artifacts.
//
//   bun scripts/without-pi.ts [command ...]
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";

const given = process.env.SWB_WITHOUT_PI_DIR;
if (given) {
	mkdirSync(given, { recursive: true });
	if (readdirSync(given).length > 0) throw new Error(`without-pi: ${given} isn't empty`);
}
const scratch = given ?? mkdtempSync(join(tmpdir(), "swb-without-pi-"));
// A tracked file deleted from the working tree isn't part of it.
const files = (await $`git ls-files -z -co --exclude-standard`.text())
	.split("\0")
	.filter((f) => f !== "" && lstatSync(f, { throwIfNoEntry: false }) !== undefined);
for (const file of files) cpSync(file, join(scratch, file), { verbatimSymlinks: true });
console.log(`without-pi: copied ${files.length} files to ${scratch}`);

const env = { ...process.env, MISE_TRUSTED_CONFIG_PATHS: scratch };
await $`bun scripts/drop-pi.ts ${scratch}`.cwd(scratch);
await $`bun install`.cwd(scratch);
await $`mise run readme`.cwd(scratch).env(env);
// hk lints only what a repository tracks.
await $`git init -q && git add -A`.cwd(scratch);

const command = process.argv.slice(2);
const run = command.length > 0 ? $`${command}` : $`mise run check && mise run e2e`;
const { exitCode } = await run.cwd(scratch).env(env).nothrow();
if (exitCode !== 0) {
	console.error(`without-pi: failed in ${scratch}`);
	process.exit(exitCode);
}
if (!given) rmSync(scratch, { recursive: true, force: true });
