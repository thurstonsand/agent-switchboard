import { afterEach, expect, test } from "bun:test";
import { config, cursorTo, entry, launched, sessionRows, waitState } from "./harness/deck.ts";
import { budgets, type Scenario, scenario, until } from "./harness/index.ts";

let s: Scenario;
afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
		s.save("final-marks.json", JSON.stringify(s.query("SELECT * FROM marks"), null, 2));
		s.save("final-ls.json", JSON.stringify(s.ls(), null, 2));
	} catch {}
	await s.cleanup();
});

test("a family goes Inactive only as a whole: while one member is active, so are the rest", async () => {
	s = scenario("phase8", "inactive-family");
	config(s, 'inactive_after = "5s"\n');
	const root = await launched(s, "reply root", { cwd: s.project, title: "root" });
	const child = await launched(s, "reply child", { from: root, title: "child" });
	const alone = await launched(s, "reply alone", { cwd: s.project, title: "alone" });
	const visit = async (id: string) => {
		await cursorTo(s, id);
		s.keys("Enter");
		await until(() => !entry(s, id).unseen, budgets.settle, `${id} visited`);
		s.keys("M-a", "h");
		await waitState(s, "the roster focused", (x) => x.focus === "roster");
	};
	s.swb("drive", "start");
	// The child is visited last, so the next Deck opens on it, leaving Inactive folded away.
	for (const id of [alone, root, child]) await visit(id);
	s.swb("drive", "stop");
	await until(() => [root, child, alone].every((id) => entry(s, id).inactive), 15_000, "all three quiet and seen");

	// A new turn in the child makes it active again, and its parent with it; the unrelated session stays Inactive.
	const sent = Bun.spawn([`${s.bin}/swb`, "send", "--from", root, "--to", child], { env: s.env, stdin: new Blob(["reply again"]) });
	expect(await sent.exited).toBe(0);
	await until(() => !entry(s, child).inactive, budgets.settle, "the child active");
	expect(entry(s, root).inactive).toBe(false);
	expect(entry(s, alone).inactive).toBe(true);
	s.swb("drive", "start");
	const st = await waitState(
		s,
		"the family open, alone Inactive",
		(x) => x.ready && x.rows.some((r) => r.kind === "section" && r.label === "Inactive"),
	);
	expect(sessionRows(st).map((r) => [r.title, r.level])).toEqual([
		["root", 0],
		["child", 1],
	]);
	s.save("inactive-family.txt", `${s.screen()}\n${JSON.stringify(st.rows, null, 2)}`);
	await visit(child);
	await until(
		() => entry(s, root).inactive && entry(s, child).inactive,
		20_000,
		"the family Inactive together once all of it is seen and quiet",
	);
});
