import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config, cursorTo, entry, reply, seed, sessionRows, state, waitState } from "./harness/deck.ts";
import { budgets, type Scenario, scenario, until } from "./harness/index.ts";
import { liveSession } from "./harness/lifecycle.ts";

let s: Scenario;
afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
		s.save("final-marks.json", JSON.stringify(s.query("SELECT * FROM marks"), null, 2));
		s.save("final-ls.json", JSON.stringify(s.ls(), null, 2));
	} catch {}
	await s.cleanup();
});

const rowState = (id: string) => sessionRows(state(s)).find((r) => r.id === id)?.state;

test("a finished turn is Unseen while the Deck's terminal is unfocused, and a focused second on the Stage clears it", async () => {
	s = scenario("phase3", "unseen");
	const { id } = await liveSession(s, "first");
	await until(() => !entry(s, id).unseen, 3000, "the first turn seen on the focused Stage");
	s.swb("drive", "focus", "out");
	await waitState(s, "terminal unfocused", (x) => !x.terminalFocused);
	await reply(s, "second");
	await until(() => entry(s, id).unseen, budgets.settle, "unseen");
	await Bun.sleep(2000);
	expect(entry(s, id).unseen).toBe(true);
	expect(rowState(id)).toBe("unseen");
	s.save("unfocused-unseen.txt", s.screen());
	s.swb("drive", "focus", "in");
	await until(() => !entry(s, id).unseen, 3000, "visited once focused");
	expect(rowState(id)).toBe("idle");
	s.save("focused-seen.txt", s.screen());
});

test("y copies swb open <id> and Y copies @session:<id> through the clipboard command", async () => {
	s = scenario("phase3", "copy");
	const [id] = (await seed(s, { turns: ["copy me"] })) as [string];
	const file = join(s.root, "clipboard.txt");
	config(s, `clipboard = "cat > ${file}"\n`);
	s.swb("drive", "start");
	await cursorTo(s, id);
	s.keys("y");
	await until(() => existsSync(file) && readFileSync(file, "utf8") === `swb open ${id}`, budgets.settle, "y copied");
	await waitState(s, "copied toast", (x) => x.toasts.some((t) => t.text === `copied swb open ${id}`));
	s.save("copied-y.txt", s.screen());
	s.keys("Y");
	await until(() => readFileSync(file, "utf8") === `@session:${id}`, budgets.settle, "Y copied");
	s.save("copied-Y.txt", s.screen());
});
