import { afterEach, expect, test } from "bun:test";
import { closeDeck, entry, reply, seed, state, waitState } from "./harness/deck.ts";
import { budgets, type Scenario, scenario } from "./harness/index.ts";

let s: Scenario;
afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
	} catch {}
	await s.cleanup();
});

test("the Deck outlives its terminal; one started afresh restores the last one's cursor and folds; -c moves it to this Project's most recent session", async () => {
	s = scenario("phase6", "restore");
	const [older, newer] = (await seed(s, { turns: ["older"] }, { turns: ["newer"] })) as [string, string];

	s.swb("drive", "start");
	const first = await waitState(s, "ready", (x) => x.ready && x.cursor !== null);
	expect(first.focus).toBe("roster");
	const archived = first.rows.findIndex((r) => r.kind === "section" && r.label === "Archived");
	s.keys("End");
	await waitState(s, "cursor on Archived", (x) => x.cursorRow === archived);
	s.keys("Enter");
	await waitState(s, "Archived open", (x) => x.rows.some((r) => r.kind === "section" && r.label === "Archived" && r.expanded));
	s.keys("Home");
	const target = first.cursor === older ? newer : older;
	const index = first.rows.findIndex((r) => r.kind === "session" && r.id === target);
	for (let at = 0; at < index; at++) s.keys("j");
	await waitState(s, "cursor on the other session", (x) => x.cursor === target);
	await Bun.sleep(1000);
	s.swb("drive", "stop");

	// The Deck is still up, as the cursor left it.
	s.swb("drive", "start");
	expect(state(s)).toMatchObject({ cursor: target, focus: "roster" });
	closeDeck(s);

	s.swb("drive", "start");
	const restored = await waitState(s, "the restored cursor", (x) => x.ready && x.cursor !== null);
	expect(restored.cursor).toBe(target);
	expect(restored.focus).toBe("roster");
	expect(restored.rows.find((r) => r.kind === "section" && r.label === "Archived")).toMatchObject({ expanded: true });
	s.save("restored.txt", s.screen());
	s.swb("drive", "stop");

	s.swb("drive", "start", "--", "-c");
	const continued = await waitState(
		s,
		"the agent on the most recent session",
		(x) => x.staged.kind === "live" && x.focus === "stage",
		budgets.ready,
	);
	expect(continued.staged.id).toBe(newer);
	s.save("continued.txt", s.screen());
});

test("-c in a Project with no sessions starts a new one there", async () => {
	s = scenario("phase6", "continue-empty");
	s.swb("drive", "start", "--", "-c");
	const st = await waitState(s, "a new agent with the keyboard", (x) => x.staged.kind === "live" && x.focus === "stage", budgets.ready);
	await reply(s, "hello");
	expect(entry(s, st.staged.id as string)).toMatchObject({ cwd: s.project, operator: false });
});
