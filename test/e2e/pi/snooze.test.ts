import { afterEach, expect, test } from "bun:test";
import { replied, settled } from "../harness/agents.ts";
import { entry } from "../harness/deck.ts";
import { budgets, release, type Scenario, until } from "../harness/index.ts";
import { host, launched, scheduled, snoozeOf, swbIn, type } from "../harness/schedules.ts";
import { piScenario } from "./harness.ts";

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

test("a timed snooze holds through a conversation and shows while blocked or cut off; next_message ends at the next message or prompt", async () => {
	s = piScenario("schedules", "snooze-rules");
	const [one, other] = await Promise.all([launched(s, "pi", "reply one"), launched(s, "pi", "reply other")]);

	s.swb("snooze", one.id, "one_hour");
	expect(snoozeOf(s, one.id)).toMatchObject({ snoozed: true, snoozedUntil: expect.any(Number) });
	expect((snoozeOf(s, one.id).snoozedUntil as number) - Date.now()).toBeGreaterThan(3_500_000);

	// A message and its whole turn leave a timed snooze alone, and the finished turn isn't Unseen while it holds.
	let since = Date.now();
	expect((await swbIn(s, "reply talked", "send", "--from", other.id, "--to", one.id)).code).toBe(0);
	await replied(s, one.id, "talked", "the message answered", since);
	expect(snoozeOf(s, one.id)).toMatchObject({ snoozed: true, unseen: false });

	// Blocked on me, it shows; released, it's back in Snoozed.
	since = Date.now();
	type(s, one.id, "attention a1");
	await until(() => entry(s, one.id).activity === "blocked", budgets.settle, "blocked");
	expect(snoozeOf(s, one.id).snoozed).toBe(false);
	release(s, "a1");
	await settled(s, one.id, "idle again", since);
	expect(snoozeOf(s, one.id).snoozed).toBe(true);

	// Unsnoozed by hand, what it did meanwhile is Unseen.
	expect(s.swb("snooze", one.id, "off").trim()).toBe(`Unsnoozed "${entry(s, one.id).title ?? one.id}".`);
	expect(snoozeOf(s, one.id)).toMatchObject({ snoozed: false, unseen: true });

	s.swb("snooze", one.id, "next_message");
	expect(snoozeOf(s, one.id)).toMatchObject({ snoozed: true, snoozedUntil: null });
	// A message scheduled for later is no message yet.
	const later = await scheduled(s, "reply later", "--from", other.id, "--to", one.id, "--at", "PT1H", "--schedule-label", "in an hour");
	const due = s.query("select next_at from schedules where id = ?", later.output.id);
	expect(snoozeOf(s, one.id).snoozed).toBe(true);
	since = Date.now();
	expect((await swbIn(s, "reply two", "send", "--from", other.id, "--to", one.id)).code).toBe(0);
	expect(snoozeOf(s, one.id).snoozed).toBe(false);
	await replied(s, one.id, "two", "the second message answered", since);
	expect(s.query("select next_at from schedules where id = ?", later.output.id)).toEqual(due);

	// A prompt typed into it ends next_message's snooze too.
	s.swb("snooze", one.id, "next_message");
	expect(snoozeOf(s, one.id).snoozed).toBe(true);
	since = Date.now();
	type(s, one.id, "reply typed");
	await replied(s, one.id, "typed", "the typed prompt answered", since);
	expect(snoozeOf(s, one.id).snoozed).toBe(false);

	// Killed mid-turn, a snoozed session is Interrupted, and that shows.
	s.swb("snooze", other.id, "one_hour");
	type(s, other.id, "hold i1");
	await until(() => s.signal("i1.entered") !== "", budgets.settle, "the held turn");
	s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(host(s, other.id)));
	await until(() => !entry(s, other.id).live, budgets.settle, "dormant");
	expect(snoozeOf(s, other.id).cutOff).not.toBeNull();
	expect(snoozeOf(s, other.id).snoozed).toBe(false);

	// Archiving cancels what was coming and the snooze with it; unarchiving brings neither back.
	// Monday is 9 AM on the next one, never today's.
	s.swb("snooze", one.id, "monday");
	const monday = new Date(snoozeOf(s, one.id).snoozedUntil as number);
	expect([monday.getDay(), monday.getHours(), monday.getMinutes()]).toEqual([1, 9, 0]);
	const today = new Date();
	const days = Math.round((new Date(monday).setHours(0, 0, 0, 0) - new Date(today).setHours(0, 0, 0, 0)) / 86_400_000);
	expect(days).toBe(today.getDay() === 1 ? 7 : (8 - today.getDay()) % 7);
	s.swb("archive", "--yes", one.id);
	s.swb("unarchive", one.id);
	expect(
		s.query<{ cancelled: number }>("select cancelled_at is not null as cancelled from schedules where id = ?", later.output.id),
	).toEqual([{ cancelled: 1 }]);
	expect(snoozeOf(s, one.id)).toMatchObject({ open: true, snoozed: false });

	const refused = s.swbTry("snooze", one.id, "2020-01-01T09:00:00-05:00");
	expect(refused.err.trim()).toBe("swb: snooze until: 2020-01-01T09:00:00-05:00 has passed");
});
