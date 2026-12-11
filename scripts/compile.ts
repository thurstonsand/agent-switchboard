// Compiles swb into one executable: bun scripts/compile.ts <outfile> [--version X.Y.Z] [--target bun-<os>-<arch>]
import { parseArgs } from "node:util";
import { $ } from "bun";

const ENTRYPOINTS = ["packages/cli/src/main.ts", "packages/cli/src/deck/worker.ts", "packages/cli/src/deck/searcher.ts"];

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: { version: { type: "string" }, target: { type: "string" } },
});
const [outfile] = positionals;
if (!outfile || positionals.length > 1) {
	console.error("usage: bun scripts/compile.ts <outfile> [--version X.Y.Z] [--target bun-<os>-<arch>]");
	process.exit(2);
}
const target = values.target ? [`--target=${values.target}`] : [];
const version = values.version ? ["--define", `SWB_VERSION=${JSON.stringify(values.version)}`] : [];
await $`bun build --compile --minify --splitting --sourcemap --bytecode --format=esm ${target} ${version} ${ENTRYPOINTS} --outfile ${outfile}`;
