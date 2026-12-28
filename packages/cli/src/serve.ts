import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { TOOLS, type ToolResult } from "@swb/shared/tools";
import { type Endpoint, endpointUrl, savedEndpoint, saveEndpoint } from "./endpoint.ts";
import { SwbError } from "./errors.ts";
import { type CallTool, type McpHarness, type ToolGroup, toolServer } from "./mcp.ts";
import { randomHex } from "./sessions.ts";
import { SWB } from "./tmux.ts";

// Every Claude Code and Codex session swb hosts reaches swb's tools over HTTP, from one server the clock runs for them
// all. Each of a session's servers is a path, its context the query, and the harness sends the bearer token from an
// environment variable, so it's in no command line or file. The server keeps no MCP session, and its port and token
// outlast a clock's restart, so a session started before it carries on. Each call runs in a process of its own,
// `swb __call`, so a tool that blocks holds up neither the clock nor anyone else's call.

const SERVERS: Record<string, [McpHarness, ToolGroup]> = {
	"/claude": ["claude", "all"],
	"/codex/swb": ["codex", "core"],
	"/codex/swb_read": ["codex", "read"],
	"/codex/swb_workspace": ["codex", "deferred"],
};

/** Runs one call as `swb __call`, unless its harness stopped waiting already, and stops a read once it does. */
const callOut = async (cwd: string, ...[name, args, caller, callId, signal]: Parameters<CallTool>): Promise<ToolResult> => {
	signal.throwIfAborted();
	const who = "from" in caller ? ["--from", caller.from, "--mid-turn"] : ["--host", caller.host];
	const child = Bun.spawn([SWB, "__call", name, ...who, ...(callId ? ["--call-id", callId] : [])], {
		cwd,
		stdin: new Blob([JSON.stringify(args)]),
		stdout: "pipe",
		stderr: "pipe",
	});
	const stop = () => child.kill("SIGTERM");
	if (TOOLS[name].readOnly) signal.addEventListener("abort", stop, { once: true });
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
	const served = SERVERS[url.pathname];
	const [host, cwd] = [url.searchParams.get("host"), url.searchParams.get("cwd")];
	if (!served || !host || !cwd) return new Response("not found", { status: 404 });
	// session_recall answers once its reader does.
	server.timeout(request, 0);
	const ctx = {
		host,
		cwd,
		operator: url.searchParams.get("operator") === "1",
		wt: url.searchParams.get("wt") === "1",
		showFile: url.searchParams.get("show_file") === "1",
	};
	const tools = toolServer(...served, ctx, (name, args, caller, callId, signal) =>
		callOut(cwd, name, args, caller, callId, AbortSignal.any([signal, request.signal])),
	);
	const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
	await tools.connect(transport);
	try {
		return await transport.handleRequest(request);
	} finally {
		await tools.close();
	}
}

/**
 * Serves sessions their tools, at the port and with the token sessions launched before this clock were given, when the
 * port is free; at another with a new one when it isn't, since sessions launched before still send the old token there.
 */
export function serveTools(log: (text: string) => void): void {
	const serve = ({ port, token }: Endpoint) =>
		Bun.serve({ hostname: "127.0.0.1", port, fetch: (request, server) => answer(request, server, token) });
	const was = savedEndpoint();
	let token = was?.token ?? randomHex(32);
	let server: Bun.Server<undefined>;
	try {
		server = serve({ port: was?.port ?? 0, token });
	} catch (error) {
		if (!was || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
		log(`port ${was.port} is taken; sessions launched before this clock lose swb's tools until they restart`);
		token = randomHex(32);
		server = serve({ port: 0, token });
	}
	const endpoint = { port: server.port as number, token };
	saveEndpoint(endpoint);
	log(`serving swb's tools at ${endpointUrl(endpoint)}`);
}
