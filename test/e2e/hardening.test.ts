import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { VERSION } from "../../packages/cli/src/version.ts";
import { host, launched, ready, replied, settled } from "./harness/agents.ts";
import { cursorTo, entry, piSessions, reply, seed, sessionRows, waitState } from "./harness/deck.ts";
import { alive, budgets, release, repo, type Scenario, scenario, until } from "./harness/index.ts";

let s: Scenario;
afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
	} catch {}
	await s.cleanup();
});

test("session_launch starts a managed pi Session that records its parent, and messaging it while dormant wakes it", async () => {
	s = scenario("phase5", "swb-host", { packages: ["pi-sessions"], recorder: true });
	s.swb("drive", "start", "--", "new");
	await waitState(s, "the parent live", (x) => x.staged.kind === "live" && x.focus === "stage", budgets.piReady);
	await reply(s, "parent");
	const [parent] = s.ls().map((e) => e.id) as [string];

	let since = Date.now();
	s.keys("-l", "handoff h1", "Enter");
	await until(() => s.signal("child.h1.entered") !== "", budgets.piReady, "the handoff child's first turn");
	const child = await until(() => s.ls().find((e) => e.id !== parent), budgets.settle, "the child tracked");
	expect(child).toMatchObject({ harness: "pi", parentId: parent, open: true, live: true, cwd: s.project });
	await until(() => entry(s, child.id).title === "child h1", budgets.settle, "the child titled");
	expect(piSessions(s)).toHaveLength(2);
	await waitState(s, "the child on the Roster", (x) => sessionRows(x).some((r) => r.id === child.id));
	s.save("handoff-running.txt", s.screen());
	// pi to pi, mid-turn: the message steers the child's held turn, which answers it once released.
	s.keys("-l", `message ${child.id} m1`, "Enter");
	await until(
		() => s.query("select 1 from messages where target_id = ? and delivered_at is not null", child.id).length === 1,
		budgets.settle,
		"the message delivered mid-turn",
	);
	expect(entry(s, child.id).activity).toBe("working");
	release(s, "child.h1");
	await replied(s, child.id, "m1", "the child's answer to the steer", since);
	// And idle: the message starts the child's next turn.
	since = Date.now();
	s.keys("-l", `message ${child.id} i1`, "Enter");
	await replied(s, child.id, "i1", "the idle child's answer", since);

	const host = s.query<{ tmux_session: string }>("select tmux_session from runtimes where session_id = ?", child.id)[0]?.tmux_session;
	s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(host as string));
	await until(() => !entry(s, child.id).live, budgets.settle, "the child dormant");
	since = Date.now();
	s.keys("-l", `message ${child.id} w1`, "Enter");
	await replied(s, child.id, "w1", "the woken child's reply", since);
	expect(entry(s, child.id)).toMatchObject({ open: true, live: true });
	expect(piSessions(s)).toHaveLength(2);
	s.save("woken.txt", `${s.screen()}\n${JSON.stringify(s.ls(), null, 2)}`);

	// A clean quit closes the pane of a child no Deck started, as it does one a Deck did.
	const woken = s.query<{ tmux_session: string }>("select tmux_session from runtimes where session_id = ?", child.id)[0]
		?.tmux_session as string;
	s.tmux(s.servers.sessions, "send-keys", "-t", s.pane(woken), "-l", "archive a1");
	s.tmux(s.servers.sessions, "send-keys", "-t", s.pane(woken), "Enter");
	await until(() => !entry(s, child.id).open && !entry(s, child.id).live, budgets.settle, "the child archived and quit");
	await until(
		() => !s.tmux(s.servers.sessions, "list-sessions", "-F", "#{session_name}").split("\n").includes(woken),
		budgets.settle,
		"the child's pane closed",
	);
	s.swb("unarchive", child.id);
	since = Date.now();
	s.keys("-l", `message ${child.id} w2`, "Enter");
	await replied(s, child.id, "w2", "the unarchived child woken", since);
	expect(entry(s, child.id)).toMatchObject({ open: true, live: true });
	s.swb("archive", child.id);
	expect(s.swbTry("wake", child.id).err.trim()).toBe(`swb: wake: ${child.id} is archived; swb unarchive ${child.id}`);
});

test("a pi that dies before it's ready says failed to start, and w retries once pi works again", async () => {
	s = scenario("phase5", "failed-start");
	const [a] = (await seed(s, { turns: ["fails"] })) as [string];
	const pi = join(s.bin, "pi");
	const script = readFileSync(pi, "utf8");
	writeFileSync(pi, "#!/bin/sh\necho 'pi: broken on purpose' >&2\nexit 1\n");
	s.swb("drive", "start");
	await cursorTo(s, a);
	s.keys("w");
	const failed = await waitState(s, "failed", (x) => x.staged.kind === "failed", budgets.piReady);
	expect(failed.toasts).toEqual([]);
	await until(() => s.screen().includes("pi quit before it was ready"), budgets.settle, "the failed card");
	expect(s.screen().split("pi: broken on purpose")).toHaveLength(2);
	expect(entry(s, a).live).toBe(false);
	expect(piSessions(s)).toHaveLength(0);
	s.save("failed.txt", s.screen());

	writeFileSync(pi, script);
	s.keys("w");
	const retried = await waitState(s, "a live after the retry", (x) => x.staged.id === a && x.staged.kind === "live", budgets.piReady);
	const remain = () => s.tmux(s.servers.sessions, "show", "-p", "-v", "-t", s.pane(retried.staged.host as string), "remain-on-exit");
	await until(() => remain() === "", budgets.settle, "remain-on-exit cleared once pi registered");
	s.save("retried.txt", s.screen());
});

test("a session that won't start for its message gets three tries from the clock, then shows failed to start, its message waiting until it starts", async () => {
	s = scenario("phase5", "wake-gives-up", { packages: [], recorder: true });
	const sender = await launched(s, "pi", "reply sender up");
	const target = await launched(s, "pi", "reply target up");
	s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(host(s, target.id)));
	await until(() => !entry(s, target.id).live, budgets.settle, "the target dormant");
	const pi = join(s.bin, "pi");
	const script = readFileSync(pi, "utf8");
	writeFileSync(pi, "#!/bin/sh\necho 'pi: broken on purpose' >&2\nexit 1\n");

	// Its sender's own wake dies with pi, and waits on delivery; the clock takes over from there.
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
	// Each backoff moved past rather than waited out; a reconcile picks each one up.
	const pastBackoff = () => s.query("update marks set woken_at = 0 where session_id = ?", target.id);
	for (const n of [1, 2, 3]) {
		if (n > 1) pastBackoff();
		await until(() => marks()?.n === n, 30_000, `the clock's try ${n}`);
	}
	pastBackoff();
	await until(() => entry(s, target.id).failedToStart !== null, 30_000, "the target failed to start");
	expect(entry(s, target.id).failedToStart).toBe("it stopped before it took its messages");
	const { sessions } = (JSON.parse(s.swb("list", "--from", sender.id)) as { output: { sessions: { id: string; state: string }[] } }).output;
	expect(sessions.find((x) => x.id === target.id)?.state).toBe("failed to start");
	// Its message still waits, and the clock starts it no more.
	expect(s.query("select delivered_at, cancelled_at from messages where body = 'reply SWB-queued'")).toEqual([
		{ delivered_at: null, cancelled_at: null },
	]);
	pastBackoff();
	await Bun.sleep(16_000);
	expect(marks()?.n).toBe(3);

	// Fixed and woken, it takes the message, and starts its tries over.
	writeFileSync(pi, script);
	s.swb("wake", target.id);
	await until(() => s.signal("replied.SWB-queued") !== "", ready, "the queued message answered");
	await until(() => marks()?.n == null && marks()?.failure == null, 30_000, "the target's tries started over");
	expect(entry(s, target.id).failedToStart).toBeNull();
	sending.kill();
});

test("a newer swb takes over: idle pis stop, a working one keeps its turn, and empty servers restart; an older swb leaves a newer server alone and its Deck says so", async () => {
	s = scenario("phase5", "upgrade");
	const { sessions } = s.servers;
	const [a, b] = (await seed(s, { turns: ["a"] }, { turns: ["b"] })) as [string, string];
	s.swb("drive", "start");
	s.swb("drive", "stop");
	s.swb("wake", a);
	s.swb("wake", b);
	await until(() => entry(s, a).live && entry(s, b).live, budgets.piReady, "both live");
	const hostOf = (id: string) =>
		s.query<{ tmux_session: string }>("SELECT tmux_session FROM runtimes WHERE session_id = ?", id)[0]?.tmux_session;
	const [hostA, hostB] = [hostOf(a), hostOf(b)] as [string, string];
	const draft = join(s.env.XDG_STATE_HOME as string, "agent-switchboard", "drafts", a);
	s.tmux(sessions, "send-keys", "-t", s.pane(hostA), "-l", "half a thought");
	await until(
		() => s.tmux(sessions, "capture-pane", "-p", "-t", s.pane(hostA)).includes("half a thought"),
		budgets.settle,
		"a's draft typed",
	);
	const since = Date.now();
	s.tmux(sessions, "send-keys", "-t", s.pane(hostB), "-l", "hold u1");
	s.tmux(sessions, "send-keys", "-t", s.pane(hostB), "Enter");
	await until(() => s.signal("u1.entered") !== "", budgets.piReady, "b mid-turn");
	const names = (server: string) => s.tmux(server, "list-sessions", "-F", "#{session_name}").split("\n");
	const pid = (server: string) => s.tmux(server, "display", "-p", "#{pid}");

	s.tmux(sessions, "set", "-gu", "@swb_version");
	const before = pid(sessions);
	s.swb("drive", "start");
	await waitState(s, "the Deck up", (x) => sessionRows(x).length === 2);
	expect(names(sessions)).not.toContain(hostA);
	expect(names(sessions)).toContain(hostB);
	expect(entry(s, a).live).toBe(false);
	await until(() => existsSync(draft) && readFileSync(draft, "utf8") === "half a thought", budgets.settle, "a's draft saved");
	expect(entry(s, b).activity).toBe("working");
	expect(s.tmux(sessions, "show", "-gv", "@swb_version")).toBe(VERSION);
	// A working harness keeps the server up, reloaded in place.
	expect(pid(sessions)).toBe(before);
	release(s, "u1");
	await settled(s, b, "b's turn done", since);
	s.save("upgraded.txt", s.screen());

	s.tmux(sessions, "set", "-g", "@swb_version", "99.0.0");
	await until(() => s.screen().includes("swb 99.0.0 is in; reopen the Deck"), budgets.settle, "the outdated Deck warning");
	s.save("outdated.txt", s.screen());
	s.swb("wake", a);
	expect(s.tmux(sessions, "show", "-gv", "@swb_version")).toBe("99.0.0");
	await until(
		() => entry(s, a).live && s.tmux(sessions, "capture-pane", "-p", "-t", s.pane(hostOf(a) as string)).includes("half a thought"),
		budgets.piReady,
		"a's draft back",
	);
	s.save("draft-restored.txt", s.tmux(sessions, "capture-pane", "-p", "-t", s.pane(hostOf(a) as string)));
	expect(existsSync(draft)).toBe(false);

	s.swb("drive", "stop");
	await until(() => s.tmux(sessions, "list-clients", "-t", "=deck") === "", budgets.settle, "no terminal on the Deck");
	// What's left is swb's own: its clock, and the Deck with its placeholder.
	for (const id of [a, b]) s.swb("archive", id);
	await until(
		() => names(sessions).every((name) => ["swb-ctl", "placeholder", "deck"].includes(name)),
		budgets.settle,
		"only swb's own sessions",
	);
	s.tmux(sessions, "set", "-gu", "@swb_version");
	const idle = pid(sessions);
	s.swb("drive", "start");
	await waitState(s, "the Deck up again", (x) => x.ready);
	expect(pid(sessions)).not.toBe(idle);
});

test("cleanup leaves nothing running: a Deck open on a live pi can't restart the sessions server, and a late gc can't recreate the db", async () => {
	s = scenario("phase6", "cleanup");
	s.swb("drive", "start", "--", "new");
	await waitState(s, "the new pi live with the keyboard", (x) => x.staged.kind === "live" && x.focus === "stage", budgets.piReady);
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
