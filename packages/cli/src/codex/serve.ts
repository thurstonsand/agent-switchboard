import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { ToolResult } from "@swb/shared/tools";
import { SwbError } from "../errors.ts";
import { type CallTool, type ToolGroup, toolServer } from "../mcp.ts";
import { randomHex } from "../sessions.ts";
import { SWB } from "../tmux.ts";
import { endpointPath, saved } from "./endpoint.ts";

// Every Codex session swb hosts reaches swb's tools over HTTP, from one server the clock runs for them all, rather than
// three stdio servers of its own. Each of a session's servers is a path, its context the query, and Codex sends the
// bearer token from an environment variable, so it's in no command line (lines.ts). The server keeps no MCP session, and its port
// and token outlast a clock's restart, so a Codex session started before it carries on. Each call runs in a process
// of its own, `swb __call`, so a tool that blocks holds up neither the clock nor anyone else's call.

const GROUPS: Record<string, ToolGroup> = { "/swb": "core", "/swb_read": "read", "/swb_workspace": "deferred" };

/** Runs one call as `swb __call`, stopping it when Codex stops waiting. */
const callOut = async (cwd: string, ...[name, args, from, callId, signal]: Parameters<CallTool>): Promise<ToolResult> => {
	signal.throwIfAborted();
	const child = Bun.spawn([SWB, "__call", name, "--from", from, ...(callId ? ["--call-id", callId] : [])], {
		cwd,
		stdin: new Blob([JSON.stringify(args)]),
		stdout: "pipe",
		stderr: "pipe",
	});
	const stop = () => child.kill("SIGTERM");
	signal.addEventListener("abort", stop, { once: true });
	try {
		const [code, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
		if (code !== 0) throw new SwbError(err.trim().replace(/^swb: /, "") || `swb __call ${name} exited ${code}`);
		return JSON.parse(out) as ToolResult;
	} finally {
		signal.removeEventListener("abort", stop);
	}
};

async function answer(request: Request, server: Bun.Server<undefined>, token: string): Promise<Response> {
	if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response("unauthorized", { status: 401 });
	const url = new URL(request.url);
	if (url.pathname === "/health") return new Response("swb");
	const group = GROUPS[url.pathname];
	const cwd = url.searchParams.get("cwd");
	if (!group || !cwd) return new Response("not found", { status: 404 });
	// session_recall answers once its reader does.
	server.timeout(request, 0);
	const ctx = {
		cwd,
		operator: url.searchParams.get("operator") === "1",
		wt: url.searchParams.get("wt") === "1",
		showFile: url.searchParams.get("show_file") === "1",
	};
	const tools = toolServer("codex", group, ctx, (name, args, from, callId, signal) =>
		callOut(cwd, name, args, from, callId, AbortSignal.any([signal, request.signal])),
	);
	const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
	await tools.connect(transport);
	try {
		return await transport.handleRequest(request);
	} finally {
		await tools.close();
	}
}

/** Serves Codex sessions their tools, at the port and with the token they were started with when there are any. */
export function serveCodexTools(log: (text: string) => void): void {
	const was = saved();
	const serve = (port: number, token: string) => ({
		server: Bun.serve({ hostname: "127.0.0.1", port, fetch: (request, server) => answer(request, server, token) }),
		token,
	});
	let served: ReturnType<typeof serve>;
	try {
		served = serve(was?.port ?? 0, was?.token ?? randomHex(32));
	} catch (error) {
		if (!was || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
		// Sessions started before still send the old token to that port, to whoever has it now.
		log(`port ${was.port} is taken; Codex sessions started before this clock lose swb's tools until they restart`);
		served = serve(0, randomHex(32));
	}
	const { server, token } = served;
	const path = endpointPath();
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(`${path}.tmp`, JSON.stringify({ port: server.port, token }), { mode: 0o600 });
	chmodSync(`${path}.tmp`, 0o600);
	renameSync(`${path}.tmp`, path);
	log(`serving Codex's tools on 127.0.0.1:${server.port}`);
}
