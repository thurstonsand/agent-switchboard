import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stateDir } from "@swb/shared";
import { SwbError } from "./errors.ts";

// Where the clock serves every session swb hosts its tools (serve.ts), kept apart from it so a harness's start needn't
// load the MCP SDK. Only the clock writes it, once it has bound the port.

export type Endpoint = { port: number; token: string };

/**
 * What a session's tools depend on: its tmux session, by which a Claude Code session's calls name their caller, its
 * directory, and what it was launched with.
 */
export type ToolContext = { host: string; cwd: string; operator: boolean; wt: boolean; showFile: boolean };

/**
 * The environment a harness reaches the clock with: its address and token, set in the pane once the clock answers, and
 * the session's ToolContext, which its launch sets.
 */
export const MCP_ENV = { url: "SWB_MCP_URL", token: "SWB_MCP_TOKEN", query: "SWB_MCP_QUERY" } as const;

const path = () => join(stateDir(), "mcp.json");

export function savedEndpoint(): Endpoint | null {
	try {
		return JSON.parse(readFileSync(path(), "utf8")) as Endpoint;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

export function saveEndpoint(endpoint: Endpoint): void {
	const tmp = `${path()}.${process.pid}.tmp`;
	mkdirSync(dirname(tmp), { recursive: true, mode: 0o700 });
	writeFileSync(tmp, JSON.stringify(endpoint), { mode: 0o600 });
	renameSync(tmp, path());
}

export const endpointUrl = (endpoint: Endpoint) => `http://127.0.0.1:${endpoint.port}`;

export function toolsQuery(ctx: ToolContext): string {
	const query = new URLSearchParams({ host: ctx.host, cwd: ctx.cwd });
	if (ctx.operator) query.set("operator", "1");
	if (ctx.wt) query.set("wt", "1");
	if (ctx.showFile) query.set("show_file", "1");
	return query.toString();
}

/** The clock's endpoint once it answers there: a session starts only with swb's tools. */
export async function toolsReady(): Promise<Endpoint> {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const endpoint = savedEndpoint();
		if (endpoint) {
			const up = await fetch(`${endpointUrl(endpoint)}/health`, {
				headers: { authorization: `Bearer ${endpoint.token}` },
				signal: AbortSignal.timeout(1000),
			}).then(
				(response) => response.ok,
				() => false,
			);
			if (up) return endpoint;
		}
		if (Date.now() > deadline) throw new SwbError("swb's clock isn't serving tools");
		await Bun.sleep(100);
	}
}

/** `swb __mcp_env`: the clock's address and token, once it answers, as sh exports for the harness a pane starts next. */
export async function mcpEnv(): Promise<void> {
	const endpoint = await toolsReady();
	console.log(`export ${MCP_ENV.url}=${endpointUrl(endpoint)} ${MCP_ENV.token}=${endpoint.token}`);
}
