import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { sessionId } from "../../packages/shared/src/index.ts";
import { answered, hits, launched, pane, send, settled, subagentDone, type } from "./harness/agents.ts";
import { AGENT, budgets, release, type Scenario, scenario, until } from "./harness/index.ts";

let s: Scenario;
afterEach(async () => {
	if (!s) return;
	try {
		s.save("ls.json", JSON.stringify(s.ls(), null, 2));
		for (const session of s.ls().filter((session) => session.live))
			s.save(`pane-${session.harness}-${session.id}.txt`, pane(s, session.id));
	} finally {
		await s.cleanup();
	}
});

type Harness = "claude" | "codex";

/** What session_search gave the caller's model for this query, typed into the caller's own TUI. */
async function searched(caller: { id: string; harness: Harness }, query: string): Promise<string> {
	const prompt = `search ${query}`;
	const seen = () => {
		if (caller.harness === "claude")
			return s.requests("claude").findLast((r) => r.prompt === prompt && r.toolOutput)?.toolOutput as string | undefined;
		return s.requests("codex").findLast((r) => (r.texts as string[]).at(-1)?.trim() === prompt && r.toolOutput)?.toolOutput as
			| string
			| undefined;
	};
	const before = seen();
	const since = type(s, caller.id, prompt);
	const output = await until(
		() => {
			const now = seen();
			return now !== before && now;
		},
		budgets.ready,
		`${caller.harness}'s session_search for ${query}`,
	);
	await settled(s, caller.id, `${caller.harness} caller idle`, since);
	s.save(`search-${caller.harness}-${query.replace(/[^\w-]+/g, "_")}.txt`, output);
	return output;
}

function swbSearch(from: string, query: string): Promise<{ code: number; out: string; err: string }> {
	const proc = Bun.spawn([`${s.bin}/swb`, "__call", "session_search", "--from", from], {
		env: s.env,
		cwd: s.project,
		stdin: new Blob([JSON.stringify({ query })]),
		stdout: "pipe",
		stderr: "pipe",
	});
	return Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()]).then(([code, out, err]) => ({ code, out, err }));
}

const recallDb = () => join(s.env.XDG_STATE_HOME as string, "agent-switchboard", "recall.db");

test("search indexes a Codex delegation's tail as a message when it steers a running turn", async () => {
	s = scenario("search", "codex-delegation", { harnesses: ["codex"] });
	const [sender, target] = await Promise.all([launched(s, "codex", "reply sender ready"), launched(s, "codex", "reply target ready")]);
	const since = type(s, target.id, "hold delegation-search");
	await until(() => s.signal("delegation-search.entered") !== "", budgets.ready, "Codex running the typed prompt");
	// The fake answers with the last line, so only the message can put the beacon in the index.
	const body = `${"Check the uncited references. ".repeat(22)}\nSWB-delegation-tail-beacon\nPlease acknowledge.`;
	expect((await send(s, sender.id, target.id, body)).output.delivered).toBe(true);
	release(s, "delegation-search");
	await settled(s, target.id, "Codex turn with a delegation", since);
	const screen = pane(s, target.id);
	expect(screen).toContain("› hold delegation-search");
	expect(screen).toContain("• Prompt");

	const result = await swbSearch(sender.id, '"SWB-delegation-tail-beacon"');
	expect(result).toMatchObject({ code: 0, err: "" });
	const { output } = JSON.parse(result.out);
	expect(output.sessions).toEqual([
		expect.objectContaining({
			link: expect.stringContaining(`/s/${target.id})`),
			matches: [expect.objectContaining({ in: "user", text: expect.stringContaining("SWB-delegation-tail-beacon") })],
		}),
	]);
});

test("a Claude Code subagent's transcript is its parent's evidence, and session_recall's readers are never indexed", async () => {
	s = scenario("search", "claude-subagents", { harnesses: ["claude"] });
	const target = await launched(s, "claude", "reply SWB-subagent-target");
	const parent = { ...(await launched(s, "claude", "reply parent ready")), harness: "claude" as const };
	const searcher = { ...(await launched(s, "claude", "reply searcher ready")), harness: "claude" as const };
	const subagent = { description: "Find the beacon", subagent_type: "general-purpose", prompt: "reply SWB-subagent-beacon" };
	let since = type(s, parent.id, `call Agent ${JSON.stringify(subagent)}`);
	await subagentDone(s, parent.id, subagent.description);
	await settled(s, parent.id, "the subagent's handback turn over", since);
	since = type(s, parent.id, `ask-id ${target.id} :: Which marker?`);
	await answered(s, parent.id, "recalled: reader found: SWB-subagent-target", "the reader's answer", since);

	const found = await searched(searcher, "SWB-subagent-beacon");
	const [hit] = hits(found);
	expect(hit?.id).toBe(parent.id);
	expect(hit?.matches.some((m) => m.subagent === "Find the beacon")).toBe(true);
	// The reader's prompt names its question; only the reader's own transcript holds it.
	const reader = await searched(searcher, '"Question about session"');
	expect(hits(reader)).toEqual([]);
});

test("searches started at once on an empty index all answer, and index each transcript once", async () => {
	s = scenario("search", "concurrent");
	const ids: string[] = [];
	for (const n of [1, 2, 3]) ids.push((await launched(s, AGENT, `reply SWB-concurrent-${n} meadow`)).id);
	// The clock indexes new turns in the background, before anyone searches.
	await until(
		() => {
			if (!existsSync(recallDb())) return false;
			const db = new Database(recallDb(), { readonly: true });
			try {
				db.exec("PRAGMA busy_timeout = 5000");
				const indexed = db
					.query("SELECT DISTINCT s.session_id FROM chunks c JOIN sources s ON s.id = c.source WHERE c.text LIKE '%meadow%'")
					.all();
				return indexed.length === ids.length;
			} finally {
				db.close();
			}
		},
		budgets.settle,
		"the clock's background indexing",
	);
	rmSync(recallDb(), { force: true });
	rmSync(`${recallDb()}-wal`, { force: true });
	rmSync(`${recallDb()}-shm`, { force: true });
	const runs = await Promise.all(Array.from({ length: 6 }, () => swbSearch("nobody", "meadow")));
	for (const run of runs) expect(run).toMatchObject({ code: 0, err: "" });
	const listed = runs.map((run) =>
		(JSON.parse(run.out) as { output: { sessions: { link: string }[] } }).output.sessions.map((x) => sessionId(x.link)).sort(),
	);
	for (const list of listed) expect(list).toEqual([...ids].sort());
	const db = new Database(recallDb(), { readonly: true });
	try {
		db.exec("PRAGMA busy_timeout = 5000");
		const sources = db.query("SELECT session_id, count(*) AS n FROM sources GROUP BY session_id ORDER BY session_id").all();
		expect(sources).toEqual([...ids].sort().map((session_id) => ({ session_id, n: 1 })));
		const twice = db.query("SELECT source, ref, kind, text, count(*) AS n FROM chunks GROUP BY source, ref, kind, text HAVING n > 1").all();
		expect(twice).toEqual([]);
		console.log(
			`6 concurrent searches: ${runs.map((r) => r.code).join(",")}; chunks: ${JSON.stringify(db.query("SELECT count(*) AS n FROM chunks").get())}`,
		);
	} finally {
		db.close();
	}
});
