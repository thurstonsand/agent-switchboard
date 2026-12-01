import { afterEach, expect, test } from "bun:test";
import { replied } from "./harness/agents.ts";
import { closeDeck, config, cursorTo, entry, reply, sessionRows, state, waitState } from "./harness/deck.ts";
import { AGENT, budgets, type Scenario, scenario, until } from "./harness/index.ts";
import { launched, scheduled, snoozeOf } from "./harness/schedules.ts";

// Schedules and snooze: real sessions, swb's clock in the sessions server, and the Deck's Snoozed section.

let s: Scenario;
afterEach(async () => {
	try {
		for (const { session_id, tmux_session } of s.query<{ session_id: string; tmux_session: string }>(
			"select session_id, tmux_session from runtimes",
		))
			s.save(`pane-${session_id}.txt`, s.tmux(s.servers.sessions, "capture-pane", "-p", "-J", "-S", "-200", "-t", s.pane(tmux_session)));
		s.save("clock.txt", s.tmux(s.servers.sessions, "capture-pane", "-p", "-J", "-S", "-200", "-t", "=swb-ctl:"));
		s.save("schedules.json", JSON.stringify(s.query("select * from schedules"), null, 2));
		s.save("ls.json", JSON.stringify(s.ls(), null, 2));
	} catch {}
	await s.cleanup();
});

test("a timed snooze that runs out with no turn comes back Unseen, and stays out of Inactive until inactive_after past my visit", async () => {
	s = scenario("schedules", "snooze-ends");
	config(s, 'inactive_after = "3s"\n');
	s.swb("drive", "start", "--", "new");
	const st = await waitState(
		s,
		"the new agent live with the keyboard",
		(x) => x.staged.kind === "live" && x.focus === "stage",
		budgets.ready,
	);
	await reply(s, "one");
	const id = st.staged.id as string;
	await until(() => entry(s, id)?.activity === "idle" && !entry(s, id).unseen, budgets.settle, "its turn seen on the focused Stage");
	s.swb("drive", "focus", "out");
	await waitState(s, "terminal unfocused", (x) => !x.terminalFocused);

	s.swb("snooze", id, "PT4S");
	// Snoozed past inactive_after, it's still only Snoozed.
	await Bun.sleep(3500);
	expect(snoozeOf(s, id)).toMatchObject({ snoozed: true, unseen: false, inactive: false });
	await until(() => !snoozeOf(s, id).snoozed, budgets.settle, "the snooze run out");
	expect(snoozeOf(s, id)).toMatchObject({ unseen: true, inactive: false });
	await Bun.sleep(3500);
	expect(snoozeOf(s, id)).toMatchObject({ unseen: true, inactive: false });

	s.keys("M-a", "h");
	await waitState(s, "roster focus", (x) => x.focus === "roster");
	await cursorTo(s, id);
	s.keys("Enter");
	await waitState(s, "on the Stage", (x) => x.focus === "stage" && x.staged.id === id);
	s.swb("drive", "focus", "in");
	await until(() => !entry(s, id).unseen, 3000, "visited once focused");
	expect(snoozeOf(s, id)).toMatchObject({ snoozed: false, inactive: false });
	await until(() => snoozeOf(s, id).inactive, 8000, "inactive_after from the visit");
});

test("the Deck's Snoozed section: s snoozes from the roster, the row says when it wakes, Enter doesn't unsnooze it, M-a S does, and the next Deck doesn't start on it", async () => {
	s = scenario("schedules", "deck");
	config(s, 'inactive_after = "1h"\n');
	s.swb("drive", "start", "--", "new");
	const st = await waitState(
		s,
		"the new agent live with the keyboard",
		(x) => x.staged.kind === "live" && x.focus === "stage",
		budgets.ready,
	);
	await reply(s, "one");
	const id = st.staged.id as string;
	await until(() => entry(s, id)?.activity === "idle", budgets.settle, "idle");
	// The Deck reads the db on its own tick, and refuses to snooze a session it hasn't seen a prompt in yet.
	await waitState(s, "its row in the Deck", (x) => sessionRows(x).some((r) => r.id === id && !r.provisional));

	s.keys("M-a", "h");
	await waitState(s, "roster focus", (x) => x.focus === "roster");
	s.keys("s");
	await waitState(s, "the snooze menu", (x) => x.mode === "snooze");
	s.save("menu.txt", s.screen());
	expect(s.screen()).toContain("Until a message");
	s.keys("j", "j", "j", "Enter");
	await until(() => snoozeOf(s, id).snoozed && snoozeOf(s, id).snoozedUntil === null, budgets.settle, "snoozed until a message");
	const folded = await waitState(s, "the Snoozed section, folded", (x) =>
		x.rows.some((r) => r.kind === "section" && r.label === "Snoozed"),
	);
	expect(folded.rows.find((r) => r.kind === "section" && r.label === "Snoozed")).toEqual({
		kind: "section",
		label: "Snoozed",
		count: 1,
		expanded: false,
	});
	expect(sessionRows(folded).map((r) => r.id)).not.toContain(id);

	// A schedule aimed at it shows in its Peek.
	await scheduled(s, "reply peeked", "--from", id, "--at", "PT2H", "--schedule-label", "SWB check later");
	const section = folded.rows.findIndex((r) => r.kind === "section" && r.label === "Snoozed");
	while (state(s).cursorRow !== section) s.keys(state(s).cursorRow < section ? "j" : "k");
	s.keys("Enter");
	await waitState(s, "Snoozed open", (x) => sessionRows(x).some((r) => r.id === id));
	await cursorTo(s, id);
	const peeked = await waitState(s, "its Peek", (x) => x.peek?.id === id && x.peek.lines.some((l) => l.includes("SWB check later")));
	s.save("peek.txt", s.screen());
	expect(peeked.peek?.lines.some((l) => l.includes("s Unsnooze"))).toBe(true);
	expect(peeked.peek?.lines.some((l) => l.includes("snoozed until"))).toBe(false);
	expect(s.screen()).toContain("↘");

	// Enter focuses it without unsnoozing it.
	s.keys("Enter");
	await waitState(s, "on the Stage", (x) => x.focus === "stage" && x.staged.id === id);
	await Bun.sleep(1500);
	expect(snoozeOf(s, id).snoozed).toBe(true);

	s.keys("M-a", "S");
	await until(() => !snoozeOf(s, id).snoozed, budgets.settle, "unsnoozed from the Stage");
	await waitState(s, "Snoozed gone", (x) => !x.rows.some((r) => r.kind === "section" && r.label === "Snoozed"));

	// A schedule that has run stays in the Peek, saying when.
	const since = Date.now();
	await scheduled(s, "reply ran", "--from", id, "--at", "PT1S", "--schedule-label", "SWB soon");
	await replied(s, id, "ran", "the schedule run", since);
	s.keys("M-a", "h");
	await waitState(s, "roster focus", (x) => x.focus === "roster");
	s.keys("k");
	await cursorTo(s, id);
	const ran = await waitState(
		s,
		"the Peek's finished schedule",
		(x) => x.peek?.id === id && x.peek.lines.some((l) => l.includes("✓ SWB soon")),
	);
	expect(ran.peek?.lines.find((l) => l.includes("✓ SWB soon"))).toMatch(/✓ SWB soon · ran just now/);

	// Snoozed by its agent under the cursor, it isn't where the Deck starts over, though another session is.
	const other = await launched(s, AGENT, "reply other");
	s.swb("snooze", id, "one_hour");
	await waitState(
		s,
		"in Snoozed, the cursor still on it",
		(x) => x.cursor === id && x.rows.some((r) => r.kind === "section" && r.label === "Snoozed"),
	);
	await Bun.sleep(1500);
	closeDeck(s);
	s.swb("drive", "start");
	const reopened = await waitState(s, "the next Deck", (x) => x.ready && x.rows.some((r) => r.kind === "section" && r.label === "Snoozed"));
	expect(reopened.cursor).toBe(other.id);
});
