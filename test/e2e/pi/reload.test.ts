import { afterEach, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { host, launched, pane, ready, type } from "../harness/agents.ts";
import { cursorTo, entry, state, waitState } from "../harness/deck.ts";
import { budgets, type Scenario, until } from "../harness/index.ts";
import { piScenario } from "./harness.ts";

// A reload restarts a session's harness on the same conversation, so it reads what it reads only at startup afresh.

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

const pid = (id: string) => s.query<{ pid: number }>("select pid from runtimes where session_id = ?", id)[0]?.pid;

/** Restarted: a new process hosts it, its turn over. */
async function restarted(id: string, before: number, what: string): Promise<void> {
	await until(() => entry(s, id).live && entry(s, id).activity === "idle" && pid(id) !== before, ready, what);
}

test("pi reloading itself restarts when its turn ends and carries on with the AGENTS.md written since; R does it at once, and a dormant one starts", async () => {
	s = piScenario("reload", "pi");
	const pi = await launched(s, "pi", "reply up");
	const first = pid(pi.id) as number;
	writeFileSync(join(s.project, "AGENTS.md"), "SWB-RELOAD-PI\n");
	s.swb("drive", "start", "--size", "160x40");
	await waitState(s, "ready", (x) => x.ready);
	await cursorTo(s, pi.id);
	await waitState(s, "the Stage on pi", (x) => x.staged.id === pi.id && x.staged.kind === "live");
	s.keys("Enter");
	await waitState(s, "the keyboard on pi", (x) => x.focus === "stage");

	type(s, pi.id, `call swb_update_session {"reload":"continue"}`);
	// The pi it replaced started before AGENTS.md was written.
	await until(() => s.signal("reloaded.system").includes("SWB-RELOAD-PI"), ready, "the reloaded pi carrying on, on the new AGENTS.md");
	await restarted(pi.id, first, "pi restarted on its own conversation");
	expect(pane(s, pi.id)).toContain("This session restarts when this turn ends: end it now");
	expect(entry(s, pi.id).reload).toBeNull();
	// The Stage watching it follows it back with the keyboard still on it, rather than handing it to the roster while pi was down.
	await waitState(s, "the Stage back on the self-reloaded pi", (x) => x.staged.id === pi.id && x.staged.kind === "live");
	expect(state(s).focus).toBe("stage");
	s.save("self-reload.txt", pane(s, pi.id));

	// Restarted at once from elsewhere, it keeps the keyboard too.
	const reloaded = pid(pi.id) as number;
	expect(s.swb("reload", pi.id)).toContain("Restarted");
	await restarted(pi.id, reloaded, "pi restarted from the CLI");
	await waitState(s, "the Stage back on the pi restarted from the CLI", (x) => x.staged.id === pi.id && x.staged.kind === "live");
	expect(state(s).focus).toBe("stage");

	// R in the Deck restarts it at once, and it carries on from idle too.
	const second = pid(pi.id) as number;
	rmSync(join(s.home, "e2e-signals", "reloaded.system"));
	s.keys("M-a", "Tab");
	await waitState(s, "the keyboard back on the roster", (x) => x.focus === "roster");
	s.keys("R");
	await until(() => s.signal("reloaded.system") !== "", ready, "R's reload carrying on");
	await restarted(pi.id, second, "pi restarted by R");
	await waitState(s, "the Stage back on the restarted pi", (x) => x.staged.id === pi.id && x.staged.kind === "live");

	// Dormant, idle has nothing to restart; continue starts it to carry on. Archived, it's refused.
	s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(host(s, pi.id)));
	await until(() => !entry(s, pi.id).live, budgets.settle, "pi dormant");
	expect(s.swb("reload", pi.id, "--idle")).toContain("reads its configuration afresh when its next turn starts");
	rmSync(join(s.home, "e2e-signals", "reloaded.system"));
	// A pi just started records idle before its carry-on turn starts, so idle alone can come before that turn.
	const prompted = () =>
		(s.query<{ at: number }>("select last_prompt_at as at from sessions where session_id = ?", pi.id)[0] as { at: number }).at;
	const before = prompted();
	expect(s.swb("reload", pi.id)).toContain("Restarted");
	await until(
		() => s.signal("reloaded.system") !== "" && prompted() > before && entry(s, pi.id).activity === "idle",
		ready,
		"the dormant pi's carry-on turn done",
	);
	s.swb("archive", pi.id);
	expect(s.swbTry("reload", pi.id)).toMatchObject({ code: 1, err: expect.stringContaining("archived") });
});
