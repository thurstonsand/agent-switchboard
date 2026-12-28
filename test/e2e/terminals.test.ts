import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DeckState } from "../../packages/cli/src/deck/protocol.ts";
import { replied } from "./harness/agents.ts";
import { config, cursorTo, seed, state, terminal, waitState } from "./harness/deck.ts";
import { budgets, release, type Scenario, scenario, until } from "./harness/index.ts";

let s: Scenario;
afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
	} catch {}
	await s.cleanup();
});

test("a Deck started inside another tmux works as in a bare terminal, M-a passing through it", async () => {
	s = scenario("phase5", "nested");
	const outer = terminal(s, "outer", "swb new");
	await outer.ready();
	await until(
		() => {
			const st = outer.state();
			return st.staged.kind === "live" && st.focus === "stage";
		},
		budgets.ready,
		"the agent live in the nested Deck",
	);
	const id = outer.state().staged.id as string;
	const since = Date.now();
	outer.keys("-l", "reply nested", "Enter");
	await replied(s, id, "nested", "the nested reply", since);
	outer.keys("M-a", "h");
	await until(() => outer.state().focus === "roster", budgets.settle, "the roster focused through the outer tmux");
	outer.keys("M-a", "z");
	await until(() => outer.state().layout.rosterHidden, budgets.settle, "the roster hidden");
	await until(() => outer.screen().includes("nested"), budgets.settle, "the agent on screen");
	s.save("nested.txt", outer.screen());
	outer.keys("M-a", "z", "M-a", "h");
	await until(
		() => {
			const st = outer.state();
			return st.focus === "roster" && !st.layout.rosterHidden;
		},
		budgets.settle,
		"back in the roster",
	);
	outer.keys("q");
	await until(() => !outer.attached(), budgets.settle, "the terminal off the Deck");
	await until(
		() => !(JSON.parse(s.swb("deck", "state", "--json")) as DeckState).terminalFocused,
		budgets.settle,
		"the Deck, still up, watched by nobody",
	);
	expect(s.ls()[0]?.live).toBe(true);
});

test("a narrow terminal shows one pane at a time: Enter shows the agent, M-a h returns to the roster", async () => {
	s = scenario("phase5", "narrow");
	const [a] = (await seed(s, { turns: ["narrow-one"] })) as [string];
	s.swb("drive", "start", "--size", "60x20");
	await waitState(s, "roster alone", (x) => x.layout.rosterOnly);
	await cursorTo(s, a);
	s.save("roster.txt", s.screen());
	s.keys("Enter");
	await waitState(s, "the agent zoomed and focused", (x) => x.staged.kind === "live" && x.focus === "stage", budgets.ready);
	await until(() => s.screen().includes("narrow-one"), budgets.settle, "the agent filling the terminal");
	s.save("the agent.txt", s.screen());
	s.keys("M-a", "h");
	await waitState(s, "roster again", (x) => x.focus === "roster");
	await until(() => !s.screen().includes("narrow-one"), budgets.settle, "only the roster");
	s.save("back.txt", s.screen());
	s.keys("Enter");
	await waitState(s, "the agent again", (x) => x.focus === "stage");
	s.keys("M-a", "z");
	await waitState(s, "M-a z back to the roster", (x) => x.focus === "roster");
	await until(() => !s.screen().includes("narrow-one"), budgets.settle, "only the roster after M-a z");
	s.swb("drive", "resize", "40x15");
	await waitState(s, "still roster-only", (x) => x.layout.width === 40 && x.layout.rosterOnly);
	await until(() => s.screen().includes("▸ Archived"), budgets.settle, "the roster repainted at 40 columns");
	s.save("40-cols.txt", s.screen());
	s.swb("drive", "resize", "140x40");
	await waitState(s, "both panes again", (x) => !x.layout.rosterOnly && !x.layout.rosterHidden);
	await until(() => s.screen().includes("narrow-one") && s.screen().includes(" swb "), budgets.settle, "roster and the agent side by side");
	s.save("widened.txt", s.screen());
});

test("expanded details survive resizing an editor and split Deck through its narrow threshold", async () => {
	s = scenario("phase5", "resize-details");
	config(s, 'editor = "cat -v"');
	const [id] = (await seed(s, { turns: ["resize-details"] })) as [string];
	s.swb("drive", "start", "--size", "80x30", "--theme", "tokyo-night");
	await cursorTo(s, id);
	s.keys("i");
	await until(() => s.screen().includes("Organize"), budgets.settle, "expanded details");
	for (const view of ["e", "v"]) {
		s.swb("drive", "resize", "175x48");
		await waitState(s, "wide Deck", (x) => !x.layout.rosterOnly);
		s.keys("Enter");
		await waitState(s, "session focused", (x) => x.focus !== "roster" && x.staged.kind === "live", budgets.ready);
		s.keys("M-a", view);
		await waitState(s, "editor focused", (x) => x.focus === "editor");
		s.keys("M-a", "h");
		await waitState(s, "roster focused", (x) => x.focus === "roster");
		if (view === "e") {
			await until(() => s.screen().includes("e editor"), budgets.settle, "editor view keeps its own label");
			expect(s.screen()).not.toContain("e agent");
		}
		for (const [size, width] of [
			["80x30", "80"],
			["40x15", "40"],
		] as const) {
			s.swb("drive", "resize", size);
			await waitState(s, `responsive Deck at ${size}`, (x) => x.layout.width === Number(width) && x.layout.rosterOnly);
			await until(
				() => (width === "40" ? /╰ ↓ \d+ more · PgDn ─+╯/.test(s.screen()) : s.screen().includes("Organize")),
				budgets.settle,
				"full-width details, with a border paging hint when clipped",
			);
			expect(s.screen()).not.toContain("Bun v");
			expect(s.tmux(s.servers.sessions, "display", "-p", "-t", "=deck:.0", "#{pane_width}")).toBe(width);
		}
	}
});

test("every swb attaches its terminal to the one Deck: swb open in one moves it in all, keys from any reach it, and q leaves from the one that typed it", async () => {
	s = scenario("phase5", "one-deck");
	const [a, b] = (await seed(s, { turns: ["a"] }, { turns: ["b"] })) as [string, string];
	s.swb("drive", "start");
	await cursorTo(s, a);
	const two = terminal(s, "two", "swb");
	const three = terminal(s, "three", `swb open ${b}`);
	await two.ready();
	await three.ready();
	expect([two.attached(), three.attached()]).toEqual([true, true]);
	await waitState(s, "the Deck on b, from terminal three", (x) => x.cursor === b);

	two.keys("Enter");
	await waitState(
		s,
		"b live, from terminal two",
		(x) => x.staged.id === b && x.staged.kind === "live" && x.focus === "stage",
		budgets.ready,
	);
	const since = Date.now();
	three.keys("-l", "reply typed from three", "Enter");
	await replied(s, b, "typed from three", "the turn typed from terminal three", since);
	await until(
		() => {
			const one = s.screen().trimEnd();
			return two.screen().trimEnd() === one && three.screen().trimEnd() === one;
		},
		budgets.settle,
		"every terminal showing the Deck alike",
	);
	s.save("drive.txt", s.screen());

	// q takes the terminal that typed it off the Deck, though another typed a moment before.
	two.keys("M-a", "h");
	await waitState(s, "the roster focused", (x) => x.focus === "roster");
	three.keys("k");
	await waitState(s, "k from terminal three", (x) => x.cursor !== b);
	two.keys("q");
	await until(() => !two.attached(), budgets.settle, "terminal two off the Deck");
	expect(three.attached()).toBe(true);

	// The Deck is watched while any terminal on it is focused, and by nobody once the last focused one leaves.
	s.swb("drive", "focus", "out");
	await Bun.sleep(500);
	expect(state(s).terminalFocused).toBe(true);
	three.keys("M-a", "q");
	await until(() => !three.attached(), budgets.settle, "terminal three off the Deck");
	await waitState(s, "no focused terminal", (x) => !x.terminalFocused);
	s.swb("drive", "focus", "in");
	await waitState(s, "the drive terminal focused", (x) => x.terminalFocused);
});

test("a working session's frames reach the terminal synchronized through both tmux layers, with nothing drawn outside one", async () => {
	s = scenario("phase2", "synchronized");
	s.swb("drive", "start", "--", "new");
	await waitState(s, "the new agent live with the keyboard", (x) => x.staged.kind === "live" && x.focus === "stage", budgets.ready);
	// What the Deck writes to the terminal, while the agent's spinner redraws through both tmux servers.
	const stream = join(s.root, "terminal.bin");
	s.tmux(s.servers.drive, "pipe-pane", "-O", "-t", "=drive:", `cat > ${stream}`);
	s.keys("-l", "hold sync", "Enter");
	await until(() => s.signal("sync.entered") !== "", budgets.settle, "the held turn");
	await Bun.sleep(1500);
	release(s, "sync");
	await until(() => s.screen().includes("released sync"), budgets.settle, "the turn's end");
	s.tmux(s.servers.drive, "pipe-pane", "-t", "=drive:");
	const bytes = readFileSync(stream, "latin1");
	const esc = String.fromCharCode(27);
	const frames = bytes.match(new RegExp(`${esc}\\[\\?2026h`, "g"))?.length ?? 0;
	// Codex writes a frame in several writes, so tmux can end its own frame mid-way and then move and show the cursor
	// outside one: harmless, as long as nothing is drawn there.
	const outside = bytes
		.replace(new RegExp(`${esc}\\[\\?2026h[\\s\\S]*?${esc}\\[\\?2026l`, "g"), "")
		.replace(new RegExp(`${esc}\\[[0-9;?]*[A-Za-z]|\\x0f`, "g"), "");
	expect(frames).toBeGreaterThan(5);
	expect(outside).toBe("");
});
