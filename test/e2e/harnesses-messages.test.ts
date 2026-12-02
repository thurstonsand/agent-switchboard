import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answered, host, launched, pane, ready, replied, send, settled, type } from "./harness/agents.ts";
import { entry } from "./harness/deck.ts";
import { budgets, release, type Scenario, scenario, until } from "./harness/index.ts";

// Claude Code and Codex, as swb hosts them: the real TUIs in the sessions server, scripted by fake model servers.

let s: Scenario;
afterEach(async () => {
	try {
		for (const { session_id, tmux_session } of s.query<{ session_id: string; tmux_session: string }>(
			"select session_id, tmux_session from runtimes",
		))
			s.save(`pane-${session_id}.txt`, s.tmux(s.servers.sessions, "capture-pane", "-p", "-J", "-S", "-200", "-t", s.pane(tmux_session)));
		s.save("ls.json", JSON.stringify(s.ls(), null, 2));
		for (const harness of ["claude", "codex"] as const) s.save(`${harness}-requests.json`, JSON.stringify(s.requests(harness), null, 1));
	} catch {}
	await s.cleanup();
});

const sawMarker = (harness: "claude" | "codex", marker: string) => s.requests(harness).some((r) => JSON.stringify(r).includes(marker));

test("pi, Claude Code, and Codex message each other: idle sessions start a turn, working ones take it mid-turn", async () => {
	s = scenario("harnesses", "matrix", { packages: [], recorder: true, harnesses: ["claude", "codex"] });
	const [pi, claude, codex] = await Promise.all([
		launched(s, "pi", "reply pi-up"),
		launched(s, "claude", "reply claude up"),
		launched(s, "codex", "reply codex up"),
	]);

	// Idle: the message is the next turn, in every direction.
	let since = Date.now();
	expect((await send(s, claude.id, pi.id, "reply SWB-c2p")).output.delivered).toBe(true);
	await replied(s, pi.id, "SWB-c2p", "pi's answer to Claude", since);
	await until(() => pane(s, pi.id).includes("↘ from"), budgets.settle, "pi's Message drawn");
	expect(pane(s, pi.id)).not.toContain("Message from session");
	since = Date.now();
	expect((await send(s, codex.id, claude.id, "SWB-x2c please ack")).output.delivered).toBe(true);
	await answered(s, claude.id, "got SWB-x2c please ack", "Claude's answer to Codex", since);
	// Claude Code bypasses UserMessage hooks for plugin-submitted prompts; no duplicate receipt beside it.
	expect(pane(s, claude.id)).not.toContain("↘ from");
	since = Date.now();
	expect((await send(s, pi.id, codex.id, "SWB-p2x please ack")).output.delivered).toBe(true);
	await answered(s, codex.id, "got SWB-p2x please ack", "Codex's answer to pi", since);
	s.save("idle.txt", [pane(s, pi.id), pane(s, claude.id), pane(s, codex.id)].join("\n=====\n"));

	// Working: each is held in a tool call when the message lands.
	type(s, claude.id, "hold c1");
	await until(() => s.signal("c1.entered") !== "", ready, "Claude holding");
	const toClaude = send(s, pi.id, claude.id, "SWB-mid-claude change course");
	await Bun.sleep(1000);
	release(s, "c1");
	expect((await toClaude).output.delivered).toBe(true);
	// Read in the same turn, right after the held tool's result.
	await until(
		() => s.requests("claude").find((r) => r.prompt === "hold c1" && String(r.lastText).includes("SWB-mid-claude")),
		budgets.settle,
		"Claude's next request in that turn to carry the message",
	);
	await until(() => pane(s, claude.id).includes("  SWB-mid-claude"), budgets.settle, "Claude's visible receipt");

	since = type(s, codex.id, "hold x1");
	await until(() => s.signal("x1.entered") !== "", ready, "Codex holding");
	expect((await send(s, claude.id, codex.id, "SWB-mid-codex change course")).output.delivered).toBe(true);
	release(s, "x1");
	await until(() => sawMarker("codex", "SWB-mid-codex"), budgets.settle, "the steer in Codex's next request");
	await settled(s, codex.id, "Codex idle", since);

	since = type(s, pi.id, "hold p1");
	await until(() => s.signal("p1.entered") !== "", ready, "pi holding");
	expect((await send(s, codex.id, pi.id, "reply SWB-mid-pi")).output.delivered).toBe(true);
	release(s, "p1");
	await replied(s, pi.id, "SWB-mid-pi", "pi answering the steer", since);
	expect(pane(s, pi.id)).not.toContain("Message from session");
	s.save("mid-turn.txt", [pane(s, pi.id), pane(s, claude.id), pane(s, codex.id)].join("\n=====\n"));
	s.tmux(s.servers.sessions, "kill-session", "-t", `=${host(s, pi.id)}:`);
	await until(() => !entry(s, pi.id).live, budgets.settle, "pi dormant");
	since = Date.now();
	expect((await send(s, claude.id, pi.id, "reply SWB-wake-pi")).output.delivered).toBe(true);
	await replied(s, pi.id, "SWB-wake-pi", "pi answering after wake", since);
	expect(pane(s, pi.id)).toContain("↘ from");
	expect(pane(s, pi.id)).not.toContain("Message from session");
});

test("agent launch briefings render as Messages without losing their body or reply address", async () => {
	s = scenario("harnesses", "launch-messages", { packages: [], recorder: true, harnesses: ["claude"] });
	const parent = await launched(s, "pi", "reply parent-ready", undefined, ["--title", "Coordinator"]);
	for (const harness of ["pi", "claude"] as const) {
		const since = Date.now();
		const child = await launched(s, harness, `reply SWB-child-${harness}\n\n---\n\nKeep this separator.`, parent.id);
		await until(() => pane(s, child.id).includes("↘ from Coordinator"), ready, `${harness}'s launch Message`);
		const screen = pane(s, child.id);
		expect(screen).toContain(`  reply SWB-child-${harness}`);
		expect(screen).toContain("  Keep this separator.");
		expect(screen).not.toContain("Message from session");
		expect(screen).not.toContain(parent.id);
		if (harness === "claude") expect(sawMarker("claude", parent.id)).toBe(true);
		else await replied(s, child.id, "SWB-child-pi", "pi answered its briefing", since);
	}
});

test("a message Codex refuses mid-compaction is delivered once the compaction ends, with nothing else written", async () => {
	s = scenario("harnesses", "codex-compact", { packages: [], recorder: true, harnesses: ["codex"] });
	const [pi, codex] = await Promise.all([launched(s, "pi", "reply pi-up"), launched(s, "codex", "hold-compact k1")]);
	type(s, codex.id, "/compact");
	await until(() => s.signal("k1.entered") !== "", ready, "Codex compacting");
	// A compact turn can't be steered, so this turn/start fails; the next poll has no new db write to wake it.
	const sent = send(s, pi.id, codex.id, "SWB-after-compact please ack");
	await Bun.sleep(2000);
	// The turn that delivers it starts once the compaction ends.
	const since = Date.now();
	release(s, "k1");
	expect((await sent).output.delivered).toBe(true);
	await answered(s, codex.id, "got SWB-after-compact please ack", "Codex answering after the compaction", since);
	s.save("compact.txt", pane(s, codex.id));
});

/** The db's write lock held for `ms`, past every connection's busy_timeout, while `during` runs. */
async function locked(ms: number, during: () => Promise<unknown> = async () => {}): Promise<void> {
	const db = s.db();
	db.exec("PRAGMA busy_timeout = 5000");
	db.exec("BEGIN IMMEDIATE");
	const end = Date.now() + ms;
	try {
		await during();
		await Bun.sleep(Math.max(0, end - Date.now()));
	} finally {
		db.exec("COMMIT");
		db.close();
	}
}

/** A message as send() writes it, then the db locked for `ms`. */
async function busyAfter(from: string, to: string, body: string, ms: number): Promise<string> {
	const id = crypto.randomUUID();
	const db = s.db();
	db.prepare(
		"INSERT INTO messages (id, kind, source_id, target_id, body, report_back, request_id, created_at) VALUES (?, 'message', ?, ?, ?, 0, NULL, ?)",
	).run(id, from, to, body, Date.now());
	db.close();
	await locked(ms);
	return id;
}

const times = (text: unknown, marker: string) => String(text).split(marker).length - 1;

test("a db busy past busy_timeout while messages are in flight delivers each once, and every line keeps recording", async () => {
	s = scenario("harnesses", "busy", { packages: [], recorder: true, harnesses: ["claude", "codex"] });
	const [pi, claude, codex] = await Promise.all([
		launched(s, "pi", "reply pi-up"),
		launched(s, "claude", "reply claude up"),
		launched(s, "codex", "reply codex up"),
	]);
	const delivered = (id: string) => s.query<{ at: number | null }>("select delivered_at as at from messages where id = ?", id)[0]?.at;

	// Claude holds one message for its next tool result; the second arrives as the db stays busy.
	const c1 = type(s, claude.id, "hold c1");
	await until(() => s.signal("c1.entered") !== "", ready, "Claude holding");
	await busyAfter(pi.id, claude.id, "SWB-busy-first change course", 0);
	await Bun.sleep(1000);
	await busyAfter(pi.id, claude.id, "SWB-busy-second also this", 6000);
	await Bun.sleep(1500);
	release(s, "c1");
	// The first request that carries them: later ones also quote the model's answer.
	const toClaude = await until(
		() => s.requests("claude").find((r) => String(r.context).includes("SWB-busy-second")),
		budgets.settle,
		"Claude's request carrying both messages",
	);
	expect([times(toClaude.context, "SWB-busy-first"), times(toClaude.context, "SWB-busy-second")]).toEqual([1, 1]);
	await settled(s, claude.id, "Claude's turn recorded as settled", c1);

	// Codex is steered, and the steer is recorded, once.
	const x1 = type(s, codex.id, "hold x1");
	await until(() => s.signal("x1.entered") !== "", ready, "Codex holding");
	const toCodex = await busyAfter(pi.id, codex.id, "SWB-busy-steer change course", 6000);
	await until(() => delivered(toCodex), budgets.settle, "the steer marked delivered");
	release(s, "x1");
	const steered = await until(
		() => s.requests("codex").find((r) => String(r.context).includes("SWB-busy-steer")),
		budgets.settle,
		"Codex's request carrying the steer",
	);
	expect(times(steered.context, "SWB-busy-steer")).toBe(1);
	await settled(s, codex.id, "Codex's turn recorded as settled", x1);

	// pi takes the steer and goes on recording: its turn settles in swb too.
	const p1 = type(s, pi.id, "hold p1");
	await until(() => s.signal("p1.entered") !== "", ready, "pi holding");
	const toPi = await busyAfter(claude.id, pi.id, "reply SWB-busy-pi", 6000);
	release(s, "p1");
	await replied(s, pi.id, "SWB-busy-pi", "pi answering the steer", p1);
	await settled(s, pi.id, "pi's turn recorded as settled", p1);
	expect(delivered(toPi)).toEqual(expect.any(Number));
	expect(pane(s, pi.id)).not.toContain("not recording");
	s.save("busy.txt", [pane(s, pi.id), pane(s, claude.id), pane(s, codex.id)].join("\n=====\n"));
});

test("a turn that starts while the db is busy past busy_timeout is recorded once it lets go, in every line, and each logs its wait", async () => {
	s = scenario("harnesses", "busy-records", { packages: [], recorder: true, harnesses: ["claude", "codex"] });
	const [pi, claude, codex] = await Promise.all([
		launched(s, "pi", "reply pi-up"),
		launched(s, "claude", "reply claude up"),
		launched(s, "codex", "reply codex up"),
	]);
	const all = { pi, claude, codex };
	const prompted = (id: string) => s.query<{ at: number }>("select last_prompt_at as at from sessions where session_id = ?", id)[0]?.at;
	const before = Date.now();
	// Long enough that each line's first try at its turn's record waits out busy_timeout and fails, with time to show it.
	await locked(9000, async () => {
		for (const [harness, e] of Object.entries(all)) type(s, e.id, `reply SWB-rec-${harness}`);
		await until(() => pane(s, pi.id).includes("swb: db busy"), 8500, "pi saying its records wait");
		s.save("busy-records.txt", pane(s, pi.id));
	});
	for (const [harness, e] of Object.entries(all)) {
		await until(() => (prompted(e.id) ?? 0) >= before, budgets.settle, `${harness}'s turn recorded, start`);
		await settled(s, e.id, `${harness}'s turn recorded, settle`, before);
	}
	for (const e of Object.values(all)) expect(pane(s, e.id)).not.toContain("not recording");
	expect(pane(s, pi.id)).not.toContain("swb: db busy");
	// Each line logged the try that waited out busy_timeout: pi, Claude Code's hook, and Codex's host.
	const waits = readFileSync(join(s.env.XDG_STATE_HOME as string, "agent-switchboard/db-waits.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { who: string; op: string; ms: number; busy: boolean });
	const timedOut = waits.filter((w) => w.op === "begin" && w.busy && w.ms >= 5000).map((w) => w.who);
	expect(timedOut).toEqual(expect.arrayContaining(["pi", "__record", "__codex"]));
});

test("an agent that ends its turn on swb_ask_user stays Asking in every harness, until the next turn starts, typed or messaged", async () => {
	s = scenario("harnesses", "asking", { packages: [], recorder: true, harnesses: ["claude", "codex"] });
	const [pi, claude, codex] = await Promise.all([
		launched(s, "pi", "reply pi-up"),
		launched(s, "claude", "reply claude up"),
		launched(s, "codex", "reply codex up"),
	]);
	const asking = (id: string) => s.ls().find((e) => e.id === id)?.asking;
	for (const e of [pi, claude, codex]) expect(asking(e.id)).toBe(false);

	for (const e of [pi, claude, codex]) {
		const since = type(s, e.id, "question SWB-q Rebuild the table, or add a column?");
		await answered(s, e.id, "Rebuilding drops errored_at", `${e.harness}'s question`, since);
		expect(asking(e.id)).toBe(true);
	}
	// What the user reads for the call: swb's summary where the line draws the row, the result's text where Codex does.
	expect(pane(s, pi.id)).toContain("Asking: this session is waiting on you");
	expect(pane(s, claude.id)).toMatch(/Ask *\n\s+⎿ {2}Asking: this session is waiting on you/);
	expect(pane(s, codex.id)).toContain("└ This session is now marked as requiring a response from the user.");
	const listed = JSON.parse(s.swb("list", "--from", pi.id)) as { output: { sessions: { id: string }[] } };
	expect(listed.output.sessions).toContainEqual(expect.objectContaining({ id: claude.id, harness: "claude", state: "asking" }));
	s.save("asked.txt", [pane(s, pi.id), pane(s, claude.id), pane(s, codex.id)].join("\n=====\n"));

	// A turn I type clears pi's; a message from another session clears Claude's; Codex, untouched, still asks.
	let since = type(s, pi.id, "reply SWB-answered");
	await replied(s, pi.id, "SWB-answered", "pi's next turn", since);
	since = Date.now();
	expect((await send(s, codex.id, claude.id, "SWB-from-codex go ahead")).output.delivered).toBe(true);
	await answered(s, claude.id, "got SWB-from-codex go ahead", "Claude's turn on the message", since);
	expect(asking(pi.id)).toBe(false);
	expect(asking(claude.id)).toBe(false);
	expect(asking(codex.id)).toBe(true);
});

test("agents use swb's tools across harnesses: list, message, launch, and cancel, with the caller as the sender", async () => {
	s = scenario("harnesses", "agents", { packages: [], recorder: true, harnesses: ["claude", "codex"] });
	const [pi, claude, codex] = await Promise.all([
		launched(s, "pi", "reply pi-up"),
		launched(s, "claude", "reply claude up"),
		launched(s, "codex", "reply codex up"),
	]);

	let since = type(s, claude.id, `call session_list {}`);
	const listed = await until(
		() => s.requests("claude").find((r) => String(r.toolOutput).startsWith('{"sessions":')),
		budgets.settle,
		"Claude's listing",
	);
	const sessions = (JSON.parse(String(listed.toolOutput)) as { sessions: { id: string; harness: string; title: string }[] }).sessions;
	expect(sessions.map(({ id, harness }) => ({ id, harness })).sort((a, b) => a.id.localeCompare(b.id))).toEqual(
		[
			{ id: codex.id, harness: "codex" },
			{ id: pi.id, harness: "pi" },
		].sort((a, b) => a.id.localeCompare(b.id)),
	);
	// Claude's transcript names each swb call, and its answer, without ctrl+o: here the sessions it found by name, not
	// the JSON the model read.
	const names = sessions.map((session) => session.title);
	await until(
		() => / {2}Sessions\s*\n\s*⎿ {2}(.*)/.exec(pane(s, claude.id))?.[1]?.trim() === names.join(", "),
		budgets.settle,
		"Claude's listing row",
	);

	await settled(s, claude.id, "Claude done listing", since);
	since = type(s, claude.id, `call session_send_message {"session":"${codex.id}","message":"SWB-claude-asks codex","report_back":false}`);
	await answered(s, codex.id, "got SWB-claude-asks codex", "Codex answering Claude's tool call", since);
	await until(
		() => pane(s, claude.id).includes("  ⎿  delivered") && pane(s, claude.id).includes("  Message · SWB-claude-asks codex"),
		budgets.settle,
		"Claude's message row",
	);
	const sent = s.query<{ source_id: string; delivered_at: number | null }>(
		"select source_id, delivered_at from messages where body like '%SWB-claude-asks%'",
	);
	expect(sent).toEqual([{ source_id: claude.id, delivered_at: expect.any(Number) }]);

	// Codex runs swb's MCP server with only the variables it forwards; it must still find the others, in their states.
	await settled(s, codex.id, "Codex done answering Claude", since);
	since = type(s, codex.id, `call session_list {}`);
	const fromCodex = await until(
		() => s.requests("codex").find((r) => String(r.toolOutput).includes('{"sessions":')),
		budgets.settle,
		"Codex's listing",
	);
	const seen = JSON.parse(/\{"sessions":.*\}/.exec(String(fromCodex.toolOutput))?.[0] ?? "{}") as {
		sessions: { id: string; state: string }[];
	};
	expect(seen.sessions.map(({ id, state }) => ({ id, state })).sort((a, b) => a.id.localeCompare(b.id))).toEqual(
		[pi.id, claude.id].sort().map((id) => ({ id, state: "idle" })),
	);

	await settled(s, codex.id, "Codex done listing", since);
	const codexAsks = type(
		s,
		codex.id,
		`call session_send_message {"session":"${pi.id}","message":"reply SWB-codex-asks-pi","report_back":false}`,
	);
	await replied(s, pi.id, "SWB-codex-asks-pi", "pi answering Codex's tool call", codexAsks);
	expect(s.query("select source_id from messages where body = 'reply SWB-codex-asks-pi'")).toEqual([{ source_id: codex.id }]);

	since = type(s, pi.id, `call session_send_message {"session":"${claude.id}","message":"SWB-pi-asks claude","report_back":false}`);
	// Claude draws its reply before its Stop hook records the turn idle, and the listing below reads the record.
	await answered(s, claude.id, "got SWB-pi-asks claude", "Claude answering pi's tool call", since);

	// The collapsed result counts sessions; the full list is available on demand.
	type(s, pi.id, "call session_list {}");
	await until(() => pane(s, pi.id).includes("Sessions · 2 found · ctrl+o details"), budgets.settle, "pi's listing row");
	expect(pane(s, pi.id)).not.toContain("Open sessions (");
	s.tmux(s.servers.sessions, "send-keys", "-t", s.pane(host(s, pi.id)), "C-o");
	await until(() => pane(s, pi.id).includes(`claude · idle · ${claude.id}`), budgets.settle, "pi's title-first expanded list");
	expect(pane(s, pi.id)).not.toContain("Open sessions (");
	expect(pane(s, pi.id)).toContain(claude.id);
	expect(pane(s, pi.id)).toContain(codex.id);
	s.tmux(s.servers.sessions, "send-keys", "-t", s.pane(host(s, pi.id)), "C-o");
	await until(() => pane(s, pi.id).includes("Sessions · 2 found · ctrl+o details"), budgets.settle, "pi's listing collapsed again");

	// A launch from Claude starts a Codex session whose parent is Claude.
	since = type(
		s,
		claude.id,
		`call session_launch {"harness":"codex","briefing":"SWB-launched do the thing","title":"launched by claude","report_back":false}`,
	);
	const child = await until(() => s.ls().find((e) => e.parentId === claude.id), ready, "the launched Codex session");
	expect(child).toMatchObject({ harness: "codex", cwd: s.project });
	await answered(s, child.id, "got SWB-launched do the thing", "the launched session working on its briefing", since);

	// A failed call says why.
	await settled(s, claude.id, "Claude done launching", since);
	type(s, claude.id, `call swb_update_session {"session":"nope","cancel":true}`);
	await until(() => pane(s, claude.id).includes("  ⎿  Error: no session nope"), budgets.settle, "the failed cancel's row");
	const calls = pane(s, claude.id);
	expect(calls).not.toContain("Called plugin:swb:swb");
	expect(calls).not.toContain("hook skipped");
	expect(calls).toContain("  Launch · codex · launched by claude");
	expect(calls).toContain("  ⎿  Launched a Codex session");
	// ctrl+o keeps Claude Code's own rows, in full.
	s.tmux(s.servers.sessions, "send-keys", "-t", s.pane(host(s, claude.id)), "C-o");
	await until(
		() => pane(s, claude.id).includes("swb_update_session (MCP)") && pane(s, claude.id).includes(`"id": "${child.id}"`),
		budgets.settle,
		"Claude Code's rows under ctrl+o",
	);
	s.tmux(s.servers.sessions, "send-keys", "-t", s.pane(host(s, claude.id)), "C-o");

	// Cancel from pi stops Codex's held turn.
	await settled(s, codex.id, "Codex done messaging pi", codexAsks);
	since = type(s, codex.id, "hold x2");
	await until(() => s.signal("x2.entered") !== "", ready, "Codex holding");
	type(s, pi.id, `call swb_update_session {"session":"${codex.id}","cancel":true}`);
	await settled(s, codex.id, "Codex's turn stopped", since);
	release(s, "x2");
	s.save("agents.txt", [pane(s, pi.id), pane(s, claude.id), pane(s, codex.id), pane(s, child.id)].join("\n=====\n"));
});

test("a message over 100,000 characters is refused in every harness, and one at the limit is delivered", async () => {
	s = scenario("harnesses", "limit", { packages: [], recorder: true, harnesses: ["claude", "codex"] });
	const [pi, claude, codex] = await Promise.all([
		launched(s, "pi", "reply pi-up"),
		launched(s, "claude", "reply claude up"),
		launched(s, "codex", "reply codex up"),
	]);
	const refusal = "the message is 100,001 characters, over the 100,000 limit";
	type(s, pi.id, "flood claude 100001");
	type(s, codex.id, "flood pi 100001");
	type(s, claude.id, "flood codex 100000");
	// Each harness streams a 100,000-character tool call before it's refused: a whole turn, not a settle.
	await until(() => pane(s, pi.id).includes(refusal), ready, "pi told its message is too long");
	await until(() => s.requests("codex").some((r) => String(r.toolOutput).includes(refusal)), ready, "Codex told the same");
	await until(
		() => s.query("select 1 from messages where length(body) = 100000 and delivered_at is not null").length === 1,
		ready,
		"Claude's message at the limit delivered to Codex",
	);
	expect(s.query("select source_id, target_id from messages where length(body) >= 100000")).toEqual([
		{ source_id: claude.id, target_id: codex.id },
	]);
	// Its row in Claude's transcript shows the start of it, which Claude Code draws without a notice.
	await until(() => pane(s, claude.id).includes("  ⎿  delivered"), budgets.settle, "Claude's message row");
	expect(pane(s, claude.id)).not.toContain("are drawn up to");
});

test("a message to a dormant Claude Code or Codex session wakes it on its own conversation and delivers", async () => {
	s = scenario("harnesses", "wake", { packages: [], recorder: true, harnesses: ["claude", "codex"] });
	const [pi, claude, codex] = await Promise.all([
		launched(s, "pi", "reply pi-up"),
		launched(s, "claude", "reply SWB-first-claude"),
		launched(s, "codex", "reply SWB-first-codex"),
	]);
	for (const target of [claude, codex]) {
		const harness = target.harness as "claude" | "codex";
		s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(host(s, target.id)));
		await until(() => !entry(s, target.id).live, budgets.settle, `${harness} dormant`);
		// Whether its process runs is swb's business: an agent sees it idle, and its message delivered, nothing about waking.
		const listed = s.swb("list", "--from", pi.id);
		expect((JSON.parse(listed) as { output: { sessions: { id: string }[] } }).output.sessions).toContainEqual(
			expect.objectContaining({ id: target.id, harness, state: "idle" }),
		);
		expect(listed).not.toMatch(/dormant|wake/);
		const since = Date.now();
		const receipt = await send(s, pi.id, target.id, `SWB-wake-${harness} are you there`);
		expect(receipt.output.delivered).toBe(true);
		expect(receipt.output.response).toMatch(/^Delivered to "[^"]+"\.$/);
		await answered(s, target.id, `got SWB-wake-${harness} are you there`, `${harness} answering`, since);
		// The request that answered the wake still carries the session's first turn: it resumed, not started over.
		const answering = s.requests(harness).filter((r) => JSON.stringify(r).includes(`SWB-wake-${harness}`));
		expect(answering.length).toBeGreaterThan(0);
		expect(JSON.stringify(answering[0])).toContain(`SWB-first-${harness}`);
		expect(s.ls().filter((e) => e.harness === harness)).toHaveLength(1);
		s.save(`woken-${harness}.txt`, pane(s, target.id));
	}
});

test("a Codex session woken after config.toml changes provider resumes on the provider its conversation was saved with", async () => {
	s = scenario("harnesses", "codex-provider", { packages: [], recorder: true, harnesses: ["codex"] });
	const [pi, codex] = await Promise.all([launched(s, "pi", "reply pi-up"), launched(s, "codex", "reply SWB-first-codex")]);
	s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(host(s, codex.id)));
	await until(() => !entry(s, codex.id).live, budgets.settle, "codex dormant");
	// Codex 0.166 refuses a conversation on any provider but its own; the same fake under another name is enough.
	const config = join(s.home, ".codex/config.toml");
	const text = readFileSync(config, "utf8");
	const fake = /\[model_providers\.fake\]\n(?:.+\n)+/.exec(text)?.[0] as string;
	writeFileSync(
		config,
		`${text.replace('model_provider = "fake"', 'model_provider = "other"')}\n${fake.replace("[model_providers.fake]", "[model_providers.other]")}`,
	);
	const since = Date.now();
	const receipt = await send(s, pi.id, codex.id, "SWB-provider are you there");
	expect(receipt.output.delivered).toBe(true);
	await answered(s, codex.id, "got SWB-provider are you there", "codex answering", since);
	const answering = s.requests("codex").filter((r) => JSON.stringify(r).includes("SWB-provider"));
	expect(JSON.stringify(answering[0])).toContain("SWB-first-codex");
	s.save("woken-codex.txt", pane(s, codex.id));
});
