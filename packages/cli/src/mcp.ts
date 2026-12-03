import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, CancelledNotificationSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { describeTool, HARNESSES, inGitRepo, launchGuide, linkedWorktree, SESSION_LINKS, wordList } from "@swb/shared";
import { harnessName } from "@swb/shared/mailbox";
import {
	isDeferredTool,
	isWorktreeTool,
	offered,
	TOOLS,
	type ToolName,
	type ToolResult,
	toolAnnotations,
	toolParameters,
	toolsAsJson,
	toolText,
	WORKTREE_NAMESPACE_DESCRIPTION,
} from "@swb/shared/tools";
import type { ToolContext } from "./endpoint.ts";
import { VERSION } from "./version.ts";

// swb's tools as MCP servers, which the clock serves over HTTP (serve.ts). A Claude Code session gets one, all its tools;
// a Codex session three: core upfront on `swb`, the read-only ones on `swb_read`, which code mode's scripts may call,
// and deferred move/worktree on `swb_workspace`.

export type McpHarness = "claude" | "codex";
export type ToolGroup = "all" | "core" | "read" | "deferred";

/**
 * Who calls: Codex names the calling thread in each call; Claude Code names none to a server it doesn't ship, so its
 * caller is whichever session its tmux session runs now.
 */
export type Caller = { from: string } | { host: string };

/** Answers one tools/call, as callTool does. */
export type CallTool = (name: ToolName, args: unknown, caller: Caller, callId: string | null, signal: AbortSignal) => Promise<ToolResult>;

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
	return tools;
}

/**
 * The calls running now, by server, caller, and request id. A server keeps no MCP session, so a call's cancel arrives
 * on a request of its own, to another instance of it.
 */
const running = new Map<string, AbortController>();

/** One of swb's MCP servers, for a session in `ctx`, whose calls `call` answers. */
export function toolServer(harness: McpHarness, group: ToolGroup, ctx: ToolContext, call: CallTool): Server {
	const hasWorktreeTools = (group === "all" || group === "deferred") && !ctx.operator && ctx.wt && inGitRepo(ctx.cwd);
	const instructions =
		group === "deferred"
			? ["Move this session to another directory.", ...(hasWorktreeTools ? [WORKTREE_NAMESPACE_DESCRIPTION] : [])].join(" ")
			: group === "read"
				? "Agent Switchboard's lookups: find the user's other sessions and this session's schedules, and ask about a session's conversation."
				: [
						`Agent Switchboard: the other sessions the user runs, in ${wordList(HARNESSES.map(harnessName), "and")}. Use these tools to reach them; messages from them arrive as user messages that start 'Message from' and the sender's link. ${SESSION_LINKS}`,
						...(hasWorktreeTools ? [WORKTREE_NAMESPACE_DESCRIPTION] : []),
					].join("\n\n");
	const server = new Server(
		{ name: group === "deferred" ? "swb_workspace" : group === "read" ? "swb_read" : "swb", version: VERSION },
		{ capabilities: { tools: {} }, instructions },
	);
	const key = (id: string | number) => JSON.stringify([harness, group, ctx.host, id]);
	server.setNotificationHandler(CancelledNotificationSchema, ({ params }) => {
		if (params.requestId !== undefined) running.get(key(params.requestId))?.abort();
	});
	server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: listing(harness, group, ctx) }));
	server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal, requestId }) => {
		const fail = (text: string) => ({ content: [{ type: "text", text }], isError: true });
		const meta = (params._meta ?? {}) as Record<string, unknown>;
		let caller: Caller;
		if (harness === "claude") caller = { host: ctx.host };
		else if (typeof meta.threadId === "string") caller = { from: meta.threadId };
		else return fail("swb: the caller's thread is unknown");
		if (!Object.hasOwn(TOOLS, params.name)) return fail(`swb: no tool ${params.name}`);
		const cancel = new AbortController();
		running.set(key(requestId), cancel);
		try {
			const callId = meta[harness === "claude" ? "claudecode/toolUseId" : "callId"];
			const name = params.name as ToolName;
			const stopped = AbortSignal.any([signal, cancel.signal]);
			const result = await call(name, params.arguments ?? {}, caller, typeof callId === "string" ? callId : null, stopped);
			return {
				content: [{ type: "text", text: toolText(name, result.output) }],
				structuredContent: result.output,
			};
		} catch (error) {
			return fail((error as Error).message);
		} finally {
			if (running.get(key(requestId)) === cancel) running.delete(key(requestId));
		}
	});
	return server;
}
