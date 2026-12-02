import { expect } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DeckState, SessionStateRow } from "../../../packages/cli/src/deck/protocol.ts";
import { SCHEMA_VERSION } from "../../../packages/shared/src/index.ts";
import { claudeAutoMode, recalled, subagentDone, type as typeAgent } from "../harness/agents.ts";
import { config, cursorTo, glide, headerRows, launched, launchTry, seed, sessionRows } from "../harness/deck.ts";
import { git, gitRepo, gitWorktree, type LsEntry, type PiPackage, release, repo, type Scenario, until, which } from "../harness/index.ts";
import { scheduled, swbIn } from "../harness/schedules.ts";

export type Director = {
	packages?: PiPackage[];
	/** Claude Code and Codex, each with its fake model server. */
	harnesses?: ("claude" | "codex")[];
	/** Runs before the tape starts. */
	setup?: (s: Scenario) => Promise<void>;
	/** Runs alongside the tape, playing everything that isn't the human at the keyboard. */
	run?: (s: Scenario) => Promise<void>;
};

const NVIM = which("nvim");
const TAPE = 40_000;

/** The one Deck the tape's terminal opened. */
function deck(s: Scenario): DeckState {
	return JSON.parse(s.swb("deck", "state", "--json"));
}

async function waitDeck(s: Scenario, what: string, probe: (st: DeckState) => boolean): Promise<DeckState> {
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

async function waitLs(s: Scenario, what: string, probe: (ls: LsEntry[]) => boolean, timeout = TAPE): Promise<LsEntry[]> {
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
function drive(s: Scenario): DeckState {
	return JSON.parse(s.swb("drive", "state"));
}

async function waitDrive(s: Scenario, what: string, probe: (st: DeckState) => boolean): Promise<DeckState> {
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
async function onScreen(s: Scenario, text: string, cols: number, from = 0): Promise<[number, number]> {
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

const entered = (s: Scenario, name: string) => until(() => s.signal(`${name}.entered`) !== "", TAPE, `${name} held`);

function files(s: Scenario): void {
	mkdirSync(join(s.project, "src"));
	writeFileSync(join(s.project, "README.md"), "# project\n\nA small project for the switchboard to look after.\n");
	writeFileSync(join(s.project, "src/main.ts"), 'console.log("hello");\n');
}

/** Starts a session the way session_launch does, titled, and waits for its first turn to settle; returns its id. */
async function launch(s: Scenario, harness: "pi" | "claude" | "codex", title: string): Promise<string> {
	const proc = Bun.spawn([`${s.bin}/swb`, "launch", "--harness", harness, "--cwd", s.project, "--title", title], {
		env: s.env,
		cwd: s.project,
		stdin: new Blob([`reply ${title}`]),
		stdout: "pipe",
		stderr: "inherit",
	});
	const id = (JSON.parse(await proc.stdout.text()) as { details: { id: string } }).details.id;
	await waitLs(s, `${title} idle`, (ls) => ls.find((e) => e.id === id)?.activity === "idle");
	return id;
}

function hostOf(s: Scenario, id: string): string {
	return s.query<{ tmux_session: string }>("select tmux_session from runtimes where session_id = ?", id)[0]?.tmux_session as string;
}

/** Types into a session's own TUI, as the agent's user would, while the tape's human is elsewhere. */
function typeInto(s: Scenario, id: string, text: string): void {
	s.tmux(s.servers.sessions, "send-keys", "-t", s.pane(hostOf(s, id)), "-l", text);
	Bun.sleepSync(300);
	s.tmux(s.servers.sessions, "send-keys", "-t", s.pane(hostOf(s, id)), "Enter");
}

/** A launch as session_launch makes one, its briefing its first prompt; returns its id once it's recorded. */
async function launchAs(
	s: Scenario,
	harness: "pi" | "claude" | "codex",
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
	return (JSON.parse(await proc.stdout.text()) as { details: { id: string } }).details.id;
}

const settled = (s: Scenario, title: string, id: string) =>
	waitLs(s, `${title} idle`, (ls) => ls.find((e) => e.id === id)?.activity === "idle", 2 * TAPE);

/** Prompts a session through its own TUI and waits for that turn to settle. */
async function turn(s: Scenario, id: string, text: string): Promise<void> {
	const prompted = () => s.query<{ at: number }>("select last_prompt_at as at from sessions where session_id = ?", id)[0]?.at ?? 0;
	const before = prompted();
	typeInto(s, id, text);
	await waitLs(s, text, (ls) => prompted() > before && ls.find((e) => e.id === id)?.activity === "idle");
}

/** Marks sessions visited now, as a look at each on the Stage would. */
function visited(s: Scenario, ...ids: string[]): void {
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
async function onRequest(s: Scenario, steps: [string, () => Promise<void> | void][]): Promise<void> {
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
	// The design review's gallery: one populated Deck, every state at once, and every surface swb draws on it.
	gallery: {
		harnesses: ["claude", "codex"],
		setup: async (s) => {
			const root = join(s.project, "..");
			const switchboard = gitRepo(s, join(root, "switchboard"));
			const billing = gitRepo(s, join(root, "billing-api"));
			const notes = join(root, "notes");
			mkdirSync(join(switchboard, "src/deck"), { recursive: true });
			writeFileSync(join(switchboard, "README.md"), "# switchboard\n\nEvery agent session, from its first turn until it's archived.\n");
			writeFileSync(join(switchboard, "src/deck/peek.ts"), "export const PEEK_MS = 2000;\n");
			writeFileSync(join(billing, "README.md"), "# billing-api\n\nInvoices, webhooks, and the v3 schema.\n");
			const held = (name: string) =>
				`${name}:\n\t@echo entered > $$HOME/e2e-signals/${name}.entered; until [ -e $$HOME/e2e-signals/${name}.release ]; do sleep 0.1; done\n`;
			writeFileSync(join(billing, "Makefile"), held("lint"));
			for (const repo of [switchboard, billing]) {
				git(s, repo, "add", ".");
				git(s, repo, "commit", "-q", "-m", "files");
			}
			const peekPolish = gitWorktree(s, switchboard, "peek-polish");
			writeFileSync(join(switchboard, "src/deck/peek.ts"), "export const PEEK_MS = 2000;\nexport const PEEK_OPEN_MS = 80;\n");
			writeFileSync(join(switchboard, "src/deck/retry.test.ts"), 'test("retries", () => {});\n');
			writeFileSync(join(billing, "schema.sql"), "create table invoices_v3 (id integer primary key);\n");
			mkdirSync(notes);
			const operator = join(s.env.XDG_CONFIG_HOME as string, "agent-switchboard", "operator");
			mkdirSync(operator, { recursive: true });
			for (const dir of [switchboard, billing, peekPolish]) s.trust(dir);
			config(s, `editor = "${NVIM} --clean ."\n`);

			// Oldest first, one at a time: the roster lists each Project's sessions newest first.
			const start = async (harness: "pi" | "claude" | "codex", cwd: string, title: string, reply: string, options = {}) => {
				const id = await launchAs(s, harness, cwd, title, `reply ${reply}`, options);
				await settled(s, title, id);
				return id;
			};
			const triage = await start("pi", operator, "Morning triage", "two sessions need you: a deploy to approve, and a cut-off migration");
			const spike = await start("pi", billing, "Spike: try SQLite FTS for invoice search", "works, but not worth it yet");
			const bump = await start("pi", switchboard, "Bump pi to 0.71", "bumped; tests are green");
			const typo = await start("pi", switchboard, "Fix the typo in the README", "fixed");
			const ci = await start("pi", switchboard, "Wait on CI for #150", "CI is still running the e2e matrix");
			const roadmap = await start("pi", notes, "Plan the Q1 roadmap", "three themes: persistence, recall, and polish");
			const review = await start("claude", switchboard, "Review #142: the snooze menu", "two nits, otherwise good", { group: "review" });
			const check = await start("pi", switchboard, "Check CI on #142", "watching the checks on #142", { from: review });
			const peek = await start("codex", peekPolish, "Polish the Peek", "the Peek now waits 80 ms before it opens");
			const migrate = await start("pi", billing, "Migrate invoices to the v3 schema", "the v3 tables are in schema.sql");
			const client = await start("pi", billing, "Bump the API client to v4", "the client builds against v4");
			const tidy = await start("claude", billing, "Tidy the webhook handlers", "three handlers share one parser now");
			await start("pi", switchboard, "Draft the v0.13 release notes", "notes drafted, eleven entries", { from: triage });
			const parser = await start(
				"pi",
				switchboard,
				"Refactor the parser so error recovery survives nested blocks",
				"the parser recovers inside nested blocks now",
			);
			const flaky = await start("pi", switchboard, "Fix the flaky retry test", "Found it: the retry test races the clock.");

			// A Message between sessions, and a tool call after it, for the pi line's own rendering.
			const message = {
				session: check,
				message: "CI is green on #142: all 38 checks passed. Merge when you're ready.",
				report_back: false,
			};
			typeInto(s, roadmap, `call session_send_message ${JSON.stringify(message)}`);
			await until(
				() => s.query("select 1 from messages where target_id = ? and delivered_at is not null", check).length > 0,
				TAPE,
				"the message delivered",
			);
			await Bun.sleep(1000);
			await settled(s, "check", check);
			await turn(s, check, "call session_list {}");
			const schedule = (from: string, body: string, ...args: string[]) => {
				const result = Bun.spawnSync([`${s.bin}/swb`, "schedule", "--from", from, ...args], {
					env: s.env,
					cwd: switchboard,
					stdin: new Blob([body]),
					stderr: "pipe",
				});
				if (result.exitCode !== 0) throw new Error(`swb schedule: ${result.stderr.toString()}`);
			};
			schedule(check, "Recheck CI on #142; if green, tell the review.", "--at", "PT2H", "--schedule-label", "Recheck CI on #142");
			schedule(check, "Post a one-line CI status to triage.", "--cron", "57 8 * * 1-5", "--schedule-label", "Weekdays, 8:57 AM");

			// The pi line refusing to record, as it does under a newer schema: its footer turns red and stays so.
			const conn = s.db();
			conn.exec("PRAGMA user_version = 99");
			conn.close();
			typeInto(s, roadmap, "reply noted");
			await until(
				() => s.tmux(s.servers.sessions, "capture-pane", "-p", "-t", `=${hostOf(s, roadmap)}:`).includes("not recording"),
				TAPE,
				"the red footer",
			);
			const restored = s.db();
			restored.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
			restored.close();

			// Every Activity and ending at once.
			await turn(s, flaky, "tool npm test -- retry");
			typeInto(s, flaky, "hold gallery-retry");
			await entered(s, "gallery-retry");
			typeInto(s, parser, "confirm gallery-deploy");
			await entered(s, "gallery-deploy");
			typeInto(s, client, "fail the model is overloaded");
			typeInto(s, migrate, "hold gallery-migrate");
			await entered(s, "gallery-migrate");
			typeInto(s, tidy, "run make lint");
			await entered(s, "lint");
			// Claude Code writes its transcript a few seconds behind.
			await Bun.sleep(5000);
			const [{ pid }] = s.query<{ pid: number }>("select pid from runtimes where session_id = ?", migrate) as [{ pid: number }];
			process.kill(pid, "SIGKILL");
			s.tmux(s.servers.sessions, "send-keys", "-t", `=${hostOf(s, tidy)}:`, "Escape");
			await waitLs(s, "blocked, working, errored, stopped, and cut off", (ls) => {
				const of = (id: string) => ls.find((e) => e.id === id);
				return (
					of(parser)?.activity === "blocked" &&
					of(flaky)?.activity === "working" &&
					of(client)?.errored === true &&
					of(tidy)?.activity === "idle" &&
					of(migrate)?.live === false
				);
			});
			for (const id of [tidy, spike, bump, typo]) s.tmux(s.servers.sessions, "kill-session", "-t", `=${hostOf(s, id)}`);
			release(s, "gallery-migrate");
			release(s, "lint");

			s.swb("snooze", ci, "one_day");
			s.swb("archive", bump);
			s.swb("archive", typo);
			// Seen, all but the release notes, which stay Unseen.
			visited(s, triage, spike, ci, roadmap, review, check, peek, migrate, client, tidy, parser, flaky);
			// Last touched a week ago, so it's Inactive.
			const weekAgo = Date.now() - 7 * 24 * 3600 * 1000;
			s.query(
				"UPDATE sessions SET created_at = ?, last_prompt_at = ?, last_settled_at = ? WHERE session_id = ?",
				weekAgo,
				weekAgo,
				weekAgo,
				spike,
			);
			s.query("UPDATE marks SET visited_at = ? WHERE session_id = ?", weekAgo + 1000, spike);
			// Ages short of Inactive, so the roster's right column isn't all "now".
			for (const [id, hours] of [
				[roadmap, 3],
				[client, 5],
				[review, 26],
				[peek, 50],
			] as const) {
				const at = Date.now() - hours * 3600 * 1000;
				s.query(
					"UPDATE sessions SET created_at = MIN(created_at, ?), last_prompt_at = ?, last_settled_at = ? WHERE session_id = ?",
					at,
					at,
					at,
					id,
				);
			}
			// The Deck opens on the flaky test with every section unfolded.
			s.query("DELETE FROM deck_layout");
			s.query(
				"INSERT INTO deck_layout (id, state, saved_at) VALUES (1, ?, ?)",
				JSON.stringify({ selectedKey: flaky, rosterCols: null, collapsed: [], expanded: ["inactive", "snoozed", "archived"] }),
				Date.now(),
			);
		},
		run: async (s) => {
			// The pointer rests on a row for its Peek, long enough for the tape's frame, then moves off onto the Stage.
			const hover = (title: string) => async () => {
				const [x, y] = await onScreen(s, title, 42);
				s.swb("drive", "move", String(x), String(y));
				await waitDrive(s, `${title}'s Peek`, (st) => st.peek?.source === "pointer");
				await Bun.sleep(4000);
				s.swb("drive", "move", "100", "30");
			};
			// The Deck and pi ask for colors again only when a light/dark report flips the scheme, so between two light themes
			// they'd keep the first; the report goes both ways, as if from a fresh terminal. The Stage then takes the
			// keyboard: an unfocused one dims toward the real terminal's colors, which in VHS stay City Ruins.
			const theme = (name: string, scheme: "light" | "dark") => async () => {
				s.swb("drive", "theme", name);
				await Bun.sleep(500);
				for (const report of scheme === "light" ? [1, 2] : [2, 1]) {
					s.tmux(s.servers.drive, "set-buffer", "-b", "report", `\x1b[?997;${report}n`);
					s.tmux(s.servers.drive, "paste-buffer", "-S", "-d", "-b", "report", "-t", "=drive:");
					await Bun.sleep(300);
				}
				s.keys("Enter");
			};
			const file = join(s.env.XDG_CONFIG_HOME as string, "agent-switchboard", "config.toml");
			const good = readFileSync(file, "utf8");
			await onRequest(s, [
				["nested blocks", hover("Refactor the parser")],
				["check ci", hover("Check CI on #142")],
				// A hand edit gone wrong while the Deck is open, then put right.
				["v0.13", () => writeFileSync(file, `${good}modle = "opus"\n`)],
				["release notes", () => writeFileSync(file, good)],
				["retry test", theme("copied-city", "light")],
				[
					"survives nested",
					() => {
						s.keys("Enter");
						return hover("Refactor the parser")();
					},
				],
				["the flaky", theme("catppuccin-mocha", "dark")],
				["flaky retry", theme("tokyo-night", "dark")],
				["fix the flaky", theme("solarized-light", "light")],
				[
					"flaky retry test",
					async () => {
						await theme("city-ruins", "dark")();
						s.keys("M-a", "h");
						s.swb("drive", "resize", "96x40");
					},
				],
			]);
			await Bun.sleep(4000);
		},
	},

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

	"harness-picker": {
		harnesses: ["claude", "codex"],
		setup: async (s) => {
			files(s);
			await seed(s, { turns: ["plan the v3 migration"], title: "Plan the v3 migration" });
		},
		run: async (s) => {
			// The tape stops on the launch card and its menu for screenshots before it starts Codex.
			const ls = await waitLs(
				s,
				"a Claude Code and a Codex session",
				(ls) => ["claude", "codex"].every((h) => ls.some((e) => e.harness === h && e.activity === "idle")),
				2 * TAPE,
			);
			expect(ls.map((e) => e.harness).sort()).toEqual(["claude", "codex", "pi"]);
			await Bun.sleep(4000);
		},
	},

	"cross-harness": {
		harnesses: ["claude", "codex"],
		setup: async (s) => {
			files(s);
			// One after another, so the roster lists them newest first: Docs writer, API worker, Planner.
			await launch(s, "pi", "Planner");
			await launch(s, "claude", "API worker");
			await launch(s, "codex", "Docs writer");
		},
		run: async (s) => {
			const ids = Object.fromEntries(s.ls().map((e) => [e.harness, e.id])) as Record<string, string>;
			await until(
				() => s.query("select 1 from messages where target_id = ? and delivered_at is not null", ids.codex as string).length > 0,
				TAPE,
				"Claude's message delivered to Codex",
			);
			await until(
				() => s.query("select 1 from messages where target_id = ? and delivered_at is not null", ids.pi as string).length > 0,
				TAPE,
				"Codex's message delivered to pi",
			);
			// pi is held mid-turn when Claude's agent messages it.
			await entered(s, "review");
			await Bun.sleep(1500);
			typeInto(s, ids.claude as string, "tell pi Stop: review against v3");
			await until(
				() =>
					s.query("select 1 from messages where target_id = ? and body like 'Stop:%' and delivered_at is not null", ids.pi as string)
						.length > 0,
				TAPE,
				"the steer delivered into pi's running turn",
			);
			await Bun.sleep(2500);
			release(s, "review");
			const sent = s.query<{ source_id: string; target_id: string }>("select source_id, target_id from messages order by created_at");
			expect(sent).toEqual([
				{ source_id: ids.claude as string, target_id: ids.codex as string },
				{ source_id: ids.codex as string, target_id: ids.pi as string },
				{ source_id: ids.claude as string, target_id: ids.pi as string },
			]);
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

	"adopt-all": {
		harnesses: ["claude", "codex"],
		setup: async (s) => {
			files(s);
			const outside = (argv: string[], cwd = s.project) => {
				const proc = Bun.spawnSync(argv, { cwd, env: s.env, stdout: "pipe", stderr: "pipe" });
				if (proc.exitCode !== 0) throw new Error(`${argv[0]} exited ${proc.exitCode}: ${proc.stderr.toString().slice(-1500)}`);
			};
			const config = join(s.home, ".codex/config.toml");
			writeFileSync(config, `${readFileSync(config, "utf8")}\n[features]\nmulti_agent_v2 = true\n`);
			outside([join(s.bin, "pi"), "-p", "reply The deploy script lives in the scripts folder"]);
			// A worktree since deleted: its session still comes in, and still searches.
			const gone = join(s.root, "old-worktree");
			mkdirSync(gone);
			outside([join(s.bin, "pi"), "-p", "reply Spiked a retry queue for the API key rotation"], gone);
			rmSync(gone, { recursive: true });
			outside([join(s.bin, "claude"), "-p", "reply Rotate the API key every 90 days"]);
			const task = `gAAAAA${Buffer.from("reply The API key lives in the prod vault").toString("base64url")}`;
			outside([
				join(s.bin, "codex"),
				"exec",
				"--skip-git-repo-check",
				`call spawn_agent ${JSON.stringify({ message: task, task_name: "find_key" })}`,
			]);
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
			const config = join(s.home, ".codex/config.toml");
			writeFileSync(config, `${readFileSync(config, "utf8")}\n[features]\nmulti_agent_v2 = true\n`);
			const parent = await launch(s, "codex", "Find the deploy beacon");
			// The message is OpenAI's encrypted token, as a real model writes it; the fake reads it.
			const token = `gAAAAA${Buffer.from("reply The beacon at src/main.ts:1 says hello").toString("base64url")}`;
			typeInto(s, parent, `call spawn_agent ${JSON.stringify({ message: token, task_name: "find_beacon" })}`);
			await until(
				() => {
					const map = Bun.spawnSync([`${s.bin}/swb`, "recall", "begin", parent], { env: s.env, stdin: Buffer.from('{"question":"?"}') });
					return map.stdout.toString().includes("Its subagents");
				},
				TAPE,
				"the subagent in its parent's map",
			);
			await waitLs(s, "the parent idle", (ls) => ls[0]?.activity === "idle");
		},
	},

	"codex-code-mode": {
		harnesses: ["codex"],
		setup: async (s) => {
			files(s);
			// gpt-6-sol is code-mode-only: every tool Codex doesn't offer directly is a function inside exec.
			const config = join(s.home, ".codex/config.toml");
			writeFileSync(config, readFileSync(config, "utf8").replace('model = "gpt-5.5"', 'model = "gpt-6-sol"'));
			const parent = await launch(s, "codex", "Plan the v3 release");
			typeInto(
				s,
				parent,
				`call session_launch ${JSON.stringify({ harness: "pi", briefing: "reply Docs drafted", title: "Draft the v3 docs", report_back: false })}`,
			);
			await waitLs(s, "the child idle", (ls) => ls.some((e) => e.parentId === parent && e.activity === "idle"));
			await waitLs(s, "the parent idle", (ls) => ls.find((e) => e.id === parent)?.activity === "idle");
		},
	},

	"session-recall": {
		harnesses: ["claude", "codex"],
		setup: async (s) => {
			files(s);
			// One after another, so the roster lists them newest first.
			const pi = await launch(s, "pi", "Planner");
			const claude = await launch(s, "claude", "Fix the login redirect");
			const codex = await launch(s, "codex", "Document the v3 endpoints");
			typeInto(s, pi, "reply SWB-ships-friday: the fix ships Friday, after the docs");
			typeInto(s, claude, "reply SWB-stale-cookie: clearing the session cookie on logout ends the redirect loop");
			typeInto(s, codex, "reply SWB-v3-home: /login now redirects to /v3/home");
			await until(
				() => [pi, claude, codex].every((id) => recalled(s, id).includes("SWB-")),
				TAPE,
				"each session's marker in its transcript",
			);
			await waitLs(s, "all three idle", (ls) => ls.every((e) => e.activity === "idle"));
		},
	},

	"session-search": {
		harnesses: ["claude", "codex"],
		setup: async (s) => {
			files(s);
			const claude = await launch(s, "claude", "Fix the login redirect");
			const codex = await launch(s, "codex", "Document the v3 endpoints");
			await launch(s, "pi", "Planner");
			typeInto(s, claude, "reply The redirect loop came from a stale session cookie; clearing it on logout fixes it");
			typeInto(s, codex, "reply The endpoint docs now say /login redirects to /v3/home");
			await waitLs(s, "both turns settled", (ls) => ls.filter((e) => e.harness !== "pi").every((e) => e.activity === "idle"));
			await Bun.sleep(1500);
			s.swb("archive", claude);
			await waitLs(s, "the login session archived", (ls) => ls.find((e) => e.id === claude)?.live === false);
		},
		run: async (s) => {
			const answered = () => s.signal("recall.jsonl").match(/"prompt":"search [^"]*","role":"toolResult"/g) ?? [];
			await until(() => answered().length === 2, TAPE, "both searches answered");
			await Bun.sleep(3000);
		},
	},

	"search-eval": {
		harnesses: ["claude", "codex"],
		setup: async (s) => {
			files(s);
			const prompted = (id: string) =>
				s.query<{ at: number }>("select last_prompt_at as at from sessions where session_id = ?", id)[0]?.at as number;
			const turn = async (id: string, text: string) => {
				const before = prompted(id);
				typeInto(s, id, text);
				await waitLs(s, `the turn for ${text}`, (ls) => prompted(id) > before && ls.find((e) => e.id === id)?.activity === "idle");
			};
			const claude = await launch(s, "claude", "Fix the login redirect");
			const codex = await launch(s, "codex", "Document the v3 endpoints");
			const pi = await launch(s, "pi", "Profile roster render");
			const planner = await launch(s, "pi", "Planner");
			await turn(claude, "reply The redirect loop came from a stale session cookie; clearing it on logout fixes it");
			await turn(planner, "search redirect cookie");
			await turn(planner, `ask-id ${claude} :: What fixed the redirect loop?`);
			await turn(planner, "search v3 endpoints");
			await turn(planner, `ask-id ${codex} :: Which endpoints changed?`);
			await turn(planner, "search flamegraph");
			await turn(planner, `ask-id ${pi} :: Where did the render time go?`);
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

	"merged-tools": {
		setup: async (s) => {
			await launched(s, "reply watching", { cwd: s.project, title: "Watch CI" });
			await launched(s, "reply on it", { cwd: s.project, title: "Coordinator" });
		},
		run: async (s) => {
			const watch = s.ls().find((e) => e.title === "Watch CI")?.id as string;
			typeInto(s, watch, "hold ci");
			await entered(s, "ci");
			await waitLs(s, "Watch CI working", (ls) => ls.find((e) => e.id === watch)?.activity === "working");
			// The tape types a scheduled launch and a listing first.
			await waitLs(s, "Watch CI's turn cancelled", (ls) => ls.find((e) => e.id === watch)?.activity === "idle", 3 * TAPE);
			release(s, "ci");
			const coordinator = s.ls().find((e) => e.title === "Coordinator")?.id as string;
			const child = await waitLs(
				s,
				"Nightly triage launched on schedule",
				(ls) => ls.some((e) => e.title === "Nightly triage" && e.parentId === coordinator && e.activity === "idle"),
				2 * TAPE,
			);
			expect(child.find((e) => e.title === "Nightly triage")).toMatchObject({ harness: "pi", live: true });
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

	"trust-wake": {
		harnesses: ["claude", "codex"],
		setup: async (s) => {
			files(s);
			gitRepo(s, s.project);
			const wt = gitWorktree(s, s.project, "feat", `${s.project}-feat`);
			for (const dir of ["api", "web", ".codex"]) mkdirSync(join(wt, dir));
			writeFileSync(join(wt, ".codex/config.toml"), 'developer_instructions = "SWB-trusted-codex"\n');
			// Files that make pi ask whether to trust its folder.
			mkdirSync(join(s.project, "docs/.pi"), { recursive: true });
			writeFileSync(join(s.project, "docs/.pi/settings.json"), "{}\n");
			await launch(s, "claude", "Coordinator");
		},
		run: async (s) => {
			const coordinator = s.ls()[0]?.id as string;
			const wt = `${s.project}-feat`;
			const children = await waitLs(
				s,
				"pi, Claude Code, and Codex each through their first turn",
				(ls) => ls.filter((e) => e.parentId === coordinator && e.activity === "idle").length === 3,
				120_000,
			).then((ls) => ls.filter((e) => e.parentId === coordinator));
			expect(Object.fromEntries(children.map((e) => [e.harness, e.cwd]))).toEqual({
				claude: join(wt, "api"),
				codex: join(wt, "web"),
				pi: join(s.project, "docs"),
			});
			expect(JSON.stringify(s.requests("codex"))).toContain("SWB-trusted-codex");
			await Bun.sleep(1500);
			for (const e of children) s.tmux(s.servers.sessions, "kill-session", "-t", `=${hostOf(s, e.id)}`);
			await waitLs(s, "all three dormant", (ls) => children.every((c) => ls.find((e) => e.id === c.id)?.live === false));
			// The worktree goes; Claude Code and Codex wake in the main checkout, pi in place.
			await until(
				// Only the API session hears from the Coordinator; a resume's notice is its newest text, so look through the whole request.
				() =>
					s
						.requests("claude")
						.some(
							(r) => String(r.context).includes('Message from session \\"Coordinator\\"') && String(r.context).includes("Is the API done?"),
						),
				120_000,
				"Claude Code taking its message",
			);
			// The coordinator is Claude Code, so every Codex request is the Web session's.
			await until(() => JSON.stringify(s.requests("codex")).includes("Is the web app done?"), 120_000, "Codex taking its message");
			const woken = await waitLs(s, "all three live again", (ls) => children.every((c) => ls.find((e) => e.id === c.id)?.live === true));
			expect(Object.fromEntries(woken.filter((e) => e.parentId === coordinator).map((e) => [e.harness, e.cwd]))).toEqual({
				claude: s.project,
				codex: s.project,
				pi: join(s.project, "docs"),
			});
		},
	},

	"first-turn": {
		run: async (s) => {
			await entered(s, "first");
			const [working] = await waitLs(s, "the first turn working", (ls) => ls[0]?.activity === "working");
			await Bun.sleep(3000);
			release(s, "first");
			await waitLs(s, "idle and titled", (ls) => ls[0]?.activity === "idle" && ls[0].title === "Wire up the switchboard");
			expect(s.ls()).toMatchObject([{ id: working?.id, open: true, live: true, unseen: false }]);
		},
	},

	links: {
		run: async (s) => {
			await until(() => s.signal("replied.see [the docs](mailto:ops@example.com) for the deploy steps") !== "", TAPE, "the reply");
			const pi = s.tmux(s.servers.sessions, "list-panes", "-a", "-f", "#{@swb_host}", "-F", "#{pane_id}").split("\n")[0] as string;
			await until(
				() => s.tmux(s.servers.sessions, "capture-pane", "-p", "-e", "-t", pi).includes("\x1b]8;;mailto:ops@example.com\x1b\\the docs"),
				TAPE,
				"the link as an OSC 8 hyperlink",
			);
		},
	},

	"tool-turn": {
		run: async (s) => {
			await waitLs(s, "the tool turn done", (ls) => ls[0]?.activity === "idle");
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

	"listing-failed": {
		setup: async (s) => {
			await seed(s, { turns: ["plan the v3 migration"], title: "Plan the v3 migration" });
		},
		run: async (s) => {
			await waitDeck(s, "pi's models listed", (x) => x.settings?.items.find((i) => i.kind === "preset")?.value?.endsWith(" off") ?? false);
			// pi still starts; only its listing breaks, before the tape's R lists again.
			const pi = join(s.bin, "pi");
			writeFileSync(pi, readFileSync(pi, "utf8").replace("\n", '\n[ "$1" = --list-models ] && { echo "listing broke" >&2; exit 1; }\n'));
			await waitDeck(s, "the add search", (x) => x.settings?.adding != null);
		},
	},

	"db-busy": {
		run: async (s) => {
			await waitLs(s, "the first turn done", (ls) => ls[0]?.activity === "idle");
			const prompted = () => s.query<{ at: number }>("select last_prompt_at as at from sessions")[0]?.at ?? 0;
			const first = prompted();
			// Past two of pi's tries at busy_timeout, so its record of the next turn waits, and says so, for a while.
			const db = s.db();
			db.exec("BEGIN IMMEDIATE");
			await Bun.sleep(16_000);
			db.exec("COMMIT");
			db.close();
			await waitLs(s, "the busy turn recorded", (ls) => prompted() > first && ls[0]?.activity === "idle");
		},
	},

	"blocked-release": {
		run: async (s) => {
			await entered(s, "deploy-approval");
			await waitLs(s, "blocked", (ls) => ls[0]?.activity === "blocked");
			await waitDeck(s, "the row blocked", (x) => x.rows.some((r) => r.kind === "session" && r.state === "blocked"));
			await Bun.sleep(4000);
			release(s, "deploy-approval");
			await waitLs(s, "idle after the approval", (ls) => ls[0]?.activity === "idle");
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

	"pi-dialog": {
		run: async (s) => {
			await entered(s, "deploy");
			await waitLs(s, "blocked", (ls) => ls[0]?.activity === "blocked");
			await waitDeck(s, "the row blocked", (x) => x.rows.some((r) => r.kind === "session" && r.state === "blocked"));
			await waitLs(s, "idle once answered", (ls) => ls[0]?.activity === "idle");
		},
	},

	"wake-enter-esc": {
		setup: async (s) => {
			await seed(
				s,
				{ title: "Refactor the parser", turns: ["parser refactored"] },
				{ title: "Draft release notes", turns: ["notes drafted"] },
				{ title: "Triage the bug queue", turns: ["queue triaged"] },
			);
		},
		run: async (s) => {
			await waitDeck(s, "w woke one in place", (x) => x.staged.kind === "live" && x.focus === "roster");
			await waitDeck(s, "Enter woke one with the keyboard", (x) => x.staged.kind === "loading" && x.focus === "stage");
			const ls = await waitLs(s, "all three live", (x) => x.every((e) => e.live));
			const last = ls.find((e) => e.title === "Refactor the parser")?.id;
			await waitDeck(
				s,
				"esc left the keyboard in the roster",
				(x) => x.staged.id === last && x.staged.kind === "live" && x.focus === "roster",
			);
		},
	},

	"stage-key-wake": {
		setup: async (s) => {
			await seed(
				s,
				{ title: "Draft release notes", turns: ["notes drafted"] },
				{ title: "Refactor the parser", turns: ["parser refactored"] },
			);
		},
		run: async (s) => {
			const ls = await waitLs(s, "both seeded", (x) => x.length === 2);
			const notes = ls.find((e) => e.title === "Draft release notes")?.id;
			await waitDeck(s, "the first one live with the keyboard", (x) => x.staged.kind === "live" && x.focus === "stage");
			const asleep = await waitDeck(s, "M-a J onto the sleeping one", (x) => x.staged.id === notes);
			expect(asleep.staged.kind).toBe("dormant");
			expect(asleep.focus).toBe("stage");
			await waitDeck(s, "a key woke it", (x) => x.staged.id === notes && x.staged.kind === "live" && x.focus === "stage");
		},
	},

	"failed-to-start": {
		setup: async (s) => {
			await seed(s, { title: "Triage the flaky deploy", turns: ["triaged"] }, { title: "Write the release notes", turns: ["drafted"] });
			writeFileSync(join(s.home, "pi.sh"), readFileSync(join(s.bin, "pi"), "utf8"));
			writeFileSync(join(s.bin, "pi"), "#!/bin/sh\necho 'pi: broken on purpose' >&2\nexit 1\n");
		},
		run: async (s) => {
			await waitDeck(s, "the roster", (x) => x.ready);
			const ls = s.ls();
			const sender = ls.find((e) => e.title === "Triage the flaky deploy") as LsEntry;
			const target = ls.find((e) => e.title === "Write the release notes") as LsEntry;
			Bun.spawn([`${s.bin}/swb`, "send", "--from", sender.id, "--to", target.id], {
				env: s.env,
				cwd: s.project,
				stdin: new Blob(["reply queued"]),
				stdout: "ignore",
				stderr: "ignore",
			});
			const tries = () => s.query<{ n: number | null }>("select wake_attempts as n from marks where session_id = ?", target.id)[0]?.n;
			// The clock's backoffs, moved past rather than waited out.
			for (const n of [1, 2, 3]) {
				if (n > 1) s.query("update marks set woken_at = 0 where session_id = ?", target.id);
				await until(() => tries() === n, 30_000, `the clock's try ${n}`);
			}
			s.query("update marks set woken_at = 0 where session_id = ?", target.id);
			await waitDeck(s, "failed to start", (x) =>
				x.rows.some((row) => row.kind === "session" && row.id === target.id && row.state === "failed"),
			);
			writeFileSync(join(s.bin, "pi"), readFileSync(join(s.home, "pi.sh"), "utf8"));
			await until(() => s.signal("replied.queued") !== "", TAPE, "the queued message answered once woken");
			await waitLs(s, "its tries started over", (all) => all.find((e) => e.id === target.id)?.failedToStart === null);
		},
	},

	"dormant-card": {
		setup: async (s) => {
			await seed(
				s,
				{ title: "Investigate the slow query", turns: ["the index on created_at is missing", "added it; p95 is down to 40 ms"] },
				{ title: "Rename the config keys", turns: ["renamed, with a migration"] },
			);
		},
		run: async (s) => {
			await waitDeck(s, "a dormant card on view", (x) => x.staged.kind === "dormant");
			expect(s.ls().every((e) => !e.live)).toBe(true);
		},
	},

	"stage-switching": {
		setup: async (s) => {
			await seed(
				s,
				{ title: "Port the CLI to Bun", turns: ["ported"] },
				{ title: "Fix the flaky test", turns: ["fixed the race"] },
				{ title: "Write the README", turns: ["written"] },
			);
		},
		run: async (s) => {
			await waitLs(s, "all three live", (ls) => ls.every((e) => e.live));
			const st = await waitDeck(s, "a dozen switches", (x) => x.perf.keyToSwitch.n >= 8);
			expect(st.perf.keyToSwitch.maxMs).toBeLessThanOrEqual(150);
		},
	},

	history: {
		setup: async (s) => {
			await seed(
				s,
				{ title: "Port the CLI to Bun", turns: ["ported"] },
				{ title: "Fix the flaky test", turns: ["fixed the race"] },
				{ title: "Write the README", turns: ["written"] },
			);
		},
		run: async (s) => {
			await waitLs(s, "all three visited", (ls) => ls.every((e) => e.live && !e.unseen));
			const order = (deck(s).rows.filter((r) => r.kind === "session") as { id: string }[]).map((r) => r.id);
			const [first, second, third] = order as [string, string, string];
			await waitDeck(s, "M-a [ back to the second, pi focused", (x) => x.staged.id === second && x.focus === "stage");
			await waitDeck(s, "M-a [ back to the first", (x) => x.staged.id === first);
			await waitDeck(s, "] forward to the second, in the roster", (x) => x.staged.id === second && x.focus === "roster");
			await waitDeck(s, "] forward to the third", (x) => x.staged.id === third);
			await waitDeck(s, "] once more: nowhere later", (x) => x.toasts.some((t) => t.text === "no later visit") && x.staged.id === third);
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

	"mark-unseen": {
		setup: async (s) => {
			await seed(s, { title: "Port the CLI to Bun", turns: ["ported"] }, { title: "Fix the flaky test", turns: ["fixed the race"] });
		},
		run: async (s) => {
			const unseen = (id: string) => s.ls().find((e) => e.id === id)?.unseen;
			const open = await waitDeck(s, "the Deck", (x) => x.rows.filter((r) => r.kind === "session").length === 2);
			const [first, second] = (open.rows.filter((r) => r.kind === "session") as { id: string }[]).map((r) => r.id) as [string, string];
			await waitLs(s, "the first visited", (ls) => ls.find((e) => e.id === first)?.unseen === false);
			await waitLs(s, "the first marked, on view", (ls) => ls.find((e) => e.id === first)?.markedUnseen === true);
			await waitDeck(s, "the dot on the first while it has the keyboard", (x) =>
				x.rows.some((r) => r.kind === "session" && r.id === first && r.state === "unseen" && x.focus === "stage"),
			);
			await waitDeck(s, "the second staged", (x) => x.staged.id === second);
			if (!unseen(first)) throw new Error("leaving the first cleared its mark");
			await waitDeck(s, "the first focused again", (x) => x.staged.id === first && x.focus === "stage");
			await waitLs(s, "the visit back clears it", (ls) => ls.find((e) => e.id === first)?.unseen === false);
		},
	},

	"editor-split": {
		setup: async (s) => {
			files(s);
			config(s, `editor = "${NVIM} --clean ."\n`);
		},
		run: async (s) => {
			await waitDeck(s, "the editor view", (x) => x.staged.view === "editor" && x.focus === "editor");
			await waitDeck(s, "back to pi", (x) => x.staged.view === "agent");
			await waitDeck(s, "split", (x) => x.layout.split && x.staged.view === "split");
			await waitDeck(s, "the shell, below pi in split", (x) => x.layout.shell === "below" && x.focus === "shell");
			await waitDeck(s, "ctrl-d closed it", (x) => x.layout.shell === null && x.layout.split);
		},
	},

	"show-file": {
		setup: async (s) => {
			files(s);
			const lines = Array.from({ length: 240 }, (_, i) => `export const token_${i + 1} = ${i + 1};`);
			writeFileSync(join(s.project, "src/parser.ts"), `${lines.join("\n")}\n`);
			config(s, `editor = "${NVIM} --clean"\n`);
		},
		run: async (s) => {
			await waitDeck(s, "split onto the Editor", (x) => x.staged.view === "split" && x.focus === "editor");
			await waitDeck(s, "back on pi", (x) => x.focus === "stage");
			await waitDeck(s, "the Editor again", (x) => x.staged.view === "split" && x.focus === "editor");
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
			await waitDrive(s, "its pi focused by a click", (x) => x.focus === "stage" && x.staged.kind === "live");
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

	"stage-death": {
		run: async (s) => {
			const live = await waitDeck(s, "pi live", (x) => x.staged.kind === "live");
			const layout = () =>
				s.tmux(s.servers.sessions, "list-panes", "-t", "=deck:", "-F", "#{pane_left},#{pane_top} #{pane_width}x#{pane_height}");
			// After the tape's reply and its first screenshot.
			await Bun.sleep(6000);
			const before = layout();
			const host = live.staged.host as string;
			process.kill(Number(s.tmux(s.servers.sessions, "display", "-p", "-t", s.pane(host), "#{pane_pid}")), "SIGKILL");
			await waitDeck(
				s,
				"its card in its place",
				(x) => x.staged.id === live.staged.id && x.staged.kind !== "live" && x.staged.kind !== "loading",
			);
			expect(layout()).toBe(before);
		},
	},

	"pane-labels": {
		setup: async (s) => {
			files(s);
			config(s, `editor = "${NVIM} --clean ."\n`);
			await seed(
				s,
				{ title: "Draft release notes", turns: ["notes drafted"] },
				{ title: "Refactor the parser", turns: ["parser refactored"] },
			);
		},
		run: async (s) => {
			const live = await waitDeck(s, "pi live with the keyboard", (x) => x.staged.kind === "live" && x.focus === "stage");
			const [first, next] = live.rows.flatMap((r) => (r.kind === "session" ? [r.id] : [])) as [string, string];
			expect(live.staged.id).toBe(first);
			await waitDeck(s, "split, the shell under pi", (x) => x.layout.split && x.layout.shell === "below" && x.focus === "shell");
			await waitDeck(s, "M-a k up to pi", (x) => x.focus === "stage");
			await waitDeck(s, "M-a h to the editor", (x) => x.focus === "editor");
			await waitDeck(s, "M-a h to the sidebar", (x) => x.focus === "roster");
			await waitDeck(s, "M-a j in the sidebar stages the next session", (x) => x.staged.id === next && x.focus === "roster");
		},
	},

	"archive-linger": {
		setup: async (s) => {
			await seed(
				s,
				{ title: "Profile roster render", turns: ["profiled"] },
				{ title: "Draft the changelog", turns: ["changelog drafted"] },
				{ title: "Bisect the flaky test", turns: ["bisected"] },
			);
			// Live from the start: focusing the shell beside a dormant session wakes it, which isn't this tape's story.
			const profile = s.ls().find((e) => e.title === "Profile roster render")?.id as string;
			s.swb("wake", profile);
			await waitLs(s, "Profile live", (ls) => ls.find((e) => e.id === profile)?.activity === "idle");
		},
		run: async (s) => {
			const signals = join(s.home, "e2e-signals");
			const id = (title: string) => s.ls().find((e) => e.title === title)?.id as string;
			const pis = () => s.tmux(s.servers.sessions, "list-panes", "-a", "-F", "#{@swb_host}").split("\n").filter(Boolean);
			const bisect = id("Bisect the flaky test");
			const draft = id("Draft the changelog");
			// Every shutdown holds until released, so the wait shows.
			const hold = () => {
				rmSync(join(signals, "shutdown.release"), { force: true });
				rmSync(join(signals, "shutdown.entered"), { force: true });
				writeFileSync(join(signals, "shutdown.hold"), "");
			};
			mkdirSync(signals, { recursive: true });
			hold();

			const live = await waitDeck(
				s,
				"Bisect live with the keyboard",
				(x) => x.staged.id === bisect && x.staged.kind === "live" && x.focus === "stage",
			);
			const old = live.staged.host as string;
			await waitDeck(
				s,
				"Bisect archived in place, the roster focused",
				(x) =>
					x.focus === "roster" &&
					x.cursor === bisect &&
					x.staged.kind === "dormant" &&
					x.rows.some((r) => r.kind === "session" && r.id === bisect && r.state === "archived"),
			);
			expect(pis()).toContain(old);
			await until(() => s.signal("shutdown.entered") !== "", TAPE, "Bisect's shutdown held");
			await waitDeck(s, "the wake asked for", (x) => x.waking.some((w) => w.id === bisect));
			await Bun.sleep(3000);
			// Bisect's old pi still quitting, and no new one for it yet: Profile's is the only other.
			expect(pis()).toContain(old);
			expect(pis()).toHaveLength(2);
			release(s, "shutdown");
			await waitDeck(s, "a fresh pi for Bisect", (x) => x.staged.kind === "live" && x.staged.host !== old);
			await waitDeck(
				s,
				"on to Draft, Bisect in Archived",
				(x) => x.cursor === draft && x.rows.some((r) => r.kind === "section" && r.label === "Archived" && r.count === 1),
			);

			const draftUp = await waitDeck(s, "Draft live", (x) => x.staged.id === draft && x.staged.kind === "live");
			const draftOld = draftUp.staged.host as string;
			hold();
			await waitLs(s, "Draft archived", (ls) => ls.find((e) => e.id === draft)?.open === false);
			await waitLs(s, "Draft unarchived from the shell", (ls) => ls.find((e) => e.id === draft)?.open === true);
			await Bun.sleep(2000);
			// swb wake is still waiting on the old pi, and has started nothing.
			expect(hostOf(s, draft)).toBe(draftOld);
			expect(pis()).toContain(draftOld);
			release(s, "shutdown");
			await until(() => s.ls().find((e) => e.id === draft)?.live && hostOf(s, draft) !== draftOld, TAPE, "a fresh pi for Draft");
			expect(pis()).not.toContain(draftOld);
		},
	},

	archive: {
		run: async (s) => {
			await entered(s, "busy");
			await waitDeck(s, "the refusal", (x) => x.toasts.some((t) => t.text.includes("turn running")));
			expect(s.ls()[0]?.open).toBe(true);
			await Bun.sleep(1500);
			// Its shutdown holds past swb's grace: the row moves at once, and the Deck says so when swb closes it.
			writeFileSync(join(s.home, "e2e-signals", "shutdown.hold"), "");
			release(s, "busy");
			await waitDeck(
				s,
				"archived in place",
				(x) => x.rows.some((r) => r.kind === "session" && r.state === "archived") && x.staged.kind === "dormant",
			);
			expect(s.ls()[0]?.live).toBe(true);
			await waitDeck(s, "the stop's failure", (x) => x.toasts.some((t) => t.text.includes("didn't quit in 10s")));
			release(s, "shutdown");
			await waitLs(s, "archived", (ls) => ls[0]?.open === false && !ls[0].live);
			await waitLs(s, "unarchived", (ls) => ls[0]?.open === true);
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

	"theme-flip": {
		run: async (s) => {
			await waitDeck(s, "the pi live", (x) => x.staged.kind === "live" && x.colors.background === "#f9f5d7");
			await until(() => s.signal("replied.light or dark, the switchboard follows") !== "", TAPE, "the reply");
			await Bun.sleep(2500);
			s.swb("drive", "theme", "dark");
			await waitDeck(s, "dark", (x) => x.colors.background === "#1d2021");
			await Bun.sleep(3500);
			s.swb("drive", "theme", "light");
			await waitDeck(s, "light again", (x) => x.colors.background === "#f9f5d7");
			await Bun.sleep(4000);
			// Solarized Light, still light, with the report Ghostty sends on any palette change.
			for (const option of ["window-style", "window-active-style"]) s.tmux(s.servers.drive, "set", "-g", option, "bg=#fdf6e3,fg=#657b83");
			s.tmux(s.servers.drive, "send-keys", "-t", "=drive:", "-H", ...[...Buffer.from("\x1b[?997;2n")].map((b) => b.toString(16)));
			await waitDeck(s, "another light", (x) => x.colors.background === "#fdf6e3");
		},
	},

	"working-breathe": {
		setup: async (s) => {
			files(s);
			await launch(s, "pi", "Planner");
			await launch(s, "pi", "Rewrite the parser");
		},
		run: async (s) => {
			await waitDrive(s, "the Deck ready", (x) => x.ready);
			const parser = s.ls().find((e) => e.title === "Rewrite the parser")?.id as string;
			typeInto(s, parser, "hold breath");
			await entered(s, "breath");
			const working = (x: DeckState) => x.rows.some((r) => r.kind === "session" && r.state === "working");
			await waitDeck(s, "working on dark", (x) => working(x) && x.colors.background === "#1d2021");
			await Bun.sleep(4500);
			s.swb("drive", "theme", "light");
			await waitDeck(s, "working on light", (x) => working(x) && x.colors.background === "#f9f5d7");
			await Bun.sleep(4500);
			s.swb("drive", "theme", "dark");
			await waitDeck(s, "working on dark again", (x) => working(x) && x.colors.background === "#1d2021");
			await Bun.sleep(3000);
			release(s, "breath");
			await waitLs(s, "both idle", (ls) => ls.length === 2 && ls.every((e) => e.activity === "idle"));
		},
	},

	"unarchive-new-turn": {
		setup: async (s) => {
			const [id] = (await seed(s, { title: "Ship the hotfix", turns: ["hotfix shipped"] })) as [string];
			s.swb("archive", id);
		},
		run: async (s) => {
			await waitLs(s, "live but still archived", (ls) => ls[0]?.live === true && ls[0].open === false);
			await waitLs(s, "open again after the new turn", (ls) => ls[0]?.open === true);
		},
	},

	"unseen-visit": {
		run: async (s) => {
			await entered(s, "background-job");
			const [busy] = await waitLs(s, "the job working", (ls) => ls.length === 1 && ls[0]?.activity === "working");
			await waitLs(s, "a second session in front", (ls) => ls.length === 2);
			await until(() => s.signal("replied.meanwhile, in front") !== "", TAPE, "the front session's reply");
			await Bun.sleep(1500);
			release(s, "background-job");
			await waitLs(s, "the job unseen", (ls) => ls.find((e) => e.id === busy?.id)?.unseen === true);
			await waitDeck(s, "the cursor on the job", (x) => x.staged.id === busy?.id && x.staged.kind === "live" && x.focus === "roster");
			await Bun.sleep(2000);
			if (!s.ls().find((e) => e.id === busy?.id)?.unseen) throw new Error("passing over the job cleared Unseen");
			await waitLs(s, "visited", (ls) => ls.find((e) => e.id === busy?.id)?.unseen === false);
		},
	},

	inactive: {
		setup: async (s) => {
			await seed(s, { title: "Spike: try SQLite FTS", turns: ["works, but not worth it yet"] });
			config(s, 'inactive_after = "8s"\n');
		},
		run: async (s) => {
			const spike = (ls: LsEntry[]) => ls.find((e) => e.title?.startsWith("Spike"));
			await waitLs(
				s,
				"the new session folded, the unseen spike not",
				(ls) => ls.some((e) => e.inactive && !e.title) && spike(ls)?.unseen === true && !spike(ls)?.inactive,
			);
			await waitDeck(s, "the Inactive section", (x) => x.rows.some((r) => r.kind === "section" && r.label === "Inactive"));
			await waitLs(s, "the spike visited", (ls) => spike(ls)?.unseen === false);
			await waitLs(s, "the spike folded too", (ls) => spike(ls)?.inactive === true);
		},
	},

	snooze: {
		setup: async (s) => {
			const [ci, spike] = await seed(
				s,
				{ title: "Wait on CI for #142", turns: ["CI is still running the e2e matrix"] },
				{ title: "Spike: FTS5 ranking", turns: ["asked the codex session for its API shape"] },
				{ title: "Bump pi to 0.71", turns: ["bumped; tests are green"] },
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
			const bump = (ls: LsEntry[]) => ls.find((e) => e.title === "Bump pi to 0.71") as LsEntry & { snoozed: boolean };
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

	"simulated-process-loss": {
		run: async (s) => {
			await entered(s, "long-build");
			await waitLs(s, "one idle, one working", (ls) => ls.length === 2 && ls.some((e) => e.activity === "working"));
			await Bun.sleep(2500);
			s.tmux(s.servers.sessions, "kill-server");
			const ls = await waitLs(s, "both dormant", (x) => x.every((e) => !e.live));
			expect(ls.map((e) => [e.title, e.cutOff !== null]).sort()).toEqual([
				["Simulated: idle when killed", false],
				["Simulated: mid-turn when killed", true],
			]);
			await waitDeck(s, "the reopened Deck shows the cut-off session", (x) => x.ready && x.staged.kind === "dormant");
		},
	},

	"turn-endings": {
		harnesses: ["claude", "codex"],
		setup: async (s) => {
			files(s);
			const held = (name: string) =>
				`${name}:\n\t@echo entered > $$HOME/e2e-signals/${name}.entered; until [ -e $$HOME/e2e-signals/${name}.release ]; do sleep 0.1; done\n`;
			writeFileSync(join(s.project, "Makefile"), `${held("test")}${held("lint")}`);
			const pi = await launch(s, "pi", "Fix the flaky login test");
			const claude = await launch(s, "claude", "Tidy the parser");
			const codex = await launch(s, "codex", "Bump the API client");
			typeInto(s, pi, "run make test");
			typeInto(s, claude, "run make lint");
			typeInto(s, codex, "fail the model is overloaded");
			await entered(s, "test");
			await entered(s, "lint");
			// Claude Code writes its transcript a few seconds behind.
			await Bun.sleep(5000);
			const [{ pid }] = s.query<{ pid: number }>("select pid from runtimes where session_id = ?", pi) as [{ pid: number }];
			process.kill(pid, "SIGKILL");
			s.tmux(s.servers.sessions, "send-keys", "-t", s.pane(hostOf(s, claude)), "Escape");
			await waitLs(s, "pi killed, Claude Code stopped, Codex errored", (ls) =>
				ls.every((e) => (e.id === pi ? !e.live : e.activity === "idle")),
			);
			for (const id of [claude, codex]) s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(hostOf(s, id)));
			await waitLs(s, "all three dormant", (ls) => ls.every((e) => !e.live));
			release(s, "test");
			release(s, "lint");
		},
		run: async (s) => {
			const ls = s.ls();
			expect(Object.fromEntries(ls.map((e) => [e.harness, e.cutOff]))).toEqual({ pi: "killed", claude: null, codex: null });
			expect(Object.fromEntries(ls.map((e) => [e.harness, e.errored]))).toEqual({ pi: false, claude: false, codex: true });
			const pi = ls.find((e) => e.harness === "pi")?.id;
			// Woken, the cut-off pi picks its turn back up and settles; nothing else wakes.
			await waitLs(s, "pi continued", (now) => now.some((e) => e.id === pi && e.live && e.activity === "idle" && e.cutOff === null));
			await Bun.sleep(2000);
			expect(
				s
					.ls()
					.filter((e) => e.live)
					.map((e) => e.harness),
			).toEqual(["pi"]);
		},
	},

	"subagent-exclusion": {
		packages: ["pi-sessions"],
		run: async (s) => {
			await entered(s, "child.scout");
			const parent = s.ls();
			expect(parent).toHaveLength(1);
			await waitDeck(s, "one row", (x) => x.rows.filter((r) => r.kind === "session").length === 1);
			await Bun.sleep(4000);
			release(s, "child.scout");
			await waitLs(s, "the parent idle", (ls) => ls[0]?.activity === "idle");
			expect(s.ls().map((e) => e.id)).toEqual(parent.map((e) => e.id));
		},
	},

	adopt: {
		run: async (s) => {
			const [adopted] = await waitLs(s, "adopted, dormant", (ls) => ls.length === 1 && !ls[0]?.live);
			expect(adopted).toMatchObject({ open: true, unseen: false });
			await until(() => s.signal("replied.back inside swb") !== "", TAPE, "the reply inside swb");
			expect(s.ls()).toMatchObject([{ id: adopted?.id, open: true, live: true }]);
		},
	},

	"swb-handoff": {
		packages: ["pi-sessions"],
		run: async (s) => {
			await entered(s, "child.scout");
			const child = await until(() => s.ls().find((e) => e.title === "child scout"), TAPE, "the child tracked");
			await Bun.sleep(3000);
			expect(s.ls().find((e) => e.id === child.id)).toMatchObject({ live: true, activity: "working" });
			release(s, "child.scout");
			await waitLs(s, "the child idle", (ls) => ls.find((e) => e.id === child.id)?.activity === "idle");
			await Bun.sleep(2000);
			const host = s.query<{ tmux_session: string }>("select tmux_session from runtimes where session_id = ?", child.id)[0]?.tmux_session;
			s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(host as string));
			await waitLs(s, "the child dormant", (ls) => ls.find((e) => e.id === child.id)?.live === false);
			await until(() => s.signal("replied.w1") !== "", TAPE, "the woken child's reply");
			expect(s.ls().find((e) => e.id === child.id)).toMatchObject({ open: true, live: true });
		},
	},

	reload: {
		run: async (s) => {
			await entered(s, "build");
			const [{ id }] = (await waitLs(s, "working", (ls) => ls[0]?.activity === "working")) as [LsEntry];
			const pid = () => s.query<{ pid: number }>("select pid from runtimes where session_id = ?", id)[0]?.pid;
			const before = pid();
			await waitLs(
				s,
				"restarted and its turn picked back up",
				(ls) => ls[0]?.live === true && ls[0].activity === "idle" && pid() !== before,
			);
			await waitDeck(s, "the Stage on the restarted pi", (x) => x.staged.id === id && x.staged.kind === "live");
			// Reloading itself, it comes back with the keyboard still on it: the next line typed lands in pi.
			const second = pid();
			await waitLs(s, "restarted by its own reload", (ls) => ls[0]?.live === true && pid() !== second);
			await until(() => s.signal("replied.still typing here") !== "", TAPE, "the reply to what was typed after the reload");
			await waitDeck(s, "the keyboard still on pi", (x) => x.staged.id === id && x.staged.kind === "live" && x.focus === "stage");
		},
	},

	"agent-archive": {
		run: async (s) => {
			await waitLs(s, "a session", (ls) => ls[0]?.open === true);
			await waitLs(s, "archived by its own pi", (ls) => ls[0]?.open === false && !ls[0].live);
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
			await waitDeck(s, "pi with the keyboard", (x) => x.staged.kind === "live" && x.focus === "stage");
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

	"dir-picker": {
		setup: async (s) => {
			const code = join(s.home, "code");
			const repo = (name: string) => gitRepo(s, join(code, name));
			const worktree = (main: string, branch: string) => gitWorktree(s, main, branch);
			const swbRepo = repo("agent-switchboard");
			const picker = worktree(swbRepo, "dir-picker");
			worktree(swbRepo, "reaper-fix");
			// Removed by hand, never pruned: git still lists it, the picker mustn't.
			rmSync(worktree(swbRepo, "old-spike"), { recursive: true });
			const ansible = repo("ansiblonomicon");
			worktree(ansible, "amp-model-config");
			const piSessions = repo("pi-sessions");
			for (const name of ["pi-doppelclaude", "ghosttykit", "go-unifi", "sagecoffee", "matic-home-assistant", "dotfiles"]) repo(name);
			repo("node_modules/left-pad");
			for (const dir of ["games", "matic-re/jadx", ".scratch/dc-0123", "../notes"]) mkdirSync(join(code, dir), { recursive: true });
			config(s, '[dirs]\nscan = ["~/code"]\ninclude = ["~/code/games"]\nexclude = ["dotfiles"]\n');
			for (const [cwd, title] of [
				[swbRepo, "Directory picker design"],
				[swbRepo, "Reaper flake"],
				[picker, "Prototype the picker"],
				[ansible, "pod042 runner unit"],
				[piSessions, "Handoff wake race"],
			] as const) {
				s.swb("drive", "start", "--", "new", "--cwd", cwd);
				const st = await until(
					() => {
						const x = JSON.parse(s.swb("drive", "state"));
						return x.staged.kind === "live" && x;
					},
					TAPE,
					"pi on the Stage",
				);
				s.swb("drive", "focus", "out");
				s.keys("-l", `reply ${title}`, "Enter");
				await until(() => s.signal(`replied.${title}`) !== "", TAPE, title);
				s.keys("-l", `/name ${title}`, "Enter");
				await waitLs(s, `${title} titled`, (ls) => ls.some((e) => e.title === title && e.activity === "idle"));
				s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(st.staged.host));
				await waitLs(s, `${title} dormant`, (ls) => ls.some((e) => e.title === title && !e.live));
				s.swb("drive", "stop");
			}
		},
		run: async (s) => {
			await waitDeck(s, "the Deck up", () => true);
			const pane = "=deck:.0";
			const lines = () => s.tmux(s.servers.sessions, "capture-pane", "-p", "-t", pane).split("\n");
			// The last picker: opened after matic-re was added, so it's listed.
			const shown = await until(
				() => {
					const now = lines();
					return now[0]?.includes("new session in") && now.some((l) => /^\s*matic-re\s/.test(l)) && now;
				},
				TAPE,
				"the picker with matic-re listed",
			);
			// Long enough for the tape to capture it as opened, on matic-re.
			await Bun.sleep(3000);
			// The pointer moves, no button held, onto pi-sessions: SGR motion is button 35.
			const y = shown.findIndex((l) => /^\s*pi-sessions\b/.test(l)) + 1;
			for (const x of [30, 20, 10]) {
				const bytes = [...Buffer.from(`\x1b[<35;${x};${y}M`)].map((b) => b.toString(16).padStart(2, "0"));
				s.tmux(s.servers.sessions, "send-keys", "-t", pane, "-H", ...bytes);
				await Bun.sleep(150);
			}
			await until(() => lines().some((l) => /pi-sessions\s+✕/.test(l)), TAPE, "the highlight under the pointer");
			await until(() => !lines()[0]?.includes("new session in"), TAPE, "the picker closed");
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
			const broken = (JSON.parse(out) as { details: { id: string } }).details.id;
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
			const broken = (JSON.parse(out) as { details: { id: string } }).details.id;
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
			await waitDrive(s, "its pi, with the keyboard", (x) => x.focus === "stage" && x.staged.id === id && x.staged.kind === "live");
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

	groups: {
		setup: async (s) => {
			const worktree = join(s.root, "project-wt");
			git(s, s.project, "init", "-q", "-b", "main");
			git(s, s.project, "commit", "-q", "--allow-empty", "-m", "init");
			git(s, s.project, "worktree", "add", "-q", "-b", "wt", worktree);
			await seed(s, { turns: ["one"], title: "alpha" }, { turns: ["two"], title: "bravo" });
			s.swb("drive", "start", "--", "new", "--cwd", worktree);
			await until(() => JSON.parse(s.swb("drive", "state")).staged.kind === "live", TAPE, "the worktree's pi on the Stage");
			s.keys("-l", "reply in the worktree", "Enter");
			await until(() => s.signal("replied.in the worktree") !== "", TAPE, "the worktree's reply");
			await waitLs(s, "titled after a turn", (ls) => ls.some((e) => e.cwd === worktree && e.activity === "idle"));
			s.swb("drive", "stop");
		},
		run: async (s) => {
			const id = (title: string) => s.ls().find((e) => e.title === title)?.id;
			await waitLs(s, "alpha in review", (ls) => ls.find((e) => e.title === "alpha")?.group === "review");
			let st = await waitDeck(
				s,
				"review on the roster",
				(x) => x.filter === "" && x.rows.some((r) => r.kind === "header" && r.group === "review"),
			);
			// The roster's own pane, as a terminal would report the mouse to it: SGR, 1-based.
			const mouse = async (...events: [number, number, number, boolean?][]) => {
				for (const [button, col, row, up] of events) {
					const bytes = [...Buffer.from(`\x1b[<${button};${col + 1};${row + 1}${up ? "m" : "M"}`)].map((b) =>
						b.toString(16).padStart(2, "0"),
					);
					s.tmux(s.servers.sessions, "send-keys", "-t", "=deck:.0", "-H", ...bytes);
					await Bun.sleep(120);
				}
			};
			// The roster pane's own rows: its list starts under its top bar.
			const line = (probe: (row: DeckState["rows"][number]) => boolean) => st.listTop + st.rows.findIndex(probe);
			const drag = (from: number, to: number) =>
				mouse([0, 8, from], ...[1, 2, 3, 4].map((i): [number, number, number] => [32, 8, Math.round(from + ((to - from) * i) / 4)]));

			await Bun.sleep(2500);
			const bravo = line((r) => r.kind === "session" && r.id === id("bravo"));
			const alpha = line((r) => r.kind === "session" && r.id === id("alpha"));
			await drag(bravo, alpha);
			await waitDeck(s, "review lit as the drop", (x) => x.drop?.group === "review");
			await Bun.sleep(2500);
			await mouse([0, 8, alpha, true]);
			await waitLs(s, "bravo in review", (ls) => ls.find((e) => e.title === "bravo")?.group === "review");

			st = await waitDeck(s, "two in review", (x) => x.rows.filter((r) => r.kind === "session" && r.group === "review").length === 2);
			await Bun.sleep(2500);
			const from = line((r) => r.kind === "session" && r.id === id("bravo"));
			const operators = line((r) => r.kind === "section" && r.label === "Operators");
			await drag(from, operators);
			await Bun.sleep(2500);
			if (deck(s).drop !== null) throw new Error("the Operators section offered itself as a drop");
			await mouse([0, 8, operators, true]);
			await waitDeck(s, "the refusal", (x) => x.toasts.some((t) => t.text.includes("nothing moved")));
			expect(s.ls().find((e) => e.title === "bravo")?.group).toBe("review");
			await waitLs(s, "n joined review", (ls) => ls.filter((e) => e.group === "review").length === 3);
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

	"launch-handoff": {
		setup: async (s) => {
			const db = join(s.env.XDG_STATE_HOME as string, "agent-switchboard/swb.db");
			writeFileSync(join(s.bin, "swb-db"), `#!/bin/sh\nexec ${process.execPath} ${join(repo, "test/e2e/tapes/db-state.ts")} ${db}\n`, {
				mode: 0o755,
			});
			const base = await launched(s, "reply base", { cwd: s.project, title: "base" });
			// swb_update_session as a line calls it, which the build before this change has too.
			const grouped = Bun.spawn([join(s.bin, "swb"), "update", "--from", base], { env: s.env, stdin: new Blob(['{"group":"lab"}']) });
			expect(await grouped.exited).toBe(0);
		},
		run: async (s) => {
			// Every change in the db the tape shows, timestamped, until base has been stopped, woken, and stopped again.
			const timeline: string[] = [];
			let last = "";
			let stops = 0;
			let wasLive = true;
			const start = Date.now();
			await until(
				() => {
					const shown = Bun.stripANSI(Bun.spawnSync([join(s.bin, "swb-db")], { env: s.env }).stdout.toString());
					if (shown !== last) {
						timeline.push(`--- +${((Date.now() - start) / 1000).toFixed(1)}s\n${shown}`);
						last = shown;
					}
					const base = s.ls().find((e) => e.title === "base");
					if (base && wasLive && !base.live) stops++;
					wasLive = base?.live ?? false;
					return stops === 2 && !/launches\n.*\n {2}\S+ +/.test(shown);
				},
				240_000,
				"base stopped, woken, and stopped again, and no launch row left",
			);
			s.save("db-timeline.txt", timeline.join("\n"));
			s.save("ls.json", JSON.stringify(s.ls(), null, 2));
		},
	},

	"move-mv": {
		packages: ["@thurstonsand/pi-wt"],
		setup: async (s) => {
			mkdirSync(join(s.root, "elsewhere"));
		},
		run: async (s) => {
			await waitLs(s, "a session", (ls) => ls.length === 1);
			const [moved] = await waitLs(s, "swb following the move", (ls) => ls[0]?.cwd === join(s.root, "elsewhere"));
			expect(moved).toMatchObject({ project: join(s.root, "elsewhere"), open: true, live: true });
		},
	},

	"move-wt": {
		packages: ["@thurstonsand/pi-wt"],
		setup: async (s) => {
			files(s);
			git(s, s.project, "init", "-q", "-b", "main");
			git(s, s.project, "add", ".");
			git(s, s.project, "commit", "-q", "-m", "init");
		},
		run: async (s) => {
			await waitLs(s, "a session", (ls) => ls.length === 1);
			const [moved] = await waitLs(s, "swb following into the worktree", (ls) => ls[0]?.branch === "feature");
			expect(moved?.cwd).toContain(".wt/worktrees/project/feature");
			expect(moved).toMatchObject({ open: true, live: true });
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
			await waitDrive(s, "its pi focused by a click", (x) => x.focus === "stage" && x.staged.kind === "live");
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
			await waitDrive(s, "pi alone", (x) => x.focus === "stage");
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

			// Wide enough for split: the Peek over pi, the editor beside it.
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

	startup: {
		packages: ["pi-sessions"],
		setup: async (s) => {
			await seed(s, { turns: ["one"], title: "alpha" }, { turns: ["two"], title: "bravo" });
		},
		run: async (s) => {
			const id = (title: string) => s.ls().find((e) => e.title === title)?.id;
			await waitLs(s, "an Operator after its first turn", (ls) => ls.some((e) => e.operator && e.activity === "idle"));
			await waitDeck(s, "alpha under the cursor", (x) => x.cursor === id("alpha") && x.filter === "" && x.focus === "roster");
			const continued = await waitDeck(s, "swb -c in pi", (x) => x.staged.kind === "live" && x.focus === "stage");
			expect(continued.staged.id).toBe(id("bravo") as string);
		},
	},
};
