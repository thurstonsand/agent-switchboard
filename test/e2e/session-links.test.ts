import { afterEach, expect, test } from "bun:test";
import { sessionLink } from "../../packages/shared/src/index.ts";
import { host, settled, type } from "./harness/agents.ts";
import { entry, launched, state, waitState } from "./harness/deck.ts";
import { budgets, type Scenario, scenario, until } from "./harness/index.ts";

let s: Scenario;
afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
	} catch {}
	await s.cleanup();
});

/** The column and row of the last `text` on the Stage, right of the roster: a reply's, below the prompt that asked for it. */
async function onStage(text: string): Promise<[string, string]> {
	return until(
		() => {
			const lines = s.screen().split("\n");
			const y = lines.findLastIndex((line) => line.indexOf(text, 43) !== -1);
			return y !== -1 && ([String((lines[y] as string).indexOf(text, 43) + 1), String(y)] as [string, string]);
		},
		budgets.settle,
		`${text} on the Stage`,
	);
}

/** Clicks the last `text` on the Stage, once tmux's double-click time has passed. */
async function click(text: string): Promise<void> {
	await Bun.sleep(350);
	s.swb("drive", "click", ...(await onStage(text)));
}

test("a click on a session's link, its label or the URL Codex draws after it, goes to that session, an archived one in Archived, and a tool takes the link for its id", async () => {
	s = scenario("links", "session-links");
	const target = await launched(s, "reply here", { cwd: s.project, title: "Fix login redirect loop" });
	const spike = await launched(s, "reply old", { cwd: s.project, title: "Old auth spike" });
	s.swb("archive", spike);
	const scout = await launched(s, "reply ready", { cwd: s.project, title: "Scout" });
	// The link an agent reads, as session_list hands it out.
	const listed = JSON.parse(s.swb("list", "--from", scout)) as { output: { sessions: { link: string }[] } };
	const link = listed.output.sessions.find((x) => x.link.includes(target))?.link as string;
	expect(link).toBe(`[↗ *session* › Fix login redirect loop](http://swb.localhost/s/${target})`);
	const since = type(s, scout, `reply Start with ${link}, not ${sessionLink(spike, "Old auth spike")}.`);
	await settled(s, scout, "the links in Codex's reply", since);
	expect(entry(s, scout).errored).toBe(false);

	// Dormant, as a roster click finds one: the link wakes it with the keyboard on it.
	s.tmux(s.servers.sessions, "kill-session", "-t", `=${host(s, target)}`);
	await until(() => !entry(s, target).live, budgets.settle, "the target dormant");
	s.swb("drive", "start", "--size", "200x50", "--", "open", scout);
	await waitState(s, "Scout on the Stage", (x) => x.ready && x.staged.id === scout);
	// Codex, inside tmux, draws the URL after the label; either takes me there.
	await onStage(`swb.localhost/s/${target}`);
	s.save("codex.txt", s.screen());
	await click("Fix login redirect loop");
	await waitState(s, "the link followed to its session", (x) => x.staged.id === target && x.cursor === target && x.focus === "stage");
	await until(() => entry(s, target).live, budgets.ready, "the target woken by the click");
	await waitState(
		s,
		"its Codex on the Stage",
		(x) => x.staged.id === target && x.staged.kind === "live" && x.focus === "stage",
		budgets.ready,
	);

	s.swb("drive", "stop");
	s.swb("drive", "start", "--size", "200x50", "--", "open", scout);
	await waitState(s, "back on Scout", (x) => x.ready && x.staged.id === scout);
	await click("Old auth spike");
	const archived = await waitState(s, "the archived link followed into Archived", (x) => x.cursor === spike && x.focus === "roster");
	expect(archived.rows).toContainEqual(expect.objectContaining({ kind: "section", label: "Archived", expanded: true }));
	s.save("archived.txt", s.screen());

	s.swb("drive", "stop");
	s.swb("drive", "start", "--size", "200x50", "--", "open", scout);
	await waitState(s, "Scout on the Stage again", (x) => x.ready && x.staged.id === scout);
	await click(`swb.localhost/s/${target}`);
	await waitState(s, "Codex's URL followed", (x) => x.staged.id === target);

	// A tool takes the whole link, as an agent may pass it, for the session it names.
	const call = { session: link, message: "reply via-link", report_back: false };
	type(s, scout, `call session_send_message ${JSON.stringify(call)}`);
	await until(() => s.signal("replied.via-link") !== "", budgets.ready, "the message reaching the linked session");
	expect(state(s).staged.id).toBe(target);
});
