// Proves scripts/drop-pi.ts leaves a checkout that passes its checks: copies this checkout's files, tracked and untracked
// but not ignored, into a scratch directory, drops pi there, installs, regenerates README's settings block, and runs
// `mise run check`.
import { cpSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";

const scratch = mkdtempSync(join(tmpdir(), "swb-without-pi-"));
// A tracked file deleted from the working tree isn't part of it.
const files = (await $`git ls-files -z -co --exclude-standard`.text())
	.split("\0")
	.filter((f) => f !== "" && lstatSync(f, { throwIfNoEntry: false }) !== undefined);
for (const file of files) cpSync(file, join(scratch, file), { verbatimSymlinks: true });
console.log(`check:without-pi: copied ${files.length} files to ${scratch}`);

await $`bun scripts/drop-pi.ts ${scratch}`.cwd(scratch);
await $`bun install`.cwd(scratch);
const env = { ...process.env, MISE_TRUSTED_CONFIG_PATHS: scratch };
await $`mise run readme`.cwd(scratch).env(env);
// hk lints only what a repository tracks.
await $`git init -q && git add -A`.cwd(scratch);
await $`mise run check`.cwd(scratch).env(env);
rmSync(scratch, { recursive: true, force: true });
console.log("check:without-pi: dropping pi leaves a checkout that passes mise run check");
