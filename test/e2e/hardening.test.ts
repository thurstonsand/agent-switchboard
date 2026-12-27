import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { host, launched, ready } from "./harness/agents.ts";
import { entry, reply, waitState } from "./harness/deck.ts";
import { AGENT, alive, budgets, release, repo, type Scenario, scenario, until } from "./harness/index.ts";
import { scheduled } from "./harness/schedules.ts";

let s: Scenario;
afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
	} catch {}
	await s.cleanup();
});

/**
 * Has the clock look at every session with something waiting, now rather than when its 15 s reconcile comes round: a
 * schedule falling due, whoever it's for, has it look at them all.
 */
async function nudgeClock(from: string): Promise<void> {
	const { output } = await scheduled(s, "reply nudged", "--from", from, "--at", "PT1S", "--schedule-label", "nudge");
	await until(() => s.query("select 1 from messages where schedule_id = ?", output.id).length > 0, budgets.settle, "the nudge fired");
}

/** Returns once the clock has looked at them all: the first look comes just after its nudge lands, so before the second. */
async function clockLooked(from: string): Promise<void> {
	const failures = () =>
		s.tmux(s.servers.sessions, "capture-pane", "-p", "-J", "-S", "-", "-t", "=swb-ctl:").split("tick failed").length - 1;
	const before = failures();
	await nudgeClock(from);
	await nudgeClock(from);
	expect(failures()).toBe(before);
}

test("a session that won't start for its message gets three tries from the clock, then shows failed to start, its message waiting until it starts", async () => {
	s = scenario("phase5", "wake-gives-up");
	const sender = await launched(s, AGENT, "reply sender up");
	const target = await launched(s, AGENT, "reply target up");
	s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(host(s, target.id)));
	await until(() => !entry(s, target.id).live, budgets.settle, "the target dormant");
	const bin = join(s.bin, AGENT);
	const script = readFileSync(bin, "utf8");
	writeFileSync(bin, `#!/bin/sh\necho '${AGENT}: broken on purpose' >&2\nexit 1\n`);

	// Its sender's own wake dies with the harness, and waits on delivery; the clock takes over from there.
	const sending = Bun.spawn([`${s.bin}/swb`, "send", "--from", sender.id, "--to", target.id], {
		env: s.env,
		cwd: s.project,
		stdin: new Blob(["reply SWB-queued"]),
		stdout: "ignore",
		stderr: "ignore",
	});
	const marks = () =>
		s.query<{ n: number | null; failure: string | null }>(
			"select wake_attempts as n, wake_failure as failure from marks where session_id = ?",
			target.id,
		)[0];
	// Each backoff moved past rather than waited out. The first try is the reconcile's own; nudges bring on the rest.
	const pastBackoff = () => s.query("update marks set woken_at = 0 where session_id = ?", target.id);
	for (const n of [1, 2, 3]) {
		if (n > 1) {
			pastBackoff();
			await nudgeClock(sender.id);
		}
		await until(() => marks()?.n === n, 30_000, `the clock's try ${n}`);
	}
	pastBackoff();
	await nudgeClock(sender.id);
	await until(() => entry(s, target.id).failedToStart !== null, 30_000, "the target failed to start");
	expect(entry(s, target.id).failedToStart).toBe("it stopped before it took its messages");
	const { sessions } = (JSON.parse(s.call("session_list", sender.id)) as { output: { sessions: { link: string; state: string }[] } })
		.output;
	expect(sessions.find((x) => x.link.endsWith(`/s/${target.id})`))?.state).toBe("failed to start");
	// Its message still waits, and the clock starts it no more.
	expect(s.query("select delivered_at, cancelled_at from messages where body = 'reply SWB-queued'")).toEqual([
		{ delivered_at: null, cancelled_at: null },
	]);
	pastBackoff();
	await clockLooked(sender.id);
	expect(marks()?.n).toBe(3);

	// Fixed and woken, it takes the message, and starts its tries over.
	writeFileSync(bin, script);
	s.swb("wake", target.id);
	await until(() => s.signal("replied.SWB-queued") !== "", ready, "the queued message answered");
	await until(() => marks()?.n == null && marks()?.failure == null, 30_000, "the target's tries started over");
	expect(entry(s, target.id).failedToStart).toBeNull();
	sending.kill();
});

test("a start that stays up without registering, as at a prompt for me, uses none of the clock's tries, and its message lands once it does", async () => {
	s = scenario("phase5", "wake-held");
	const sender = await launched(s, AGENT, "reply sender up");
	const target = await launched(s, AGENT, "reply target up");
	s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(host(s, target.id)));
	await until(() => !entry(s, target.id).live, budgets.settle, "the target dormant");
	mkdirSync(join(s.home, "e2e-signals"), { recursive: true });
	writeFileSync(join(s.home, "e2e-signals", "start.hold"), "");

	const sending = Bun.spawn([`${s.bin}/swb`, "send", "--from", sender.id, "--to", target.id], {
		env: s.env,
		cwd: s.project,
		stdin: new Blob(["reply SWB-held"]),
		stdout: "ignore",
		stderr: "ignore",
	});
	await until(() => s.signal("start.entered") !== "", ready, "the target's harness held mid-start");
	// Held longer than the clock's reconcile takes to come round, with nothing to back off from.
	s.query("update launches set created_at = created_at - 17000 where resume_id = ?", target.id);
	await clockLooked(sender.id);
	expect(s.query<{ n: number | null }>("select wake_attempts as n from marks where session_id = ?", target.id)[0]?.n ?? 0).toBe(0);
	expect(entry(s, target.id).failedToStart).toBeNull();

	release(s, "start");
	await until(() => s.signal("replied.SWB-held") !== "", ready, "the message answered once the target came up");
	sending.kill();
});

test("cleanup leaves nothing running: a Deck open on a live session can't restart the sessions server, and a late gc can't recreate the db", async () => {
	s = scenario("phase6", "cleanup");
	s.swb("drive", "start", "--", "new");
	await waitState(s, "the new session live with the keyboard", (x) => x.staged.kind === "live" && x.focus === "stage", budgets.ready);
	await reply(s, "one");
	const root = dirname(s.env.HOME as string);
	const server = Number(s.tmux(s.servers.sessions, "display", "-p", "#{pid}"));

	await s.cleanup();
	// Past a Deck worker's tick, which restarts a sessions server it finds down.
	await Bun.sleep(1000);
	expect(alive(server)).toBe(false);
	const flag = `-L ${s.servers.sessions}`;
	const procs = Bun.spawnSync(["ps", "-eo", "args="]).stdout.toString().split("\n");
	expect(procs.filter((args) => args.includes(`${flag} `) || args.endsWith(flag))).toEqual([]);
	expect(existsSync(root)).toBe(false);

	// The sessions server's session-closed hook, landing after its world is gone, fails instead of bringing it back.
	const gc = Bun.spawnSync([join(repo, "dist/swb"), "gc"], { env: s.env, cwd: "/", stderr: "pipe" });
	expect(gc.exitCode).not.toBe(0);
	expect(existsSync(root)).toBe(false);
});
