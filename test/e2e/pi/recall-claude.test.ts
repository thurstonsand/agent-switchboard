import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { answered, host, launched, pane, ready, recalled, settled, type } from "../harness/agents.ts";
import { type Scenario, until } from "../harness/index.ts";
import { piScenario } from "./harness.ts";

let s: Scenario;

async function screenshot(id: string): Promise<void> {
	if (!process.env.SWB_RECALL_SCREENSHOT) return;
	const name = `recall-claude-${s.name}`;
	const cli = async (...args: string[]) => {
		const proc = Bun.spawn([process.execPath, "x", "--bun", "tuistory", "-s", name, ...args], { stdout: "pipe", stderr: "pipe" });
		const [out, err, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
		if (code !== 0) throw new Error(`tuistory: ${out}${err}`);
		return out;
	};
	await cli(
		"--cols",
		"110",
		"--rows",
		"34",
		"--env",
		`TMUX_TMPDIR=${s.env.TMUX_TMPDIR}`,
		"--",
		"env",
		"TERM=xterm-256color",
		join(s.bin, "tmux"),
		"-L",
		s.servers.sessions,
		"attach",
		"-t",
		host(s, id),
	);
	try {
		await cli("wait", "recalled: reader found:", "--timeout", "10000");
		s.save("screenshot.txt", await cli("snapshot", "--trim"));
		await cli(
			"screenshot",
			"--pixel-ratio",
			"2",
			"--background",
			"#1d2021",
			"--foreground",
			"#ebdbb2",
			"--frame-color",
			"#1d2021",
			"--output",
			join(s.artifacts, "reader.png"),
		);
	} finally {
		await cli("close");
	}
}

afterEach(async () => {
	if (!s) return;
	try {
		s.save("requests.json", JSON.stringify(s.requests("claude"), null, 2));
		s.save("ls.json", JSON.stringify(s.ls(), null, 2));
		s.save("session-rows.json", JSON.stringify(s.query("select session_id from sessions")));
		for (const row of s.ls().filter((row) => row.live)) s.save(`pane-${row.id}.txt`, pane(s, row.id));
		const plugin = join(s.home, ".local/state/agent-switchboard/lines/claude");
		const types = join(plugin, ".claude-plugin/types/claude-code/index.d.ts");
		if (existsSync(types)) s.save("claude-code.d.ts", readFileSync(types, "utf8"));
		for (const path of new Bun.Glob("**/*.{jsonl,json}").scanSync({ cwd: join(s.home, ".claude/projects"), absolute: true })) {
			s.save(path.replace(`${s.home}/.claude/projects/`, "").replaceAll("/", "__"), readFileSync(path, "utf8"));
		}
		const result = Bun.spawnSync([join(s.bin, "claude"), "plugin", "validate", plugin], { env: s.env });
		s.save("validate.txt", `${result.stdout}${result.stderr}`);
		expect(result.exitCode).toBe(0);
	} finally {
		await s.cleanup();
	}
});

/** Every Claude transcript in the scenario: path under ~/.claude/projects, and its text. */
function transcripts(): { path: string; text: string }[] {
	const dir = join(s.home, ".claude/projects");
	return [...new Bun.Glob("**/*.{jsonl,json}").scanSync({ cwd: dir })].map((path) => ({
		path,
		text: readFileSync(join(dir, path), "utf8"),
	}));
}

const readerRequests = () => s.requests("claude").filter((r) => String(r.prompt).startsWith("Question about session"));

test("Claude's native reader answers about live, archived, and pi conversations without adding a Session", async () => {
	s = piScenario("recall-claude", "answers", { harnesses: ["claude"] });
	const { id: targetId } = await launched(s, "claude", "reply SWB-target-secret");
	// Claude Code titles a session with a request of its own, which can land after its first turn settles; the ask names it by title.
	const target = await until(() => s.ls().find((e) => e.id === targetId && e.title !== null), ready, "the target's title");
	const pi = await launched(s, "pi", "reply SWB-pi-target");
	const caller = await launched(s, "claude", "reply caller ready", undefined, ["--model", "sonnet"]);
	// Claude flushes its transcript asynchronously.
	await until(() => recalled(s, target.id).includes("SWB-target-secret"), 15000, "target transcript on disk");
	const start = Date.now();
	let since = type(s, caller.id, `ask ${target.title} :: What markers did it mention?`);
	// The pane alone first, for the latency, then the turn's end as answered waits for it.
	await until(() => pane(s, caller.id).includes("recalled: reader found: SWB-target-secret"), 30000, "reader answer in caller TUI");
	s.save("latency.json", JSON.stringify({ elapsedMs: Date.now() - start }));
	await settled(s, caller.id, "live answer settled", since);
	since = type(s, caller.id, `ask-id ${pi.id} :: What markers did the pi session mention?`);
	await answered(s, caller.id, "recalled: reader found: SWB-pi-target", "pi reader answer in caller TUI", since);
	s.swb("archive", target.id);
	since = type(s, caller.id, `ask-id ${target.id} :: reader-map What markers were in the archived session?`);
	await until(
		() =>
			s
				.requests("claude")
				.some(
					(r) =>
						String(r.prompt).includes('Its answer to "reader-map What markers were in the archived session?"') &&
						String(r.prompt).includes("reader found: SWB-target-secret"),
				),
		30000,
		"archived reader result",
	);
	await settled(s, caller.id, "archived answer settled", since);
	expect(
		s
			.ls()
			.map((row) => row.id)
			.sort(),
	).toEqual([caller.id, pi.id, target.id].sort());
	expect(s.query("select session_id from sessions")).toHaveLength(3);
	// Each reader searches, reads, then answers.
	expect(readerRequests()).toHaveLength(9);
	// Claude Code 2.1.312 adds a non-callable placeholder; check the reader's usable tools.
	for (const r of readerRequests()) {
		expect((r.tools as string[]).filter((name) => name !== "DeferredToolPlaceholder").toSorted()).toEqual([
			"Glob",
			"Grep",
			"Read",
			"mcp__swb__recall_grep",
			"mcp__swb__recall_map",
			"mcp__swb__recall_read",
			"mcp__swb__recall_search",
			"mcp__swb__recall_skim",
		]);
		expect(r.model).toBe("claude-sonnet-5-6");
	}
	const main = s.requests("claude").find((r) => String(r.prompt).startsWith("ask "));
	expect(String(main?.tools)).not.toMatch(/__recall_(map|search|grep|skim|read)\b/);
	expect(main?.tools).toContain("DeferredToolPlaceholder");
	expect(JSON.stringify(main?.toolSpecs)).not.toContain("swb:reader");
	expect(String(main?.context)).not.toContain("swb:reader");
	// Readers are filed as the caller's subagents; the caller's own transcript holds only its answers.
	const files = transcripts();
	const metas = files.filter((f) => f.path.endsWith(".meta.json"));
	expect(metas.map((f) => f.path.split("/").slice(-3, -1).join("/"))).toEqual(Array(3).fill(`${caller.id}/subagents`));
	for (const meta of metas) expect(JSON.parse(meta.text).agentType).toBe("swb:reader");
	const own = files.find((f) => f.path.endsWith(`/${caller.id}.jsonl`))?.text ?? "";
	expect(own).toContain("reader found: SWB-pi-target");
	expect(own).not.toContain("Question about session");
	await screenshot(caller.id);
	since = type(s, caller.id, `call mcp__swb__recall_read {"ref":"1"}`);
	await until(
		() =>
			s
				.requests("claude")
				.some(
					(r) =>
						String(r.prompt).startsWith("call mcp__swb__recall_read") &&
						String(r.toolOutput).includes("No such tool available: mcp__swb__recall_read"),
				),
		10000,
		"reader-only tool refused in main loop",
	);
	await settled(s, caller.id, "main-loop denial settled", since);
	const subagent = {
		description: "Read a session",
		subagent_type: "general-purpose",
		prompt: `call mcp__swb__recall_read {"ref":"1"}`,
	};
	type(s, caller.id, `call Agent ${JSON.stringify(subagent)}`);
	await until(
		() =>
			s
				.requests("claude")
				.some((r) => r.prompt === subagent.prompt && String(r.toolOutput).includes("No such tool available: mcp__swb__recall_read")),
		30000,
		"reader-only tool denied to another subagent",
	);
});
