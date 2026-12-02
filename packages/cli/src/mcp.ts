import { parseArgs } from "node:util";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { describeTool, inGitRepo, launchGuide, linkedWorktree } from "@swb/shared";
import {
	isDeferredTool,
	isWorktreeTool,
	offered,
	readerToolsAsJson,
	TOOLS,
	type ToolName,
	type ToolResult,
	toolAnnotations,
	toolParameters,
	toolsAsJson,
	toolText,
	WORKTREE_NAMESPACE_DESCRIPTION,
} from "@swb/shared/tools";
import { callTool } from "./codex/tools.ts";
import { UsageError } from "./errors.ts";
import { type ToolContext, toolContext } from "./lines.ts";
import { VERSION } from "./version.ts";

// swb's tools as MCP servers. `swb mcp --harness claude|codex [--tools all|core|read|deferred]` serves them over stdio:
// Claude Code's line lists them there, and answers every call in its mod, since session_recall's reader is a Claude
// subagent only the mod can start, so a Claude call that reaches this server is one the mod missed. The Codex sessions
// swb hosts reach the same servers over HTTP, from the clock (codex/serve.ts): core upfront on `swb`, the read-only
// ones on `swb_read`, which code mode's scripts may call, and deferred move/worktree on `swb_workspace`.

type McpHarness = "claude" | "codex";
export type ToolGroup = "all" | "core" | "read" | "deferred";

/** Answers one tools/call, as callTool does. */
export type CallTool = (name: ToolName, args: unknown, from: string, callId: string | null, signal: AbortSignal) => Promise<ToolResult>;

function listing(harness: McpHarness, group: ToolGroup, ctx: ToolContext) {
	const worktree = linkedWorktree(ctx.cwd) !== null;
	const inGit = inGitRepo(ctx.cwd);
	const env = { SWB_WT: ctx.wt ? "1" : undefined, SWB_SHOW_FILE: ctx.showFile ? "1" : undefined };
	const tools = toolsAsJson()
		.filter((tool) => {
			if (!offered(tool.name, env, { operator: ctx.operator, inGit })) return false;
			if (group === "all") return true;
			if (group === "deferred") return isDeferredTool(tool.name);
			return !isDeferredTool(tool.name) && TOOLS[tool.name].readOnly === (group === "read");
		})
		.map((tool) => ({
			...tool,
			inputSchema: JSON.parse(JSON.stringify(toolParameters(tool.name, worktree))),
			description: describeTool(tool.name, tool.description, launchGuide()),
			annotations: toolAnnotations(tool.name, worktree),
			// Core tools load upfront; session-move and worktree tools defer behind Claude Code's ToolSearch with a searchHint.
			...(harness === "claude"
				? {
						_meta: isWorktreeTool(tool.name)
							? { "anthropic/alwaysLoad": false, "anthropic/searchHint": "git worktree list fork checkout merge remove rebranch" }
							: isDeferredTool(tool.name)
								? { "anthropic/alwaysLoad": false, "anthropic/searchHint": "move session change working directory cwd" }
								: { "anthropic/alwaysLoad": true },
					}
				: {}),
		}));
	if (harness === "codex" || group === "deferred") return tools;
	// Claude's reader takes its tools from here too, deferred, since only it needs their schemas. Codex's reader gets
	// them as dynamic tools on its own thread.
	const reader = readerToolsAsJson().map((tool) => ({
		...tool,
		annotations: { readOnlyHint: true },
		_meta: { "anthropic/alwaysLoad": false },
	}));
	return [...tools, ...reader];
}

/** One of swb's MCP servers, for a session in `ctx`, whose calls `call` answers. */
export function toolServer(harness: McpHarness, group: ToolGroup, ctx: ToolContext, call: CallTool): Server {
	const hasWorktreeTools = (group === "all" || group === "deferred") && !ctx.operator && ctx.wt && inGitRepo(ctx.cwd);
	const instructions =
		group === "deferred"
			? ["Move this session to another directory.", ...(hasWorktreeTools ? [WORKTREE_NAMESPACE_DESCRIPTION] : [])].join(" ")
			: group === "read"
				? "Agent Switchboard's lookups: find the user's other sessions and this session's schedules, and ask about a session's conversation."
				: [
						"Agent Switchboard: the other sessions the user runs, in pi, Claude Code, and Codex. Use these tools to reach them; messages from them arrive as user messages that start 'Message from session'.",
						...(hasWorktreeTools ? [WORKTREE_NAMESPACE_DESCRIPTION] : []),
					].join("\n\n");
	const server = new Server(
		{ name: group === "deferred" ? "swb_workspace" : group === "read" ? "swb_read" : "swb", version: VERSION },
		{ capabilities: { tools: {} }, instructions },
	);
	server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: listing(harness, group, ctx) }));
	server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
		const fail = (text: string) => ({ content: [{ type: "text", text }], isError: true });
		if (harness === "claude") return fail(`swb: ${params.name} reached swb mcp, but swb's Claude Code line answers its tools`);
		const meta = params._meta as { threadId?: unknown; callId?: unknown } | undefined;
		if (typeof meta?.threadId !== "string") return fail("swb: the caller's thread is unknown");
		if (!Object.hasOwn(TOOLS, params.name)) return fail(`swb: no tool ${params.name}`);
		try {
			const callId = typeof meta.callId === "string" ? meta.callId : null;
			const name = params.name as ToolName;
			const result = await call(name, params.arguments ?? {}, meta.threadId, callId, signal);
			return { content: [{ type: "text", text: toolText(name, result.output) }], structuredContent: result.output };
		} catch (error) {
			return fail((error as Error).message);
		}
	});
	return server;
}

export async function mcp(args: string[]): Promise<void> {
	const { values } = parseArgs({ args, options: { harness: { type: "string" }, tools: { type: "string" } } });
	if (values.harness !== "claude" && values.harness !== "codex") throw new UsageError("mcp: --harness claude|codex is required");
	const group = (values.tools ?? "all") as ToolGroup;
	if (group !== "all" && group !== "core" && group !== "read" && group !== "deferred")
		throw new UsageError("mcp: --tools must be all, core, read, or deferred");
	await toolServer(values.harness, group, toolContext(), callTool).connect(new StdioServerTransport());
}
