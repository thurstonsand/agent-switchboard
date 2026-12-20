import { afterEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { settled } from "../harness/agents.ts";
import { closeDeck, waitState } from "../harness/deck.ts";
import { budgets, repo, type Scenario, until } from "../harness/index.ts";
import { piScenario } from "./harness.ts";
import { prompt, runtimes, startManaged, waitFor } from "./recorder.ts";

let s: Scenario;
afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
		s.save("final-tmux.txt", s.tmux(s.servers.sessions, "list-sessions", "-F", "#{session_name} #{session_attached} #{@swb_kind}"));
	} catch {}
	await s.cleanup();
});

test("a session on the Stage outlives a Deck that starts over, and comes back to its Stage", async () => {
	s = piScenario("phase1", "deck-over");
	const blank = await startManaged(s);
	const pane = s.pane(blank.tmux_session);
	closeDeck(s);
	s.swb("drive", "start");
	await waitState(s, "the session back on the Stage", (x) => x.ready && x.staged.host === blank.tmux_session && x.staged.kind === "live");
	expect(s.pane(blank.tmux_session)).toBe(pane);
	expect(s.tmux(s.servers.sessions, "display", "-p", "-t", pane, "#{session_name} #{pane_dead}")).toBe("deck 0");
});

test("re-running swb against a server started with an older embedded config re-sources it, and the hooks call the new path", async () => {
	s = piScenario("phase1", "config-resource");
	await startManaged(s);
	s.tmux(s.servers.sessions, "set", "-g", "@swb_conf_version", "stale");
	s.tmux(s.servers.sessions, "set-hook", "-gu", "client-detached");
	s.swb("drive", "stop");

	const moved = `${s.root}/moved/swb`;
	mkdirSync(dirname(moved));
	copyFileSync(`${s.bin}/swb`, moved);
	rmSync(`${s.bin}/swb`);
	symlinkSync(moved, `${s.bin}/swb`);
	await startManaged(s);

	const hooks = s.tmux(s.servers.sessions, "show-hooks", "-g");
	s.save("hooks.txt", hooks);
	expect(hooks).toContain(`client-detached[0] run-shell -b "${moved} __deck terminals`);
	expect(hooks).not.toContain(`${repo}/dist/swb`);
	expect(s.tmux(s.servers.sessions, "show", "-gqv", "@swb_conf_version")).not.toBe("stale");
});

test("Alt+Enter arrives as CSI-u and Shift+Enter still works", async () => {
	s = piScenario("phase1", "alt-enter");
	await startManaged(s);
	expect(await typed("M-Enter")).toEqual(["\x1b[13;3u"]);
	expect(await typed("S-Enter")).toEqual(["\x1b[13;2u"]);
});

test("clicking a link in fullscreen pi opens it, though pi started with no client to ask whether tmux forwards hyperlinks", async () => {
	s = piScenario("phase1", "links");
	const settings = join(s.env.PI_CODING_AGENT_DIR as string, "settings.json");
	writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), tuiMode: "fullscreen" }));
	const opened = join(s.home, "opened");
	for (const opener of ["xdg-open", "open"]) {
		writeFileSync(join(s.bin, opener), `#!/bin/sh\nprintf %s "$1" > ${opened}\n`, { mode: 0o755 });
	}
	await startManaged(s);
	await prompt(s, "reply see [the docs](mailto:ops@example.com)");
	await waitFor(s, "replied.see [the docs](mailto:ops@example.com)");
	const lines = await until(
		() => {
			const screen = s.screen().split("\n");
			return screen.findLastIndex((line) => line.includes("see the docs")) >= 0 && screen;
		},
		budgets.settle,
		"the reply's link",
	);
	const row = lines.findLastIndex((line) => line.includes("see the docs"));
	s.swb("drive", "click", `${(lines[row] as string).indexOf("the docs") + 1}`, `${row}`);
	await until(() => existsSync(opened), budgets.settle, "the opener");
	expect(readFileSync(opened, "utf8")).toBe("mailto:ops@example.com");
});

test("a user tmux.conf binding M-z and setting window-style changes nothing inside pi", async () => {
	s = piScenario("phase1", "user-tmux-conf");
	const conf = "bind -n M-z display-message hijacked\nset -g window-style bg=red\n";
	writeFileSync(`${s.home}/.tmux.conf`, conf);
	mkdirSync(`${s.home}/.config/tmux`, { recursive: true });
	writeFileSync(`${s.home}/.config/tmux/tmux.conf`, conf);
	await startManaged(s);
	expect(await typed("M-z")).toEqual(["\x1b[122;3u"]);
	const replies = await typed("-l", "/e2e-bg", "Enter");
	expect(replies).toContain("\x1b]11;rgb:f9f9/f5f5/d7d7\x1b\\");
});

test("a session live in one managed pi cannot be opened in another", async () => {
	s = piScenario("phase1", "single-host");
	const first = await startManaged(s);
	await prompt(s, "/name Only here");
	await settled(s, first.session_id, "the first turn", await prompt(s, "reply once"));

	const second = launchBeside("second", "");
	await until(() => second().includes("faux-1"), budgets.ready, "the second pi");
	s.tmux(s.servers.sessions, "send-keys", "-t", "second", "-l", "/resume");
	s.tmux(s.servers.sessions, "send-keys", "-t", "second", "Enter");
	await until(() => second().includes("Only here"), budgets.settle, "the picker");
	s.tmux(s.servers.sessions, "send-keys", "-t", "second", "-l", "Only here");
	s.tmux(s.servers.sessions, "send-keys", "-t", "second", "Enter");
	const refused = await until(() => second().includes("already open in another pi") && second(), budgets.settle, "the /resume refusal");
	s.save("resume-refused.txt", refused);

	const third = launchBeside("third", `--session-id ${first.session_id}`);
	const red = await until(
		() =>
			third().includes(`swb: not recording · roster: R reload · transcript saved · session ${first.session_id} is already open`) && third(),
		budgets.ready,
		"the red footer",
	);
	s.save("session-id-refused.txt", red);
	expect(runtimes(s).filter((r) => r.session_id === first.session_id)).toEqual([first]);
});

/** Raw terminal input pi receives for one `drive keys` call. */
async function typed(...keys: string[]): Promise<string[]> {
	const log = `${s.home}/e2e-signals/input.log`;
	writeFileSync(log, "");
	s.keys(...keys);
	await Bun.sleep(500);
	return readFileSync(log, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

/** A managed pi on the sessions server with no viewer, launched with swb's token; returns its screen. */
function launchBeside(name: string, args: string): () => string {
	const db = `${s.home}/.local/state/agent-switchboard/swb.db`;
	s.tmux(
		s.servers.sessions,
		"new-session",
		"-d",
		"-s",
		name,
		"-x",
		"140",
		"-y",
		"40",
		"-c",
		s.project,
		"-e",
		"SWB_MANAGED=1",
		"-e",
		`SWB_DB=${db}`,
		"-e",
		`SWB_TMUX_SESSION=${name}`,
		"-e",
		`SWB_BIN=${s.bin}/swb`,
		`${s.bin}/pi --extension ${s.home}/.local/state/agent-switchboard/lines/pi/*.js ${args}`,
	);
	return () => s.tmux(s.servers.sessions, "capture-pane", "-p", "-t", name);
}
