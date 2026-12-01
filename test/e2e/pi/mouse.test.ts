import { afterEach, expect, test } from "bun:test";
import { cursorTo, click as deckClick, entry, seed, state, waitState } from "../harness/deck.ts";
import { budgets, type Scenario, until } from "../harness/index.ts";
import { snoozeOf } from "../harness/schedules.ts";
import { piScenario } from "./harness.ts";

let s: Scenario;
afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
	} catch {}
	await s.cleanup();
});

/** The column and row of `text` on screen, looking only in its first `cols` columns: the roster's, unless told otherwise. */
function find(text: string, cols = 42): [string, string] {
	const lines = s.screen().split("\n");
	const y = lines.findIndex((line) => line.slice(0, cols).includes(text));
	if (y === -1) throw new Error(`${text} not on screen:\n${lines.join("\n")}`);
	return [String((lines[y] as string).indexOf(text) + 1), String(y)];
}

/** The column and row of `text` right of the roster: on the Stage, or a Peek over it. */
function findRight(text: string): [string, string] {
	const lines = s.screen().split("\n");
	const y = lines.findIndex((line) => line.indexOf(text, 43) !== -1);
	if (y === -1) throw new Error(`${text} not right of the roster:\n${lines.join("\n")}`);
	return [String((lines[y] as string).indexOf(text, 43) + 1), String(y)];
}

/** A cell as `find` and `findRight` give it, as numbers. */
const cell = ([x, y]: [string, string]): [number, number] => [Number(x), Number(y)];

/** Rests the pointer on a session's row until its Peek is up, then clicks the Peek's button for `key`. */
async function peekButton(row: string, id: string, button: string): Promise<void> {
	s.swb("drive", "move", ...find(row));
	await waitState(s, `${row}'s Peek`, (x) => x.peek?.id === id && x.peek.lines.some((line) => line.includes(button)));
	await Bun.sleep(350);
	s.swb("drive", "move", ...findRight(button));
	deckClick(s, button, cell(findRight(button)));
}

async function onScreen(text: string, what: string): Promise<void> {
	await until(() => s.screen().includes(text), budgets.settle, what);
}

test("a blocked Peek focuses its own session to respond, even while another row is selected", async () => {
	s = piScenario("phase6", "peek-respond");
	const [a, b] = (await seed(s, { turns: ["alpha"], title: "alpha" }, { turns: ["bravo"], title: "bravo" })) as [string, string];
	s.swb("drive", "start");
	await waitState(s, "the Deck", (x) => x.ready);
	await cursorTo(s, a);
	s.keys("Enter");
	await waitState(s, "alpha focused", (x) => x.staged.id === a && x.focus === "stage" && x.staged.kind === "live", budgets.ready);
	s.keys("-l", "confirm deploy", "Enter");
	await onScreen("Confirm deploy?", "the dialog");
	s.keys("M-a", "h");
	await waitState(s, "the roster", (x) => x.focus === "roster");
	await cursorTo(s, b);
	await cursorTo(s, a);
	await Bun.sleep(500);
	expect(state(s).peek).toBeNull();
	expect(s.screen()).toContain("Confirm deploy?");
	await cursorTo(s, b);
	s.swb("drive", "move", ...find("alpha"));
	const blocked = await waitState(s, "alpha's blocked Peek", (x) => x.peek?.id === a);
	expect(blocked.peek?.lines.join("\n")).toContain("· active");
	expect(blocked.peek?.lines.join("\n")).not.toContain("active now");
	expect(blocked.peek?.lines.join("\n")).not.toContain("waiting");
	await peekButton("alpha", a, "s Snooze…");
	await onScreen("Blocked sessions stay visible", "the snooze exception explained");
	s.keys("1");
	await waitState(s, "the snooze menu closed", (x) => x.mode === "roster");
	s.swb("drive", "move", ...find("bravo"));
	s.swb("drive", "move", ...find("alpha"));
	const snoozed = await waitState(
		s,
		"the held snooze in alpha's Peek",
		(x) => x.peek?.lines.some((l) => l.includes("s Unsnooze")) ?? false,
	);
	expect(snoozed.peek?.lines.join("\n")).toContain("Snoozed until");
	expect(snoozed.peek?.lines.join("\n")).toContain("visible for attention");
	expect(snoozeOf(s, a).snoozed).toBe(false);
	await peekButton("alpha", a, "s Unsnooze");
	await until(() => entry(s, a).snooze === null, budgets.settle, "the held snooze removed");
	expect(state(s).mode).toBe("roster");
	s.swb("drive", "move", ...find("bravo"));
	await peekButton("alpha", a, "s Snooze…");
	s.keys("4");
	await waitState(s, "the next-message snooze chosen", (x) => x.mode === "roster");
	s.swb("drive", "move", ...find("bravo"));
	s.swb("drive", "move", ...find("alpha"));
	await waitState(
		s,
		"the next-message snooze displayed",
		(x) => x.peek?.lines.some((l) => l.includes("Snoozed until next message")) ?? false,
	);
	// The Peek's title is its row, run on across the divider: a click on it focuses, as one on the row does.
	s.swb("drive", "move", ...find("alpha"));
	await waitState(s, "alpha's Peek", (x) => x.peek?.id === a);
	await Bun.sleep(350);
	s.swb("drive", "click", "50", find("alpha")[1]);
	await waitState(s, "alpha, not bravo, focused", (x) => x.staged.id === a && x.focus === "stage" && x.cursor === a);
	await onScreen("Confirm deploy?", "the dialog ready for an answer");
	s.keys("Enter");
	await until(() => entry(s, a).activity === "idle", budgets.settle, "alpha answered");
	expect(snoozeOf(s, a).snoozed).toBe(true);
	await waitState(s, "alpha hidden in Snoozed after answering", (x) => !x.rows.some((r) => r.kind === "session" && r.id === a));
	expect(s.screen()).toContain("Snoozed (1)");
});
