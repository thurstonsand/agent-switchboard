import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { operatorDir, projectRoot, stateDir } from "@swb/shared";
// Macros inline the tool schemas as JSON at build time, rather than bundling their TypeBox objects here.
import { readerToolsAsJson, toolLabels, toolsAsJson } from "@swb/shared/tools" with { type: "macro" };
import { READER_PROMPT } from "@swb/shared/tools";
import { type AST, parseTOML } from "toml-eslint-parser";
import manifest from "../../lines/claude/plugin/.claude-plugin/plugin.json";
import hooks from "../../lines/claude/plugin/hooks/hooks.json";
// @ts-expect-error: the mod is embedded as text, never imported as a module.
import register from "../../lines/claude/plugin/hooks/register.js" with { type: "text" };
import { SwbError } from "./errors.ts";
import { lock } from "./lock.ts";
import { quote } from "./tmux.ts";

/** Replaced whole, so a harness reading it mid-write never sees half a file. */
function write(path: string, text: string): void {
	if (existsSync(path) && readFileSync(path, "utf8") === text) return;
	writeFileSync(`${path}.${process.pid}.tmp`, text);
	renameSync(`${path}.${process.pid}.tmp`, path);
}

/**
 * The Claude line's plugin, written from the copy this swb carries, so a session always loads its own swb's line. Its
 * coordination tools come from the plugin's swb mcp server, which marks the read-only ones so Claude runs them in
 * parallel; the mod still answers every call, since session_recall's reader is a Claude subagent only the mod can start.
 * A title set through swb and a resume's recovery notice reach Claude Code through command hooks, the one kind an
 * organization's cc-plugin-sec-default doesn't send on past the line.
 */
export function writeClaudeLine(swb: string): string {
	const dir = join(stateDir(), "lines", "claude");
	mkdirSync(join(dir, ".claude-plugin"), { recursive: true, mode: 0o700 });
	mkdirSync(join(dir, "hooks"), { recursive: true });
	const mcpServers = { swb: { command: swb, args: ["mcp", "--harness", "claude"] } };
	write(join(dir, ".claude-plugin", "plugin.json"), `${JSON.stringify({ ...manifest, mcpServers }, null, "\t")}\n`);
	const commands = {
		SessionStart: [{ matcher: "resume", hooks: [{ type: "command", command: `${quote(swb)} __claude_hook recovery` }] }],
		UserPromptSubmit: [{ hooks: [{ type: "command", command: `${quote(swb)} __claude_hook title` }] }],
	};
	write(join(dir, "hooks", "hooks.json"), `${JSON.stringify({ ...hooks, hooks: commands }, null, "\t")}\n`);
	write(join(dir, "hooks", "register.js"), register as string);
	write(
		join(dir, "hooks", "tools.js"),
		`// Written by swb: the contracts, labels, and reader instructions every line shares.
export const TOOLS = ${JSON.stringify(toolsAsJson(), null, "\t")};
export const LABELS = ${JSON.stringify(toolLabels(), null, "\t")};
export const READER_TOOLS = ${JSON.stringify(readerToolsAsJson(), null, "\t")};
export const READER_PROMPT = ${JSON.stringify(READER_PROMPT)};
`,
	);
	return dir;
}

const claudeConfig = (): string => join(process.env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json");

/** How long Claude Code's config lock goes untouched before Claude Code counts its holder dead and takes it over. */
const CLAUDE_LOCK_STALE_MS = 10_000;

/**
 * Marks a folder trusted in Claude Code's config, as answering its trust dialog does, under the key Claude Code uses:
 * the folder's Project root, the main checkout of a linked worktree, which also covers every worktree of it, and the
 * folders beneath it. A submodule's linked worktree it keys by the submodule's git dir, which this misses, so an
 * agent's launch there stops at the dialog. Claude Code has no flag that skips the dialog, and an agent's launch has no
 * one to answer it. The write holds Claude Code's own lock, the directory beside the file, so a running Claude Code,
 * which reads the file again under that lock before each of its writes, keeps it.
 */
export async function trustClaudeFolder(dir: string): Promise<void> {
	const path = claudeConfig();
	const key = projectRoot(dir);
	const held = `${path}.lock`;
	const until = Date.now() + 2 * CLAUDE_LOCK_STALE_MS;
	for (;;) {
		try {
			mkdirSync(held);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		const touched = statSync(held, { throwIfNoEntry: false })?.mtimeMs;
		if (touched !== undefined && Date.now() - touched > CLAUDE_LOCK_STALE_MS) rmSync(held, { recursive: true, force: true });
		else if (Date.now() > until) throw new SwbError(`Claude Code has held ${held} for over ${(2 * CLAUDE_LOCK_STALE_MS) / 1000} s`);
		else await Bun.sleep(50);
	}
	try {
		let config: { projects?: Record<string, Record<string, unknown>> };
		try {
			config = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
		} catch (error) {
			throw new SwbError(`${path}: ${(error as Error).message}`);
		}
		if (config.projects?.[key]?.hasTrustDialogAccepted === true) return;
		config.projects = { ...config.projects, [key]: { ...config.projects?.[key], hasTrustDialogAccepted: true } };
		writeFileSync(`${path}.${process.pid}.tmp`, JSON.stringify(config, null, 2), { mode: 0o600 });
		renameSync(`${path}.${process.pid}.tmp`, path);
	} finally {
		rmSync(held, { recursive: true, force: true });
	}
}

const codexConfig = (): string => join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml");

/** The servers `declareCodexServer` declares, each one of the clock's paths. */
const CODEX_SERVERS = {
	swb: "Agent Switchboard's tools, switched on only in the Codex sessions swb hosts, which pass the rest of it.",
	swb_read: "Agent Switchboard's read-only tools, which code mode's scripts may call, switched on only in the Codex sessions swb hosts.",
	swb_workspace: "Agent Switchboard's deferred move and worktree tools, switched on only in non-Operator Codex sessions swb hosts.",
} as const;

type CodexServer = keyof typeof CODEX_SERVERS;

/** What a session's list of tools depends on: its directory, and what its host was started with. */
export type ToolContext = { cwd: string; operator: boolean; wt: boolean; showFile: boolean };

/** This process's context, as its host's environment and directory give it. */
export function toolContext(cwd = process.cwd()): ToolContext {
	return {
		cwd,
		operator: process.env.SWB_OPERATOR === "1" || cwd === operatorDir(),
		wt: process.env.SWB_WT === "1",
		showFile: process.env.SWB_SHOW_FILE === "1",
	};
}

/** The env var a Codex session's app-server holds the clock's token in. */
export const CODEX_TOKEN_VAR = "SWB_MCP_TOKEN";

/**
 * Declares swb's MCP servers in Codex's config.toml, switched off, unless declared there already. swb's own
 * app-servers switch them on with -c, so only they offer its tools. The declaration has to be in a file: Codex's title
 * generator replaces the whole mcp_servers table from -c to switch servers off, which leaves a server declared only
 * with -c no URL, and its title request fails unseen. A declaration from a swb that ran them over stdio goes: Codex
 * refuses a server with both a command and a URL.
 */
export async function declareCodexServer(): Promise<void> {
	const path = codexConfig();
	// Discovery and every Codex swb starts check at once; two that both find it missing would declare it twice, and
	// Codex refuses a config.toml that does.
	const release = await lock("codex-config", `declaring swb's MCP server in ${path} for 10 seconds`, 10_000);
	try {
		let text = existsSync(path) ? readFileSync(path, "utf8") : "";
		let config: { mcp_servers?: Record<string, { command?: unknown }> };
		try {
			config = Bun.TOML.parse(text) as typeof config;
		} catch (error) {
			throw new SwbError(`${path}: ${(error as Error).message}`);
		}
		const names = Object.keys(CODEX_SERVERS) as CodexServer[];
		const stdio = names.filter((name) => config.mcp_servers?.[name]?.command !== undefined);
		if (stdio.length > 0) {
			text = withoutServers(text, stdio);
			const left = stdio.filter((name) => (Bun.TOML.parse(text) as typeof config).mcp_servers?.[name]);
			if (left.length > 0)
				throw new SwbError(
					`${path}: mcp_servers.${left[0]} runs swb over stdio, in a form swb can't rewrite; delete it, and swb declares it again`,
				);
		}
		const missing = names.filter((name) => !config.mcp_servers?.[name] || stdio.includes(name));
		if (missing.length === 0) return;
		const stubs = missing.map(
			(name) => `\n# ${CODEX_SERVERS[name]}\n[mcp_servers.${name}]\nurl = "http://127.0.0.1/${name}"\nenabled = false\n`,
		);
		mkdirSync(dirname(path), { recursive: true });
		const prefix = text === "" || text.endsWith("\n") ? "" : "\n";
		writeFileSync(path, `${text}${prefix}${stubs.join("")}`);
	} finally {
		release();
	}
}

/** The text without the named [mcp_servers.NAME] tables, each from the comment lines directly above its header to its last line. */
function withoutServers(text: string, names: string[]): string {
	const program = parseTOML(text);
	const tables = program.body[0].body.filter(
		(node): node is AST.TOMLTable =>
			node.type === "TOMLTable" &&
			node.resolvedKey.length === 2 &&
			node.resolvedKey[0] === "mcp_servers" &&
			names.includes(String(node.resolvedKey[1])),
	);
	for (const table of tables.reverse()) {
		let start = text.lastIndexOf("\n", table.range[0] - 1) + 1;
		for (;;) {
			const above = text.lastIndexOf("\n", start - 2) + 1;
			if (start === 0 || !text.slice(above, start).trimStart().startsWith("#")) break;
			start = above;
		}
		const end = text.indexOf("\n", table.range[1]);
		text = text.slice(0, start) + text.slice(end === -1 ? text.length : end + 1);
	}
	return text;
}

/**
 * The -c overrides that switch the declared servers on, at the clock's port, for one of swb's own app-servers in `ctx`.
 * Each reads the clock's token from CODEX_TOKEN_VAR.
 */
export function codexServerOverrides(port: number, ctx: ToolContext, options: { deferred?: boolean } = {}): string[] {
	const query = new URLSearchParams({ cwd: ctx.cwd });
	if (ctx.operator) query.set("operator", "1");
	if (ctx.wt) query.set("wt", "1");
	if (ctx.showFile) query.set("show_file", "1");
	const server = (name: CodexServer, settings: Record<string, unknown>) => ({
		enabled: true,
		url: `http://127.0.0.1:${port}/${name}?${query}`,
		bearer_token_env_var: CODEX_TOKEN_VAR,
		// The clock answers each call in a process of its own, so several session_recall readers can work at once.
		supports_parallel_tool_calls: true,
		...settings,
	});
	// Codex places a server's tools as a whole: in the model's tool list, behind tool search, or inside code mode's exec,
	// where a code-mode-only model such as gpt-6-sol keeps them and drops them from its tool list.
	const servers = {
		// In the tool list, so the agent sees them like its own: in exec, such a model reaches for spawn_agent instead of
		// session_launch, and a script may never pass on what a result says to do with the turn.
		swb: server("swb", { omit_tools_from: ["deferred", "code_mode"] }),
		// Read-only lookups, which scripts may call and combine; a model without code mode has them in its tool list.
		// session_recall waits as long as its reader works, which Codex's 300 s default would cut short.
		swb_read: server("swb_read", { omit_tools_from: ["deferred"], tool_timeout_sec: 3600 }),
		// Behind tool search, but never in exec, where moving and removing a worktree would lose their "end your turn".
		// A code-mode-only model keeps a tool behind tool search only if exec can call it, so there they're in the tool list.
		...(options.deferred ? { swb_workspace: server("swb_workspace", { omit_tools_from: ["code_mode"], tool_timeout_sec: 300 }) } : {}),
	};
	return Object.entries(servers).flatMap(([name, settings]) =>
		Object.entries(settings).flatMap(([key, value]) => ["-c", `mcp_servers.${name}.${key}=${JSON.stringify(value)}`]),
	);
}
