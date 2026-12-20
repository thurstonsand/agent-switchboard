import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { CodexClient, type Notification } from "../../../packages/cli/src/codex/client.ts";
import { answered, host, launched, pane, ready, type } from "../harness/agents.ts";
import { type Scenario, until } from "../harness/index.ts";
import { piScenario } from "./harness.ts";

let s: Scenario;
afterEach(async () => {
	if (!s) return;
	s.save("requests.json", JSON.stringify(s.requests("codex"), null, 2));
	s.save("ls.json", JSON.stringify(s.ls(), null, 2));
	for (const row of s.query<{ session_id: string; tmux_session: string }>("select session_id, tmux_session from runtimes")) {
		try {
			s.save(`pane-${row.session_id}.txt`, pane(s, row.session_id));
			s.save(
				`host-${row.session_id}.log`,
				readFileSync(join(s.env.XDG_STATE_HOME as string, "agent-switchboard/codex", `${row.tmux_session}.log`), "utf8"),
			);
		} catch {}
	}
	await s.cleanup();
});

function rollouts(): string[] {
	return readdirSync(join(s.home, ".codex/sessions"), { recursive: true })
		.filter((p): p is string => typeof p === "string" && p.endsWith(".jsonl"))
		.sort();
}

async function observer(id: string): Promise<CodexClient> {
	return CodexClient.connect(join(s.env.XDG_STATE_HOME as string, "agent-switchboard/codex", `${host(s, id)}.sock`), "swb-evidence");
}

/** What a reader is offered: Codex's own tools, which the sandbox keeps read-only, and swb's reader tools. */
const READER_OFFERED = [
	"exec_command",
	"write_stdin",
	"apply_patch",
	"view_image",
	"recall_map",
	"recall_search",
	"recall_grep",
	"recall_skim",
	"recall_read",
];

const readerRequests = () => s.requests("codex").filter((r) => (r.texts as string[]).at(-1)?.startsWith("Question about session"));

function codexScenario(name: string): Scenario {
	const scenarioState = piScenario("recall", name, { harnesses: ["codex"] });
	// The test harness launches the native binary rather than npm's wrapper, which normally installs this argv0 alias.
	if (process.platform === "linux")
		symlinkSync(realpathSync(join(scenarioState.bin, "codex")), join(scenarioState.bin, "codex-linux-sandbox"));
	return scenarioState;
}

test("Codex asks live Codex, pi, and archived sessions without a rollout, roster row, or TUI switch", async () => {
	s = codexScenario("codex");
	const { id: targetId } = await launched(s, "codex", "reply SWB-codex-secret");
	// Codex titles a session with a request of its own, which can land after its first turn settles; the ask names it by title.
	const target = await until(() => s.ls().find((e) => e.id === targetId && e.title !== null), ready, "the target's title");
	const pi = await launched(s, "pi", "reply SWB-pi-secret", undefined, ["--title", "pi target"]);
	const caller = await launched(s, "codex", "reply caller-up");
	const before = rollouts();
	const runtime = s.query("select * from runtimes where session_id = ?", caller.id);
	const client = await observer(caller.id);
	const notes: (Notification & { at: number })[] = [];
	client.onNotification((note) => notes.push({ at: Date.now(), ...note }));
	try {
		for (const [prompt, marker] of [
			[`ask ${target.title} :: what marker?`, "SWB-codex-secret"],
			[`ask ${pi.title} :: what marker?`, "SWB-pi-secret"],
			[`ask-id ${target.id} :: what archived marker?`, "SWB-codex-secret"],
		] as const) {
			if (prompt.startsWith("ask-id")) s.swb("archive", target.id);
			const start = s.requests("codex").length;
			const since = type(s, caller.id, prompt);
			const asking = await until(
				() =>
					s
						.requests("codex")
						.slice(start)
						.find((r) => String(r.toolOutput).includes(`reader found: ${marker}`)),
				ready,
				"the reader's answer returned to the caller's model",
			);
			await answered(s, caller.id, `asked: reader found: ${marker}`, "the reader's answer in the caller TUI", since);
			const requests = s.requests("codex").slice(start);
			const first = requests.find((r) => (r.texts as string[]).at(-1)?.startsWith("Question about session"));
			s.save(
				`latency-${marker}-${start}.json`,
				JSON.stringify(
					{
						callMs: Number(/Wall time: ([\d.]+) seconds/.exec(String(asking.toolOutput))?.[1]) * 1000,
						readerToResultMs: Number(asking.at) - Number(first?.at),
						prompt,
					},
					null,
					2,
				),
			);
		}
		const readers = readerRequests();
		expect(readers.length).toBeGreaterThanOrEqual(6);
		for (const request of readers) {
			expect(request.tools).toEqual(READER_OFFERED);
			expect(request.model).toBe("gpt-5.5");
		}
		const readerThreads = notes.filter((n) => n.method === "thread/started").map((n) => n.params.thread as { id: string });
		expect(readerThreads).toHaveLength(3);
		for (const reader of readerThreads) {
			expect(reader).toMatchObject({ ephemeral: true, path: null, model: "gpt-5.5", modelProvider: "fake", cwd: s.project });
			expect(s.query("select session_id from sessions where session_id = ?", reader.id)).toEqual([]);
			expect(s.query("select session_id from runtimes where session_id = ?", reader.id)).toEqual([]);
		}
		expect(rollouts()).toEqual(before);
		expect(
			s
				.ls()
				.map((e) => e.id)
				.sort(),
		).toEqual([target.id, pi.id, caller.id].sort());
		expect(s.query("select * from runtimes where session_id = ?", caller.id)).toEqual(runtime);
		const title = s.tmux(s.servers.sessions, "display", "-p", "-t", s.pane(host(s, caller.id)), "#{pane_title}");
		expect(title.startsWith(caller.id.slice(0, 25))).toBe(true);
		expect(pane(s, caller.id)).not.toContain("Question about session");
		s.save("rollouts.json", JSON.stringify(before, null, 2));
		s.save(
			"isolation.json",
			JSON.stringify(
				{
					readerThreads,
					callerRuntimeBefore: runtime,
					callerRuntimeAfter: s.query("select * from runtimes where session_id = ?", caller.id),
					paneTitle: title,
				},
				null,
				2,
			),
		);
		s.save("notifications.json", JSON.stringify(notes, null, 2));
		s.save("caller.txt", pane(s, caller.id));
	} finally {
		client.close();
	}
});
