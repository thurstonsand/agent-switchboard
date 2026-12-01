import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cursorTo, reply, state, waitState } from "../harness/deck.ts";
import { budgets, type Scenario, until } from "../harness/index.ts";
import { piScenario } from "./harness.ts";

let s: Scenario;
afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
	} catch {}
	await s.cleanup();
});

test("a pi too busy to redraw as it leaves the Stage comes back whole, though the terminal changed size since the next session left", async () => {
	s = piScenario("phase5", "busy-leaves");
	const settings = join(s.env.PI_CODING_AGENT_DIR as string, "settings.json");
	writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), tuiMode: "fullscreen" }));
	s.swb("drive", "start", "--", "new");
	await waitState(s, "the first pi", (x) => x.staged.kind === "live" && x.focus === "stage", budgets.ready);
	await reply(s, "leaving");
	const busy = state(s).staged;
	const other = join(s.root, "other");
	mkdirSync(other);
	s.swb("drive", "start", "--", "new", "--cwd", other);
	await waitState(s, "the second pi", (x) => x.staged.kind === "live" && x.staged.id !== busy.id, budgets.ready);
	const next = state(s).staged.id as string;
	s.keys("M-a", "h");
	await waitState(s, "the roster", (x) => x.focus === "roster");
	await cursorTo(s, busy.id as string);
	await waitState(s, "the first pi back", (x) => x.staged.id === busy.id && x.staged.kind === "live");
	// A row taller than the Stage the second pi left, whose window keeps that size while it's home.
	s.swb("drive", "resize", "140x41");
	const pane = s.pane(busy.host as string);
	const lastRow = () => {
		const height = Number(s.tmux(s.servers.sessions, "display", "-p", "-t", pane, "#{pane_height}"));
		return s.tmux(s.servers.sessions, "capture-pane", "-p", "-t", pane, "-S", `${height - 1}`);
	};
	await until(() => lastRow().includes("faux-1"), budgets.settle, "the footer on the taller Stage's last row");
	s.tmux(s.servers.sessions, "send-keys", "-t", pane, "-l", "/e2e-busy 2000");
	s.tmux(s.servers.sessions, "send-keys", "-t", pane, "Enter");
	await Bun.sleep(300);
	await cursorTo(s, next);
	await waitState(s, "the second pi staged", (x) => x.staged.id === next);
	await Bun.sleep(2500);
	await cursorTo(s, busy.id as string);
	await waitState(s, "the first pi staged again", (x) => x.staged.id === busy.id);
	await Bun.sleep(1000);
	s.save("returned.txt", s.tmux(s.servers.sessions, "capture-pane", "-p", "-t", pane));
	expect(lastRow()).toContain("faux-1");
});
