// Deletes pi support from the swb checkout at the given path: pi's harness module, its line, its tests, its release
// packaging, and every reference the build makes to them. Each edit must apply; one that doesn't stops the script
// before it writes anything, so a checkout is never left half-dropped.
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const MARKER = "// swb:pi";

const target = process.argv[2];
if (!target || process.argv.length > 3) die("usage: bun scripts/drop-pi.ts CHECKOUT");
const root = resolve(target);
for (const file of ["mise.toml", "package.json", "packages/shared/src/index.ts"])
	if (!existsSync(join(root, file))) die(`${root} isn't an swb checkout: it has no ${file}`);

function die(message: string): never {
	console.error(`drop-pi: ${message}`);
	process.exit(1);
}

const writes = new Map<string, string>();
const removals: string[] = [];

function read(file: string): string {
	return writes.get(file) ?? readFileSync(join(root, file), "utf8");
}

/** Replaces `from` in a file, as many times as `count` says it appears; any other count is an edit that didn't apply. */
function edit(file: string, from: string | RegExp, to: string, count = 1): void {
	const text = read(file);
	const pattern = typeof from === "string" ? new RegExp(from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g") : from;
	const found = text.match(pattern)?.length ?? 0;
	if (found !== count) die(`${file}: expected ${count} of ${pattern}, found ${found}`);
	writes.set(file, text.replace(pattern, to));
}

/** A path that must be there to delete. */
function remove(path: string): void {
	if (!existsSync(join(root, path))) die(`${path} is missing`);
	removals.push(path);
}

/** The TypeScript sources under dir, never following a symlink out of the checkout. */
function walk(dir: string): string[] {
	return readdirSync(join(root, dir)).flatMap((name) => {
		const path = join(dir, name);
		const stat = lstatSync(join(root, path));
		if (name === "node_modules" || stat.isSymbolicLink()) return [];
		if (stat.isDirectory()) return walk(path);
		return path.endsWith(".ts") ? [path] : [];
	});
}

remove("packages/cli/src/harness/pi");
remove("packages/lines/pi");
remove("test/e2e/pi");
// Release packaging that reads pi's manifest: the npm bundle, and the changelog check and release that version it.
remove("scripts/dist-pi-package.ts");
remove("scripts/changelog.ts");
remove("scripts/release.ts");
// It checks this script against an upstream checkout, which this one no longer is.
remove("scripts/without-pi.ts");
remove("scripts/drop-pi.ts");

const marked = ["packages", "test"]
	.flatMap(walk)
	.filter((file) => !removals.some((gone) => !relative(gone, file).startsWith("..")) && read(file).includes(MARKER));
if (marked.length === 0) die(`no ${MARKER} lines found`);
for (const file of marked) {
	const lines = read(file).split("\n");
	const kept = lines.filter((line) => !line.trimEnd().endsWith(MARKER));
	if (kept.some((line) => line.includes(MARKER))) die(`${file}: ${MARKER} must end the line it marks`);
	writes.set(file, kept.join("\n"));
	console.log(`drop-pi: ${file}: removed ${lines.length - kept.length} marked line(s)`);
}

const manifest = JSON.parse(read("package.json")) as { devDependencies: Record<string, string> };
for (const dep of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"]) {
	if (!(dep in manifest.devDependencies)) die(`package.json has no devDependency ${dep}`);
	delete manifest.devDependencies[dep];
}
// pi's own packages, which only some checkouts' manifests carry.
for (const dep of ["pi-sessions", "@thurstonsand/pi-wt"]) delete manifest.devDependencies[dep];
writes.set("package.json", `${JSON.stringify(manifest, null, "\t")}\n`);

for (const doc of ["DEV.md", "test/e2e/README.md"]) edit(doc, /\n<!-- swb:pi [^\n]*-->\n[\s\S]*?<!-- \/swb:pi -->\n/g, "");
edit(
	"CONTEXT.md",
	"The agent program a Session runs in: pi, Claude Code, or Codex.",
	"The agent program a Session runs in: Claude Code or Codex.",
);
for (const doc of ["AGENTS.md", "DEV.md", "CONTEXT.md", "test/e2e/README.md"]) {
	const left = read(doc).match(/.*\bpi\b(?!-tui).*/g);
	if (left) die(`${doc} still mentions pi; put it in DEV.md's swb:pi section:\n${left.join("\n")}`);
}

const mise = "mise.toml";
edit(mise, /\[tasks\."dist:pi"\]\n[\s\S]*?\n(?=\[)/g, "");
edit(mise, /^depends = \["dist:pi"\]\n/gm, 'depends = ["bootstrap"]\n');
edit(mise, /, "dist:pi"/g, "", 5);
edit(mise, ", and the pi bundle packed for npm", "");
edit(
	mise,
	`version="$(bun -p 'JSON.stringify(require("./packages/lines/pi/package.json").version)')"`,
	`tag="$(git describe --tags --match 'v*')"\nversion="\\\\"\${tag#v}\\\\""`,
);
edit(mise, `cp -R dist/pi "$out/pi"\n`, "");
edit(mise, `npm pack ./dist/pi --pack-destination "$out"\n`, "");
edit(mise, `tar -tzf "$out"/thurstonsand-pi-agent-switchboard-*.tgz\n`, "");
edit(mise, /\[tasks\.release\]\n[\s\S]*?\n(?=\[)/g, "");
edit(mise, /\[tasks\."changelog:check"\]\n[\s\S]*?\n(?=\[)/g, "");
edit(mise, `, "changelog:check"`, "");
edit(mise, /\[tasks\.without-pi\]\n[\s\S]*?\n(?=\[)/g, "");
const left = read(mise).match(/.*(dist:pi|dist\/pi|lines\/pi|pi-agent-switchboard|changelog|release\.ts|without-pi).*/g);
if (left) die(`${mise} still refers to pi:\n${left.join("\n")}`);

const ci = ".github/workflows/ci.yml";
edit(ci, /\n {2}without-pi:\n[\s\S]*?\n(?=\n {2}check:\n)/g, "");
edit(ci, "needs: [tests, without-pi]", "needs: tests");
edit(ci, ' && test "$WITHOUT_PI" = success', "");
edit(ci, /\n {10}WITHOUT_PI: .*/g, "");

for (const path of removals) rmSync(join(root, path), { recursive: true, force: true });
for (const [file, text] of writes) writeFileSync(join(root, file), text);
console.log(`drop-pi: removed ${removals.join(", ")}; now run bun install, then mise run readme`);
