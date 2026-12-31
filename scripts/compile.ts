// Compiles swb into one native AOT executable for the current host: bun scripts/compile.ts <outfile> [--version X.Y.Z]
// Bun's AOT compiler (--aot) does not support cross-compilation (--target) or `with { type: "macro" }` (TS100053):
// https://bun.com/docs/compiler/compatibility#not-supported
// TODO: Re-check on Bun updates; once AOT supports macros, move SWB_CLAUDE_TOOLS_JS and SWB_PI_LINE_JS back to `with { type: "macro" }`.
import { parseArgs } from "node:util";
import { bundlePi } from "../packages/cli/src/harness/pi/bundle.ts"; // swb:pi
import { REPORT_BACK } from "../packages/shared/src/mailbox.ts";
import {
	readerPrompt,
	readerToolsAsJson,
	summarizeSource,
	toolLabels,
	toolsAsJson,
	WORKTREE_NAMESPACE_DESCRIPTION,
} from "../packages/shared/src/tools.ts";

const ENTRYPOINTS = ["packages/cli/src/main.ts", "packages/cli/src/deck/worker.ts", "packages/cli/src/deck/searcher.ts"];

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: { version: { type: "string" } },
});
const [outfile] = positionals;
if (!outfile || positionals.length > 1) {
	console.error("usage: bun scripts/compile.ts <outfile> [--version X.Y.Z]");
	process.exit(2);
}

const claudeToolsJs = `// Written by swb: the contracts, labels, summaries, and reader instructions every line shares.
export const TOOLS = ${JSON.stringify(toolsAsJson(), null, "\t")};
export const LABELS = ${JSON.stringify(toolLabels(), null, "\t")};
export const summarize = ${summarizeSource()};
export const READER_TOOLS = ${JSON.stringify(readerToolsAsJson(), null, "\t")};
export const READER_PROMPT = ${JSON.stringify(readerPrompt())};
export const REPORT_BACK = ${JSON.stringify(REPORT_BACK)};
export const WORKTREE_NAMESPACE_DESCRIPTION = ${JSON.stringify(WORKTREE_NAMESPACE_DESCRIPTION)};
`;

const define: Record<string, string> = {
	SWB_CLAUDE_TOOLS_JS: JSON.stringify(claudeToolsJs),
	SWB_PI_LINE_JS: JSON.stringify(bundlePi()), // swb:pi
};
if (values.version) define.SWB_VERSION = JSON.stringify(values.version);

const result = await Bun.build({
	entrypoints: ENTRYPOINTS,
	minify: true,
	splitting: true,
	format: "esm",
	define,
	compile: {
		outfile,
		aot: true,
	},
});

for (const log of result.logs) {
	if (log.level === "error") console.error(log);
	else if (log.level === "warning") console.warn(log);
}
if (!result.success) process.exit(1);
