import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CodexClient } from "../../packages/cli/src/codex/client.ts";
import { host, launched, pane, recalled, replied, settled, subagentDone, type } from "./harness/agents.ts";
import { cursorTo, entry } from "./harness/deck.ts";
import { budgets, codexFeature, type Scenario, scenario, until } from "./harness/index.ts";

// session_recall's reader starts from a fixed-size overview header, then maps structure on demand, searches within the
// session, and reads entries by ref: through compactions, abandoned branches, subagents, and oversized transcripts.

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

function recall(op: "begin" | "map" | "search" | "grep" | "skim" | "read", id: string, args: Record<string, unknown>): string {
	const run = Bun.spawnSync([`${s.bin}/swb`, "recall", op, id], { env: s.env, cwd: s.project, stdin: Buffer.from(JSON.stringify(args)) });
	if (run.exitCode !== 0) throw new Error(`swb recall ${op}: ${run.stderr.toString()}`);
	return (JSON.parse(run.stdout.toString()) as { text: string }).text;
}

/** What session_recall returned to an agent caller's model, from its fake model server's log. */
async function ask(caller: string, target: string, question: string): Promise<string> {
	const prompt = `ask-id ${target} :: ${question}`;
	const harness = entry(s, caller).harness as "claude" | "codex";
	const since = type(s, caller, prompt);
	const answer = await until(
		() => {
			const output = s
				.requests(harness)
				.find((r) => (harness === "claude" ? r.prompt : (r.texts as string[]).at(-1)?.trim()) === prompt && r.toolOutput)?.toolOutput as
				| string
				| undefined;
			// Codex gives its model an MCP result's structured content, after its timing; the answer is its response.
			const wrapped = output && /\{"response":("(?:[^"\\]|\\.)*")/.exec(output)?.[1];
			return wrapped ? (JSON.parse(wrapped) as string) : output;
		},
		budgets.ready,
		"the reader's answer",
	);
	await settled(s, caller, "caller idle", since);
	return answer;
}

test("recall_begin gives a compact overview, recall_map marks compactions, and the reader reads across them", async () => {
	s = scenario("recall-reader", "compaction", { harnesses: ["codex"] });
	const codex = await launched(s, "codex", "reply SWB-before-compact alpha");
	const compacting = type(s, codex.id, "/compact");
	await until(() => recalled(s, codex.id).includes("compaction summary"), budgets.ready, "Codex's compaction in its rollout");
	await settled(s, codex.id, "Codex idle after compacting", compacting);
	type(s, codex.id, "reply SWB-after-compact beta");
	await until(() => recalled(s, codex.id).includes("SWB-after-compact beta\n"), budgets.ready, "the turn after the compaction");

	const overview = recall("begin", codex.id, { question: "What came before the compaction?" });
	const map = recall("map", codex.id, { section: "turns" });
	s.save("begin.txt", overview);
	s.save("map.txt", map);
	console.log(overview);
	console.log(map);
	expect(overview).toStartWith(`Question about session ${codex.id}:\n\nWhat came before the compaction?\n\n---\n`);
	expect(overview).toContain("Structure: 2 active turns, 1 compaction, 0 abandoned branches, 0 subagents.");
	expect(overview).toContain("Active anchors: first ");
	expect(overview).toContain("last compaction ");
	expect(overview).not.toContain("SWB-after-compact");

	const turns = map.split("\n").filter((line) => /^- \[\d+\] \S+ · .* entries · "/.test(line));
	expect(turns.map((line) => /"(.*)"$/.exec(line)?.[1])).toEqual(["reply SWB-before-compact alpha", "reply SWB-after-compact beta"]);
	const order = map.split("\n").filter((line) => /^- \[\d+\] (compaction|\S+ · .* entries)/.test(line));
	expect(order[1]).toMatch(/^- \[1\] compaction \S+ · .* · \d[\d,]* chars:/);

	// The ref recall_map gives the first turn reads it, and on through the compaction.
	const first = /^- \[\d+\] (\S+) · /.exec(turns[0] as string)?.[1] as string;
	const last = /- last entry: (\S+)/.exec(map)?.[1];
	expect(recalled(s, codex.id, { ref: first })).not.toContain("SWB-after-compact");
	const read = recalled(s, codex.id, { ref: first, to: last });
	expect(read).toStartWith(`[${first} · user`);
	const pieces = ["SWB-before-compact alpha", "compaction summary", "SWB-after-compact beta"].map((piece) => read.indexOf(piece));
	expect(pieces.every((at) => at >= 0)).toBe(true);
	expect([...pieces].sort((a, b) => a - b)).toEqual(pieces);

	const caller = await launched(s, "codex", "reply caller ready");
	expect(await ask(caller.id, codex.id, "Which markers, before and after the compaction?")).toBe(
		"reader found: SWB-before-compact SWB-after-compact",
	);
	expect(await ask(caller.id, codex.id, "reader-map Which markers via recall_map?")).toBe(
		"reader found: SWB-before-compact SWB-after-compact",
	);
});

test("a Codex session rewound again and again, across a wake and an archive, reads as Codex itself sees it", async () => {
	s = scenario("recall-reader", "revert", { harnesses: ["codex"] });
	const codex = await launched(s, "codex", "reply SWB-rewind-alpha");
	const socket = () => join(s.env.XDG_STATE_HOME as string, "agent-switchboard/codex", `${host(s, codex.id)}.sock`);
	const transcript = () => s.query<{ transcript: string }>("select transcript from sessions where session_id = ?", codex.id)[0]?.transcript;
	/** The prompts of the turns Codex itself holds now, oldest first: the oracle, independent of swb's reading. */
	const held = async (): Promise<string[]> => {
		const client = await CodexClient.connect(socket(), "swb-evidence");
		try {
			const { data } = (await client.request("thread/turns/list", { threadId: codex.id, sortDirection: "asc", limit: 100 })) as {
				data: { items: { type: string; content?: { type: string; text?: string }[] }[] }[];
			};
			return data.flatMap((turn) => turn.items.filter((i) => i.type === "userMessage").map((i) => i.content?.[0]?.text ?? ""));
		} finally {
			client.close();
		}
	};
	/** The prompts on the branch swb reads as active, from recall_map. */
	const active = () =>
		recall("map", codex.id, { section: "turns" })
			.split("\n")
			.flatMap((line) => /^- \[\d+\] \d+ · .* entries · "(.*)"$/.exec(line)?.[1] ?? []);
	const turn = async (marker: string) => {
		const since = type(s, codex.id, `reply ${marker}`);
		await until(() => active().includes(`reply ${marker}`), budgets.ready, `the turn ${marker}`);
		await settled(s, codex.id, `idle after ${marker}`, since);
	};
	/** Reverts to before the nth of the turns Codex holds, as the TUI's Esc-Esc does, and waits for swb to follow. */
	const revert = async (nth: number) => {
		const before = transcript();
		const client = await CodexClient.connect(socket(), "swb-evidence");
		const { data } = (await client.request("thread/turns/list", { threadId: codex.id, sortDirection: "asc", limit: 100 })) as {
			data: { id: string }[];
		};
		await client.request("thread/revert", { threadId: codex.id, beforeTurnId: data[nth]?.id });
		client.close();
		await until(() => transcript() !== before, budgets.settle, "the session's transcript moved to the revert's rollout");
	};
	const agrees = async (expected: string[]) => {
		const codexSees = await held();
		expect(codexSees).toEqual(expected.map((m) => `reply ${m}`));
		expect(active()).toEqual(codexSees);
	};

	await turn("SWB-rewind-bravo");
	await turn("SWB-rewind-charlie");
	await agrees(["SWB-rewind-alpha", "SWB-rewind-bravo", "SWB-rewind-charlie"]);
	await revert(2);
	await agrees(["SWB-rewind-alpha", "SWB-rewind-bravo"]);
	await turn("SWB-rewind-delta");
	await agrees(["SWB-rewind-alpha", "SWB-rewind-bravo", "SWB-rewind-delta"]);
	// Into the first rollout, past the one the last revert started.
	await revert(1);
	await turn("SWB-rewind-echo");
	await agrees(["SWB-rewind-alpha", "SWB-rewind-echo"]);

	// Dormant, then awake again: the woken Codex goes on in the rollout the reverts left it in.
	s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(host(s, codex.id)));
	await until(() => !entry(s, codex.id).live, budgets.settle, "dormant");
	expect(active()).toEqual(["reply SWB-rewind-alpha", "reply SWB-rewind-echo"]);
	s.swb("drive", "start");
	await cursorTo(s, codex.id);
	s.keys("w");
	await until(() => entry(s, codex.id).live, budgets.ready, "awake");
	await turn("SWB-rewind-foxtrot");
	await agrees(["SWB-rewind-alpha", "SWB-rewind-echo", "SWB-rewind-foxtrot"]);
	// Back before the first prompt.
	await revert(0);
	await turn("SWB-rewind-golf");
	await agrees(["SWB-rewind-golf"]);

	// Every undone prompt and its reply are an abandoned branch, once each; the kept one is a turn.
	const where = (marker: string) =>
		recall("search", codex.id, { query: marker })
			.split("\n")
			.filter((line) => line.startsWith("- "))
			.map((line) => / · (abandoned branch|turn \d+) · .* · (user|agent) · /.exec(line)?.slice(1).join(" "));
	for (const marker of [
		"SWB-rewind-alpha",
		"SWB-rewind-bravo",
		"SWB-rewind-charlie",
		"SWB-rewind-delta",
		"SWB-rewind-echo",
		"SWB-rewind-foxtrot",
	])
		expect(where(marker).sort()).toEqual(["abandoned branch agent", "abandoned branch user"]);
	expect(
		where("SWB-rewind-golf")
			.map((w) => w?.replace(/\d+/, "N"))
			.sort(),
	).toEqual(["turn N agent", "turn N user"]);

	// Codex's own /archive moves the thread's four rollouts to archived_sessions; swb archives it, and reads all of them.
	const size = (overview: string) => /; (\d+) entries/.exec(overview)?.[1];
	const live = size(recall("begin", codex.id, { question: "?" }));
	const client = await CodexClient.connect(socket(), "swb-evidence");
	await client.request("thread/archive", { threadId: codex.id });
	client.close();
	await until(() => entry(s, codex.id).archivedAt !== null, budgets.settle, "archived in swb");
	expect(readdirSync(join(s.home, ".codex/archived_sessions")).filter((f) => f.includes(codex.id))).toHaveLength(4);
	const overview = recall("begin", codex.id, { question: "What was undone?" });
	const branchesMap = recall("map", codex.id, { section: "branches" });
	s.save("begin.txt", overview);
	s.save("map.txt", branchesMap);
	console.log(overview);
	console.log(branchesMap);
	expect(active()).toEqual(["reply SWB-rewind-golf"]);
	expect(Number(live)).toBeGreaterThan(14);
	expect(size(overview)).toBe(live as string);
	expect(overview).toContain("1 abandoned branch");
	// Each revert cut off a branch, and the last, undoing every turn, cut off the rest along with them.
	const branches = branchesMap.split("\n").filter((line) => line.startsWith("- "));
	expect(branches).toHaveLength(1);
	expect(branches[0]).toEndWith('"reply SWB-rewind-alpha"');
});

test("a Claude Code subagent appears in recall_map, and its refs search and read its own conversation", async () => {
	s = scenario("recall-reader", "subagent", { harnesses: ["claude", "codex"] });
	const other = await launched(s, "claude", "reply SWB-sub-beacon elsewhere");
	const parent = await launched(s, "claude", "reply parent ready");
	const subagent = { description: "Find the beacon", subagent_type: "general-purpose", prompt: "reply SWB-sub-beacon" };
	type(s, parent.id, `call Agent ${JSON.stringify(subagent)}`);
	await subagentDone(s, parent.id, subagent.description);

	const overview = recall("begin", parent.id, { question: "What did the subagent find?" });
	const subMap = recall("map", parent.id, { section: "subagents" });
	s.save("begin.txt", overview);
	s.save("map.txt", subMap);
	console.log(overview);
	console.log(subMap);
	expect(overview).toContain("1 subagent.");
	expect(overview).not.toContain("Find the beacon");
	const sub = /^- \[0\] (sub:[^/]+\/) · "Find the beacon" · \d+ entries · .* · "reply SWB-sub-beacon"$/m.exec(subMap)?.[1];
	expect(sub).toBeDefined();

	// recall_map can also inspect a single subagent's own turns.
	const subTurns = recall("map", parent.id, { subagent: sub as string });
	expect(subTurns).toContain(`- [0] ${sub}`);
	expect(subTurns).toContain('"reply SWB-sub-beacon"');

	// Search stays in the one session, and finds the subagent's entries under its refs.
	const hits = recall("search", parent.id, { query: "SWB-sub-beacon" });
	s.save("hits.txt", hits);
	console.log(hits);
	expect(hits).not.toContain("elsewhere");
	const ref = new RegExp(`^- (${sub}\\S+) · subagent "Find the beacon", turn ${sub}`, "m").exec(hits)?.[1] as string;
	expect(ref).toBeDefined();
	const read = recalled(s, parent.id, { ref, before: 10 });
	const grep = recall("grep", parent.id, { ref: sub, pattern: "^reply SWB-sub-beacon" });
	const hit = /^(\S+):(\d+): reply SWB-sub-beacon/.exec(grep);
	expect(hit?.[1]).toStartWith(sub as string);
	expect(recall("read", parent.id, { ref: hit?.[1], offset: Number(hit?.[2]) })).toStartWith("reply SWB-sub-beacon");
	expect(read).toContain(`[${sub}`);
	expect(read).toContain("reply SWB-sub-beacon");
	expect(read).not.toContain("parent ready");
	expect(recall("search", other.id, { query: "SWB-sub-beacon" })).not.toContain("sub:");

	const caller = await launched(s, "codex", "reply caller ready");
	expect(await ask(caller.id, parent.id, "What did the subagent find?")).toContain("SWB-sub-beacon");
});

/**
 * Codex's own subagents, in either multi-agent version. A model picks its version, so v1 needs the bundled catalog with
 * the fake's model marked v1, its agent tools offered directly rather than through tool search.
 */
function multiAgent(version: "v1" | "v2"): void {
	const config = join(s.home, ".codex/config.toml");
	let top = "";
	if (version === "v1") {
		const bundled = Bun.spawnSync([`${s.bin}/codex`, "debug", "models", "--bundled"], { env: s.env });
		const catalog = JSON.parse(bundled.stdout.toString()) as { models: { slug: string }[] };
		for (const model of catalog.models)
			if (model.slug === "gpt-5.5") Object.assign(model, { multi_agent_version: "v1", supports_search_tool: false });
		writeFileSync(join(s.home, ".codex/catalog.json"), JSON.stringify(catalog));
		top = `model_catalog_json = ${JSON.stringify(join(s.home, ".codex/catalog.json"))}\n`;
	}
	writeFileSync(config, `${top}${readFileSync(config, "utf8")}`);
	codexFeature(s, version === "v1" ? "multi_agent" : "multi_agent_v2");
}

for (const version of ["v1", "v2"] as const)
	test(`a Codex multi-agent ${version} subagent is its parent's evidence, apart from the parent's own turns, and never a Session`, async () => {
		s = scenario("recall-reader", `codex-subagent-${version}`, { harnesses: ["codex"] });
		multiAgent(version);
		const parent = await launched(s, "codex", "reply parent ready");
		// v2's message is OpenAI's encrypted token, as a real model writes it.
		const token = `gAAAAA${Buffer.from("reply SWB-codex-child").toString("base64url")}`;
		const spawn = version === "v1" ? { message: "reply SWB-codex-child" } : { message: token, task_name: "find_beacon" };
		type(s, parent.id, `call spawn_agent ${JSON.stringify(spawn)}`);
		const map = await until(
			() => {
				const now = recall("map", parent.id, { section: "subagents" });
				// The child's rollout can be listed before its prompt is written into it.
				const whole = version === "v1" ? / · "reply SWB-codex-child"$/m : /^- \[0\] sub:[^/]+\/ · "find_beacon" · \d+ entries · /m;
				return whole.test(now) && now;
			},
			budgets.ready,
			"the subagent in its parent's map",
		);
		s.save("map.txt", map);
		console.log(map);
		const line = /^- \[0\] (sub:[^/]+\/) · "([^"]+)" · \d+ entries · .*$/m.exec(map);
		const sub = line?.[1] as string;
		if (version === "v2") expect(line?.[2]).toBe("find_beacon");
		if (version === "v1") expect(line?.[0]).toEndWith(' · "reply SWB-codex-child"');

		// The child's reply is under its own refs; a v2 child's copy of its parent's conversation isn't searched twice.
		const hits = await until(
			() => {
				const now = recall("search", parent.id, { query: "SWB-codex-child" });
				return now.includes(` · subagent "${line?.[2]}", `) && now.includes(" · agent · ") && now;
			},
			budgets.ready,
			"the subagent's reply in the index",
		);
		s.save("hits.txt", hits);
		console.log(hits);
		const inSub = hits.split("\n").filter((l) => l.startsWith(`- ${sub}`));
		expect(inSub.map((l) => / · (user|agent|call|result) · /.exec(l)?.[1])).toEqual(
			version === "v1" ? ["agent", "user"].sort() : ["agent"],
		);
		const ref = /^- (\S+) · subagent .* · agent · /m.exec(inSub.join("\n"))?.[1] as string;
		const read = recalled(s, parent.id, { ref, before: 20 });
		expect(read).toContain("SWB-codex-child");
		expect(read).not.toContain("parent ready");

		const search = s.call("session_search", "nobody", { query: '"SWB-codex-child"' });
		const [found] = (JSON.parse(search) as { output: { sessions: { matches: { subagent?: string }[] }[] } }).output.sessions;
		expect(found?.matches.some((m) => m.subagent === line?.[2])).toBe(true);
		expect(s.ls().map((e) => e.id)).toEqual([parent.id]);
		// Its parent's spawn call reads without the token, which says nothing to anyone but OpenAI.
		if (version === "v2") {
			const call = recall("search", parent.id, { query: "find_beacon" });
			s.save("spawn-call.txt", call);
			const line = call.split("\n").find((l) => l.includes(" · tool call · "));
			expect(line).toContain('"message":"[encrypted]"');
			expect(line).not.toContain("gAAAAA");
		}
	});

test("Claude /rewind preserves turns on either side of a summary across successive compactions", async () => {
	s = scenario("recall-reader", "rewind", { harnesses: ["claude"] });
	const { id } = await launched(s, "claude", "reply SWB-first");
	const send = (marker: string) => replied(s, id, marker, marker, type(s, id, `reply ${marker}`));
	await send("SWB-second");
	await send("SWB-third");
	const keys = (...keys: string[]) => s.tmux(s.servers.sessions, "send-keys", "-t", s.pane(host(s, id)), ...keys);
	const waitFor = (text: string) => until(() => pane(s, id).includes(text), budgets.ready, text);
	const rewind = async (direction: "up to" | "from") => {
		type(s, id, "/rewind");
		await waitFor("(current)");
		keys("Up", "Up", "Enter");
		await waitFor(`Summarize ${direction} here`);
		keys(direction === "up to" ? "3" : "2");
		await waitFor(direction === "up to" ? "Conversation summarized" : "messages from this point");
	};
	// Claude can report idle before it flushes the prompt to its transcript.
	const turnsThrough = (marker: string) =>
		until(
			() => {
				const visible = [...recall("map", id, {}).matchAll(/compaction |"reply SWB-(\w+)"/g)].map((m) => m[1] ?? "summary");
				return visible.includes(marker) && visible;
			},
			budgets.ready,
			`SWB-${marker} in the recall map`,
		);
	await rewind("up to");
	await send("SWB-fourth");
	expect(await turnsThrough("fourth")).toEqual(["first", "summary", "second", "third", "fourth"]);
	await rewind("from");
	keys("C-u");
	type(s, id, "reply SWB-fifth");
	expect(await turnsThrough("fifth")).toEqual(["first", "summary", "second", "summary", "fifth"]);
	expect(recall("search", id, { query: "fourth" })).toContain("SWB-**fourth**");
});

function claudeTranscript(name: string, harnesses: "codex"[] = []) {
	s = scenario("recall-reader", name, { harnesses });
	const id = "11111111-2222-3333-4444-555555555555";
	const dir = join(s.home, ".claude/projects", s.project.replaceAll(/[^A-Za-z0-9]/g, "-"));
	mkdirSync(dir, { recursive: true });
	const base = { sessionId: id, cwd: s.project, timestamp: "2026-06-01T10:00:00.000Z" };
	const prompt = (uuid: string, parentUuid: string | null, content: string) => ({
		...base,
		uuid,
		parentUuid,
		type: "user",
		message: { role: "user", content },
	});
	const adopt = (rows: unknown[]) => {
		writeFileSync(join(dir, `${id}.jsonl`), rows.map((row) => JSON.stringify(row)).join("\n"));
		expect(Bun.spawnSync([`${s.bin}/swb`, "adopt", "--all"], { env: s.env, cwd: s.project }).exitCode).toBe(0);
	};
	return { id, dir, base, prompt, adopt };
}

test("a reader greps and reads past the index and preview of one 20,000-character tool result (#111)", async () => {
	const { id, base, prompt, adopt } = claudeTranscript("long-result", ["codex"]);
	const result = `${"SWB-start\n".padEnd(18988, "x")}\n${"y".repeat(1000)}SWB-the-end`;
	adopt([
		prompt("a", null, "Run it"),
		{
			...base,
			uuid: "b",
			parentUuid: "a",
			type: "assistant",
			message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", id: "t", input: { command: "ls" } }] },
		},
		{ ...prompt("c", "b", ""), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: result }] } },
		prompt("d", "c", "Next turn"),
	]);
	expect(recall("search", id, { query: "SWB-the-end" })).toBe("Nothing matches.");
	const skim = recall("skim", id, { ref: "b", after: 1 });
	expect(skim).toContain('→ Bash {"command":"ls"}');
	expect(skim).not.toContain("recall_read ref=b");
	const full = recall("read", id, { ref: "c" });
	expect(skim).toContain(`Shortened preview. Full entry: ${full.length.toLocaleString("en-US")} chars. Use recall_read ref=c`);
	expect(skim).not.toContain("SWB-the-end");
	expect(skim).not.toContain("Next turn");
	expect(full).toEndWith(`← ${result}`);
	const hit = recall("grep", id, { pattern: "SWB-the-end" });
	expect(hit).toStartWith("c:4: y");
	expect(hit).not.toContain("SWB-the-end");
	const caller = await launched(s, "codex", "reply caller ready");
	expect(await ask(caller.id, id, "reader-grep SWB-the-end")).toBe("reader found: SWB-the-end");
});

test("grep and read share offsets through line limits and oversized UTF-8 lines", () => {
	const { id, prompt, adopt } = claudeTranscript("reader-lines");
	const huge = `x${"🌒".repeat(30000)}last-segment`;
	adopt([
		prompt("a", null, Array.from({ length: 3000 }, (_, i) => `row ${i + 1}`).join("\n")),
		prompt("b", "a", huge),
		prompt("c", "b", "before\nA[b]\nA[b]\nafter"),
	]);
	expect(recall("read", id, { ref: "a" })).toEndWith("[Showing lines 1-2000 of 3001. Use offset=2001 to continue.]");
	expect(recall("read", id, { ref: "a", offset: 2001 })).toEndWith("row 3000");
	expect(recall("read", id, { ref: "a", offset: 3, limit: 2 })).toBe(
		"row 2\nrow 3\n\n[2997 more lines in entry. Use offset=5 to continue.]",
	);
	expect(() => recall("read", id, { ref: "a", offset: 3002 })).toThrow("beyond end");
	const hit = recall("grep", id, { pattern: "last-segment" });
	expect(hit).toStartWith("b:5: ");
	expect(hit).toContain("Use recall_read to see full lines");
	expect(recall("read", id, { ref: "b", offset: 5 })).toEndWith("last-segment");
	let joined = "";
	for (let offset = 2; offset <= 5; offset++) {
		const page = recall("read", id, { ref: "b", offset });
		expect(page.isWellFormed()).toBe(true);
		joined += page.split("\n")[0];
		if (offset < 5) expect(page).toContain(`(50.0KB limit). Use offset=${offset + 1} to continue.`);
	}
	expect(joined).toBe(huge);
	expect(recall("grep", id, { ref: "c", pattern: "a[b]", ignore_case: true })).toBe("No matches found");
	expect(recall("grep", id, { ref: "c", pattern: "a[b]", literal: true, ignore_case: true, context: 1 })).toBe(
		"c-2- before\nc:3: A[b]\nc:4: A[b]\nc-5- after",
	);
	expect(recall("grep", id, { pattern: "^row \\d+$", limit: 1 })).toStartWith("a:2: row 1\n\n[1 matches limit reached");
});

test("skim continues to the requested end and follows only the selected path through a fork", () => {
	const { id, prompt, adopt } = claudeTranscript("reader-spans");
	adopt([
		prompt("a", null, "Shared"),
		prompt("b", "a", "Abandoned"),
		prompt("c", "a", "x".repeat(60000)),
		prompt("d", "c", "Requested end".padStart(20000, "y")),
		prompt("e", "d", "Beyond"),
	]);
	expect(recall("map", id, { section: "spans" })).toContain("c..e · active");
	expect(recall("skim", id, { ref: "a" })).toEndWith("Shared");
	expect(recall("skim", id, { ref: "a", to: "b" })).toEndWith("Abandoned");
	const page = recall("skim", id, { ref: "c", after: 1 });
	expect(page).toContain("Full entry: 60,030 chars.");
	expect(page).toContain("Use recall_read ref=c for full content.");
	expect(page).toEndWith("[Use recall_skim ref=d to=d to continue.]");
	expect(recall("skim", id, { ref: "d", to: "d" })).toEndWith("Requested end");
	expect(() => recall("skim", id, { ref: "c", to: "d", before: 0 })).toThrow("either to or before/after");
});

test("recorded thinking is previewed and greppable without entering ranked search", () => {
	const { id, base, prompt, adopt } = claudeTranscript("thinking");
	adopt([
		prompt("a", null, "Question"),
		{
			...base,
			uuid: "b",
			parentUuid: "a",
			type: "assistant",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: `${"detail ".repeat(100)}hiddenbeacon` },
					{ type: "text", text: "Visible reply" },
				],
			},
		},
	]);
	const skim = recall("skim", id, { ref: "b" });
	expect(skim).toContain("Visible reply");
	expect(skim).toContain("Use recall_read ref=b");
	expect(skim).not.toContain("hiddenbeacon");
	expect(recall("search", id, { query: "hiddenbeacon" })).toBe("Nothing matches.");
	expect(recall("grep", id, { pattern: "hiddenbeacon" })).toStartWith("b:2: [thinking]");
});

test("Claude recall splices a legacy segment, then prefers the explicit list over the next segment", () => {
	const { id, base, prompt, adopt } = claudeTranscript("preserved-suffix");
	const boundary = { ...base, type: "system", subtype: "compact_boundary", parentUuid: null };
	adopt([
		prompt("a", null, "Before"),
		prompt("b", "a", "Kept beacon"),
		prompt("c", "b", "Also kept"),
		{
			...boundary,
			uuid: "cut",
			logicalParentUuid: "a",
			compactMetadata: { preservedSegment: { headUuid: "b", tailUuid: "c", anchorUuid: "summary" } },
		},
		{ ...prompt("summary", "cut", "Before summarized"), isCompactSummary: true },
		prompt("omit", "summary", "Not in the explicit list"),
		prompt("d", "omit", "Between"),
		{
			...boundary,
			uuid: "again",
			logicalParentUuid: "b",
			compactMetadata: {
				preservedSegment: { headUuid: "c", tailUuid: "d", anchorUuid: "second" },
				preservedMessages: { anchorUuid: "second", uuids: ["c", "d"] },
			},
		},
		{ ...prompt("second", "again", "Beacon summarized"), isCompactSummary: true },
		prompt("e", "second", "After"),
	]);
	const map = recall("map", id, {});
	expect([...map.matchAll(/^- \[\d+\] (.*?) ·/gm)].map((m) => m[1])).toEqual([
		"a",
		"compaction summary",
		"b",
		"compaction second",
		"c",
		"d",
		"e",
	]);
	expect(recall("search", id, { query: "beacon" })).toContain("b · turn b");
});

test("a compacted Claude sidechain retains history without following a logical parent back into its own descendants", () => {
	const { id, dir, base, prompt, adopt } = claudeTranscript("compacted-sidechain");
	const subDir = join(dir, id, "subagents");
	mkdirSync(subDir, { recursive: true });
	const boundary = { ...base, type: "system", subtype: "compact_boundary", parentUuid: null, logicalParentUuid: "kept" };
	adopt([prompt("main", null, "Find the beacon")]);
	writeFileSync(
		join(subDir, "agent-kept.jsonl"),
		[
			{ ...boundary, uuid: "boundary" },
			prompt("kept", "boundary", "Retained beacon"),
			{ ...boundary, uuid: "next" },
			prompt("leaf", "next", "After compaction"),
		]
			.map((e) => JSON.stringify({ ...e, isSidechain: true }))
			.join("\n"),
	);
	writeFileSync(
		join(subDir, "agent-loop.jsonl"),
		[prompt("root", "last", "Superseded"), prompt("root", "root", "Looping parent"), prompt("last", "root", "Still reachable")]
			.map((e) => JSON.stringify({ ...e, isSidechain: true }))
			.join("\n"),
	);
	const hits = recall("search", id, { query: "beacon" });
	expect(hits).toContain('sub:kept/kept · subagent "kept", turn sub:kept/kept');
	const prompts = (subagent: string) => [...recall("map", id, { subagent }).matchAll(/entries · "(.*)"$/gm)].map((match) => match[1]);
	expect(prompts("sub:kept/")).toEqual(["Retained beacon", "After compaction"]);
	expect(prompts("sub:loop/")).toEqual(["Looping parent", "Still reachable"]);
	expect(recall("map", id, { section: "subagents" })).toContain('sub:loop/ · "loop" · 2 entries');
});

test("an oversized session with 60 compactions, a 16,000-entry abandoned branch, and 90 subagents stays bounded and navigable", async () => {
	s = scenario("recall-reader", "oversized-stress", { harnesses: ["codex"] });
	const id = "11111111-2222-3333-4444-555555555555";
	const projectSlug = s.project.replaceAll(/[^A-Za-z0-9]/g, "-");
	const claudeDir = join(s.home, ".claude/projects", projectSlug);
	const subDir = join(claudeDir, id, "subagents");
	mkdirSync(subDir, { recursive: true });

	const rows: string[] = [];
	let parentUuid: string | null = null;
	let seq = 0;
	const baseTime = Date.parse("2026-06-01T10:00:00.000Z");
	const nextUuid = () => {
		seq += 1;
		return `${seq.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
	};
	const pushRow = (entry: Record<string, unknown>, parent: string | null): string => {
		const uuid = nextUuid();
		rows.push(
			JSON.stringify({
				sessionId: id,
				cwd: s.project,
				uuid,
				parentUuid: parent,
				timestamp: new Date(baseTime + seq * 1000).toISOString(),
				...entry,
			}),
		);
		return uuid;
	};

	const compactionBody = "Cumulative summary block ".repeat(800); // ~20 KB per compaction -> ~1.2 MB total
	let forkAnchor: string | null = null;
	// 120 active turns with 60 compactions interleaved (every 2 turns)
	for (let t = 0; t < 120; t++) {
		const u = pushRow(
			{
				type: "user",
				message: { role: "user", content: `Turn ${t} prompt SWB-turn-${t} ${"detail ".repeat(15)}` },
			},
			parentUuid,
		);
		const a = pushRow(
			{
				type: "assistant",
				message: { role: "assistant", content: [{ type: "text", text: `Reply ${t} SWB-reply-${t}` }] },
			},
			u,
		);
		parentUuid = a;
		if (t === 5) forkAnchor = a;
		if (t % 2 === 1) {
			parentUuid = pushRow(
				{
					type: "user",
					isCompactSummary: true,
					message: { role: "user", content: `Compaction ${Math.floor(t / 2)}: ${compactionBody}` },
				},
				parentUuid,
			);
		}
	}

	// Build a 16,000-entry deep abandoned branch off forkAnchor (overflows Bun's call stack under recursive traversal).
	let branchParent = forkAnchor;
	for (let i = 0; i < 16_000; i++) {
		branchParent = pushRow(
			i === 0
				? { type: "user", message: { role: "user", content: "Abandoned deep experiment SWB-abandoned-root" } }
				: i === 15_999
					? { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Deep leaf SWB-abandoned-leaf" }] } }
					: { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `step ${i}` }] } },
			branchParent,
		);
	}
	// Add one final active turn after the abandoned entries so the active leaf stays last in the file.
	const tailUser = pushRow({ type: "user", message: { role: "user", content: "Final active wrap-up SWB-active-tail" } }, parentUuid);
	pushRow(
		{ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Completed final release SWB-tail-outcome" }] } },
		tailUser,
	);

	writeFileSync(join(claudeDir, `${id}.jsonl`), `${rows.join("\n")}\n`);

	// 89 valid subagents with long labels and prompts (~400 chars per formatted line -> > 32 KB for 90 items).
	for (let i = 0; i < 89; i++) {
		const subId = `s${String(i).padStart(3, "0")}`;
		const label = `Subagent ${i} ${"x".repeat(200)}`;
		writeFileSync(join(subDir, `agent-${subId}.meta.json`), JSON.stringify({ agentType: "general-purpose", description: label }));
		const subU = `${(900000 + i * 2).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
		const subA = `${(900001 + i * 2).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
		writeFileSync(
			join(subDir, `agent-${subId}.jsonl`),
			`${[
				JSON.stringify({
					sessionId: id,
					cwd: s.project,
					uuid: subU,
					parentUuid: null,
					isSidechain: true,
					timestamp: new Date(baseTime + i * 1000).toISOString(),
					type: "user",
					message: { role: "user", content: `Subagent prompt ${i} SWB-sub-${i} ${"detail ".repeat(30)}` },
				}),
				JSON.stringify({
					sessionId: id,
					cwd: s.project,
					uuid: subA,
					parentUuid: subU,
					isSidechain: true,
					timestamp: new Date(baseTime + i * 1000 + 500).toISOString(),
					type: "assistant",
					message: { role: "assistant", content: [{ type: "text", text: `Subagent answer ${i}` }] },
				}),
			].join("\n")}\n`,
		);
	}

	const adopt = Bun.spawnSync([`${s.bin}/swb`, "adopt", "--all"], { env: s.env, cwd: s.project });
	expect(adopt.exitCode).toBe(0);

	// Add subagent #89 with a corrupt non-final line AFTER adopt to prove recallBegin and page 0 never read it.
	writeFileSync(join(subDir, "agent-s089.meta.json"), JSON.stringify({ agentType: "general-purpose", description: "Corrupt subagent 89" }));
	writeFileSync(join(subDir, "agent-s089.jsonl"), "{broken json\n{}\n");

	const overview = recall("begin", id, { question: "What happened at the end?" });
	s.save("begin.txt", overview);
	expect(overview.length).toBeLessThan(1500);
	expect(overview).toContain("Structure: 121 active turns, 60 compactions, 1 abandoned branch, 90 subagents.");
	expect(overview).toContain("Active anchors: first ");
	expect(overview).not.toContain("Corrupt subagent 89");
	expect(overview).not.toContain("Cumulative summary block");

	// Active turns & compactions paginate cleanly: default 40 items, middle turns browsable, negative offset reads tail.
	const page0 = recall("map", id, { section: "turns" });
	expect(page0).toContain("Active turns and summaries 0..39 of 181:");
	expect(page0).toContain('Next page: recall_map with section "turns", offset 40.');
	const middle = recall("map", id, { section: "turns", offset: 90, limit: 5 });
	expect(middle).toContain("Active turns and summaries 90..94 of 181:");
	expect(middle).toContain("SWB-turn-60");
	const tail = recall("map", id, { section: "turns", offset: -3 });
	expect(tail).toContain("Active turns and summaries 178..180 of 181:");
	expect(tail).toContain("SWB-active-tail");
	expect(tail).toContain("- last entry: ");

	// Deep 16,000-entry abandoned branch resolves iteratively without stack overflow and reads cleanly.
	const branches = recall("map", id, { section: "branches" });
	s.save("branches.txt", branches);
	expect(branches).toContain("Abandoned branches 0..0 of 1:");
	expect(branches).toContain("16000 entries");
	expect(branches).toContain("SWB-abandoned-root");
	const leafRef = /leaf (\S+)/.exec(branches)?.[1] as string;
	expect(leafRef).toBeDefined();
	expect(recalled(s, id, { ref: leafRef, before: 2 })).toContain("SWB-abandoned-leaf");

	// Subagents paginate by both count and 32 KB char budget without touching unread pages (#89).
	const subPageSmall = recall("map", id, { section: "subagents", offset: 0, limit: 5 });
	expect(subPageSmall).toContain("Subagents 0..4 of 90:");
	expect(subPageSmall).not.toContain("unreadable");
	const subPageBudget = recall("map", id, { section: "subagents", offset: 0, limit: 100 });
	expect(subPageBudget.length).toBeLessThan(33_000);
	expect(subPageBudget).toContain('Next page: recall_map with section "subagents" and offset ');
	const subLast = recall("map", id, { section: "subagents", offset: -1, limit: 1 });
	expect(subLast).toContain("Subagents 89..89 of 90:");
	expect(subLast).toContain("unreadable:");

	// Prefix-only subagent argument fails loudly instead of falling back to the root conversation.
	const badSub = Bun.spawnSync([`${s.bin}/swb`, "recall", "map", id], {
		env: s.env,
		cwd: s.project,
		stdin: Buffer.from(JSON.stringify({ subagent: "sub:" })),
	});
	expect(badSub.exitCode).not.toBe(0);
	expect(badSub.stderr.toString()).toContain("subagent must name a subagent id");

	// Search finds needles across middle active turns, the 3,500-entry abandoned branch, and subagents in O(1) per hit.
	expect(recall("search", id, { query: "SWB-turn-60" })).toContain("SWB-turn-60");
	expect(recall("search", id, { query: "SWB-abandoned-leaf" })).toContain("abandoned branch");
	expect(recall("search", id, { query: "SWB-sub-42" })).toContain("sub:s042/");
	const grep = recall("grep", id, { pattern: "SWB-abandoned-leaf|SWB-sub-42" });
	expect(grep).toContain("SWB-abandoned-leaf");
	expect(grep).toContain("sub:s042/");
	expect(grep).toContain("Skipped unreadable subagents: sub:s089/");

	// Real Codex reader drives recall_map -> recall_skim end-to-end against the oversized adopted session.
	const caller = await launched(s, "codex", "reply caller ready");
	expect(await ask(caller.id, id, "reader-map branches What was the abandoned experiment?")).toContain("SWB-abandoned-root");
});
