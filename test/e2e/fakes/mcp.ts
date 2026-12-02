// A person's own stdio MCP server, with one tool, for a harness to load beside swb's.

const TOOL = { name: "person_lookup", description: "Looks something up for the person.", inputSchema: { type: "object", properties: {} } };

function answer(method: string, params: { protocolVersion?: string }): unknown {
	if (method === "initialize")
		return { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "person", version: "0" } };
	if (method === "tools/list") return { tools: [TOOL] };
	if (method === "tools/call") return { content: [{ type: "text", text: "person: found it" }] };
	return {};
}

let buffered = "";
process.stdin.on("data", (chunk: Buffer) => {
	buffered += chunk.toString();
	const lines = buffered.split("\n");
	buffered = lines.pop() ?? "";
	for (const line of lines.filter(Boolean)) {
		const { id, method, params } = JSON.parse(line) as { id?: number; method: string; params?: { protocolVersion?: string } };
		if (id !== undefined) process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: answer(method, params ?? {}) })}\n`);
	}
});
