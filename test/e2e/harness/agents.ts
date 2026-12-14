import { expect } from "bun:test";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionId } from "../../../packages/shared/src/index.ts";
import { repliedSignal } from "../fakes/agent.ts";
import { cursorTo, entry, waitState } from "./deck.ts";
import { budgets, type Harness, type LsEntry, release, type Scenario, until } from "./index.ts";

export const ready = 60_000;

export function askBeforeBash(s: Scenario): void {
	const path = join(s.home, ".claude/settings.json");
	const settings = JSON.parse(readFileSync(path, "utf8"));
	const command = `echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"Confirm this command"}}'`;
	settings.hooks = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] };
	writeFileSync(path, JSON.stringify(settings));
}

/**
 * Starts Claude Code's next sessions in auto mode, with Bash left to its classifier rather than allowed outright.
 * Through a gateway, as the fake is, auto mode first stops on a note about how it bills, acknowledged here.
 */
export function claudeAutoMode(s: Scenario): void {
	writeFileSync(join(s.home, ".claude/settings.json"), JSON.stringify({ permissions: { defaultMode: "auto" } }));
	const claudeJson = join(s.home, ".claude.json");
	writeFileSync(
		claudeJson,
		JSON.stringify({ ...JSON.parse(readFileSync(claudeJson, "utf8")), autoModeClassifierBillingNoticeAcknowledgedAt: Date.now() }),
	);
}

/** Starts a session in a harness the way session_launch does, and returns its row once its first turn has settled. */
export async function launched(
	s: Scenario,
	harness: Harness | null,
	briefing: string,
	from?: string,
	flags: string[] = [],
): Promise<LsEntry> {
	const since = Date.now();
	const out = JSON.parse(
		await Bun.spawn(
			[
				`${s.bin}/swb`,
				"launch",
				...(harness ? ["--harness", harness] : []),
				...flags,
				"--cwd",
				s.project,
				...(from ? ["--from", from] : []),
			],
			{
				env: s.env,
				cwd: s.project,
				stdin: new Blob([briefing]),
				stdout: "pipe",
				stderr: "inherit",
			},
		).stdout.text(),
	) as { output: { link: string } };
	const id = sessionId(out.output.link);
	await settled(s, id, `the ${harness ?? "carried"} session's first turn to settle`, since);
	return entry(s, id);
}

/**
 * Waits until a session's turn that ran at or after `since` is over, for swb and for the harness's own TUI. Idle from
 * before `since` doesn't count, so a turn typed a moment ago and not yet recorded isn't taken for over: take it after
 * the turn before was over, and before whatever starts this one. Codex's
 * app-server settles a turn before its TUI does, and until then the TUI refuses /new and /compact, and takes a prompt
 * into the finishing turn, which can end without it. The TUI puts its own status after the thread id in its pane title.
 */
export async function settled(s: Scenario, id: string, what: string, since: number): Promise<void> {
	const { harness } = await until(() => s.ls().find((e) => e.id === id && e.activity === "idle" && e.activityAt >= since), ready, what);
	if (harness === "codex")
		await until(
			() =>
				s
					.tmux(s.servers.sessions, "display", "-p", "-t", s.pane(host(s, id)), "#{pane_title}")
					.trim()
					.endsWith("Ready"),
			ready,
			`${what}, in Codex's TUI`,
		);
}

/**
 * Waits until a session's pane shows `text` and the turn that drew it, run at or after `since`, is over. What a session
 * draws comes ahead of what its line records, so a step that reads swb's records, or types into the session, waits for
 * this. A wait on the pane alone is for something drawn mid-turn, such as a dialog.
 */
export async function answered(s: Scenario, id: string, text: string, what: string, since: number): Promise<void> {
	await until(() => pane(s, id).includes(text), ready, what);
	await settled(s, id, `${what}, its turn over`, since);
}

/** As answered, for a scripted `reply <marker>` turn, which its fake signals by repliedSignal. */
export async function replied(s: Scenario, id: string, marker: string, what: string, since: number): Promise<void> {
	await until(() => s.signal(repliedSignal(marker)) !== "", ready, what);
	await settled(s, id, `${what}, its turn over`, since);
}

/** Sends a message the way session_send_message does, from a session, and returns swb's receipt. */
export async function send(
	s: Scenario,
	from: string,
	to: string,
	body: string,
): Promise<{ output: { response: string; delivered: boolean } }> {
	const proc = Bun.spawn([`${s.bin}/swb`, "send", "--from", from, "--to", to], {
		env: s.env,
		cwd: s.project,
		stdin: new Blob([body]),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
	if (code !== 0) throw new Error(`swb send: ${err}`);
	return JSON.parse(out);
}

export function host(s: Scenario, id: string): string {
	return s.query<{ tmux_session: string }>("select tmux_session from runtimes where session_id = ?", id)[0]?.tmux_session as string;
}

/** Every running process's command line. */
export function commands(): string[] {
	return Bun.spawnSync(["ps", "-eo", "args="]).stdout.toString().split("\n");
}

export function pane(s: Scenario, id: string): string {
	return s.tmux(s.servers.sessions, "capture-pane", "-p", "-J", "-S", "-500", "-t", s.pane(host(s, id)));
}

/**
 * Types a prompt into a session's own TUI, as a person would, and returns when it began, for `settled` and `answered`.
 * Pasted, so a TUI that reads it late still sees the Enter as its own key: Codex takes keys arriving with a burst of
 * typing as part of a paste, and leaves the prompt unsent.
 */
export function type(s: Scenario, id: string, text: string): number {
	const at = Date.now();
	const [runtime] = s.query<{ tmux_session: string; harness: string }>(
		"select tmux_session, harness from runtimes where session_id = ?",
		id,
	);
	if (!runtime) throw new Error(`no runtime for ${id}`);
	const target = s.pane(runtime.tmux_session);
	s.tmux(s.servers.sessions, "set-buffer", "-b", "e2e-type", "--", text);
	s.tmux(s.servers.sessions, "paste-buffer", "-p", "-d", "-b", "e2e-type", "-t", target);
	if (runtime.harness === "codex") Bun.sleepSync(300);
	s.tmux(s.servers.sessions, "send-keys", "-t", target, "Enter");
	return at;
}

export async function cardEndings(s: Scenario, harness: Harness): Promise<void> {
	const [cut, quit, stopped, failed] = (await Promise.all(
		["cut", "quit", "stopped", "failed"].map((name) => launched(s, harness, `reply ${name}`)),
	)) as [LsEntry, LsEntry, LsEntry, LsEntry];
	const held = (name: string) =>
		`run echo entered > ${s.home}/e2e-signals/${name}.entered; until [ -e ${s.home}/e2e-signals/${name}.release ]; do sleep 0.1; done`;
	type(s, cut.id, held("k1"));
	type(s, quit.id, held("q1"));
	type(s, stopped.id, held("e1"));
	type(s, failed.id, "fail boom");
	await until(() => ["k1", "q1", "e1"].every((name) => s.signal(`${name}.entered`) !== ""), ready, "the tool calls running");
	await until(
		() => [cut, quit, stopped].every(({ id }) => /→ [^\n]+echo entered/.test(recalled(s, id))),
		ready,
		"the tool calls persisted for the dormant cards",
	);
	await until(() => entry(s, failed.id).errored, ready, "the failed turn recorded");
	const pid = (id: string) => (s.query<{ pid: number }>("select pid from runtimes where session_id = ?", id)[0] as { pid: number }).pid;
	const socket = `${host(s, cut.id)}.sock`;
	process.kill(pid(cut.id), "SIGKILL");
	if (harness === "codex")
		await until(
			() =>
				!commands().some(
					(args) => (args.includes(socket) && args.includes("app-server")) || args.includes(`${s.home}/e2e-signals/k1.release`),
				),
			budgets.settle,
			"the app-server and its tool gone with their host",
		);
	// What swb quit --force sends.
	process.kill(pid(quit.id), "SIGTERM");
	s.tmux(s.servers.sessions, "send-keys", "-t", s.pane(host(s, stopped.id)), "Escape");
	await until(
		() =>
			!entry(s, cut.id).live &&
			!entry(s, quit.id).live &&
			entry(s, stopped.id).activity === "idle" &&
			entry(s, failed.id).activity === "idle",
		ready,
		"one killed, one shut down, one stopped, one failed",
	);
	expect([entry(s, cut.id).cutOff, entry(s, quit.id).cutOff]).toEqual(["killed", "shutdown"]);
	// Errored, live or not, marks its row as a cut-off one does; stopped doesn't.
	expect([cut, quit, stopped, failed].map(({ id }) => entry(s, id).errored)).toEqual([false, false, false, true]);
	for (const { id } of [stopped, failed]) s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(host(s, id)));
	await until(() => !entry(s, stopped.id).live && !entry(s, failed.id).live, budgets.settle, "both dormant");
	expect([entry(s, stopped.id).cutOff, entry(s, failed.id).cutOff]).toEqual([null, null]);

	s.swb("drive", "start");
	const glyphs = await waitState(s, "every row", (x) => x.rows.filter((r) => r.kind === "session").length === 4);
	const glyphOf = (id: string) => glyphs.rows.flatMap((r) => (r.kind === "session" && r.id === id ? [r.glyph] : []))[0];
	expect([cut, quit, stopped, failed].map(({ id }) => glyphOf(id))).toEqual(["↯", "↯", "●", "×"]);
	const card = async (id: string, ending: string, transcript: string, peek?: string) => {
		await cursorTo(s, id);
		if (peek) await until(() => s.screen().includes(peek), budgets.settle, peek);
		s.swb("drive", "move", "130", "35");
		await until(() => [ending, transcript].every((text) => s.screen().includes(text)), budgets.settle, `${ending}, ${transcript}`);
		return s.screen();
	};
	const cutCard = await card(cut.id, "↯ cut off · killed · ⏎ Resume unfinished turn", "$ echo entered", "cut off · killed");
	s.save("cut.txt", cutCard);
	s.save("quit.txt", await card(quit.id, "↯ cut off · shut down · ⏎ Resume unfinished turn", "$ echo entered", "cut off · shut down"));
	const stoppedCard = await card(stopped.id, "stopped · ⏎ Wake & focus", "$ echo entered");
	s.save("stopped.txt", stoppedCard);
	await cursorTo(s, failed.id);
	const failedPeek = await waitState(
		s,
		"the provider error in the wide Peek",
		(x) => x.peek?.lines.some((line) => line.includes("invalid request: boom")) ?? false,
	);
	expect(failedPeek.peek?.lines.join("\n")).not.toContain("you fail boom");
	const failedCard = await card(failed.id, "errored · ⏎ Wake & focus", "invalid request: boom");
	s.save("failed.txt", failedCard);
	expect(stoppedCard).not.toContain("Resume unfinished turn");
	expect(failedCard).not.toContain("$ echo entered");
	s.swb("drive", "resize", "80x30");
	await until(() => s.screen().includes("i ▸ details"), budgets.settle, "narrow details available");
	s.keys("i");
	await until(() => /× .*invalid request: boom/.test(s.screen()), budgets.settle, "the provider error in narrow details");
	expect(s.screen()).not.toContain("you fail boom");
	s.keys("i");
	s.swb("drive", "resize", "140x40");
	await waitState(s, "the wide Deck restored", (x) => !x.layout.rosterOnly);
	s.keys("n");
	await waitState(s, "the directory picker", (x) => x.mode === "picker");
	await until(() => !s.screen().includes("⏎ Wake & focus"), budgets.settle, "the picker owns Enter, not the card");
	s.keys("Escape");
	await waitState(s, "the roster again", (x) => x.mode === "roster");
	for (const name of ["k1", "q1", "e1"]) release(s, name);

	// Waking the cut-off session starts a turn that picks its last one back up; waking the stopped one doesn't.
	const prompted = (id: string) =>
		(s.query<{ at: number }>("select last_prompt_at as at from sessions where session_id = ?", id)[0] as { at: number }).at;
	const before = prompted(cut.id);
	await cursorTo(s, cut.id);
	s.keys("w");
	await until(
		() => entry(s, cut.id).live && entry(s, cut.id).activity === "idle" && prompted(cut.id) > before,
		ready,
		"the cut-off turn continued and settled",
	);
	expect(entry(s, cut.id).cutOff).toBeNull();
	await cursorTo(s, stopped.id);
	s.keys("w");
	await until(() => entry(s, stopped.id).live, ready, "the stopped session awake");
	// A continue, typed or not, would start as the woken harness comes up, so by the time this prompt's reply is
	// recorded it would show beside it.
	type(s, stopped.id, "reply after waking");
	const woken = await until(
		() => {
			const text = recalled(s, stopped.id);
			return /reply after waking[\s\S]* · agent\b/.test(text) && text;
		},
		ready,
		"the reply after waking recorded",
	);
	// Claude Code writes "No response requested." as it resumes a conversation stopped mid-turn; no model turn wrote it.
	const afterStop = (woken.split("[the turn was stopped]").at(-1) as string).replace(
		/\[\w+ · agent[^\]]*\]\nNo response requested\.\n/,
		"",
	);
	expect(afterStop.match(/ · (user|agent)\b/g)).toEqual([" · user", " · agent"]);
	s.save("continued.txt", pane(s, cut.id));

	// The next turn clears an error.
	await cursorTo(s, failed.id);
	s.keys("w");
	await until(() => entry(s, failed.id).live, ready, "the errored session awake");
	const errored = prompted(failed.id);
	type(s, failed.id, "reply recovered");
	await until(() => prompted(failed.id) > errored && entry(s, failed.id).activity === "idle", ready, "a turn after the error");
	expect(entry(s, failed.id).errored).toBe(false);
}

/** A session's conversation as session_recall's reader reads it: from its first entry, or as `args` say. */
export function recalled(s: Scenario, id: string, args: Record<string, unknown> = {}): string {
	const run = Bun.spawnSync([`${s.bin}/swb`, "recall", "read", id], {
		env: s.env,
		cwd: s.project,
		stdin: Buffer.from(JSON.stringify(args)),
	});
	if (run.exitCode !== 0) throw new Error(`swb recall read ${id}: ${run.stderr.toString()}`);
	return (JSON.parse(run.stdout.toString()) as { text: string }).text;
}

/**
 * Waits for a Claude Code subagent to finish and its parent's turn after it to end. Claude Code runs an Agent call in
 * the background: the call returns at once, and the subagent's end starts a turn of its own in the parent.
 */
export async function subagentDone(s: Scenario, parent: string, description: string): Promise<void> {
	await until(
		() => new RegExp(`Agent "${description}" finished[\\s\\S]*✻[^\\n]*done`).test(pane(s, parent)),
		30_000,
		`subagent "${description}" finished, and its parent's turn after it`,
	);
}

/** Appends a turn to a dormant session's transcript as its harness, resumed outside swb, would write one. */
export function outsideTurn(s: Scenario, id: string, prompt: string, reply: string): void {
	const [row] = s.query<{ transcript: string; harness: string }>("select transcript, harness from sessions where session_id = ?", id);
	if (!row) throw new Error(`no session ${id}`);
	if (row.harness !== "codex") throw new Error(`outsideTurn writes only Codex rollouts, not ${row.harness}'s transcript`);
	const timestamp = new Date().toISOString();
	const message = (role: string, type: string, text: string) =>
		JSON.stringify({ timestamp, type: "response_item", payload: { type: "message", role, content: [{ type, text }] } });
	appendFileSync(row.transcript, `${message("user", "input_text", prompt)}\n${message("assistant", "output_text", reply)}\n`);
}

export type Hit = { id: string; matches: { subagent?: string }[] };

/**
 * The sessions a search found, as its caller's model read them: the JSON Claude Code and Codex hand theirs, which Codex
 * prefixes with its timing, or the text pi hands its own.
 */
export function hits(output: string): Hit[] {
	if (output === "No sessions match.") return [];
	if (output.startsWith("Sessions (")) {
		const found: Hit[] = [];
		for (const line of output.split("\n")) {
			const link = /^- (\[.*?\]\(\S+\)) · /.exec(line)?.[1];
			if (link) found.push({ id: sessionId(link), matches: [] });
			else if (line.startsWith("  - ")) found.at(-1)?.matches.push({ subagent: /, in subagent "([^"]+)"/.exec(line)?.[1] });
		}
		return found;
	}
	const { sessions } = JSON.parse(output.slice(output.indexOf("{"))) as { sessions: { link: string; matches: Hit["matches"] }[] };
	return sessions.map(({ link, matches }) => ({ id: sessionId(link), matches }));
}

/** The ids of the sessions a search found, in its order. */
export const idsOf = (output: string): string[] => hits(output).map((hit) => hit.id);
