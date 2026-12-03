import { afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { DeckState } from "../../packages/cli/src/deck/protocol.ts";
import {
	click,
	config,
	cursorTo,
	entry,
	headerRows,
	launched,
	launchTry,
	pickNew,
	piSessions,
	reply,
	seed,
	sessionRows,
	state,
	waitState,
} from "./harness/deck.ts";
import { budgets, git, type Scenario, scenario, until } from "./harness/index.ts";
import { panes, prefixKeys, started } from "./harness/views.ts";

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

test("shifted xterm keys open Deck help without treating Ctrl+A as archive", async () => {
	s = scenario("phase4", "xterm-keys");
	const [id] = (await seed(s, { turns: ["keep me open"] })) as [string];
	s.swb("drive", "start");
	await cursorTo(s, id);
	// Inject the reports into the roster's tty so tmux doesn't translate them into a different key protocol.
	s.tmux(s.servers.sessions, "send-keys", "-t", "=deck:.0", "-l", "\x1b[27;5;97~\x1b[27;2;63~");
	await until(() => s.screen().includes("Start here"), budgets.settle, "Deck help opened by xterm Shift+?");
	expect(entry(s, id).open).toBe(true);
});

test("the roster holds roster_width, or a dragged width, through resizes; clicking a sleeping session's Stage or splitting it wakes pi", async () => {
	s = scenario("phase4", "roster-width-wake");
	config(s, 'editor = "cat -v"\nroster_width = "25%"');
	const live = await started(s, "--size", "200x50", "--", "new");
	const id = live.staged.id as string;
	expect(panes(s)[0]?.width).toBe(50);
	s.swb("drive", "resize", "240x50");
	await waitState(s, "240 columns", (x) => x.layout.width === 240);
	await until(() => panes(s)[0]?.width === 60, budgets.settle, `a 60-column roster, not ${panes(s)[0]?.width}`);
	s.save("240-cols.txt", s.screen());
	s.tmux(s.servers.sessions, "resize-pane", "-t", "=deck:.0", "-x", "80");
	await Bun.sleep(300);
	s.swb("drive", "resize", "200x50");
	await waitState(s, "200 columns", (x) => x.layout.width === 200);
	await until(() => panes(s)[0]?.width === 80, budgets.settle, `the dragged 80 columns kept, not ${panes(s)[0]?.width}`);
	s.save("dragged-200-cols.txt", s.screen());

	await prefixKeys(s, "M-a", "h", "the roster focused", (x) => x.focus === "roster");
	s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(live.staged.host as string));
	await waitState(s, "pi exited", (x) => x.staged.kind === "exited");
	s.save("exited.txt", s.screen());
	s.swb("drive", "click", "120", "20");
	await waitState(s, "woken by the click", (x) => x.staged.kind === "live" && x.focus === "stage", budgets.piReady);
	s.save("clicked-awake.txt", s.screen());

	await prefixKeys(s, "M-a", "h", "the roster focused", (x) => x.focus === "roster");
	const again = state(s);
	s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(again.staged.host as string));
	await waitState(s, "exited again", (x) => x.staged.kind === "exited" && x.staged.id === id);
	s.keys("M-a", "v");
	await waitState(s, "split and woken", (x) => x.staged.kind === "live" && x.layout.split, budgets.piReady);
	s.save("split-awake.txt", s.screen());
});

test("by default a highlighted row starts nothing; wake_on_highlight starts pi 500 ms after the cursor lands", async () => {
	s = scenario("phase4", "wake-on-highlight");
	const [a, b] = (await seed(s, { turns: ["a"] }, { turns: ["b"] })) as [string, string];
	s.swb("drive", "start");
	await cursorTo(s, a);
	await cursorTo(s, b);
	await Bun.sleep(1500);
	expect(state(s)).toMatchObject({ waking: [], staged: { id: b, kind: "dormant" } });
	expect(piSessions(s)).toEqual([]);
	s.swb("drive", "stop");

	config(s, "wake_on_highlight = true");
	s.swb("drive", "start");
	await cursorTo(s, a);
	await waitState(s, "a live", (x) => x.staged.id === a && x.staged.kind === "live", budgets.piReady);
	const t0 = Date.now();
	await cursorTo(s, b);
	const at = Date.now();
	await waitState(s, "b waking", (x) => x.waking.some((w) => w.id === b) || (x.staged.id === b && x.staged.kind === "live"), 3000);
	const waited = Date.now() - t0;
	expect(waited).toBeGreaterThanOrEqual(450 - (at - t0));
	expect(waited).toBeLessThan(1500);
	await waitState(s, "b live", (x) => x.staged.id === b && x.staged.kind === "live", budgets.piReady);
	expect(entry(s, b).live).toBe(true);
	s.save("eager.txt", s.screen());
});

test("M-a M-a sends a literal M-a through to the Stage, and a rebound prefix takes over", async () => {
	s = scenario("phase4", "prefix");
	config(s, 'editor = "cat -v"');
	await started(s, "--", "new");
	await prefixKeys(s, "M-a", "e", "editor view", (x) => x.staged.view === "editor");
	s.keys("-l", "m1:", "M-a", "M-a", "Enter");
	await until(() => s.screen().includes("m1:^[a"), budgets.settle, "a literal M-a in cat -v");
	s.save("literal-m-a.txt", s.screen());
	s.swb("drive", "stop");

	config(s, 'editor = "cat -v"\n[keys]\nprefix = "C-b"\n');
	s.swb("drive", "start");
	await waitState(s, "the editor on the Stage", (x) => x.staged.view === "editor");
	s.keys("Enter");
	await waitState(s, "editor focus", (x) => x.focus === "editor");
	s.keys("-l", "m2:", "C-b", "C-b", "M-a", "Enter");
	await until(() => s.screen().includes("m2:^B^[a"), budgets.settle, "a literal C-b, and M-a passing straight through");
	await prefixKeys(s, "C-b", "e", "pi view through C-b", (x) => x.staged.view === "agent");
	await prefixKeys(s, "C-b", "h", "roster through C-b", (x) => x.focus === "roster");
	s.save("rebound.txt", s.screen());
});

test("a bad config key fails loudly, naming the key", async () => {
	s = scenario("phase4", "bad-config");
	const cases: [string, string][] = [
		['colour = "dark"', "unknown key colour"],
		['[keys]\nbogus = "C-b"', "unknown key keys.bogus"],
		['wake_on_highlight = "eager"', "wake_on_highlight must be true or false"],
		['reap_after = "soon"', "reap_after must be a duration"],
	];
	const out: string[] = [];
	for (const [toml, message] of cases) {
		config(s, toml);
		const result = s.swbTry("ls");
		expect(result.code).not.toBe(0);
		expect(result.err).toContain(message);
		out.push(`$ cat config.toml\n${toml}\n$ swb ls\n${result.err}`);
	}
	s.save("errors.txt", out.join("\n"));
});

/** Each Group, or `(project)` for sessions directly under it, with its open sessions. */
function groups(st: DeckState): Record<string, string[]> {
	const out: Record<string, string[]> = {};
	for (const row of sessionRows(st)) {
		const label = row.group ?? "(project)";
		out[label] = [...(out[label] ?? []), row.id].sort();
	}
	return out;
}

/** The screen line a row of the open roster renders on: the list starts under the roster's label and top bar. */
function lineOf(st: DeckState, probe: (row: DeckState["rows"][number]) => boolean): number {
	return 1 + st.listTop + st.rows.findIndex(probe);
}

test("M-a / from the Group picker leaves it for the filter: what's typed filters, and the Group stays as it was", async () => {
	s = scenario("phase4", "name-then-filter");
	const [a] = (await seed(s, { turns: ["alpha"], title: "alpha" })) as [string];
	s.swb("drive", "start");
	await waitState(s, "the Deck up", (x) => x.ready);
	await cursorTo(s, a);
	s.keys("g");
	await waitState(s, "the Group picker", (x) => x.mode === "name");
	s.keys("M-a", "/");
	await waitState(s, "the filter", (x) => x.mode === "filter");
	s.keys("-l", "x");
	const st = await waitState(s, "x in the filter", (x) => x.filter === "x");
	expect(st.mode).toBe("filter");
	s.keys("Escape");
	await waitState(s, "the filter cleared", (x) => x.mode === "roster" && x.filter === "");
	expect(entry(s, a).group).toBeNull();
});

test("/ ranks sessions by their conversations and titles as session_search does, reading what's typed leniently", async () => {
	s = scenario("phase4", "filter-search");
	// Oldest first: the keeper's title says lighthouse, and only beta's conversation does.
	const [keeper, harbor, lighthouse] = (await seed(
		s,
		{ turns: ["gamma"], title: "lighthouse keeper" },
		{ turns: ["harbor"], title: "alpha" },
		{ turns: ["lighthouse"], title: "beta" },
	)) as [string, string, string];
	s.swb("drive", "start");
	await waitState(s, "the Deck up", (x) => x.ready);
	const shown = (st: DeckState) => sessionRows(st).map((row) => row.id);
	const search = async (text: string, what: string, probe: (ids: string[]) => boolean) => {
		s.keys("/");
		await waitState(s, "the search", (x) => x.mode === "filter");
		s.keys("-l", text);
		const st = await waitState(s, what, (x) => x.found.query === text && probe(shown(x)));
		s.save(`search-${text.replace(/[^\w-]+/g, "_")}.txt`, s.screen());
		s.keys("Escape");
		await waitState(s, "the search cleared", (x) => x.mode === "roster" && x.filter === "");
		return st;
	};

	// A match by title outranks a newer one by conversation, and the best takes the cursor.
	const best = await search("lighthouse", "the keeper, then beta", (ids) => ids.join() === [keeper, lighthouse].join());
	expect(best.cursor).toBe(keeper);
	expect(best.found).toEqual({ query: "lighthouse", total: 2, error: null });
	await search("alpha", "alpha by its title", (ids) => ids.join() === harbor);
	// No session has both words, so the search falls back to either, as session_search does.
	await search("harbor lighthouse", "either word", (ids) => ids.toSorted().join() === [harbor, lighthouse].toSorted().join());
	// Only what to leave out: everything else, newest first.
	await search("-lighthouse", "all but beta", (ids) => ids.join() === [harbor, keeper].join());
	// A quote not yet closed reads as a plain word, which matches as a prefix.
	const unclosed = await search('"light', "as light*", (ids) => ids.join() === [keeper, lighthouse].join());
	expect(unclosed.found.error).toBeNull();

	// Keeping a search, picking a session from it, and pressing Enter focuses it and clears the search.
	s.keys("/");
	await waitState(s, "the search again", (x) => x.mode === "filter");
	s.keys("-l", "lighthouse");
	await waitState(s, "lighthouse results", (x) => x.found.query === "lighthouse" && shown(x).join() === [keeper, lighthouse].join());
	s.keys("Enter");
	await waitState(s, "filter kept in roster", (x) => x.mode === "roster" && x.filter === "lighthouse");
	s.keys("j");
	await waitState(s, "beta highlighted in search", (x) => x.cursor === lighthouse);
	s.keys("Enter");
	const focused = await waitState(
		s,
		"beta focused and search cleared",
		(x) => x.filter === "" && x.mode === "roster" && x.focus === "stage" && x.cursor === lighthouse && x.staged.id === lighthouse,
		budgets.piReady,
	);
	expect(shown(focused).toSorted()).toEqual([keeper, harbor, lighthouse].toSorted());
});

test("f picks one lens, a Group across Projects or what needs me, by key or mouse; ! is needs me; a new Deck keeps it", async () => {
	s = scenario("phase4", "lenses");
	const other = join(s.root, "other");
	mkdirSync(other);
	const here = await launched(s, "reply here review", { cwd: s.project, title: "here review", group: "review" });
	const loose = await launched(s, "reply here loose", { cwd: s.project, title: "here loose" });
	const there = await launched(s, "reply there review", { cwd: other, title: "there review", group: "Review" });
	const { out } = await launchTry(s, "fail boom", { cwd: other, title: "there broken", group: "triage-the-flaky-integration-suite" });
	const broken = (JSON.parse(out) as { output: { id: string } }).output.id;
	await until(() => entry(s, broken)?.errored && entry(s, broken).activity === "idle", budgets.piReady, "the broken turn errored");
	s.swb("drive", "start");
	await waitState(s, "every session", (x) => x.ready && x.focus === "roster" && sessionRows(x).length === 4);
	const ids = (x: DeckState) =>
		sessionRows(x)
			.map((r) => r.id)
			.sort();
	const projects = (x: DeckState) => [...new Set(headerRows(x).map((r) => r.project))].sort();
	const highlighted = (x: DeckState) => x.lensPicker?.choices[x.lensPicker.choice];

	// The picker opens on the cursor's Group, so f ⏎ shows it. A Group is named per Project, so "Review" in the other
	// Project is the same one.
	await cursorTo(s, here);
	s.keys("f");
	let st = await waitState(s, "the picker on review", (x) => x.mode === "lens" && highlighted(x) === "review");
	expect(st.lensPicker?.choices).toEqual(["all sessions", "needs me", "review", "triage-the-flaky-integration-suite"]);
	s.save("lens-picker.txt", s.screen());
	s.keys("Enter");
	st = await waitState(s, "review, in both Projects", (x) => x.lens.group === "review" && ids(x).join() === [here, there].sort().join());
	expect(projects(st)).toEqual(["other", "project"]);
	expect(st.rows.some((r) => r.kind === "section" && r.label === "Operators")).toBe(false);
	s.save("group-lens.txt", s.screen());

	// One lens at a time: ! takes review's place.
	s.keys("!");
	st = await waitState(s, "needs me alone", (x) => x.lens.group === null && x.lens.needs && ids(x).join() === broken);
	expect(st.cursor).toBe(broken);

	// By mouse: the lens's name reopens the picker on it, what's typed narrows it, its ✕ shows every session, and the
	// top bar's f lens opens it too.
	click(s, "needs me");
	await waitState(s, "the picker on needs me", (x) => x.mode === "lens" && highlighted(x) === "needs me");
	s.keys("-l", "tri");
	await waitState(s, "narrowed to triage", (x) => x.lensPicker?.choices.join() === "triage-the-flaky-integration-suite");
	s.keys("Enter");
	await waitState(s, "triage", (x) => x.lens.group === "triage-the-flaky-integration-suite" && ids(x).join() === broken);
	// A long name takes the lens's place in the top bar cut short, beside help and Settings, on the bar's one row.
	const bar = s.screen().split("\n")[1] as string;
	expect(bar).toContain("/ search  triage-");
	expect(bar).toContain("…");
	expect(bar).toContain(", settings");
	expect(state(s).listTop).toBe(1);
	click(s, "✕");
	await waitState(s, "every session", (x) => x.lens.group === null && !x.lens.needs && ids(x).length === 4);
	click(s, "f lens");
	await waitState(s, "the picker by mouse", (x) => x.mode === "lens");
	s.keys("Escape");
	await waitState(s, "closed, still every session", (x) => x.mode === "roster" && ids(x).length === 4);
	s.keys("!");
	await waitState(s, "needs me again", (x) => x.lens.needs && ids(x).join() === broken);

	// / searches everything, whatever the lens, and esc comes back to it; another esc clears the lens.
	s.keys("/");
	s.keys("-l", "loose");
	await waitState(s, "a search past the lens", (x) => x.found.query === "loose" && x.cursor === loose);
	// Kept search: first esc clears the search and returns to the lens, second esc clears the lens.
	s.keys("Enter");
	await waitState(s, "search kept", (x) => x.mode === "roster" && x.filter === "loose");
	s.keys("Escape");
	st = await waitState(s, "the lens back", (x) => x.filter === "" && x.lens.needs && ids(x).includes(broken));
	expect(st.cursor).toBe(loose);
	expect(ids(st)).toEqual([broken, loose].sort());
	await cursorTo(s, broken);
	await waitState(s, "the search's pick gone with the cursor", (x) => ids(x).join() === broken);
	// Cursor movement opens a Peek: esc closes the Peek first, then clears the lens.
	await waitState(s, "peek open on broken", (x) => x.peek?.id === broken);
	s.keys("Escape");
	await waitState(s, "esc closes peek, lens stays", (x) => x.peek === null && x.lens.needs && ids(x).join() === broken);
	s.keys("Escape");
	await waitState(s, "esc clears the lens", (x) => x.lens.group === null && !x.lens.needs && ids(x).length === 4);
	// Esc also clears a Group lens directly when no Peek or search is open.
	await cursorTo(s, here);
	s.keys("f");
	await waitState(s, "the picker on review again", (x) => x.mode === "lens" && highlighted(x) === "review");
	s.keys("Enter");
	await waitState(s, "review lens back", (x) => x.lens.group === "review" && ids(x).join() === [here, there].sort().join());
	s.keys("Escape");
	await waitState(s, "esc clears the Group lens", (x) => x.lens.group === null && !x.lens.needs && ids(x).length === 4);
	s.keys("!");
	await waitState(s, "needs me restored for restart check", (x) => x.lens.needs && ids(x).join() === broken);

	// A new Deck opens on the lens it was left with.
	await Bun.sleep(1000);
	s.swb("drive", "stop");
	s.swb("drive", "start");
	await waitState(s, "the lens kept", (x) => x.ready && x.lens.needs && ids(x).join() === broken);
	s.keys("M-a", "!");
	await waitState(s, "M-a ! shows every session again", (x) => !x.lens.needs && ids(x).length === 4);
});

test("m names a session's Group, n joins it; dragging moves it between Groups, and a Group lives only as long as its sessions", async () => {
	s = scenario("phase4", "groups");
	const worktree = join(s.root, "project-wt");
	git(s, s.project, "init", "-q", "-b", "main");
	git(s, s.project, "commit", "-q", "--allow-empty", "-m", "init");
	git(s, s.project, "worktree", "add", "-q", "-b", "wt", worktree);
	const [a, b] = (await seed(s, { turns: ["one"], title: "alpha" }, { turns: ["two"], title: "bravo" })) as [string, string];
	const w = (await started(s, "--", "new", "--cwd", worktree)).staged.id as string;
	s.keys("M-a", "h");
	const sorted = (...ids: string[]) => ids.sort();
	// A worktree's session sits with the rest of its Project.
	await waitState(s, "one Project", (x) => x.focus === "roster" && Bun.deepEquals(groups(x), { "(project)": sorted(a, b, w) }));
	s.save("project.txt", s.screen());
	s.save("project.ansi", s.swb("drive", "capture", "--ansi"));

	await cursorTo(s, a);
	s.keys("g");
	await waitState(s, "naming", (x) => x.mode === "name");
	// The form sits in the roster under its row, so it uses the terminal cursor rather than drawing a caret.
	s.keys("-l", "review");
	const nameLine = () =>
		s
			.swb("drive", "capture", "--ansi")
			.split("\n")
			.find((line) => line.includes("/ review"));
	await until(() => nameLine() !== undefined, budgets.settle, "the name typed");
	expect(nameLine()).not.toContain("\x1b[7m");
	expect(s.tmux(s.servers.drive, "display", "-p", "#{cursor_flag}")).toBe("1");
	s.swb("drive", "resize", "80x30");
	await waitState(s, "the inline Group form", (x) => x.layout.rosterOnly);
	await until(() => nameLine() !== undefined && !nameLine()?.includes("\x1b[7m"), budgets.settle, "the inline caret");
	expect(nameLine()).not.toContain("\x1b[7m");
	expect(s.tmux(s.servers.drive, "display", "-p", "#{cursor_flag}")).toBe("1");
	s.keys("Enter");
	let st = await waitState(s, "alpha in review", (x) => groups(x).review?.join() === a && x.mode === "roster");
	expect(groups(st)).toEqual({ review: [a], "(project)": sorted(b, w) });
	await until(() => entry(s, a).group === "review", budgets.settle, "a's Group review in the db");
	s.swb("drive", "resize", "140x40");
	await waitState(s, "the Stage beside the roster", (x) => !x.layout.rosterOnly);
	s.save("named.ansi", s.swb("drive", "capture", "--ansi"));

	const bravo = lineOf(st, (r) => r.kind === "session" && r.id === b);
	const alpha = lineOf(st, (r) => r.kind === "session" && r.id === a);
	expect(s.screen().split("\n")[bravo]?.slice(0, 30)).toContain("bravo");
	s.swb("drive", "drag", "8", `${bravo}`, "8", `${alpha}`, "--hold");
	await waitState(s, "review lit as the drop", (x) => x.drop?.group === "review");
	await until(() => s.screen().includes("⇢ into review"), budgets.settle, "the drop hint");
	// The carried session stays where it was, hollowed out.
	expect(s.screen().split("\n")[bravo]).toMatch(/┆\s+◌ bravo/);
	s.save("dragging.ansi", s.swb("drive", "capture", "--ansi"));
	s.swb("drive", "release", "8", `${alpha}`);
	st = await waitState(s, "bravo dropped into review", (x) => groups(x).review?.length === 2 && x.drop === null);
	expect(groups(st)).toEqual({ review: sorted(a, b), "(project)": [w] });
	await until(() => entry(s, b).group === "review", budgets.settle, "b's Group review in the db");
	s.save("dropped.ansi", s.swb("drive", "capture", "--ansi"));

	const operators = lineOf(st, (r) => r.kind === "section" && r.label === "Operators");
	const from = lineOf(st, (r) => r.kind === "session" && r.id === b);
	s.swb("drive", "drag", "8", `${from}`, "8", `${operators}`, "--hold");
	await until(() => s.screen().includes("✗ not here"), budgets.settle, "the refusal hint");
	expect(state(s).drop).toBeNull();
	s.save("refused.ansi", s.swb("drive", "capture", "--ansi"));
	s.swb("drive", "release", "8", `${operators}`);
	st = await waitState(s, "the refusal toast", (x) => x.toasts.some((t) => t.text.includes("nothing moved")));
	expect(groups(st)).toEqual({ review: sorted(a, b), "(project)": [w] });

	const project = lineOf(st, (r) => r.kind === "header" && r.group === null);
	s.swb("drive", "drag", "8", `${from}`, "8", `${project}`);
	st = await waitState(s, "bravo back under its Project", (x) => groups(x)["(project)"]?.includes(b) === true);
	expect(groups(st)).toEqual({ review: [a], "(project)": sorted(b, w) });
	await until(() => entry(s, b).group === null, budgets.settle, "b out of its Group in the db");

	// The picker narrows to the Project's Groups as I type, offering a new one until a name matches exactly.
	await cursorTo(s, b);
	s.keys("g");
	await waitState(s, "picking", (x) => x.mode === "name");
	await until(() => s.screen().includes("(no Group)"), budgets.settle, "the picker, no Group first");
	s.keys("-l", "rev");
	await until(() => s.screen().includes('+ new "rev"'), budgets.settle, "a new Group offered");
	s.save("picker.ansi", s.swb("drive", "capture", "--ansi"));
	s.keys("Enter");
	st = await waitState(s, "bravo picked into review", (x) => groups(x).review?.length === 2 && x.mode === "roster");
	await until(() => entry(s, b).group === "review", budgets.settle, "b's Group review in the db");
	await cursorTo(s, b);
	s.keys("g");
	await waitState(s, "picking again", (x) => x.mode === "name");
	await until(() => s.screen().includes("(no Group)"), budgets.settle, "the Group choices drawn");
	click(s, "(no Group)");
	st = await waitState(
		s,
		"bravo clicked back under its Project",
		(x) => groups(x)["(project)"]?.includes(b) === true && x.mode === "roster",
	);
	await until(() => entry(s, b).group === null, budgets.settle, "b out of its Group in the db");

	s.swb("archive", a);
	await waitState(s, "review gone with its last session", (x) => !x.rows.some((r) => r.kind === "header" && r.group === "review"));
	s.swb("unarchive", a);
	await waitState(s, "review back with it", (x) => groups(x).review?.join() === a);

	await cursorTo(s, a);
	s.keys("k");
	await waitState(s, "on the review header", (x) => x.rows[x.cursorRow]?.kind === "header");
	s.keys("g");
	await waitState(s, "renaming", (x) => x.mode === "name");
	s.keys("C-u", "-l", "triage", "Enter");
	st = await waitState(s, "review renamed triage", (x) => groups(x).triage?.join() === a);
	const at = st.rows[st.cursorRow];
	expect(at?.kind === "header" && at.group).toBe("triage");
	await until(() => entry(s, a).group === "triage", budgets.settle, "a's Group triage in the db");
	s.save("renamed.ansi", s.swb("drive", "capture", "--ansi"));

	await pickNew(s);
	const joined = await waitState(
		s,
		"a new pi from the triage header",
		(x) => x.staged.kind === "live" && x.focus === "stage",
		budgets.piReady,
	);
	const n = joined.staged.id as string;
	await waitState(s, "the provisional row in triage", (x) => groups(x).triage?.includes(n) === true);
	await reply(s, "joined");
	await until(() => entry(s, n)?.group === "triage", budgets.settle, "the new session's Group written once it has a row");
	expect(entry(s, n).cwd).toBe(entry(s, a).cwd);
	s.save("joined.ansi", s.swb("drive", "capture", "--ansi"));
});
