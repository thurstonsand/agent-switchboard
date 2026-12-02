import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "@swb/shared";
import { SwbError } from "../errors.ts";

// Where the clock serves Codex sessions their tools (serve.ts), kept apart from it so a host needn't load the MCP SDK.

export type Endpoint = { port: number; token: string };

export const endpointPath = () => join(stateDir(), "codex", "mcp.json");

export function saved(): Endpoint | null {
	try {
		return JSON.parse(readFileSync(endpointPath(), "utf8")) as Endpoint;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

/** The clock's server, once it answers; a Codex session starts only with swb's tools. */
export async function codexToolsEndpoint(): Promise<Endpoint> {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const endpoint = saved();
		if (endpoint) {
			const up = await fetch(`http://127.0.0.1:${endpoint.port}/health`, {
				headers: { authorization: `Bearer ${endpoint.token}` },
				signal: AbortSignal.timeout(1000),
			}).then(
				(response) => response.ok,
				() => false,
			);
			if (up) return endpoint;
		}
		if (Date.now() > deadline) throw new SwbError("swb's clock isn't serving Codex's tools");
		await Bun.sleep(100);
	}
}
