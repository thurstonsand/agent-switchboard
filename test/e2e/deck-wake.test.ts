import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DeckState, SessionStateRow } from "../../packages/cli/src/deck/protocol.ts";
import { host, type } from "./harness/agents.ts";
import { cursorTo, entry, launched, pickNew, reply, rowIndex, seed, sessionRows, state, waitState } from "./harness/deck.ts";
import { budgets, launchedId, release, type Scenario, scenario, until } from "./harness/index.ts";

let s: Scenario;

afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
		s.save("final-tmux.txt", s.tmux(s.servers.sessions, "list-sessions", "-F", "#{session_name} #{session_attached} #{@swb_kind}"));
	} catch {}
	await s.cleanup();
});

test("w wakes a dormant session to live while the keyboard stays in the roster", async () => {
	s = scenario("phase2", "wake");
	const [id] = (await seed(s, { turns: ["one"] })) as [string];
	s.swb("drive", "start");
	await cursorTo(s, id);
	expect(state(s).staged).toMatchObject({ id, kind: "dormant" });
	s.keys("w");
	const loading = await waitState(s, "loading", (x) => x.staged.kind === "loading", 2000);
	expect(loading.focus).toBe("roster");
	expect(loading.waking).toEqual([{ id, keyboardWaiting: false }]);
	s.save("loading.txt", s.screen());
	const up = await waitState(s, "live", (x) => x.staged.kind === "live", budgets.ready);
	expect(up.focus).toBe("roster");
	expect(entry(s, id).live).toBe(true);
	expect(s.signal("login-shell")).not.toBe("");
	s.save("live.txt", s.screen());

	s.keys("x");
	await waitState(s, "x stops it", (x) => x.staged.kind === "exited");
	await until(() => !entry(s, id).live, budgets.settle, "its agent gone");
	expect(entry(s, id)).toMatchObject({ open: true, cutOff: null });

	// A harness that never registers would read as starting for good; x calls it off.
	mkdirSync(join(s.home, "e2e-signals"), { recursive: true });
	writeFileSync(join(s.home, "e2e-signals", "start.hold"), "");
	s.keys("w");
	await until(() => s.signal("start.entered"), budgets.ready, "its agent held mid-start");
	const held = s.query<{ tmux_session: string }>("SELECT tmux_session FROM launches WHERE resume_id = ?", id)[0]?.tmux_session;
	expect(held).toBeDefined();
	await waitState(s, "starting", (x) => x.staged.kind === "loading");
	s.save("starting.txt", s.screen());
	s.keys("x");
	const off = await waitState(s, "x calls the start off", (x) => x.staged.kind === "dormant");
	expect(off.waking).toEqual([]);
	expect(off.toasts.filter((t) => t.level === "error")).toEqual([]);
	expect(s.tmux(s.servers.sessions, "list-sessions", "-F", "#{session_name}").split("\n")).not.toContain(held);
	expect(entry(s, id)).toMatchObject({ open: true, live: false, failedToStart: null });
	s.save("called-off.txt", s.screen());
});

test("Enter on a dormant row puts the keyboard on its agent as it comes up; Enter then Esc backs out while agent still starts", async () => {
	s = scenario("phase2", "enter-wake");
	const [a, b] = (await seed(s, { turns: ["alpha"] }, { turns: ["beta"] })) as [string, string];
	s.swb("drive", "start");
	await cursorTo(s, a);
	s.keys("Enter");
	const loading = await waitState(s, "loading with the keyboard", (x) => x.staged.kind === "loading" && x.focus === "stage");
	expect(loading.waking).toEqual([{ id: a, keyboardWaiting: true }]);
	s.save("enter-loading.txt", s.screen());
	await waitState(s, "live", (x) => x.staged.kind === "live", budgets.ready);
	expect(state(s).focus).toBe("stage");
	await reply(s, "typed-after-wake");
	s.save("enter-live.txt", s.screen());

	s.keys("M-a", "h");
	await waitState(s, "roster focus", (x) => x.focus === "roster");
	await cursorTo(s, b);
	mkdirSync(join(s.home, "e2e-signals"), { recursive: true });
	writeFileSync(join(s.home, "e2e-signals", "start.hold"), "");
	s.keys("Enter");
	await until(() => s.signal("start.entered"), budgets.ready, "b's agent held mid-start");
	// Past its card, the Stage shows b's agent itself, which isn't up to hear Esc.
	await waitState(s, "keyboard on b's starting agent", (x) => x.staged.id === b && x.staged.kind === "loading" && x.focus === "stage");
	await until(() => s.screen().includes("esc roster"), budgets.settle, "esc roster while b's agent starts");
	s.keys("Escape");
	const back = await waitState(s, "back in the roster", (x) => x.focus === "roster");
	expect(back.waking.every((w) => !w.keyboardWaiting)).toBe(true);
	release(s, "start");
	await until(() => entry(s, b).live, budgets.ready, "b live after backing out");
	await waitState(s, "b live on the Stage", (x) => x.staged.id === b && x.staged.kind === "live", budgets.ready);
	expect(state(s).focus).toBe("roster");
	// What reached b's harness while it started, as its wrapper took it in.
	expect(existsSync(join(s.home, "e2e-signals/start.input"))).toBe(true);
	expect(s.signal("start.input")).not.toContain("\x1b");
	s.save("esc-live.txt", s.screen());

	s.keys("Enter");
	await waitState(s, "keyboard in b's agent", (x) => x.focus === "stage");
	s.keys("M-a", "q");
	await until(() => s.swbTry("drive", "state").code !== 0, 5000, "M-a q takes the terminal off the Deck from the agent");
	s.save("prefix-q.txt", s.screen());
	expect(s.tmux(s.servers.sessions, "list-sessions", "-F", "#{session_name}").split("\n")).toContain("deck");
	expect(entry(s, a).live && entry(s, b).live).toBe(true);
});

test("M-a J from the agent onto a dormant session leaves it asleep, and a key on its card wakes it into the agent", async () => {
	s = scenario("phase2", "stage-key-wake");
	const [a, b] = (await seed(s, { turns: ["alpha"] }, { turns: ["beta"] })) as [string, string];
	s.swb("drive", "start");
	await cursorTo(s, a);
	s.keys("Enter");
	const live = await waitState(s, "a live with the keyboard", (x) => x.staged.id === a && x.staged.kind === "live", budgets.ready);
	expect(live.focus).toBe("stage");

	s.keys("M-a", rowIndex(live, b) > rowIndex(live, a) ? "J" : "K");
	const asleep = await waitState(s, "b's card on the Stage", (x) => x.staged.id === b);
	await Bun.sleep(1000);
	expect(state(s)).toMatchObject({ focus: "stage", staged: { id: b, kind: "dormant" } });
	expect(asleep.waking).toEqual([]);
	s.save("asleep.txt", s.screen());

	s.keys("Enter");
	await waitState(s, "b live", (x) => x.staged.id === b && x.staged.kind === "live", budgets.ready);
	expect(state(s).focus).toBe("stage");
	await reply(s, "typed-after-key-wake");
	s.save("woken.txt", s.screen());
});

test("moving the cursor while n's agent starts stages that row, and the agent landing doesn't take it back", async () => {
	s = scenario("phase2", "new-then-move");
	const [a, b] = (await seed(s, { turns: ["a"] }, { turns: ["b"] })) as [string, string];
	s.swb("drive", "start");
	await cursorTo(s, a);
	const below = rowIndex(state(s), b) > rowIndex(state(s), a) ? "j" : "k";
	mkdirSync(join(s.home, "e2e-signals"), { recursive: true });
	writeFileSync(join(s.home, "e2e-signals", "start.hold"), "");
	await pickNew(s);
	await until(() => s.signal("start.entered"), budgets.ready, "the new agent held mid-start");
	await waitState(s, "stage focus", (x) => x.focus === "stage");
	s.keys("M-a", "h");
	await waitState(s, "roster focus", (x) => x.focus === "roster");
	s.keys(below);
	const moved = await waitState(s, "b staged", (x) => x.cursor === b && x.staged.id === b);
	expect(moved.waking.map((w) => w.id)).toEqual([null]);
	release(s, "start");
	const landed = await waitState(
		s,
		"the new agent's row",
		(x) => x.waking.length === 0 && sessionRows(x).some((r) => r.provisional),
		budgets.ready,
	);
	expect(landed).toMatchObject({ cursor: b, staged: { id: b } });
	s.save("landed.txt", s.screen());
});

test("a new session that never registers gets a starting row, from n or swb launch, and x calls it off", async () => {
	s = scenario("phase2", "new-call-off");
	const [a] = (await seed(s, { turns: ["a"] })) as [string];
	s.swb("drive", "start");
	const signals = join(s.home, "e2e-signals");
	mkdirSync(signals, { recursive: true });
	writeFileSync(join(signals, "start.hold"), "");
	const startingRow = (x: DeckState) => sessionRows(x).find((r) => r.title === "new session");
	const hosts = () => s.tmux(s.servers.sessions, "list-sessions", "-F", "#{session_name}").split("\n");
	const projectOf = (x: DeckState, id: string) => x.rows.slice(0, rowIndex(x, id)).findLast((r) => r.kind === "header" && r.group === null);

	const callOff = async (from: string) => {
		const row = await waitState(s, `${from}'s starting row`, (x) => startingRow(x)?.state === "loading");
		const host = (startingRow(row) as SessionStateRow).id;
		expect(hosts()).toContain(host);
		// Beneath the Project it starts in, beside the session already there.
		expect(projectOf(row, host)).toEqual(projectOf(row, a));
		await cursorTo(s, host);
		await until(() => s.screen().includes("new session"), budgets.settle, `${from}'s row on screen`);
		s.save(`${from}-starting.txt`, s.screen());
		s.keys("x");
		const off = await waitState(s, `x calls ${from}'s start off`, (x) => !startingRow(x));
		expect(off.waking).toEqual([]);
		expect(off.toasts.filter((t) => t.level === "error")).toEqual([]);
		await until(() => !hosts().includes(host), budgets.settle, `${from}'s tmux session gone`);
		s.save(`${from}-called-off.txt`, s.screen());
	};

	await pickNew(s);
	await until(() => s.signal("start.entered"), budgets.ready, "n's agent held mid-start");
	s.keys("M-a", "h");
	await waitState(s, "roster focus", (x) => x.focus === "roster");
	await callOff("n");

	rmSync(join(signals, "start.entered"));
	const launching = Bun.spawn([`${s.bin}/swb`, "launch", "--cwd", s.project], {
		env: s.env,
		cwd: s.project,
		stdin: new Blob(["reply never"]),
		stdout: "ignore",
		stderr: "pipe",
	});
	await until(() => s.signal("start.entered"), budgets.ready, "swb launch's agent held mid-start");
	await callOff("launch");
	const calledOffAt = Date.now();
	expect(await launching.exited).not.toBe(0);
	expect(Date.now() - calledOffAt).toBeLessThan(budgets.settle);
	expect(await new Response(launching.stderr).text()).toContain("was called off before it started");

	// One that does come up takes its row's place, the cursor and the Stage with it.
	rmSync(join(signals, "start.entered"));
	const landing = Bun.spawn([`${s.bin}/swb`, "launch", "--cwd", s.project], {
		env: s.env,
		cwd: s.project,
		stdin: new Blob(["reply landed"]),
		stdout: "pipe",
		stderr: "inherit",
	});
	await until(() => s.signal("start.entered"), budgets.ready, "the next launch held mid-start");
	const held = (await waitState(s, "its starting row", (x) => startingRow(x)?.state === "loading")).rows;
	const heldHost = (held.find((r) => r.kind === "session" && r.title === "new session") as SessionStateRow).id;
	await cursorTo(s, heldHost);
	release(s, "start");
	const id = launchedId(await new Response(landing.stdout).text());
	await waitState(
		s,
		"the cursor and the Stage on the session it became",
		(x) => x.cursor === id && x.staged.id === id && !startingRow(x),
		budgets.ready,
	);

	// n isn't held up by the start it called off: a new one comes all the way up.
	await pickNew(s);
	const up = await waitState(s, "n's next agent live", (x) => x.staged.kind === "live" && x.staged.id !== id, budgets.ready);
	const fresh = up.staged.id as string;
	expect(sessionRows(up).find((r) => r.id === fresh)?.provisional).toBe(true);

	// Before its first prompt there's no session to keep: x shuts it down, and its row goes.
	const freshHost = host(s, fresh);
	s.keys("M-a", "h");
	await waitState(s, "roster focus", (x) => x.focus === "roster");
	await cursorTo(s, fresh);
	s.keys("x");
	const gone = await waitState(s, "the unprompted session gone", (x) => !sessionRows(x).some((r) => r.id === fresh));
	expect(gone.toasts.filter((t) => t.level === "error")).toEqual([]);
	await until(() => !hosts().includes(freshHost), budgets.settle, "its tmux session gone");
	s.save("unprompted-shut-down.txt", s.screen());
});

test("a new session whose directory is gone before Enter fails back to the roster, with the cursor's session on the Stage", async () => {
	s = scenario("phase5", "new-gone");
	const [a] = (await seed(s, { turns: ["alpha"] })) as [string];
	const doomed = join(s.root, "doomed");
	mkdirSync(doomed);
	s.swb("drive", "start", "--", "new", "--cwd", doomed);
	await waitState(s, "the doomed agent up", (x) => x.staged.kind === "live" && x.focus === "stage", budgets.ready);
	// A first turn records it, so the picker lists its directory.
	await reply(s, "doomed");
	s.swb("quit");
	await until(() => s.ls().every((e) => !e.live), budgets.settle, "every session stopped");
	s.swb("drive", "start");
	await waitState(s, "the Deck up", (x) => x.ready);
	await cursorTo(s, a);
	s.keys("n");
	await waitState(s, "the picker", (x) => x.picker !== null);
	s.keys("-l", "doomed");
	await waitState(s, "doomed highlighted", (x) => x.picker?.rows[x.picker.choice]?.path === doomed);
	rmSync(doomed, { recursive: true });
	s.keys("Enter");
	const st = await waitState(
		s,
		"back in the roster",
		(x) => x.picker === null && x.waking.length === 0 && x.toasts.some((t) => t.level === "error"),
	);
	await waitState(s, "the keyboard on the roster, a session on the Stage", (x) => x.focus === "roster" && x.staged.id === a);
	// The keyboard passing over it on the way back didn't wake it.
	await Bun.sleep(1000);
	expect(state(s)).toMatchObject({ focus: "roster", staged: { id: a, kind: "dormant" } });
	expect(st.toasts.map((t) => t.text).join()).toContain("doomed");
});

test("n and swb new show the new agent as a provisional row before any prompt; /new inside it moves the selection", async () => {
	s = scenario("phase2", "provisional");
	s.swb("drive", "start", "--", "new");
	const first = await waitState(s, "the new agent live", (x) => x.staged.kind === "live", budgets.ready);
	const row = sessionRows(first).find((r) => r.id === first.staged.id) as SessionStateRow;
	expect(row).toMatchObject({ provisional: true, title: first.staged.id });
	expect(first.cursor).toBe(first.staged.id);
	expect(s.ls()).toEqual([]);
	await Bun.sleep(1500);
	expect(state(s).toasts).toEqual([]);
	s.save("swb-new.txt", s.screen());

	s.keys("-l", "/new", "Enter");
	const moved = await waitState(s, "the selection on the /new agent", (x) => x.staged.kind === "live" && x.staged.id !== first.staged.id);
	expect(moved.cursor).toBe(moved.staged.id);
	expect(sessionRows(moved).find((r) => r.id === moved.staged.id)).toMatchObject({ provisional: true });
	s.save("slash-new.txt", s.screen());

	s.keys("M-a", "h");
	await waitState(s, "roster focus", (x) => x.focus === "roster");
	await pickNew(s);
	const third = await waitState(s, "n's agent live", (x) => x.staged.kind === "live" && x.staged.id !== moved.staged.id, budgets.ready);
	expect(third.focus).toBe("stage");
	expect(
		sessionRows(third)
			.filter((r) => r.provisional)
			.map((r) => r.id),
	).toContain(third.staged.id as string);
	s.save("n.txt", s.screen());
});

test("what a launch gives, its parent and Group, goes to the first session its process records, even after a /new, and not to one after", async () => {
	s = scenario("phase2", "group-new");
	const base = await launched(s, "reply base", { cwd: s.project, title: "base", group: "lab" });
	s.swb("drive", "start");
	await waitState(s, "the roster", (x) => x.ready && sessionRows(x).length === 1);
	await cursorTo(s, base);
	await pickNew(s);
	const groupOfStaged = (x: DeckState) => sessionRows(x).find((r) => r.id === x.staged.id && r.provisional)?.group;
	const first = await waitState(
		s,
		"n's agent in lab",
		(x) => x.staged.kind === "live" && x.staged.id !== base && groupOfStaged(x) === "lab",
		budgets.ready,
	);

	// Nothing recorded yet, so the Group is still the launch's to give: the /new session takes it.
	s.keys("-l", "/new", "Enter");
	const second = await waitState(s, "the /new agent in lab", (x) => x.staged.id !== first.staged.id && groupOfStaged(x) === "lab");
	await reply(s, "second");
	await until(() => entry(s, second.staged.id as string)?.group === "lab", budgets.settle, "the second recorded in lab");
	expect(s.query("SELECT 1 FROM sessions WHERE session_id = ?", first.staged.id)).toEqual([]);

	// Once one has, a /new after it starts in no Group, and the roster shows it there before its first prompt.
	s.keys("-l", "/new", "Enter");
	await waitState(s, "the next /new agent in no Group", (x) => x.staged.id !== second.staged.id && groupOfStaged(x) === null);
	s.save("group-new.txt", s.screen());

	// Likewise a parent: a launched child's /new, after its first turn, is no one's child, in no Group.
	const child = await launched(s, "reply child", { from: base, title: "child" });
	expect(entry(s, child)).toMatchObject({ parentId: base, group: "lab" });
	await waitState(s, "child nested under base", (x) => sessionRows(x).some((r) => r.id === child && r.level === 1));
	type(s, child, "/new");
	const fresh = await waitState(s, "the child's /new on the roster", (x) =>
		sessionRows(x).some((r) => r.provisional && r.id !== x.staged.id && r.id !== child),
	);
	expect(sessionRows(fresh).find((r) => r.provisional && r.id !== fresh.staged.id)).toMatchObject({ group: null, level: 0, origin: null });
	s.save("parent-new.txt", s.screen());
});
