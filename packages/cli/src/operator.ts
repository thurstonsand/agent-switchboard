import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { HARNESSES, operatorDir } from "@swb/shared";
import { HARNESS } from "./harness/index.ts";
import agents from "./operator.md" with { type: "text" };

/**
 * What keeps a Claude Code Operator to its folder, as `claude --settings`: every instruction file but the folder's
 * AGENTS.md excluded, the user's and any above it. The line keeps its model from starting subagents, given SWB_OPERATOR.
 */
export function claudeOperatorSettings(): string {
	const ancestors: string[] = [];
	for (let dir = dirname(operatorDir()); ; dir = dirname(dir)) {
		ancestors.push(dir);
		if (dir === dirname(dir)) break;
	}
	const home = join(homedir(), ".claude");
	return JSON.stringify({
		claudeMdExcludes: [
			join(home, "CLAUDE.md"),
			join(home, "rules", "**"),
			...ancestors.flatMap((dir) =>
				["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", ".claude/CLAUDE.md", ".claude/rules/**"].map((f) => join(dir, f)),
			),
		],
	});
}

/**
 * A Codex Operator's `-c` overrides: the folder trusted, which Codex requires before it reads a folder's AGENTS.md,
 * no upward project-root walk (so an ancestor `.git`, such as a dotfiles repo, can't pull in AGENTS.md files above
 * the Operator folder), and no subagents. Codex has no way to skip the user's ~/.codex/AGENTS.md, so that one still
 * loads.
 */
export function codexOperatorConfig(): string[] {
	// agents.enabled is the switch a model's own multi-agent setting can't override; multi_agent_v2 overrides it.
	return [
		`projects={${JSON.stringify(operatorDir())}={trust_level="trusted"}}`,
		"project_root_markers=[]",
		"agents.enabled=false",
		"features.multi_agent_v2=false",
	];
}

/** The AGENTS.md swb ships, then mine, from Settings. */
function operatorAgents(instructions: string): string {
	return instructions === "" ? agents : `${agents}\n## My preferences\n\n${instructions}\n`;
}

/** Writes a file swb owns, unless it already says exactly that. */
export function keep(path: string, text: string): void {
	if (!existsSync(path) || readFileSync(path, "utf8") !== text) writeFileSync(path, text);
}

/** The Operator folder: swb owns its AGENTS.md, and whatever each harness needs beside it, and keeps them current. */
export function ensureOperatorDir(instructions: string): void {
	const dir = operatorDir();
	mkdirSync(dir, { recursive: true });
	keep(join(dir, "AGENTS.md"), operatorAgents(instructions));
	for (const harness of HARNESSES) HARNESS[harness].operator(dir);
}
