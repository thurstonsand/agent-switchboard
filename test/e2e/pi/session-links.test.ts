import { afterEach, expect, test } from "bun:test";
import { settled, type } from "../harness/agents.ts";
import { launched, state, waitState } from "../harness/deck.ts";
import { budgets, type Scenario, until } from "../harness/index.ts";
import { piScenario } from "./harness.ts";

let s: Scenario;
afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
	} catch {}
	await s.cleanup();
});

test("a click on a session's link in pi's reply goes to that session", async () => {
	s = piScenario("links", "session-links-pi");
	const target = await launched(s, "reply here", { cwd: s.project, title: "Fix login redirect loop" });
	const scout = await launched(s, "reply ready", { cwd: s.project, title: "Scout" });
	const listed = JSON.parse(s.swb("list", "--from", scout)) as { output: { sessions: { link: string }[] } };
	const link = listed.output.sessions.find((x) => x.link.includes(target))?.link as string;
	const since = type(s, scout, `reply Start with ${link}.`);
	await settled(s, scout, "the link in pi's reply", since);

	s.swb("drive", "start", "--size", "200x50", "--", "open", scout);
	await waitState(s, "Scout on the Stage", (x) => x.ready && x.staged.id === scout);
	// pi draws only the label; the last on the Stage is its reply's, below the prompt that asked for it.
	const [x, y] = await until(
		() => {
			const lines = s.screen().split("\n");
			const row = lines.findLastIndex((line) => line.indexOf("Fix login redirect loop", 43) !== -1);
			return row !== -1 && [String((lines[row] as string).indexOf("Fix login redirect loop", 43) + 1), String(row)];
		},
		budgets.settle,
		"the link on the Stage",
	);
	s.save("pi.txt", s.screen());
	await Bun.sleep(350);
	s.swb("drive", "click", x as string, y as string);
	await waitState(s, "the link followed to its session", (st) => st.staged.id === target && st.focus === "stage");
	expect(state(s).cursor).toBe(target);
});
