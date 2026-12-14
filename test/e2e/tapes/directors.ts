import { expect } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DeckState, SessionStateRow } from "../../../packages/cli/src/deck/protocol.ts";
import { sessionLink } from "../../../packages/shared/src/index.ts";
import { askBeforeBash, claudeAutoMode, recalled, subagentDone, type as typeAgent } from "../harness/agents.ts";
import { config, cursorTo, glide, headerRows, launched, launchTry, seed, sessionRows } from "../harness/deck.ts";
import {
	codexFeature,
	git,
	gitRepo,
	gitWorktree,
	type Harness,
	type LsEntry,
	launchedId,
	release,
	type Scenario,
	until,
	which,
} from "../harness/index.ts";
import { scheduled, swbIn } from "../harness/schedules.ts";

export type Director = {
	/** The harnesses on the scenario's PATH, as `scenario` takes them. */
	harnesses?: Harness[];
	/** A scenario of the director's own making, in place of one with `harnesses`. */
	scenario?: (phase: string, name: string) => Scenario;
	/** Runs before the tape starts. */
	setup?: (s: Scenario) => Promise<void>;
	/** Runs alongside the tape, playing everything that isn't the human at the keyboard. */
	run?: (s: Scenario) => Promise<void>;
};

export const NVIM = which("nvim");
export const TAPE = 40_000;

/** The one Deck the tape's terminal opened. */
export function deck(s: Scenario): DeckState {
	return JSON.parse(s.swb("deck", "state", "--json"));
}

export async function waitDeck(s: Scenario, what: string, probe: (st: DeckState) => boolean): Promise<DeckState> {
	return until(
		() => {
			try {
				const st = deck(s);
				return probe(st) && st;
			} catch {
				return false;
			}
		},
		TAPE,
		what,
	);
}

export async function waitLs(s: Scenario, what: string, probe: (ls: LsEntry[]) => boolean, timeout = TAPE): Promise<LsEntry[]> {
	return until(
		() => {
			const ls = s.ls();
			return probe(ls) && ls;
		},
		timeout,
		what,
	);
}

/** The Deck the drive harness's terminal is attached to, which the tape watches. */
export function drive(s: Scenario): DeckState {
	return JSON.parse(s.swb("drive", "state"));
}

export async function waitDrive(s: Scenario, what: string, probe: (st: DeckState) => boolean): Promise<DeckState> {
	return until(
		() => {
			try {
				const st = drive(s);
				return probe(st) && st;
			} catch {
				return false;
			}
		},
		TAPE,
		what,
	);
}

/** A cell inside the first `text` between columns `from` and `cols`, for `swb drive`. */
export async function onScreen(s: Scenario, text: string, cols: number, from = 0): Promise<[number, number]> {
	return until(
		() => {
			const lines = s.swb("drive", "capture").split("\n");
			const at = lines.findIndex((line) => line.slice(from, cols).includes(text));
			return at !== -1 && ([(lines[at] as string).indexOf(text, from) + 1, at] as [number, number]);
		},
		TAPE,
		`${text} on screen`,
	);
}

export const entered = (s: Scenario, name: string) => until(() => s.signal(`${name}.entered`) !== "", TAPE, `${name} held`);

export function files(s: Scenario): void {
	mkdirSync(join(s.project, "src"));
	writeFileSync(join(s.project, "README.md"), "# project\n\nA small project for the switchboard to look after.\n");
	writeFileSync(join(s.project, "src/main.ts"), 'console.log("hello");\n');
}

/** Starts a session the way session_launch does, titled, and waits for its first turn to settle; returns its id. */
export async function launch(s: Scenario, harness: Harness, title: string): Promise<string> {
	const proc = Bun.spawn([`${s.bin}/swb`, "launch", "--harness", harness, "--cwd", s.project, "--title", title], {
		env: s.env,
		cwd: s.project,
		stdin: new Blob([`reply ${title}`]),
		stdout: "pipe",
		stderr: "inherit",
	});
	const id = launchedId(await proc.stdout.text());
	await waitLs(s, `${title} idle`, (ls) => ls.find((e) => e.id === id)?.activity === "idle");
	return id;
}

export function hostOf(s: Scenario, id: string): string {
	return s.query<{ tmux_session: string }>("select tmux_session from runtimes where session_id = ?", id)[0]?.tmux_session as string;
}

/** Types into a session's own TUI, as the agent's user would, while the tape's human is elsewhere. */
export function typeInto(s: Scenario, id: string, text: string): void {
	s.tmux(s.servers.sessions, "send-keys", "-t", s.pane(hostOf(s, id)), "-l", text);
	Bun.sleepSync(300);
	s.tmux(s.servers.sessions, "send-keys", "-t", s.pane(hostOf(s, id)), "Enter");
}

/** A launch as session_launch makes one, its briefing its first prompt; returns its id once it's recorded. */
export async function launchAs(
	s: Scenario,
	harness: Harness,
	cwd: string,
	title: string,
	briefing: string,
	options: { group?: string; from?: string } = {},
): Promise<string> {
	const args = ["--harness", harness, "--cwd", cwd, "--title", title];
	if (options.group) args.push("--group", options.group);
	if (options.from) args.push("--from", options.from);
	const proc = Bun.spawn([`${s.bin}/swb`, "launch", ...args], {
		env: s.env,
		cwd,
		stdin: new Blob([briefing]),
		stdout: "pipe",
		stderr: "inherit",
	});
	return launchedId(await proc.stdout.text());
}

export const settled = (s: Scenario, title: string, id: string) =>
	waitLs(s, `${title} idle`, (ls) => ls.find((e) => e.id === id)?.activity === "idle", 2 * TAPE);

/** Prompts a session through its own TUI and waits for that turn to settle. */
export async function turn(s: Scenario, id: string, text: string): Promise<void> {
	const prompted = () => s.query<{ at: number }>("select last_prompt_at as at from sessions where session_id = ?", id)[0]?.at ?? 0;
	const before = prompted();
	typeInto(s, id, text);
	await waitLs(s, text, (ls) => prompted() > before && ls.find((e) => e.id === id)?.activity === "idle");
}

/** Marks sessions visited now, as a look at each on the Stage would. */
export function visited(s: Scenario, ...ids: string[]): void {
	for (const id of ids)
		s.query(
			"INSERT INTO marks (session_id, visited_at) VALUES (?, ?) ON CONFLICT (session_id) DO UPDATE SET visited_at = excluded.visited_at",
			id,
			Date.now() + 1000,
		);
}

/**
 * The tape asks for each step by filtering the roster for that step's text, which also puts the cursor on the row the
 * frame wants, and leaving the filter up; the director takes the steps in order, clearing each filter before it acts, so
 * neither side races the other.
 */
export async function onRequest(s: Scenario, steps: [string, () => Promise<void> | void][]): Promise<void> {
	const filter = () => {
		try {
			const st = drive(s);
			// Committed with Enter: while the tape is still typing, the roster is in filter mode.
			return st.mode === "roster" ? st.filter : null;
		} catch {
			return null;
		}
	};
	for (const [marker, step] of steps) {
		await until(() => filter() === marker, 3 * TAPE, `the tape asking for ${marker}`);
		s.keys("Escape", "Escape");
		await until(() => filter() === "", TAPE, `${marker} cleared`);
		await step();
	}
}

export const directors: Record<string, Director> = {
	// Claude Code and Codex on their own, without swb, in the gallery's terminal: references for the design review.
	references: {
		harnesses: ["claude", "codex"],
		setup: async (s) => {
			gitRepo(s, s.project);
			files(s);
			git(s, s.project, "add", ".");
			git(s, s.project, "commit", "-q", "-m", "files");
			writeFileSync(join(s.project, "src/main.ts"), 'console.log("hello, v3");\n');
		},
	},

	settings: {
		harnesses: ["claude", "codex"],
		setup: async (s) => {
			files(s);
			config(s, '# mine: Settings keeps this comment\ninactive_after = "96h" # long weekends\n');
			await seed(s, { turns: ["plan the v3 migration"], title: "Plan the v3 migration" });
		},
		run: async (s) => {
			const file = join(s.env.XDG_CONFIG_HOME as string, "agent-switchboard", "config.toml");
			await waitDeck(s, "Settings", (x) => x.mode === "settings");
			await waitDeck(s, "the shortlist written", (x) => x.settings?.items.some((i) => i.kind === "preset" && i.set) ?? false);
			await waitDeck(s, "the add search", (x) => x.settings != null && x.settings.adding !== null);
			await waitDeck(s, "the picker", (x) => x.picker !== null);
			await waitDeck(s, "the picker closed", (x) => x.picker === null && x.mode === "roster");
			const good = readFileSync(file, "utf8");
			expect(good).toContain('inactive_after = "3d" # long weekends');
			expect(good).toContain("[[presets]]");
			// A hand edit gone wrong while the Deck is open.
			writeFileSync(file, good.replace("[[presets]]", '[[presets]]\nmodle = "opus"'));
			await waitDeck(s, "the error shown", (x) => x.configError !== null);
			await waitDeck(s, "Settings on the error", (x) => x.mode === "settings");
			await waitDeck(s, "back to the roster", (x) => x.mode === "roster");
			writeFileSync(file, good);
			await waitDeck(s, "the error cleared", (x) => x.configError === null);
		},
	},

	"operator-instructions": {
		setup: async (s) => {
			files(s);
			await seed(s, { turns: ["plan the v3 migration"], title: "Plan the v3 migration" });
		},
		run: async (s) => {
			const agents = join(s.env.XDG_CONFIG_HOME as string, "agent-switchboard", "operator", "AGENTS.md");
			await waitDeck(s, "the editor", (x) => x.settings?.prose?.focused === true);
			const shipped = readFileSync(agents, "utf8");
			// Saved with no key pressed for it.
			await until(() => readFileSync(agents, "utf8").endsWith("lead with the one that's waited longest.\n"), TAPE, "AGENTS.md rewritten");
			expect(readFileSync(agents, "utf8").startsWith(`${shipped}\n## My preferences\n\nPrefer Codex`)).toBe(true);
			// After the tape's look at what it typed.
			await Bun.sleep(3000);
			// A long style guide pasted in, as the tape can't: the shipped instructions, over and over, past the cap.
			const paste = join(s.root, "paste.md");
			writeFileSync(paste, `\n\n${shipped.repeat(Math.ceil(16_000 / shipped.length))}`);
			const roster = s.tmux(s.servers.sessions, "display", "-p", "-t", "=deck:.0", "#{pane_id}");
			s.tmux(s.servers.sessions, "load-buffer", "-b", "guide", paste);
			s.tmux(s.servers.sessions, "paste-buffer", "-p", "-b", "guide", "-t", roster);
			await waitDeck(s, "the paste cut at the cap", (x) => x.settings?.prose?.text.length === 16_000);
			await waitDeck(s, "back to the roster", (x) => x.mode === "roster");
			// What the tape typed at the cap never went in.
			expect(readFileSync(agents, "utf8")).not.toContain("and one more thing");
			expect(readFileSync(agents, "utf8").length).toBeGreaterThan(shipped.length + 15_000);
		},
	},

	"operator-harness": {
		harnesses: ["claude", "codex"],
		setup: async (s) => {
			files(s);
			await launch(s, "codex", "Docs writer");
			// Claude Code asks once to trust a folder, the Operator's included.
			s.trust(join(s.env.XDG_CONFIG_HOME as string, "agent-switchboard", "operator"));
		},
		run: async (s) => {
			const operator = await waitLs(s, "a Claude Code Operator", (ls) => ls.some((e) => e.operator && e.harness === "claude")).then(
				(ls) => ls.find((e) => e.operator) as LsEntry,
			);
			const codex = s.ls().find((e) => e.harness === "codex")?.id as string;
			await until(
				() =>
					s.query("select 1 from messages where source_id = ? and target_id = ? and delivered_at is not null", operator.id, codex).length >
					0,
				TAPE,
				"the Operator's message delivered to Codex",
			);
		},
	},

	"reader-map": {
		harnesses: ["claude"],
		setup: async (s) => {
			files(s);
			const parent = await launch(s, "claude", "Parent ready");
			typeInto(s, parent, "reply The deploy beacon lives in src/main.ts");
			await until(() => /· agent ·[^\n]*\]\nThe deploy beacon/.test(recalled(s, parent)), TAPE, "the parent's second turn");
			const subagent = {
				description: "Find the beacon",
				subagent_type: "general-purpose",
				prompt: "reply The beacon at src/main.ts:1 says hello",
			};
			typeInto(s, parent, `call Agent ${JSON.stringify(subagent)}`);
			await subagentDone(s, parent, subagent.description);
		},
	},

	"codex-rewind": {
		harnesses: ["codex"],
		setup: async (s) => {
			files(s);
			const codex = await launch(s, "codex", "Name the CLI release");
			typeInto(s, codex, "reply Use semver for the CLI");
			await until(() => recalled(s, codex).includes("Use semver for the CLI\n"), TAPE, "the second turn");
			typeInto(s, codex, "reply Call it version 2.0");
			await until(() => recalled(s, codex).includes("Call it version 2.0\n"), TAPE, "the third turn");
			await waitLs(s, "Codex idle", (ls) => ls[0]?.activity === "idle");
		},
		run: async (s) => {
			const codex = s.ls()[0]?.id as string;
			// The tape's Esc Esc rewinds in Codex's own TUI; swb reads on in the rollout the revert started.
			await until(
				() => {
					const read = recalled(s, codex);
					return read.includes("Call it version 1.5\n") && !read.includes("version 2.0");
				},
				TAPE,
				"the rewound turn on the active branch",
			);
		},
	},

	"codex-subagents": {
		harnesses: ["codex"],
		setup: async (s) => {
			files(s);
			codexFeature(s, "multi_agent_v2");
			const parent = await launch(s, "codex", "Find the deploy beacon");
			// The message is OpenAI's encrypted token, as a real model writes it; the fake reads it.
			const token = `gAAAAA${Buffer.from("reply The beacon at src/main.ts:1 says hello").toString("base64url")}`;
			typeInto(s, parent, `call spawn_agent ${JSON.stringify({ message: token, task_name: "find_beacon" })}`);
			await until(
				() => {
					const map = Bun.spawnSync([`${s.bin}/swb`, "recall", "map", parent], {
						env: s.env,
						stdin: Buffer.from('{"section":"subagents"}'),
					});
					return map.stdout.toString().includes("find_beacon");
				},
				TAPE,
				"the subagent in its parent's map",
			);
			await waitLs(s, "the parent idle", (ls) => ls[0]?.activity === "idle");
		},
	},

	"show-session": {
		setup: async (s) => {
			const infra = join(s.root, "infra");
			const operator = join(s.env.XDG_CONFIG_HOME as string, "agent-switchboard/operator");
			mkdirSync(infra);
			mkdirSync(operator, { recursive: true });
			await launched(s, "reply drafted", { cwd: s.project, title: "Draft the v3 changelog" });
			await launched(s, "reply bisected", { cwd: s.project, title: "Bisect the flaky login test" });
			await launched(s, "reply measured", { cwd: s.project, title: "Profile roster render" });
			const certs = await launched(s, "reply certs rotated", { cwd: infra, title: "Rotate the staging certs" });
			await launched(s, "reply pinned", { cwd: infra, title: "Pin the base image" });
			await launched(s, "reply on it", { cwd: operator, title: "Morning triage" });
			const host = s.query<{ tmux_session: string }>("select tmux_session from runtimes where session_id = ?", certs)[0]?.tmux_session;
			s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(host as string));
			await waitLs(s, "the certs session dormant", (ls) => ls.find((e) => e.id === certs)?.live === false);
		},
		run: async (s) => {
			const target = s.ls().find((e) => e.title === "Rotate the staging certs")?.id as string;
			const shown = await waitDeck(s, "the certs session live", (x) => x.cursor === target && x.staged.kind === "live");
			expect(shown).toMatchObject({ focus: "stage", staged: { id: target } });
			await Bun.sleep(3000);
		},
	},

	"operator-tidy": {
		setup: async (s) => {
			const infra = join(s.root, "infra");
			const operator = join(s.env.XDG_CONFIG_HOME as string, "agent-switchboard/operator");
			mkdirSync(infra);
			mkdirSync(operator, { recursive: true });
			await launched(s, "reply measured", { cwd: s.project, title: "Profile roster render" });
			await launched(s, "reply pinned", { cwd: s.project, title: "Pin the base image" });
			const certs = await launched(s, "reply certs rotated", { cwd: infra, title: "Rotate the staging certs" });
			await launchTry(s, "reply child renew", { from: certs, title: "Renew the wildcard cert" });
			await entered(s, "child.renew");
			await launched(s, "reply on it", { cwd: operator, title: "Morning triage" });
		},
		run: async (s) => {
			await waitLs(s, "Pin the base image in hygiene", (ls) => ls.some((e) => e.title === "Pin the base image" && e.group === "hygiene"));
			await waitLs(s, "the render session retitled", (ls) => ls.some((e) => e.title === "Roster render at 60 fps"));
			const family = (ls: LsEntry[]) => ls.filter((e) => e.title === "Rotate the staging certs" || e.title === "Renew the wildcard cert");
			const operator = s.ls().find((e) => e.title === "Morning triage")?.id as string;
			const host = s.query<{ tmux_session: string }>("select tmux_session from runtimes where session_id = ?", operator)[0]?.tmux_session;
			await until(
				() => s.tmux(s.servers.sessions, "capture-pane", "-p", "-J", "-t", s.pane(host as string)).includes("Nothing changed"),
				TAPE,
				"the refusal in the Operator",
			);
			expect(family(s.ls()).every((e) => e.open)).toBe(true);
			await waitLs(s, "the certs family archived", (ls) => family(ls).every((e) => !e.open && !e.live));
		},
	},

	"launch-wake-archive": {
		harnesses: ["claude", "codex"],
		setup: async (s) => {
			files(s);
			await launch(s, "claude", "API worker");
		},
		run: async (s) => {
			const claude = s.ls()[0]?.id as string;
			const child = await waitLs(s, "the launched Codex session idle", (ls) =>
				ls.some((e) => e.parentId === claude && e.harness === "codex" && e.activity === "idle"),
			).then((ls) => ls.find((e) => e.parentId === claude) as LsEntry);
			await Bun.sleep(1500);
			s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(hostOf(s, child.id)));
			await waitLs(s, "the Codex session dormant", (ls) => ls.find((e) => e.id === child.id)?.live === false);
			await waitLs(s, "the Codex session woken", (ls) => ls.find((e) => e.id === child.id)?.live === true);
			await waitLs(s, "the Codex session archived", (ls) => ls.find((e) => e.id === child.id)?.open === false);
		},
	},

	modes: {
		setup: async (s) => {
			const root = await launched(s, "reply planned", { cwd: s.project, title: "Plan the v3 migration" });
			await launched(s, "reply drafted", { from: root, title: "Draft the schema" });
		},
		run: async (s) => {
			await waitDeck(s, "the archive prompt", (x) => x.mode === "archive");
			await waitDeck(s, "snooze in its place", (x) => x.mode === "snooze" && x.archive === null);
			await waitDeck(s, "the filter", (x) => x.mode === "filter" && x.filter === "plan");
			await waitDeck(s, "back to the roster", (x) => x.mode === "roster");
			expect(s.ls().every((e) => e.open)).toBe(true);
		},
	},

	"roster-hide": {
		setup: async (s) => {
			await seed(s, { turns: ["plan the v3 migration"], title: "Plan the v3 migration" });
		},
		run: async (s) => {
			await waitDeck(s, "Settings", (x) => x.mode === "settings");
			await waitDeck(s, "Settings closed, the list still shown", (x) => x.mode === "roster" && !x.layout.rosterHidden);
			await waitDeck(s, "the keyboard on the Stage", (x) => x.focus === "stage");
			await waitDeck(s, "the list hidden", (x) => x.layout.rosterHidden);
		},
	},

	"archive-schedules": {
		setup: async (s) => {
			const lead = await launched(s, "reply on it", { cwd: s.project, title: "Ship the release" });
			const peer = await launched(s, "reply triaged", { cwd: s.project, title: "Triage issues" });
			const child = await launched(s, "reply reviewed", { from: lead, title: "Review the changelog" });
			await scheduled(s, "reply standup", "--from", lead, "--to", peer, "--cron", "0 9 * * 1-5", "--schedule-label", "Daily standup");
			const nightly = await swbIn(
				s,
				"reply built",
				"launch",
				"--from",
				lead,
				"--title",
				"Nightly",
				"--cron",
				"0 2 * * *",
				"--schedule-label",
				"Nightly build",
			);
			expect(nightly.code).toBe(0);
			await scheduled(s, "reply checked", "--from", peer, "--to", lead, "--at", "PT3H", "--schedule-label", "Check on the release");
			await scheduled(s, "reply rerun", "--from", child, "--at", "PT2H", "--schedule-label", "Re-run the e2e suite");
			await scheduled(s, "reply weekly", "--from", peer, "--cron", "0 10 * * 1", "--schedule-label", "Weekly triage");
			writeFileSync(join(s.home, "lead"), lead);
		},
		run: async (s) => {
			const lead = readFileSync(join(s.home, "lead"), "utf8");
			await waitDeck(s, "the archive prompt", (x) => x.mode === "archive");
			await waitDeck(s, "the schedules prompt", (x) => x.archive?.cancels != null);
			await waitLs(s, "lead and its child archived", (ls) => ls.filter((e) => !e.open).length === 2);
			expect(s.ls().find((e) => e.id === lead)?.open).toBe(false);
			const pending = s.query<{ label: string }>(
				"SELECT schedule_label AS label FROM schedules WHERE next_at IS NOT NULL AND cancelled_at IS NULL ORDER BY label",
			);
			expect(pending.map((r) => r.label)).toEqual(["Weekly triage"]);
		},
	},

	"new-call-off": {
		setup: async (s) => {
			await seed(s, { turns: ["plan the v3 migration"], title: "Plan the v3 migration" });
			mkdirSync(join(s.home, "e2e-signals"), { recursive: true });
			writeFileSync(join(s.home, "e2e-signals", "start.hold"), "");
		},
		run: async (s) => {
			const starting = (x: DeckState) => sessionRows(x).some((r) => r.title === "new session");
			await entered(s, "start");
			await waitDeck(s, "the new session's starting row", (x) => starting(x) && x.focus === "roster");
			const off = await waitDeck(s, "x calls it off", (x) => !starting(x));
			expect(off.waking).toEqual([]);
			expect(off.toasts.filter((t) => t.level === "error")).toEqual([]);
		},
	},

	"unprompted-shut-down": {
		setup: async (s) => {
			await seed(s, { turns: ["plan the v3 migration"], title: "Plan the v3 migration" });
		},
		run: async (s) => {
			const unprompted = (x: DeckState) => sessionRows(x).some((r) => r.provisional);
			await waitDeck(s, "the new session up, unprompted", (x) => unprompted(x) && x.focus === "roster");
			const off = await waitDeck(s, "x shuts it down", (x) => !unprompted(x));
			expect(off.toasts.filter((t) => t.level === "error")).toEqual([]);
		},
	},

	"stuck-start": {
		harnesses: ["claude", "codex"],
		setup: async (s) => {
			gitRepo(s, s.project);
			const guide = await launched(s, "reply drafted", { cwd: s.project, title: "Write the v3 migration guide" });
			const login = await launched(s, "reply fixed", { cwd: s.project, title: "Fix the login redirect", harness: "claude" });
			for (const id of [guide, login]) s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(hostOf(s, id)));
			await waitLs(s, "both dormant", (ls) => ls.every((e) => !e.live));
			s.query("DELETE FROM deck_layout");
			mkdirSync(join(s.home, ".claude/commands"), { recursive: true });
			writeFileSync(join(s.home, ".claude/commands/wt.md"), "---\ndescription: the user's own wt\n---\nRun wt $ARGUMENTS\n");
		},
		run: async (s) => {
			const id = (title: string) => s.ls().find((e) => e.title === title)?.id as string;
			const login = id("Fix the login redirect");
			const guide = id("Write the v3 migration guide");
			await waitLs(s, "Claude registered past the user's /wt", (ls) => ls.find((e) => e.id === login)?.live === true);
			// From here, every harness start holds before it registers, as one that never will.
			mkdirSync(join(s.home, "e2e-signals"), { recursive: true });
			writeFileSync(join(s.home, "e2e-signals", "start.hold"), "");
			await entered(s, "start");
			await waitDeck(s, "the Codex session starting", (x) => x.staged.id === guide && x.staged.kind === "loading");
			const off = await waitDeck(s, "x calls the start off", (x) => x.staged.id === guide && x.staged.kind === "dormant");
			expect(off.waking).toEqual([]);
			expect(off.toasts.filter((t) => t.level === "error")).toEqual([]);
			expect(s.ls().find((e) => e.id === guide)).toMatchObject({ live: false, failedToStart: null });
		},
	},

	"claude-hook": {
		harnesses: ["claude"],
		setup: async (s) => {
			claudeAutoMode(s);
			askBeforeBash(s);
			await launch(s, "claude", "Bash confirmation");
		},
		run: async (s) => {
			await waitDeck(s, "blocked on the hook", (x) => x.rows.some((r) => r.kind === "session" && r.state === "blocked"));
			await waitLs(s, "idle once approved", (ls) => ls[0]?.activity === "idle");
		},
	},

	"claude-auto": {
		harnesses: ["claude"],
		setup: async (s) => {
			claudeAutoMode(s);
			await launch(s, "claude", "Auto worker");
		},
		run: async (s) => {
			await entered(s, "deploy");
			await Bun.sleep(4000);
			expect(s.ls()[0]?.activity).toBe("working");
			release(s, "deploy");
			await waitDeck(s, "the row blocked on the question", (x) => x.rows.some((r) => r.kind === "session" && r.state === "blocked"));
			await waitLs(s, "idle once answered", (ls) => ls[0]?.activity === "idle");
		},
	},

	"filter-search": {
		setup: async (s) => {
			await seed(
				s,
				{ title: "Audit the mutex usage", turns: ["audited"] },
				{ title: "Port the CLI to Bun", turns: ["ported"] },
				{ title: "Fix the flaky test", turns: ["mutex"] },
				{ title: "Write the README", turns: ["written"] },
				{ title: "Tune the db locks", turns: ["mutexes"] },
				{ title: "Ship the release", turns: ["shipped"] },
			);
		},
		run: async (s) => {
			const shown = (x: DeckState) => sessionRows(x).map((r) => r.title);
			const answered = (x: DeckState, query: string, titles: string[]) => x.found.query === query && shown(x).join() === titles.join();
			// The oldest, by its title, ahead of the two that said it, the exact word ahead of the longer one.
			const mutex = ["Audit the mutex usage", "Fix the flaky test", "Tune the db locks"];
			await waitDeck(s, "mutex: the title first, then the conversations", (x) => answered(x, "mutex", mutex));
			await waitDeck(s, "readme: the README, by its title", (x) => answered(x, "readme", ["Write the README"]));
			await waitDeck(s, "an unclosed quote reads as a plain word", (x) => answered(x, '"mutex', mutex));
			await waitDeck(s, "quoted, it matches exactly", (x) => answered(x, '"mutex"', ["Audit the mutex usage", "Fix the flaky test"]));
			await waitDeck(
				s,
				"Enter on a search result focuses it and clears the search",
				(x) =>
					x.filter === "" &&
					x.focus === "stage" &&
					sessionRows(x).find((r) => r.id === x.staged.id)?.title === "Fix the flaky test" &&
					shown(x).length === 6,
			);
		},
	},

	"split-width": {
		setup: async (s) => {
			files(s);
			config(s, `editor = "${NVIM} --clean ."\nagent_width = 70\n`);
			await seed(
				s,
				{ title: "Draft release notes", turns: ["notes drafted"] },
				{ title: "Refactor the parser", turns: ["parser refactored"] },
			);
		},
		run: async (s) => {
			// The tape only watches; the mouse is the director's, through the drive harness the tape attached to.
			const press = (x: number, y: number, code: number, release = false) =>
				s.tmux(
					s.servers.drive,
					"send-keys",
					"-t",
					"=drive:",
					"-H",
					...[...Buffer.from(`\x1b[<${code};${x + 1};${y + 1}${release ? "m" : "M"}`)].map((b) => b.toString(16)),
				);
			const divider = () => {
				const main = s
					.tmux(s.servers.sessions, "list-panes", "-t", "=deck:", "-F", "#{@swb_slot} #{pane_left} #{pane_width}")
					.split("\n")
					.find((line) => line.startsWith("main ")) as string;
				const [, left, width] = main.split(" ").map(Number) as [number, number, number];
				return left + width;
			};
			/** The divider dragged to column `to` at a hand's pace, held there a moment before it's let go. */
			const drag = async (to: number, hold: number) => {
				let x = divider();
				press(x, 20, 0);
				while (x !== to) {
					x += Math.sign(to - x) * Math.min(2, Math.abs(to - x));
					press(x, 20, 32);
					await Bun.sleep(70);
				}
				await Bun.sleep(hold);
				press(x, 20, 0, true);
			};
			const pick = async (title: string) => {
				await Bun.sleep(1000);
				const [x, y] = await onScreen(s, title, 42);
				s.swb("drive", "click", String(x), String(y));
			};
			const dragged = (title: string) =>
				s.query<{ agent_cols: number | null }>(
					"SELECT m.agent_cols FROM marks m JOIN sessions s USING (session_id) WHERE s.title = ?",
					title,
				)[0]?.agent_cols ?? null;

			await waitDrive(s, "the Deck up", (x) => x.ready);
			await pick("Refactor");
			await waitDrive(s, "its agent focused by a click", (x) => x.focus === "stage" && x.staged.kind === "live");
			s.keys("M-a", "v");
			await waitDrive(s, "split", (x) => x.layout.split);
			await Bun.sleep(3000);
			const home = divider();
			await drag(home - 40, 2500);
			await until(() => dragged("Refactor the parser") !== null, TAPE, "Refactor keeps its own");
			await Bun.sleep(2500);
			await pick("Draft");
			await waitDrive(s, "Draft on the Stage", (x) => x.staged.kind === "live" && x.focus === "stage");
			s.keys("M-a", "v");
			await waitDrive(s, "Draft split at agent_width", (x) => x.layout.split && x.staged.view === "split");
			await Bun.sleep(2500);
			await pick("Refactor");
			await waitDrive(s, "Refactor split again", (x) => x.layout.split && x.focus === "stage");
			await Bun.sleep(2500);
			await drag(home + 1, 2500);
			await until(() => dragged("Refactor the parser") === null, TAPE, "snapped back");
			await Bun.sleep(2500);
			await drag(home - 25, 600);
			await until(() => dragged("Refactor the parser") !== null, TAPE, "kept again");
			await Bun.sleep(1500);
			s.swb("drive", "click", String(home - 25), "20");
			s.swb("drive", "click", String(home - 25), "20");
			await until(() => dragged("Refactor the parser") === null, TAPE, "reset by a double-click");
			await Bun.sleep(2500);
			s.keys("M-a", "?");
			await Bun.sleep(3500);
			s.keys("q");
		},
	},

	"archive-worktree": {
		setup: async (s) => {
			gitRepo(s, s.project);
			const cwd = gitWorktree(s, s.project, "feature");
			await launched(s, "reply implementation finished", { cwd, title: "Finished feature" });
		},
		run: async (s) => {
			await waitDrive(s, "Deck ready", (st) => st.ready);
			const id = s.ls()[0]?.id as string;
			await cursorTo(s, id);
			s.keys("a");
			await waitDrive(s, "worktree archive choice", (st) => st.mode === "archive");
			await Bun.sleep(4500);
			s.keys("Escape");
			const child = await launched(s, "reply review finished", { cwd: s.project, from: id, title: "Review" });
			await cursorTo(s, id);
			s.keys("a");
			await waitDrive(s, "family and worktree choices", (st) => st.archive?.all === 2);
			await Bun.sleep(3000);
			for (const text of ["Archive; keep worktree", " esc ", "Archive; delete worktree", "Family (2); delete"]) {
				const [x, y] = await onScreen(s, text, 42);
				s.swb("drive", "move", String(x), String(y));
				await Bun.sleep(700);
			}
			const [x, y] = await onScreen(s, "Family (2); delete", 42);
			s.swb("drive", "click", String(x), String(y));
			await waitLs(s, "archived and deleted", (ls) => ls.find((e) => e.id === id)?.open === false);
			expect(s.ls().find((e) => e.id === child)?.open).toBe(false);
			expect(git(s, s.project, "worktree", "list", "--porcelain")).not.toContain(`${s.project}-feature`);
			expect(git(s, s.project, "branch", "--list", "feature").trim()).toBe("feature");
		},
	},

	"bare-submodule-projects": {
		setup: async (s) => {
			const code = join(s.root, "code");
			const src = gitRepo(s, join(code, "src"));
			git(s, code, "clone", "-q", "--bare", src, "proj.git");
			const superproject = gitRepo(s, join(code, "super"));
			git(s, superproject, "-c", "protocol.file.allow=always", "submodule", "add", "-q", src, "sub");
			const sub = join(superproject, "sub");
			const dirs = {
				"Feature in a bare clone": gitWorktree(s, join(code, "proj.git"), "a", join(code, "proj-a")),
				"Fix in the same bare clone": gitWorktree(s, join(code, "proj.git"), "b", join(code, "proj-b")),
				"Submodule checkout": sub,
				"Submodule worktree": gitWorktree(s, sub, "side", join(code, "sub-side")),
			};
			for (const [title, cwd] of Object.entries(dirs)) await launched(s, `reply ${title}`, { cwd, title });
		},
		run: async (s) => {
			await waitDrive(s, "Deck ready", (st) => st.ready);
			await Bun.sleep(3000);
			const id = s.ls().find((e) => e.title === "Feature in a bare clone")?.id as string;
			await cursorTo(s, id);
			s.keys("a");
			await waitDrive(s, "worktree archive choice", (st) => st.mode === "archive");
			await Bun.sleep(3000);
			s.keys("Escape");
		},
	},

	snooze: {
		setup: async (s) => {
			const [ci, spike] = await seed(
				s,
				{ title: "Wait on CI for #142", turns: ["CI is still running the e2e matrix"] },
				{ title: "Spike: FTS5 ranking", turns: ["asked the codex session for its API shape"] },
				{ title: "Bump agent to 0.71", turns: ["bumped; tests are green"] },
			);
			const schedule = (from: string, body: string, ...args: string[]) => {
				const result = Bun.spawnSync([`${s.bin}/swb`, "schedule", "--from", from, ...args], {
					env: s.env,
					cwd: s.project,
					stdin: new Blob([body]),
					stderr: "pipe",
				});
				if (result.exitCode !== 0) throw new Error(`swb schedule: ${result.stderr.toString()}`);
			};
			schedule(ci as string, "Check CI on #142; if green, merge it.", "--at", "PT2H", "--schedule-label", "Check CI on #142", "--snooze");
			schedule(ci as string, "Post a one-line status to triage.", "--cron", "57 8 * * 1-5", "--schedule-label", "Weekdays, 8:57 AM");
			s.swb("snooze", spike as string, "next_message");
		},
		run: async (s) => {
			const bump = (ls: LsEntry[]) => ls.find((e) => e.title === "Bump agent to 0.71") as LsEntry & { snoozed: boolean };
			await waitDrive(s, "the Snoozed section, folded", (x) =>
				x.rows.some((r) => r.kind === "section" && r.label === "Snoozed" && r.count === 2 && !r.expanded),
			);
			await waitLs(s, "Bump snoozed from the roster", (ls) => bump(ls)?.snoozed === true);
			await waitDrive(
				s,
				"Snoozed open, with the CI session's Peek",
				(x) => x.peek?.lines.some((l) => l.includes("Weekdays, 8:57 AM")) ?? false,
			);
		},
	},

	"three-terminals": {
		run: async (s) => {
			const pane = (i: number) => `=demo:0.${i}`;
			const keys = (i: number, ...k: string[]) => {
				for (let j = 0; j < k.length; j++) {
					if (k[j] === "-l") s.tmux("demo", "send-keys", "-t", pane(i), "-l", k[++j] as string);
					else s.tmux("demo", "send-keys", "-t", pane(i), k[j] as string);
				}
			};
			const screens = () => {
				try {
					return [0, 1, 2].map((i) => s.tmux("demo", "capture-pane", "-p", "-t", pane(i)));
				} catch {
					return [];
				}
			};
			const all = (what: string, text: string) =>
				until(
					() => {
						const shown = screens();
						return shown.length === 3 && shown.every((x) => x.includes(text));
					},
					TAPE,
					what,
				);
			await all("the Deck in three terminals", "Archived (0)");
			await waitDeck(s, "the agent with the keyboard", (x) => x.staged.kind === "live" && x.focus === "stage");
			await Bun.sleep(800);
			keys(0, "-l", "reply one Deck, three terminals", "Enter");
			await all("the session in every terminal", "(1)");
			await Bun.sleep(1200);
			keys(0, "-l", "/name Shared by three terminals", "Enter");
			await all("the title in every terminal", "Shared by three terminals");
			await Bun.sleep(1500);
			keys(1, "-l", "reply typed from the second terminal", "Enter");
			await until(() => s.signal("replied.typed from the second terminal") !== "", TAPE, "the second terminal's turn");
			await Bun.sleep(2000);
			keys(2, "M-a", "h");
			await waitDeck(s, "the keyboard on the roster", (x) => x.focus === "roster");
			await Bun.sleep(800);
			keys(2, "a");
			await waitLs(s, "archived", (ls) => ls[0]?.open === false);
			// It stays on view, under the one cursor every terminal shares, until that cursor leaves it.
			await Bun.sleep(1500);
			keys(1, "j");
			await all("archived everywhere", "Archived (1)");
		},
	},

	lenses: {
		setup: async (s) => {
			const api = join(s.root, "api");
			mkdirSync(api);
			await launched(s, "reply docs for the CLI", { cwd: s.project, title: "Document the CLI flags", group: "docs" });
			await launched(s, "reply fixed the build", { cwd: s.project, title: "Fix the release build" });
			await launched(s, "reply docs for the API", { cwd: api, title: "Write the API reference", group: "docs" });
			await launched(s, "reply token refresh", { cwd: api, title: "Refresh tokens on 401", group: "auth" });
			await launched(s, "reply login page", { cwd: s.project, title: "Add the login screen", group: "auth" });
			await launched(s, "reply quarantined", {
				cwd: api,
				title: "Quarantine the flaky suite",
				group: "triage-the-flaky-integration-suite",
			});
			const { out } = await launchTry(s, "fail boom", { cwd: api, title: "Migrate the sessions table" });
			const broken = launchedId(out);
			await waitLs(s, "the migration errored", (ls) => ls.some((e) => e.id === broken && e.errored && e.activity === "idle"));
			s.query("DELETE FROM deck_layout");
		},
		run: async (s) => {
			const titles = (x: DeckState) =>
				sessionRows(x)
					.map((r) => r.title)
					.sort();
			const projects = (x: DeckState) => [...new Set(headerRows(x).map((r) => r.project))].sort();
			await waitDeck(s, "every session", (x) => sessionRows(x).length === 7);
			const picker = await waitDeck(s, "f: the picker on the cursor's Group", (x) => x.mode === "lens" && x.lensPicker?.choice === 2);
			expect(picker.lensPicker?.choices).toEqual(["all sessions", "needs me", "auth", "docs", "triage-the-flaky-integration-suite"]);
			const auth = await waitDeck(s, "⏎: auth alone, in both Projects", (x) => x.lens.group === "auth");
			expect(titles(auth)).toEqual(["Add the login screen", "Refresh tokens on 401"]);
			expect(projects(auth)).toEqual(["api", "project"]);
			const needs = await waitDeck(s, "!: needs me alone", (x) => x.lens.needs && x.lens.group === null);
			expect(titles(needs)).toEqual(["Migrate the sessions table"]);
			await waitDeck(s, "a new Deck keeps it", (x) => x.ready && x.lens.needs && sessionRows(x).length === 1);
			await waitDeck(s, "! again: every session", (x) => !x.lens.needs && sessionRows(x).length === 7);
			const long = await waitDeck(s, "a long Group's lens", (x) => x.lens.group === "triage-the-flaky-integration-suite");
			expect(titles(long)).toEqual(["Quarantine the flaky suite"]);
			await waitDeck(s, "esc clears the lens", (x) => x.lens.group === null && !x.lens.needs && sessionRows(x).length === 7);
		},
	},

	asking: {
		setup: async (s) => {
			await launched(s, "reply drafted", { cwd: s.project, title: "Draft the v3 changelog" });
			const { out } = await launchTry(s, "fail boom", { cwd: s.project, title: "Bump the provider SDK" });
			const broken = launchedId(out);
			await waitLs(s, "the bump errored", (ls) => ls.some((e) => e.id === broken && e.errored && e.activity === "idle"));
			await launched(s, "reply bisected", { cwd: s.project, title: "Bisect the flaky login test" });
			await launched(s, "question Rebuild the sessions table, or add a column?", { cwd: s.project, title: "Plan the sessions migration" });
			s.query("DELETE FROM deck_layout");
		},
		run: async (s) => {
			const row = (x: DeckState, title: string) => sessionRows(x).find((r) => r.title === title);
			await waitDrive(s, "the Deck up", (x) => x.ready);
			const plan = row(drive(s), "Plan the sessions migration");
			expect(plan?.state).toBe("asking");
			const id = plan?.id as string;
			// Another session on the Stage, so the Peek's last turn isn't one the Stage already shows.
			await cursorTo(s, row(drive(s), "Draft the v3 changelog")?.id as string);
			const [x, y] = await onScreen(s, "Plan the sessions migration", 42, 0);
			s.swb("drive", "move", String(x), String(y));
			await waitDrive(
				s,
				"its Peek, on the question",
				// The question alone: not the context after it.
				(st) =>
					st.peek?.id === id &&
					st.peek.lines.some((l) => l.includes("› Rebuild the sessions table, or add a column?")) &&
					!st.peek.lines.some((l) => l.includes("Rebuilding drops")),
			);
			await Bun.sleep(3000);
			s.swb("drive", "move", "100", "30");
			s.keys("!");
			const needs = await waitDrive(s, "!: it needs me, beside the error", (x) => x.lens.needs && sessionRows(x).length === 2);
			expect(
				sessionRows(needs)
					.map((r) => r.state)
					.sort(),
			).toEqual(["asking", "errored"]);
			await Bun.sleep(3000);
			s.keys("?");
			await Bun.sleep(3000);
			s.keys("escape");
			await waitDrive(s, "help gone", (x) => x.mode === "roster");
			s.keys("!");
			await waitDrive(s, "every session again", (x) => !x.lens.needs);
			await cursorTo(s, id);
			s.keys("Enter");
			await waitDrive(s, "its agent, with the keyboard", (x) => x.focus === "stage" && x.staged.id === id && x.staged.kind === "live");
			await Bun.sleep(1000);
			s.keys("-l", "reply go with a column", "Enter");
			await until(() => s.signal("replied.go with a column") !== "", TAPE, "the answer's reply");
			s.keys("M-a", "h");
			const answered = await waitDrive(
				s,
				"no longer asking",
				(x) => x.focus === "roster" && row(x, "Plan the sessions migration")?.state !== "asking",
			);
			expect(row(answered, "Plan the sessions migration")?.state).toBe("idle");
			await Bun.sleep(5000);
		},
	},

	lineage: {
		setup: async (s) => {
			const other = join(s.root, "pi-sessions");
			const operator = join(s.env.XDG_CONFIG_HOME as string, "agent-switchboard/operator");
			mkdirSync(other);
			mkdirSync(operator, { recursive: true });
			const root = await launched(s, "reply on it", { cwd: s.project, title: "Roster lineage design" });
			const survey = await launched(s, "reply surveyed", { from: root, title: "Survey parent_id usage" });
			await launched(s, "reply measured", { from: survey, title: "Measure lineage depth" });
			await launched(s, "reply ported", { from: survey, cwd: other, title: "Port lineage entry" });
			await launched(s, "reply tested", { from: root, title: "E2E for nested rows" });
			const op = await launched(s, "reply triaged", { cwd: operator, title: "Triage open issues" });
			await launched(s, "reply bumped", { from: op, cwd: s.project, title: "Bump pi-tui to 0.9" });
		},
		run: async (s) => {
			const family = [
				"Roster lineage design",
				"Survey parent_id usage",
				"Measure lineage depth",
				"Port lineage entry",
				"E2E for nested rows",
				"Draft lineage docs",
				"Port lineage docs",
				"Fix flaky fold test",
			];
			// Once the tape has shown the root alone in lab, the root starts a child, which begins there too.
			const st = await waitDeck(s, "the root in lab", (x) =>
				x.rows.some((r) => r.kind === "session" && r.title === "Roster lineage design" && r.group === "lab"),
			);
			const root = st.rows.find((r) => r.kind === "session" && r.title === "Roster lineage design");
			if (root?.kind !== "session") throw new Error("no root row");
			await Bun.sleep(4000);
			await launched(s, "reply drafted", { from: root.id, title: "Draft lineage docs" });
			// A launch that names a Group carries lab into another Project; one that names none keeps its child out of lab.
			await Bun.sleep(2500);
			await launched(s, "reply ported", { from: root.id, cwd: join(s.root, "pi-sessions"), title: "Port lineage docs", group: "lab" });
			await launched(s, "reply fixed", { from: root.id, title: "Fix flaky fold test", group: null });
			await waitDeck(s, "the archive prompt", (x) => x.mode === "archive" && x.archive?.all === family.length);
			await waitLs(s, "the family archived", (ls) => {
				const members = ls.filter((e) => family.includes(e.title ?? ""));
				return members.length === family.length && members.every((e) => !e.open);
			});
			expect(
				s
					.ls()
					.filter((e) => e.open)
					.map((e) => e.title),
			).toEqual(expect.arrayContaining(["Triage open issues", "Bump pi-tui to 0.9"]));
		},
	},

	mouse: {
		setup: async (s) => {
			await seed(
				s,
				{ turns: ["the parser is refactored"], title: "Refactor the parser" },
				{ turns: ["notes drafted"], title: "Draft release notes" },
			);
		},
		run: async (s) => {
			// The tape only watches; the clicks are the director's, through the drive harness the tape attached to.
			const click = async (text: string, cols = 42) => {
				await Bun.sleep(1500);
				const [x, y] = await onScreen(s, text, cols);
				s.swb("drive", "click", String(x), String(y));
			};
			await waitDrive(s, "the Deck up", (x) => x.ready);
			await click("Refactor");
			await waitDrive(s, "its agent focused by a click", (x) => x.focus === "stage" && x.staged.kind === "live");
			await click("hide");
			await waitDrive(s, "the roster hidden", (x) => x.layout.rosterHidden);
			await Bun.sleep(1000);
			await click("show list");
			await waitDrive(s, "the roster back", (x) => !x.layout.rosterHidden);
			await click(" shell ");
			await waitDrive(s, "the shell", (x) => x.layout.shell !== null && x.focus === "shell");
			s.keys("-l", "echo the shell came from a click", "Enter");
			await Bun.sleep(1000);
			await click(" shell ");
			await waitDrive(s, "the shell closed", (x) => x.layout.shell === null);
			await click("? keys");
			await click("Start here", 1000);
			await until(() => !s.swb("drive", "capture").includes("Start here"), TAPE, "help closed by a click");
			s.swb("drive", "resize", "90x30");
			await waitDrive(s, "a narrow Deck, the roster alone", (x) => x.layout.rosterOnly && x.focus === "roster");
			// No Stage beside the roster: hovering leaves the list unobstructed.
			const [dx, dy] = await onScreen(s, "Draft", 90);
			s.swb("drive", "move", String(dx), String(dy));
			await waitDrive(s, "no Peek over the narrow roster", (x) => x.peek === null);
			await Bun.sleep(3000);
			await click("Refactor", 20);
			await waitDrive(s, "the agent alone", (x) => x.focus === "stage");
			await Bun.sleep(1000);
			await click("show list", 90);
			await waitDrive(s, "the roster alone again", (x) => x.focus === "roster");
		},
	},

	"help-scroll": {
		setup: async (s) => {
			await seed(
				s,
				{ turns: ["the parser is refactored"], title: "Refactor the parser" },
				{ turns: ["notes drafted"], title: "Draft release notes" },
			);
		},
		run: async (s) => {
			const shows = (text: string) => s.swb("drive", "capture").includes(text);
			await waitDrive(s, "the Deck up", (x) => x.ready);
			await until(() => shows("j k ↑ ↓") && shows("Send literal Alt+a"), TAPE, "every key on a tall Deck");
			await until(() => !shows("any key to close"), TAPE, "the help closed");
			s.swb("drive", "resize", "140x24");
			await until(() => shows("↓ 21 more lines · j/k ↑/↓ scroll"), TAPE, "the short Deck's help, its end below");
			await Bun.sleep(1500);
			for (const direction of ["down", "down", "down", "down", "up"]) {
				s.swb("drive", "wheel", direction, "70", "12");
				await Bun.sleep(700);
			}
			await until(() => shows("↑ 3 ↓ 18"), TAPE, "four turns of the wheel down, one up");
			await until(() => shows("+N folded family") && shows("↑ 21 ·"), TAPE, "j j and space to the end");
			await until(() => shows("↑ 17 ↓ 5"), TAPE, "k k k and ↑ back up");
			await until(() => !shows("PgUp/PgDn page"), TAPE, "q closes it");
		},
	},

	peek: {
		setup: async (s) => {
			gitRepo(s, s.project);
			files(s);
			git(s, s.project, "add", ".");
			git(s, s.project, "commit", "-q", "-m", "files");
			writeFileSync(
				join(s.project, "README.md"),
				"# project\n\nA small project for the switchboard to look after.\nIt now has a parser.\nAnd release notes.\n",
			);
			config(s, `editor = "${NVIM} --clean ."\n`);
			await seed(
				s,
				{ turns: ["the parser is refactored"], title: "Refactor the parser so error recovery survives nested blocks" },
				{ turns: ["notes drafted"], title: "Draft release notes" },
				{ turns: ["the retry test is stable now"], title: "Fix the flaky retry test" },
			);
		},
		run: async (s) => {
			const idOf = (title: string) => {
				const row = drive(s).rows.find((r) => r.kind === "session" && r.title.startsWith(title));
				if (row?.kind !== "session") throw new Error(`no row ${title}`);
				return row.id;
			};
			/** The pointer onto `text`: on the roster, or right of it, on a Peek. */
			const point = async (text: string, right = false) => {
				const [x, y] = await onScreen(s, text, right ? 1000 : 42, right ? 43 : 0);
				s.swb("drive", "move", String(x), String(y));
			};
			const cursorTo = async (id: string) => {
				for (let st = drive(s); st.cursor !== id; st = drive(s)) {
					const at = st.rows.findIndex((r) => r.kind === "session" && r.id === id);
					s.keys(at > st.cursorRow ? "j" : "k");
					await Bun.sleep(300);
				}
			};
			await waitDrive(s, "the Deck up", (x) => x.ready);
			const [refactor, notes, flaky] = [idOf("Refactor"), idOf("Draft"), idOf("Fix")];
			await cursorTo(flaky);
			// Leave the cursor's own Peek to the keys, for now.
			await point("Refactor");
			await waitDrive(s, "Refactor's Peek, the cursor still on Fix", (x) => x.peek?.id === refactor && x.cursor === flaky);
			await Bun.sleep(2500);
			await point("w Wake", true);
			await Bun.sleep(2500);
			const [x, y] = await onScreen(s, "w Wake", 1000, 43);
			s.swb("drive", "click", String(x), String(y));
			await waitDrive(s, "Refactor woken from its Peek", (st) => st.peek?.lines.some((line) => line.includes("x Shut down")) === true);
			await Bun.sleep(2500);
			s.swb("drive", "move", "100", "30");
			await waitDrive(s, "the Peek gone with the pointer", (st) => st.peek === null && st.hover === null);
			await Bun.sleep(2000);
			// The tabs under the roster light up under the pointer too.
			await point("editor");
			await Bun.sleep(2500);
			await cursorTo(notes);
			await waitDrive(s, "the cursor's Peek", (st) => st.peek?.id === notes && st.peek.source === "cursor");
			await Bun.sleep(3000);

			// Wide enough for split: the Peek over the agent, the editor beside it.
			s.swb("drive", "resize", "180x45");
			await waitDrive(s, "a wide Deck", (st) => st.layout.width === 180);
			s.keys("M-a", "v");
			await waitDrive(s, "split", (st) => st.layout.split && st.staged.view === "split");
			await Bun.sleep(1500);
			await point("Fix");
			await waitDrive(s, "Fix's Peek beside the split", (st) => st.peek?.id === flaky);
			await Bun.sleep(3000);

			// Too short for the Peek beside its row: it stays on the Stage, as close to the row as fits.
			s.swb("drive", "resize", "180x14");
			await waitDrive(s, "a short Deck", (st) => !st.layout.rosterOnly);
			await Bun.sleep(1000);
			await point("Fix");
			await waitDrive(s, "Fix's Peek in a short Deck", (st) => st.peek?.id === flaky);
			await Bun.sleep(3000);
			s.swb("drive", "move", "150", "10");
			await waitDrive(s, "gone", (st) => st.peek === null);
		},
	},

	"peek-aim": {
		setup: async (s) => {
			const infra = join(s.root, "infra");
			mkdirSync(infra);
			await launched(s, "reply certs rotated", { cwd: infra, title: "Rotate the staging certs" });
			await launched(s, "reply bisected", { cwd: s.project, title: "Bisect the flaky login test" });
			await launched(s, "reply drafted", { cwd: s.project, title: "Draft the v3 changelog" });
		},
		run: async (s) => {
			const ready = await waitDrive(s, "the Deck up", (x) => x.ready);
			const [top, , last] = sessionRows(ready) as [SessionStateRow, SessionStateRow, SessionStateRow];
			// j and k between the last two rows, which share a Project: the footer's ⏎ holds as each Peek comes.
			await cursorTo(s, last.id);
			for (const k of ["k", "j", "k", "j"]) {
				await Bun.sleep(900);
				s.keys(k);
			}
			await cursorTo(s, top.id);
			await waitDrive(s, "the cursor's Peek on the top row", (x) => x.peek?.id === top.id && x.peek.source === "cursor");
			await Bun.sleep(3000);
			const row = await onScreen(s, top.title, 42);
			s.swb("drive", "move", ...row.map(String));
			await waitDrive(s, "the pointer's Peek on the top row", (x) => x.peek?.id === top.id && x.peek.source === "pointer");
			await Bun.sleep(1500);
			// Down across the next row, the infra header and its row, Archived, and the empty roster, to the Peek's last button.
			const button = await onScreen(s, "g Group…", 1000, 43);
			await glide(s, row, button, 1500);
			await Bun.sleep(2000);
			if (drive(s).peek?.id !== top.id) throw new Error("the Peek didn't hold on the way into it");
			s.swb("drive", "click", ...button.map(String));
			await waitDrive(s, "the top row's Group form", (x) => x.mode === "name");
			await Bun.sleep(3000);
			s.keys("Escape");
			await waitDrive(s, "the form closed", (x) => x.mode === "roster");
		},
	},

	"move-worktree": {
		setup: async (s) => {
			gitRepo(s, s.project);
			await launched(s, "reply ready in main", { cwd: s.project, title: "Worktree demo" });
		},
		run: async (s) => {
			const moved = await waitLs(s, "session moved into feat-ui", (ls) =>
				ls.some((e) => e.title === "Worktree demo" && e.branch === "feat-ui" && e.live && e.activity === "idle"),
			);
			const wt = moved.find((e) => e.title === "Worktree demo")?.cwd as string;
			writeFileSync(join(wt, "notes.txt"), "uncommitted change\n");
			await waitLs(s, "session merged back into main", (ls) =>
				ls.some((e) => e.title === "Worktree demo" && e.branch === "main" && e.live && e.activity === "idle"),
			);
		},
	},
	"show-file-away": {
		setup: async (s) => {
			files(s);
			const lines = Array.from({ length: 240 }, (_, i) => `export const token_${i + 1} = ${i + 1};`);
			writeFileSync(join(s.project, "src/parser.ts"), `${lines.join("\n")}\n`);
			config(s, `editor = "${NVIM} --clean"\n`);
			await launched(s, "reply parser refactored", { cwd: s.project, title: "Refactor the parser" });
			await launched(s, "reply notes started", { cwd: s.project, title: "Draft release notes" });
			s.query("DELETE FROM deck_layout");
		},
		run: async (s) => {
			const id = (x: DeckState, title: string) => sessionRows(x).find((r) => r.title === title)?.id as string;
			const ready = await waitDrive(s, "the Deck up", (x) => x.ready);
			const parser = id(ready, "Refactor the parser");
			const notes = id(ready, "Draft release notes");
			await cursorTo(s, notes);
			await waitDrive(s, "the notes on the Stage", (x) => x.staged.id === notes && x.staged.kind === "live");
			await Bun.sleep(1500);
			// The parser's agent shows a file while I'm on the notes: nothing on the Stage moves.
			const since = typeAgent(s, parser, 'call swb_show_file {"path":"src/parser.ts","line":120}');
			await until(
				() => s.ls().find((e) => e.id === parser && e.activity === "idle" && e.activityAt >= since),
				20_000,
				"the call's turn over",
			);
			expect(drive(s).staged).toMatchObject({ id: notes, view: "agent" });
			typeAgent(s, notes, "reply notes drafted for v3");
			await Bun.sleep(4000);
			await cursorTo(s, parser);
			await waitDrive(s, "back on the parser, beside its file", (x) => x.staged.id === parser && x.staged.view === "split");
			await waitDrive(s, "its Peek", (x) => x.peek?.id === parser);
			s.keys("escape");
			await waitDrive(s, "the Peek put away", (x) => x.peek === null);
		},
	},

	"session-links": {
		harnesses: ["claude", "codex"],
		setup: async (s) => {
			const operator = join(s.env.XDG_CONFIG_HOME as string, "agent-switchboard", "operator");
			mkdirSync(operator, { recursive: true });
			s.trust(operator);
			const start = async (harness: Harness, cwd: string, title: string, reply: string) => {
				const id = await launchAs(s, harness, cwd, title, `reply ${reply}`);
				await settled(s, title, id);
				return id;
			};
			const fix = await start("codex", s.project, "Fix login redirect loop", "reproduced: the refresh cookie is set on the wrong path");
			const spike = await start("claude", s.project, "Old auth spike", "sessions in Redis work, but not worth it yet");
			s.swb("archive", spike);
			const fixLink = sessionLink(fix, "Fix login redirect loop");
			await start(
				"claude",
				operator,
				"Auth sweep",
				`I launched ${fixLink} to chase it; ${sessionLink(spike, "Old auth spike")} tried this before.`,
			);
			await start("codex", s.project, "Review the token refresh", `Reviewed. The fix belongs in ${fixLink}.`);
		},
		run: async (s) => {
			// The tape only watches; the clicks are the director's, through the drive harness the tape attached to.
			const click = async (text: string, on: "roster" | "stage") => {
				await Bun.sleep(2500);
				const [x, y] = await until(
					() => {
						const lines = s.swb("drive", "capture").split("\n");
						// On the Stage, the reply's link: the last, below the prompt that asked for it.
						const y =
							on === "roster"
								? lines.findIndex((l) => l.slice(0, 42).includes(text))
								: lines.findLastIndex((l) => l.indexOf(text, 43) !== -1);
						return y !== -1 && ([(lines[y] as string).indexOf(text, on === "roster" ? 0 : 43) + 1, y] as [number, number]);
					},
					TAPE,
					`${text} on screen`,
				);
				s.swb("drive", "click", String(x), String(y));
			};
			const id = (title: string) => s.ls().find((e) => e.title === title)?.id;
			await waitDrive(s, "the Deck up", (x) => x.ready);
			await click("Auth sweep", "roster");
			await waitDrive(s, "the Operator on the Stage", (x) => x.staged.id === id("Auth sweep") && x.focus === "stage");
			await click("Fix login redirect loop", "stage");
			await waitDrive(s, "its link followed", (x) => x.staged.id === id("Fix login redirect loop") && x.focus === "stage");
			await click("Auth sweep", "roster");
			await waitDrive(s, "the Operator again", (x) => x.staged.id === id("Auth sweep"));
			await click("Old auth spike", "stage");
			await waitDrive(
				s,
				"the archived one in Archived",
				(x) =>
					x.cursor === s.query<{ session_id: string }>("SELECT session_id FROM sessions WHERE title = 'Old auth spike'")[0]?.session_id,
			);
			await click("Review the token", "roster");
			await waitDrive(s, "Codex on the Stage", (x) => x.staged.id === id("Review the token refresh"));
			await click("swb.localhost", "stage");
			await waitDrive(s, "Codex's URL followed", (x) => x.staged.id === id("Fix login redirect loop"));
			await Bun.sleep(3000);
		},
	},
};
