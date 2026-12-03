import { afterEach, expect, test } from "bun:test";
import { harnessName } from "../../packages/shared/src/mailbox.ts";
import { closeDeck, config, cursorTo, entry, seed, state, waitState } from "./harness/deck.ts";
import { AGENT, budgets, type Scenario, scenario, until } from "./harness/index.ts";
import { type Pane, panes, prefixKeys, savedView, started } from "./harness/views.ts";

let s: Scenario;

afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
		s.save(
			"final-tmux.txt",
			s.tmux(s.servers.sessions, "list-sessions", "-F", "#{session_name} #{session_attached} #{@swb_kind} #{@swb_dir}"),
		);
	} catch {}
	await s.cleanup();
});

function activePane(s: Scenario): number {
	return (panes(s).find((p) => p.active) as Pane).index;
}

type Box = { id: string; left: number; top: number; width: number; height: number };

function boxes(s: Scenario): Box[] {
	return s
		.tmux(
			s.servers.sessions,
			"list-panes",
			"-t",
			"=deck:",
			"-f",
			"#{!:#{pane_floating_flag}}",
			"-F",
			"#{pane_id} #{pane_left} #{pane_top} #{pane_width} #{pane_height}",
		)
		.split("\n")
		.map((line) => line.split(" "))
		.map(([id, ...n]) => {
			const [left, top, width, height] = n.map(Number) as [number, number, number, number];
			return { id: id as string, left, top, width, height };
		});
}

function shells(s: Scenario): string[] {
	return s
		.tmux(s.servers.sessions, "list-sessions", "-F", "#{session_name}\t#{@swb_kind}")
		.split("\n")
		.filter((line) => line.endsWith("\tshell"));
}

test("M-a v splits the Stage equally between editor and the agent; M-a h and l walk all three panes; the split follows the session", async () => {
	s = scenario("phase4", "split");
	config(s, 'editor = "cat -v"');
	const [other] = (await seed(s, { turns: ["other"] })) as [string];
	const live = await started(s, "--size", "200x50", "--", "new");
	const id = live.staged.id as string;

	const st = await prefixKeys(s, "M-a", "v", "split", (x) => x.layout.split && x.staged.view === "split");
	expect(st.staged.savedView).toBe("split");
	const [roster, editor, agent] = panes(s) as [Pane, Pane, Pane];
	expect(panes(s).length).toBe(3);
	expect(roster.width).toBe(42);
	expect(Math.abs(editor.width - agent.width)).toBeLessThanOrEqual(1);
	// Even from the agent view with the keyboard on the agent, splitting means I want to look at the editor.
	await until(() => activePane(s) === 1, budgets.settle, "the keyboard on the editor");
	await waitState(s, "focus on the editor", (x) => x.focus === "editor");
	await until(() => s.screen().includes("hello"), budgets.settle, "the agent redrawn at its new width");
	s.save("split.txt", s.screen());

	const walk: [string, number][] = [
		["h", 0],
		["h", 0],
		["l", 1],
		["l", 2],
		["l", 2],
	];
	for (const [key, want] of walk) {
		s.keys("M-a", key);
		await until(() => activePane(s) === want, budgets.settle, `M-a ${key} to pane ${want}`);
		await waitState(s, `focus on ${want}`, (x) => x.focus === ["roster", "editor", "stage"][want]);
	}

	s.keys("M-a", "Tab");
	await until(() => activePane(s) === 0, budgets.settle, "M-a Tab to the roster");
	s.keys("M-a", "Tab");
	await until(() => activePane(s) === 2, budgets.settle, "M-a Tab back to the agent, not the editor");
	s.keys("M-a", "h", "M-a", "h");
	await waitState(s, "roster", (x) => x.focus === "roster");
	const hidden = await prefixKeys(s, "M-a", "z", "M-a z hides the roster", (x) => x.layout.rosterHidden && x.focus === "stage");
	const [shownEditor, shownAgent] = panes(s) as [Pane, Pane];
	expect(panes(s).length).toBe(2);
	expect(shownEditor.width + shownAgent.width + 1).toBe(200);
	expect(activePane(s)).toBe(1);
	expect(hidden.layout.split).toBe(true);
	s.save("split-hidden.txt", s.screen());
	await prefixKeys(s, "M-a", "h", "M-a h to the editor", (x) => x.focus === "editor");
	await prefixKeys(s, "M-a", "h", "M-a h past the editor shows the roster", (x) => !x.layout.rosterHidden && x.focus === "roster");
	expect(panes(s).map((p) => p.index)).toEqual([0, 1, 2]);
	expect((panes(s)[0] as Pane).width).toBe(42);
	expect(activePane(s)).toBe(0);
	await cursorTo(s, other);
	const away = await waitState(s, "the other session alone", (x) => x.staged.id === other && !x.layout.split);
	expect(away.staged).toMatchObject({ view: "agent", savedView: "agent" });
	expect(panes(s).length).toBe(2);
	await cursorTo(s, id);
	await waitState(s, "split again", (x) => x.staged.id === id && x.layout.split && x.staged.view === "split");
	expect(panes(s).length).toBe(3);
	s.save("split-restored.txt", s.screen());

	s.keys("Enter", "M-a", "h");
	await waitState(s, "keyboard on the editor", (x) => x.focus === "editor");
	s.keys("M-a", "v");
	const toEditor = await waitState(s, "split left for the editor", (x) => !x.layout.split && x.staged.view === "editor");
	expect(toEditor).toMatchObject({ focus: "editor", staged: { savedView: "editor" } });
	expect(panes(s).length).toBe(2);
	s.save("left-for-editor.txt", s.screen());
	s.keys("M-a", "v");
	await waitState(s, "split from the editor, keyboard on the editor", (x) => x.layout.split && x.focus === "editor");
	s.keys("M-a", "l", "M-a", "v");
	const toAgent = await waitState(s, "split left for the agent", (x) => !x.layout.split && x.staged.view === "agent");
	expect(toAgent).toMatchObject({ focus: "stage", staged: { savedView: "agent" } });
	await until(() => s.screen().includes("hello"), budgets.settle, "the agent full width");
	s.save("left-for-agent.txt", s.screen());
});

test("split's divider sits at agent_width; a drag shows a notch at its column and keeps the session's own, a release near it snaps back, and a double-click or M-a = resets it", async () => {
	s = scenario("phase4", "split-width");
	config(s, 'editor = "cat -v"\nagent_width = 60');
	const [other] = (await seed(s, { turns: ["other"] })) as [string];
	const live = await started(s, "--size", "240x50", "--", "new");
	const id = live.staged.id as string;
	await prefixKeys(s, "M-a", "v", "split", (x) => x.layout.split && x.staged.view === "split");
	/** The columns right of the divider, and the divider's own column. */
	const split = () => {
		const [, editor] = boxes(s) as [Box, Box];
		const window = Number(s.tmux(s.servers.sessions, "display", "-p", "-t", "=deck:", "#{window_width}"));
		return { agent: window - editor.left - editor.width - 1, divider: editor.left + editor.width };
	};
	const dragged = () => s.query<{ agent_cols: number | null }>("SELECT agent_cols FROM marks WHERE session_id = ?", id)[0]?.agent_cols;
	const top = () => s.screen().split("\n")[0] as string;
	await until(() => split().agent === 60, budgets.settle, `a 60-column agent, not ${split().agent}`);
	const home = split().divider;
	expect(home).toBe(240 - 60 - 1);
	expect(top()).not.toContain("┰");

	// Held mid-drag, the notch marks agent_width's column in the Deck's top edge, in place of the agent's label, and not
	// over the shell below it.
	await prefixKeys(s, "M-a", "s", "the shell below the agent", (x) => x.layout.shell === "below");
	s.swb("drive", "drag", String(home), "20", String(home - 30), "20", "--hold");
	await until(() => top()[home] === "┰", budgets.settle, `the notch at column ${home}:\n${top()}`);
	expect(top()).not.toMatch(new RegExp(` ${AGENT} `));
	expect(top()).toMatch(/ editor /);
	expect(s.screen().split("\n").slice(1).join("\n")).not.toContain("┰");
	s.save("dragging.txt", s.screen());
	// Let go a few columns past where the divider stopped, over the agent rather than the border.
	s.swb("drive", "release", String(home - 25), "20");
	await until(() => dragged() === 90, budgets.settle, `the session keeps 90 columns, not ${dragged()}`);
	expect(split().agent).toBe(90);
	await until(
		() => !top().includes("┰") && new RegExp(` ${AGENT} `).test(top()),
		budgets.settle,
		`the notch gone, the label back:\n${top()}`,
	);
	s.save("dragged.txt", s.screen());
	await prefixKeys(s, "M-a", "s", "the shell closed", (x) => x.layout.shell === null);

	// Another session follows agent_width; this one keeps its own through resizes.
	s.keys("M-a", "h", "M-a", "h");
	await waitState(s, "the roster", (x) => x.focus === "roster");
	await cursorTo(s, other);
	s.keys("M-a", "v");
	await waitState(s, "the other split", (x) => x.staged.id === other && x.staged.kind === "live" && x.layout.split, budgets.ready);
	await until(() => split().agent === 60, budgets.settle, `the other at agent_width, not ${split().agent}`);
	s.keys("M-a", "h", "M-a", "h");
	await waitState(s, "the roster", (x) => x.focus === "roster");
	await cursorTo(s, id);
	await waitState(s, "back, split", (x) => x.staged.id === id && x.layout.split);
	await until(() => split().agent === 90, budgets.settle, `its own 90 columns again, not ${split().agent}`);
	s.swb("drive", "resize", "300x50");
	await waitState(s, "300 columns", (x) => x.layout.width === 300);
	await until(() => split().agent === 90, budgets.settle, `90 columns kept through a resize, not ${split().agent}`);
	s.swb("drive", "resize", "240x50");
	await waitState(s, "240 columns", (x) => x.layout.width === 240);
	await until(() => split().agent === 90 && split().divider === home - 30, budgets.settle, `90 columns again, not ${split().agent}`);
	closeDeck(s);
	s.swb("drive", "start", "--size", "240x50");
	await cursorTo(s, id);
	await waitState(s, "split in a new Deck", (x) => x.staged.id === id && x.layout.split);
	await until(() => split().agent === 90, budgets.settle, `90 columns in a new Deck, not ${split().agent}`);

	// Let go 2 columns from agent_width's, it snaps back and forgets; 3 away, it keeps it. Each press waits out tmux's
	// double-click time, so it doesn't pair with the one before.
	await Bun.sleep(500);
	s.swb("drive", "drag", String(home - 30), "20", String(home + 2), "20");
	await until(() => dragged() === null && split().agent === 60, budgets.settle, `snapped back, not ${dragged()}, ${split().agent}`);
	await Bun.sleep(500);
	s.swb("drive", "drag", String(home), "20", String(home + 3), "20");
	await until(() => dragged() === 57 && split().agent === 57, budgets.settle, `kept 3 away, not ${dragged()}, ${split().agent}`);

	// A double-click on the divider resets it, and so does M-a =.
	await Bun.sleep(500);
	s.swb("drive", "click", String(home + 3), "20");
	s.swb("drive", "click", String(home + 3), "20");
	await until(
		() => dragged() === null && split().agent === 60,
		budgets.settle,
		`a double-click resets, not ${dragged()}, ${split().agent}`,
	);
	await Bun.sleep(500);
	s.swb("drive", "drag", String(home), "20", String(home - 20), "20");
	await until(() => dragged() === 80, budgets.settle, `80 kept, not ${dragged()}`);
	// A new agent_width leaves the session's own alone, until M-a = puts it back to the new one.
	config(s, 'editor = "cat -v"\nagent_width = 50');
	await until(
		() => s.tmux(s.servers.sessions, "show", "-gv", "@swb_notch") === String(240 - 50 - 1),
		budgets.settle,
		"agent_width 50 applied",
	);
	expect(split().agent).toBe(80);
	s.keys("M-a", "=");
	await until(() => dragged() === null && split().agent === 50, budgets.settle, `M-a = resets, not ${dragged()}, ${split().agent}`);
	s.save("reset.txt", s.screen());
});

test("split shows the agent alone below 160 columns and returns on widening, survives reopening the Deck, and waits for the agent to be live", async () => {
	s = scenario("phase4", "split-layout");
	config(s, 'editor = "cat -v"');
	const live = await started(s, "--size", "200x50", "--", "new");
	const id = live.staged.id as string;
	await prefixKeys(s, "M-a", "v", "split", (x) => x.layout.split);

	s.swb("drive", "resize", "150x50");
	const narrowed = await waitState(s, "the agent alone at 150", (x) => !x.layout.split && x.layout.width === 150);
	expect(narrowed.staged).toMatchObject({ view: "agent", savedView: "split" });
	expect(panes(s).length).toBe(2);
	s.save("150-cols.txt", s.screen());
	s.swb("drive", "resize", "200x50");
	await waitState(s, "split at 200", (x) => x.layout.split && x.staged.view === "split");

	closeDeck(s);
	s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(live.staged.host as string));
	await until(() => !entry(s, id).live, budgets.settle, "dormant");
	expect(savedView(s, id)).toBe("split");

	s.swb("drive", "start", "--size", "200x50");
	await cursorTo(s, id);
	const dormant = await waitState(s, "a dormant card in one pane", (x) => x.staged.kind === "dormant");
	expect(dormant.staged).toMatchObject({ view: "agent", savedView: "split" });
	expect(dormant.layout.split).toBe(false);
	expect(panes(s).length).toBe(2);
	s.save("dormant-split.txt", s.screen());
	s.keys("w");
	await waitState(s, "split once live", (x) => x.staged.kind === "live" && x.layout.split, budgets.ready);
	s.save("woke-split.txt", s.screen());

	s.keys("M-a", "h");
	await waitState(s, "roster", (x) => x.focus === "roster");
	s.swb("drive", "resize", "150x50");
	await waitState(s, "the agent alone at 150", (x) => !x.layout.split && x.layout.width === 150);
	s.keys("M-a", "v", "M-a", "v");
	const told = await waitState(
		s,
		"a split refusal, the keyboard on the agent",
		(x) => x.toasts.some((t) => t.text === `split needs 160 columns; showing ${harnessName(AGENT)}`) && x.focus === "stage",
	);
	expect(told.staged).toMatchObject({ view: "agent", savedView: "split" });
	await prefixKeys(s, "M-a", "h", "the roster focused", (x) => x.focus === "roster");

	s.swb("drive", "resize", "90x40");
	await waitState(s, "the roster alone at 90", (x) => x.layout.rosterOnly && !x.layout.split);
	expect(panes(s).length).toBe(2);
	await until(() => activePane(s) === 0 && !s.screen().includes("hello"), budgets.settle, "only the roster on screen");
	expect(s.tmux(s.servers.sessions, "display", "-p", "-t", "=deck:", "#{window_zoomed_flag}")).toBe("1");
	s.save("90-cols.txt", s.screen());

	s.swb("drive", "resize", "200x50");
	await waitState(s, "wide again", (x) => !x.layout.rosterOnly && x.layout.width === 200);
	await prefixKeys(s, "M-a", "z", "the roster hidden", (x) => x.layout.rosterHidden);
	s.swb("drive", "resize", "40x15");
	await waitState(s, "the roster back at 40", (x) => x.layout.rosterOnly && !x.layout.rosterHidden);
	expect(panes(s)[0]?.index).toBe(0);
	await prefixKeys(s, "M-a", "h", "the roster reachable at 40", (x) => x.focus === "roster");
	s.save("hidden-then-40-cols.txt", s.screen());
});

test("two M-a s before the shell is up take each other back, and neither waits forever", async () => {
	s = scenario("phase7", "shell-twice");
	await started(s, "--", "new");
	const toggle = () => Bun.spawn([`${s.bin}/swb`, "__deck", "shell"], { env: s.env, stdout: "ignore", stderr: "pipe" });
	const both = [toggle(), toggle()];
	const exited = await Promise.race([Promise.all(both.map((p) => p.exited)), Bun.sleep(budgets.settle).then(() => null)]);
	for (const p of both) p.kill();
	expect(exited).toEqual([0, 0]);
	await Bun.sleep(1000);
	expect(state(s).layout.shell).toBeNull();
	await prefixKeys(s, "M-a", "s", "a third shows it", (x) => x.layout.shell !== null && x.focus === "shell");
});

test("M-a s puts the directory's shell under the agent, right of the split editor; ctrl-hjkl walk the panes; M-a s and ctrl-d close it", async () => {
	s = scenario("phase7", "shell");
	config(s, 'editor = "cat -v"');
	await started(s, "--size", "200x50", "--", "new");
	await prefixKeys(s, "M-a", "v", "split", (x) => x.layout.split && x.focus === "editor");
	await prefixKeys(s, "M-a", "s", "the shell, with the keyboard", (x) => x.layout.shell === "below" && x.focus === "shell");
	const [roster, editor, agent, shell] = boxes(s) as [Box, Box, Box, Box];
	expect(boxes(s).length).toBe(4);
	expect(shell.left).toBe(agent.left);
	expect(shell.width).toBe(agent.width);
	expect(shell.top).toBe(agent.top + agent.height + 1);
	expect(editor.height).toBe(agent.height + shell.height + 1);
	expect(Math.abs(agent.height - shell.height)).toBeLessThanOrEqual(1);
	expect(roster.left).toBe(0);
	s.keys("-l", "echo shell-$((6*7)) in $PWD", "Enter");
	await until(() => s.screen().includes(`shell-42 in ${s.project}`), budgets.settle, "the shell in the session's directory");
	s.save("shell.txt", s.screen());
	s.save("shell.ansi", s.swb("drive", "capture", "--ansi"));

	// Every pane names itself on its top edge; with the prefix down, the others show the key that reaches them.
	const [top] = s.screen().split("\n");
	expect(top).toMatch(new RegExp(`swb.*editor.*${AGENT}`));
	s.keys("M-a");
	await until(
		() => new RegExp(`Tab +swb.*h +editor.*k +${AGENT}`).test(s.screen().split("\n")[0] ?? ""),
		budgets.settle,
		"the keys from the shell",
	);
	s.save("shell-prefix.txt", s.screen());
	s.keys("k");
	await waitState(s, "M-a k up to the agent", (x) => x.focus === "stage");
	await until(
		() => new RegExp(`swb.*editor.*${AGENT}`).test(s.screen().split("\n")[0] ?? "") && !/h +editor/.test(s.screen()),
		budgets.settle,
		"the keys gone once the prefix is spent, the names kept",
	);
	await prefixKeys(s, "M-a", "j", "M-a j down to the shell", (x) => x.focus === "shell");

	for (const [key, want] of [
		["C-k", "stage"],
		["C-j", "shell"],
		["C-h", "editor"],
		["C-h", "roster"],
		["C-h", "roster"],
		["C-l", "editor"],
	] as const) {
		s.keys(key);
		await waitState(s, `${key} to ${want}`, (x) => x.focus === want);
	}
	// From the roster, Tab and l go back to the pane I left, not the first one.
	s.keys("C-l", "C-j");
	await waitState(s, "shell", (x) => x.focus === "shell");
	await prefixKeys(s, "M-a", "Tab", "M-a Tab to the roster", (x) => x.focus === "roster");
	await prefixKeys(s, "M-a", "Tab", "M-a Tab back to the shell", (x) => x.focus === "shell");
	await prefixKeys(s, "M-a", "h", "M-a h", (x) => x.focus === "editor");
	await prefixKeys(s, "M-a", "h", "M-a h", (x) => x.focus === "roster");
	await prefixKeys(s, "M-a", "l", "M-a l back to the editor", (x) => x.focus === "editor");
	// Hidden and shown again, the roster still knows the pane it was left from, and says so; agent and the shell are two
	// moves away from it, so they show no key.
	await prefixKeys(s, "M-a", "z", "the roster hidden, the editor still focused", (x) => x.layout.rosterHidden && x.focus === "editor");
	await prefixKeys(s, "M-a", "h", "M-a h shows the roster and focuses it", (x) => !x.layout.rosterHidden && x.focus === "roster");
	s.keys("M-a");
	await until(() => /l +editor/.test(s.screen().split("\n")[0] ?? ""), budgets.settle, "l on the editor, the pane it was left from");
	expect(s.screen()).not.toMatch(new RegExp(`(h|j|k|l|Tab) +(${AGENT}|shell)\\b`));
	s.save("rejoined-prefix.txt", s.screen());
	s.keys("l");
	await waitState(s, "M-a l back to the editor after the roster rejoins", (x) => x.focus === "editor");

	s.keys("C-l", "C-j");
	await waitState(s, "shell", (x) => x.focus === "shell");
	await prefixKeys(s, "M-a", "s", "the shell hidden, the keyboard on the agent", (x) => x.layout.shell === null && x.focus === "stage");
	expect(boxes(s).length).toBe(3);
	expect(shells(s).length).toBe(1);
	await prefixKeys(s, "M-a", "s", "the same shell back", (x) => x.layout.shell === "below" && x.focus === "shell");
	await until(() => s.screen().includes("shell-42"), budgets.settle, "its scrollback kept");

	s.keys("C-d");
	await waitState(s, "ctrl-d closes it", (x) => x.layout.shell === null && x.layout.split);
	expect(boxes(s).length).toBe(3);
	await until(() => shells(s).length === 0, budgets.settle, "the shell's session gone");
	await prefixKeys(s, "M-a", "s", "a fresh shell", (x) => x.layout.shell === "below" && x.focus === "shell");
	expect(s.screen()).not.toContain("shell-42");
});

test("the shell opens beside a wide agent and below a tall one, keeps its side while it fits, takes the agent's place with room for neither, and shell_position fixes it", async () => {
	s = scenario("phase7", "shell-position");
	config(s, 'editor = "cat -v"');
	await started(s, "--size", "200x50", "--", "new");
	// The agent's pane is 157 × 50: 50 rows of cells twice as tall as wide come to less than 157 columns, so beside.
	let st = await prefixKeys(s, "M-a", "s", "the shell beside the agent", (x) => x.layout.shell === "beside" && x.focus === "shell");
	let [, agent, shell] = boxes(s) as [Box, Box, Box];
	expect(shell.top).toBe(agent.top);
	expect(shell.left).toBe(agent.left + agent.width + 1);
	expect(Math.min(agent.width, shell.width)).toBeGreaterThanOrEqual(60);
	s.keys("-l", "echo shell-$((6*7))", "Enter");
	await until(() => s.screen().includes("shell-42"), budgets.settle, "the shell answering");
	s.save("beside.txt", s.screen());

	// 90 rows would put a new shell below; this one keeps its side while it fits.
	s.swb("drive", "resize", "200x90");
	await until(() => (boxes(s)[2]?.height ?? 0) > 80, budgets.settle, "the Deck 90 rows tall");
	await Bun.sleep(500);
	st = state(s);
	expect(st.layout.shell).toBe("beside");
	expect(boxes(s).length).toBe(3);
	// 107 columns can't hold two 60-column halves, so it moves below, keeping the keyboard and its scrollback.
	s.swb("drive", "resize", "150x50");
	st = await waitState(s, "below at 150x50", (x) => x.layout.width === 150 && x.layout.shell === "below" && x.focus === "shell");
	[, agent, shell] = boxes(s) as [Box, Box, Box];
	expect(shell.left).toBe(agent.left);
	expect(shell.top).toBe(agent.top + agent.height + 1);
	await until(() => s.screen().includes("shell-42"), budgets.settle, "its scrollback kept");
	s.save("below-when-narrow.txt", s.screen());
	s.swb("drive", "resize", "200x50");
	await waitState(s, "still below at 200x50", (x) => x.layout.width === 200 && x.layout.shell === "below");
	// Hidden and shown again, it chooses afresh.
	await prefixKeys(s, "M-a", "s", "the shell hidden", (x) => x.layout.shell === null && x.focus === "stage");
	await prefixKeys(s, "M-a", "s", "beside again", (x) => x.layout.shell === "beside" && x.focus === "shell");

	// 77 columns and 15 rows split neither way: the shell takes agent's pane, keyboard and all.
	s.swb("drive", "resize", "120x15");
	st = await waitState(
		s,
		"replacing agent at 120x15",
		(x) => x.layout.width === 120 && x.layout.shell === "replace" && x.focus === "shell",
	);
	expect(boxes(s).length).toBe(2);
	s.keys("-l", "echo over-$((6*7))", "Enter");
	await until(() => s.screen().includes("over-42") && !s.screen().includes("hello"), budgets.settle, "the shell in the agent's place");
	expect(s.screen().split("\n")[0]).toMatch(/swb.*shell/);
	s.save("replace.txt", s.screen());
	// Room again, it splits agent once more, keeping the keyboard.
	s.swb("drive", "resize", "200x50");
	st = await waitState(s, "beside at 200x50", (x) => x.layout.width === 200 && x.layout.shell === "beside" && x.focus === "shell");
	expect(boxes(s).length).toBe(3);
	// A narrow Deck always has it replace agent, and M-a s still opens and closes it there.
	s.swb("drive", "resize", "90x40");
	await waitState(s, "replacing agent when narrow", (x) => x.layout.rosterOnly && x.layout.shell === "replace" && x.focus === "shell");
	await until(() => s.screen().includes("over-42"), budgets.settle, "the shell on a narrow Deck");
	await prefixKeys(s, "M-a", "s", "the shell hidden, the agent back", (x) => x.layout.shell === null && x.focus === "stage");
	await until(() => s.screen().includes("hello"), budgets.settle, "the agent back in its pane");
	await prefixKeys(s, "M-a", "s", "the shell replacing agent again", (x) => x.layout.shell === "replace" && x.focus === "shell");
	// In a short split, it takes agent's half and leaves the editor.
	s.swb("drive", "resize", "200x15");
	await waitState(s, "beside on a wide, short Deck", (x) => x.layout.width === 200 && x.layout.shell === "beside");
	st = await prefixKeys(
		s,
		"M-a",
		"v",
		"split, the shell replacing agent",
		(x) => x.layout.split && x.layout.shell === "replace" && x.focus === "editor",
	);
	expect(boxes(s).length).toBe(3);
	await prefixKeys(s, "M-a", "l", "M-a l to the shell", (x) => x.focus === "shell");
	s.save("replace-split.txt", s.screen());
	await prefixKeys(
		s,
		"M-a",
		"v",
		"split left for the shell's pane",
		(x) => !x.layout.split && x.layout.shell === "beside" && x.focus === "shell",
	);
	s.swb("drive", "resize", "200x50");
	await waitState(s, "still beside at 200x50", (x) => x.layout.width === 200 && x.layout.shell === "beside");
	// Splitting with the shell beside still halves the Stage, and the shell goes under the agent.
	st = await prefixKeys(s, "M-a", "v", "split, the shell below the agent", (x) => x.layout.split && x.layout.shell === "below");
	await until(() => boxes(s).length === 4, budgets.settle, "four panes");
	const [, splitEditor, splitAgent, splitShell] = boxes(s) as [Box, Box, Box, Box];
	expect(Math.abs(splitEditor.width - splitAgent.width)).toBeLessThanOrEqual(1);
	expect(splitShell.left).toBe(splitAgent.left);
	// tmux takes M-a l to whichever of the agent and the shell had the keyboard last.
	if ((await prefixKeys(s, "M-a", "l", "M-a l off the editor", (x) => x.focus !== "editor")).focus !== "shell")
		await prefixKeys(s, "M-a", "j", "M-a j to the shell", (x) => x.focus === "shell");
	st = await prefixKeys(
		s,
		"M-a",
		"v",
		"split left, the shell beside the agent with the keyboard",
		(x) => !x.layout.split && x.layout.shell === "beside" && x.focus === "shell",
	);
	const [, wholeAgent, wholeShell] = boxes(s) as [Box, Box, Box];
	expect(Math.abs(wholeAgent.width - wholeShell.width)).toBeLessThanOrEqual(1);

	config(s, 'editor = "cat -v"\nshell_position = "below"\n');
	await waitState(s, "shell_position below moves it", (x) => x.layout.shell === "below" && x.focus === "shell");
	s.swb("drive", "resize", "200x15");
	const told = await waitState(s, "beside where below can't fit", (x) => x.layout.width === 200 && x.layout.shell === "beside");
	expect(told.toasts.map((t) => t.text)).toContain("a shell below needs 21 rows; showing it beside");
	s.save("forced-fallback.txt", s.screen());
});
