import { expect } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DeckState } from "../../../packages/cli/src/deck/protocol.ts";
import { SCHEMA_VERSION } from "../../../packages/shared/src/index.ts";
import { repliedSignal } from "../fakes/agent.ts";
import { recalled } from "../harness/agents.ts";
import { config, launched, seed } from "../harness/deck.ts";
import { git, gitRepo, gitWorktree, type Harness, type LsEntry, release, repo, until } from "../harness/index.ts";
import {
	type Director,
	deck,
	entered,
	files,
	hostOf,
	launch,
	launchAs,
	NVIM,
	onRequest,
	onScreen,
	settled,
	TAPE,
	turn,
	typeInto,
	visited,
	waitDeck,
	waitDrive,
	waitLs,
} from "../tapes/directors.ts";
import { type PiPackage, piScenario } from "./harness.ts";

type PiDirector = Omit<Director, "scenario"> & { packages?: PiPackage[] };

/** The tapes that need pi: each scenario has pi on PATH, with its packages, beside any harness it names. */
const pi: Record<string, PiDirector> = {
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
			const start = async (harness: Harness, cwd: string, title: string, reply: string, options = {}) => {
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

			// A Message between sessions, and a tool call after it, for the agent line's own rendering.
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

			// The agent line refusing to record, as it does under a newer schema: its footer turns red and stays so.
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
			// The Deck and the agent ask for colors again only when a light/dark report flips the scheme, so between two light themes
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
	"db-busy": {
		run: async (s) => {
			await waitLs(s, "the first turn done", (ls) => ls[0]?.activity === "idle");
			const prompted = () => s.query<{ at: number }>("select last_prompt_at as at from sessions")[0]?.at ?? 0;
			const first = prompted();
			// Past two of the agent's tries at busy_timeout, so its record of the next turn waits, and says so, for a while.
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
			await waitDeck(s, "M-a [ back to the second, the agent focused", (x) => x.staged.id === second && x.focus === "stage");
			await waitDeck(s, "M-a [ back to the first", (x) => x.staged.id === first);
			await waitDeck(s, "] forward to the second, in the roster", (x) => x.staged.id === second && x.focus === "roster");
			await waitDeck(s, "] forward to the third", (x) => x.staged.id === third);
			await waitDeck(s, "] once more: nowhere later", (x) => x.toasts.some((t) => t.text === "no later visit") && x.staged.id === third);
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
			await waitDeck(s, "back to the agent", (x) => x.staged.view === "agent");
			await waitDeck(s, "split", (x) => x.layout.split && x.staged.view === "split");
			await waitDeck(s, "the shell, below the agent in split", (x) => x.layout.shell === "below" && x.focus === "shell");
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
			await waitDeck(s, "back on the agent", (x) => x.focus === "stage");
			await waitDeck(s, "the Editor again", (x) => x.staged.view === "split" && x.focus === "editor");
		},
	},
	"stage-death": {
		run: async (s) => {
			const live = await waitDeck(s, "the agent live", (x) => x.staged.kind === "live");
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
			const live = await waitDeck(s, "the agent live with the keyboard", (x) => x.staged.kind === "live" && x.focus === "stage");
			const [first, next] = live.rows.flatMap((r) => (r.kind === "session" ? [r.id] : [])) as [string, string];
			expect(live.staged.id).toBe(first);
			await waitDeck(s, "split, the shell under the agent", (x) => x.layout.split && x.layout.shell === "below" && x.focus === "shell");
			await waitDeck(s, "M-a k up to the agent", (x) => x.focus === "stage");
			await waitDeck(s, "M-a h to the editor", (x) => x.focus === "editor");
			await waitDeck(s, "M-a h to the sidebar", (x) => x.focus === "roster");
			await waitDeck(s, "M-a j in the sidebar stages the next session", (x) => x.staged.id === next && x.focus === "roster");
		},
	},
	"theme-flip": {
		run: async (s) => {
			await waitDeck(s, "the agent live", (x) => x.staged.kind === "live" && x.colors.background === "#f9f5d7");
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
	adopt: {
		run: async (s) => {
			const [adopted] = await waitLs(s, "adopted, dormant", (ls) => ls.length === 1 && !ls[0]?.live);
			expect(adopted).toMatchObject({ open: true, unseen: false });
			await until(() => s.signal("replied.back inside swb") !== "", TAPE, "the reply inside swb");
			expect(s.ls()).toMatchObject([{ id: adopted?.id, open: true, live: true }]);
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
			await waitDeck(s, "the Stage on the restarted agent", (x) => x.staged.id === id && x.staged.kind === "live");
			// Reloading itself, it comes back with the keyboard still on it: the next line typed lands in the agent.
			const second = pid();
			await waitLs(s, "restarted by its own reload", (ls) => ls[0]?.live === true && pid() !== second);
			await until(() => s.signal("replied.still typing here") !== "", TAPE, "the reply to what was typed after the reload");
			await waitDeck(s, "the keyboard still on the agent", (x) => x.staged.id === id && x.staged.kind === "live" && x.focus === "stage");
		},
	},
	"agent-archive": {
		run: async (s) => {
			await waitLs(s, "a session", (ls) => ls[0]?.open === true);
			await waitLs(s, "archived by its own agent", (ls) => ls[0]?.open === false && !ls[0].live);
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
			const hosts = repo("pi-sessions");
			for (const name of ["pi-doppelclaude", "ghosttykit", "go-unifi", "sagecoffee", "matic-home-assistant", "dotfiles"]) repo(name);
			repo("node_modules/left-pad");
			for (const dir of ["games", "matic-re/jadx", ".scratch/dc-0123", "../notes"]) mkdirSync(join(code, dir), { recursive: true });
			config(s, '[dirs]\nscan = ["~/code"]\ninclude = ["~/code/games"]\nexclude = ["dotfiles"]\n');
			for (const [cwd, title] of [
				[swbRepo, "Directory picker design"],
				[swbRepo, "Reaper flake"],
				[picker, "Prototype the picker"],
				[ansible, "pod042 runner unit"],
				[hosts, "Handoff wake race"],
			] as const) {
				s.swb("drive", "start", "--", "new", "--cwd", cwd);
				const st = await until(
					() => {
						const x = JSON.parse(s.swb("drive", "state"));
						return x.staged.kind === "live" && x;
					},
					TAPE,
					"the agent on the Stage",
				);
				s.swb("drive", "focus", "out");
				s.keys("-l", `reply ${title}`, "Enter");
				await until(() => s.signal(repliedSignal(title)) !== "", TAPE, title);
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
	groups: {
		setup: async (s) => {
			const worktree = join(s.root, "project-wt");
			git(s, s.project, "init", "-q", "-b", "main");
			git(s, s.project, "commit", "-q", "--allow-empty", "-m", "init");
			git(s, s.project, "worktree", "add", "-q", "-b", "wt", worktree);
			await seed(s, { turns: ["one"], title: "alpha" }, { turns: ["two"], title: "bravo" });
			s.swb("drive", "start", "--", "new", "--cwd", worktree);
			await until(() => JSON.parse(s.swb("drive", "state")).staged.kind === "live", TAPE, "the worktree's agent on the Stage");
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
	"pi-dialog": {
		run: async (s) => {
			await entered(s, "deploy");
			await waitLs(s, "blocked", (ls) => ls[0]?.activity === "blocked");
			await waitDeck(s, "the row blocked", (x) => x.rows.some((r) => r.kind === "session" && r.state === "blocked"));
			await waitLs(s, "idle once answered", (ls) => ls[0]?.activity === "idle");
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

export const directors: Record<string, Director> = Object.fromEntries(
	Object.entries(pi).map(([name, d]) => [
		name,
		{
			...d,
			scenario: (phase: string, scene: string) => piScenario(phase, scene, { packages: d.packages ?? [], harnesses: d.harnesses ?? [] }),
		},
	]),
);
