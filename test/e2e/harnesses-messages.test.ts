import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answered, host, launched, pane, ready, send, settled, type } from "./harness/agents.ts";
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

test("messages a Stop leaves with Claude Code wait for the person's next input, then reach Claude once", async () => {
	s = scenario("harnesses", "claude-stopped", { harnesses: ["claude", "codex"] });
	const [codex, claude] = await Promise.all([launched(s, "codex", "reply codex up"), launched(s, "claude", "reply claude up")]);
	const esc = () => s.tmux(s.servers.sessions, "send-keys", "-t", s.pane(host(s, claude.id)), "Escape");
	const pending = () => s.query("select id from messages where target_id = ? and delivered_at is null", claude.id).length;
	const read = (marker: string) => s.requests("claude").filter((r) => JSON.stringify(r.context).includes(marker)).length;
	const times = (text: string, marker: string) => text.split(marker).length - 1;

	// One waits to enter the turn at its next step when Esc ends it; the other lands while it's stopped.
	let since = type(s, claude.id, "hold c1");
	await until(() => s.signal("c1.entered") !== "", ready, "Claude holding");
	const waiting = send(s, codex.id, claude.id, "SWB-esc-waiting please ack");
	await Bun.sleep(1500);
	esc();
	await settled(s, claude.id, "Claude stopped", since);
	await waiting;
	await send(s, codex.id, claude.id, "SWB-esc-stopped please ack");
	await Bun.sleep(3000);
	expect(pending()).toBe(2);
	expect(read("SWB-esc")).toBe(0);

	since = type(s, claude.id, "reply next");
	// The fake answers the last message it reads, and either may come last.
	await until(() => /got SWB-esc-\w+ please ack/.test(pane(s, claude.id)), ready, "Claude reading both after the next input");
	await settled(s, claude.id, "Claude's turn over", since);
	expect(pending()).toBe(0);
	const delivered = s.requests("claude").find((r) => JSON.stringify(r.context).includes("SWB-esc")) as { context: string };
	expect([times(delivered.context, "SWB-esc-waiting"), times(delivered.context, "SWB-esc-stopped")]).toEqual([1, 1]);
	s.save("stopped.txt", pane(s, claude.id));
});

/** The db's write lock held for `ms`, past every connection's busy_timeout, while `during` runs. */
async function _locked(ms: number, during: () => Promise<unknown> = async () => {}): Promise<void> {
	const db = s.db();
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

test("a message to a dormant Claude Code or Codex session wakes it on its own conversation and delivers", async () => {
	s = scenario("harnesses", "wake", { harnesses: ["claude", "codex"] });
	const [claude, codex] = await Promise.all([
		launched(s, "claude", "reply SWB-first-claude"),
		launched(s, "codex", "reply SWB-first-codex"),
	]);
	for (const [target, sender] of [
		[claude, codex],
		[codex, claude],
	] as const) {
		const harness = target.harness as "claude" | "codex";
		s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(host(s, target.id)));
		await until(() => !entry(s, target.id).live, budgets.settle, `${harness} dormant`);
		// Whether its process runs is swb's business: an agent sees it idle, and its message delivered, nothing about waking.
		const listed = s.call("session_list", sender.id);
		expect((JSON.parse(listed) as { output: { sessions: { link: string }[] } }).output.sessions).toContainEqual(
			expect.objectContaining({ link: expect.stringContaining(`/s/${target.id})`), harness, state: "idle" }),
		);
		expect(listed).not.toMatch(/dormant|wake/);
		const since = Date.now();
		const receipt = await send(s, sender.id, target.id, `SWB-wake-${harness} are you there`);
		expect(receipt.output.delivered).toBe(true);
		expect(receipt.output.response).toMatch(/^Delivered to "[^"]+"\.$/);
		await answered(s, target.id, `got SWB-wake-${harness} are you there`, `${harness} answering`, since);
		// The request that answered the wake still carries the session's first turn: it resumed, not started over.
		const answering = s.requests(harness).filter((r) => JSON.stringify(r).includes(`SWB-wake-${harness}`));
		expect(answering.length).toBeGreaterThan(0);
		expect(JSON.stringify(answering[0])).toContain(`SWB-first-${harness}`);
		if (harness === "codex") expect(pane(s, target.id)).toContain("• Prompt");
		expect(s.ls().filter((e) => e.harness === harness)).toHaveLength(1);
		s.save(`woken-${harness}.txt`, pane(s, target.id));
	}
});

test("a message sent as a killed harness shuts down reaches the session's next harness, not the one leaving", async () => {
	s = scenario("harnesses", "wake-shutting-down", { harnesses: ["claude", "codex"] });
	const [claude, codex] = await Promise.all([
		launched(s, "claude", "reply SWB-first-claude"),
		launched(s, "codex", "reply SWB-first-codex"),
	]);
	for (const [target, sender] of [
		[claude, codex],
		[codex, claude],
	] as const) {
		const harness = target.harness as "claude" | "codex";
		const leaving = host(s, target.id);
		s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(leaving));
		const since = Date.now();
		expect((await send(s, sender.id, target.id, `SWB-late-${harness} are you there`)).output.delivered).toBe(true);
		expect(host(s, target.id)).not.toBe(leaving);
		await answered(s, target.id, `got SWB-late-${harness} are you there`, `${harness}'s next harness answering`, since);
	}
});

test("a Codex session woken after config.toml changes provider resumes on the provider its conversation was saved with", async () => {
	s = scenario("harnesses", "codex-provider", { harnesses: ["codex"] });
	const [sender, codex] = await Promise.all([launched(s, "codex", "reply sender up"), launched(s, "codex", "reply SWB-first-codex")]);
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
	const receipt = await send(s, sender.id, codex.id, "SWB-provider are you there");
	expect(receipt.output.delivered).toBe(true);
	await answered(s, codex.id, "got SWB-provider are you there", "codex answering", since);
	const answering = s.requests("codex").filter((r) => JSON.stringify(r).includes("SWB-provider"));
	expect(JSON.stringify(answering[0])).toContain("SWB-first-codex");
	s.save("woken-codex.txt", pane(s, codex.id));
});

test("Codex retains a delegation through compaction and takes a waiting message once compaction ends", async () => {
	s = scenario("harnesses", "codex-compact", { harnesses: ["codex"] });
	const [sender, codex] = await Promise.all([launched(s, "codex", "reply sender up"), launched(s, "codex", "hold-compact k1")]);
	const body = "SWB-before-compact: keep the stable endpoints.\n\nThe billing endpoint still uses v2.\nPlease ack.";
	const started = Date.now();
	expect((await send(s, sender.id, codex.id, body)).output.delivered).toBe(true);
	await answered(s, codex.id, "got Please ack.", "Codex answered the first delegation", started);
	const before = s.requests("codex").findLast((r) => String(r.toolOutput).includes("SWB-before-compact"));
	expect(String(before?.toolOutput).endsWith(`\n\n${body}`)).toBe(true);
	type(s, codex.id, "/compact");
	await until(() => s.signal("k1.entered") !== "", ready, "Codex compacting");
	// A compact turn can't be steered, so this turn/start fails; the next poll has no new db write to wake it.
	const sent = send(s, sender.id, codex.id, "SWB-after-compact please ack");
	await Bun.sleep(2000);
	// The turn that delivers it starts once the compaction ends.
	const since = Date.now();
	release(s, "k1");
	expect((await sent).output.delivered).toBe(true);
	await answered(s, codex.id, "got SWB-after-compact please ack", "Codex answering after the compaction", since);
	const after = s.requests("codex").find((r) => String(r.toolOutput).includes("SWB-after-compact"));
	const context = JSON.parse(String(after?.context));
	expect(context).toContainEqual(expect.objectContaining({ type: "function_call_output", output: before?.toolOutput }));
	s.save("compact.txt", pane(s, codex.id));
});
