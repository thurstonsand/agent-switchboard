import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { keep } from "../../operator.ts";

// A project extension, which pi runs ahead of every user extension: an Operator coordinates every Project, so it reads
// only its own AGENTS.md, not the ones above it or the user's.
const EXTENSION = `// Written by swb on every Deck start.
import { realpathSync } from "node:fs";
import { dirname } from "node:path";

export default function operator(pi) {
	pi.on("before_agent_start", (event, ctx) => {
		const here = realpathSync(ctx.cwd);
		const options = event.systemPromptOptions;
		// pi keeps the unfiltered list if this throws, so a vanished file is dropped rather than failing open.
		options.contextFiles = (options.contextFiles ?? []).filter((file) => {
			try {
				return realpathSync(dirname(file.path)) === here;
			} catch {
				return false;
			}
		});
	});
}
`;

// An Operator's new work goes to swb-managed sessions: a subagent is work the Deck can't see.
const SETTINGS = `${JSON.stringify({ sessions: { subagents: { enable: false } } }, null, "\t")}\n`;

/** An Operator's pi reads only the folder's own AGENTS.md, and starts no subagents. */
export function piOperator(dir: string): void {
	const extensions = join(dir, ".pi", "extensions");
	mkdirSync(extensions, { recursive: true });
	keep(join(extensions, "operator.js"), EXTENSION);
	keep(join(dir, ".pi", "settings.json"), SETTINGS);
}
