import { Database } from "bun:sqlite";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type Harness, sessionId } from "../../../packages/shared/src/index.ts";

export type { Harness };

export const repo = resolve(import.meta.dir, "../../..");

function run(argv: string[], env?: Record<string, string>, cwd?: string): string {
	const result = Bun.spawnSync(argv, { env, cwd, stdout: "pipe", stderr: "pipe" });
	if (result.exitCode !== 0) throw new Error(`${argv.join(" ")} exited ${result.exitCode}: ${result.stderr.toString()}`);
	return result.stdout.toString().trim();
}

/** A mise-managed tool's path, resolved before any scenario swaps HOME. */
export function which(tool: string): string {
	return run(["mise", "which", tool]);
}

/** The directory of pixi's environment, installed from pixi.lock as committed. */
export function pixiBin(): string {
	run([which("pixi"), "install", "--locked", "--manifest-path", join(repo, "pixi.toml")]);
	return join(repo, ".pixi/envs/default/bin");
}

/**
 * A harness's package for this platform, which its npm package lists as an optional dependency and bun installs
 * beside it. It holds the native binary, not npm's node wrapper, so a pane's pid is the harness itself.
 */
function native(pkg: string): string {
	const wrapper = realpathSync(join(repo, "node_modules", pkg));
	return dirname(Bun.resolveSync(`${pkg}-${process.platform}-${process.arch}/package.json`, wrapper));
}

// Resolved once, before any scenario swaps HOME: the mise shims stop working under a disposable HOME. The harnesses
// are the ones bun.lock pins, so every host, CI's included, tests the same versions.
const tools = (() => {
	const node = which("node");
	const tmux = which("tmux");
	const wt = which("wt");
	const claude = join(native("@anthropic-ai/claude-code"), "claude");
	const codexPackage = native("@openai/codex");
	const codex = [...new Bun.Glob("vendor/*/bin/codex").scanSync({ cwd: codexPackage, absolute: true })][0];
	if (!codex) throw new Error(`no codex binary in ${codexPackage}; run mise run bootstrap`);
	return { node, tmux, wt, claude, codex, bun: process.execPath };
})();

/** The binary a scenario's PATH runs for Claude Code or Codex, as bun.lock pins it. */
export function harnessBinary(harness: "claude" | "codex"): string {
	return tools[harness];
}

/** What a harness outside this directory needs in a scenario before swb starts there: its binary, home, and env. */
export type HarnessSetup = (at: { root: string; home: string; bin: string; env: Record<string, string> }) => void;

const scripted = (h: Harness): h is "claude" | "codex" => h === "claude" || h === "codex";

export type LsEntry = {
	id: string;
	harness: Harness;
	parentId: string | null;
	title: string | null;
	project: string;
	cwd: string;
	branch: string | null;
	group: string | null;
	operator: boolean;
	open: boolean;
	live: boolean;
	activity: "idle" | "working" | "blocked";
	unseen: boolean;
	markedUnseen: boolean;
	cutOff: "shutdown" | "killed" | "restart" | null;
	errored: boolean;
	asking: boolean;
	inactive: boolean;
	snooze: { until: number | null } | null;
	reload: "continue" | "idle" | null;
	failedToStart: string | null;
	activityAt: number;
	archivedAt: number | null;
};

export type Scenario = {
	name: string;
	root: string;
	home: string;
	bin: string;
	instance: string;
	artifacts: string;
	env: Record<string, string>;
	/** A plain directory to run sessions in. */
	project: string;
	tmux: (server: string, ...args: string[]) => string;
	/** The pane a host's harness runs in, wherever the Deck has put it; throws once it's gone. */
	pane: (host: string) => string;
	/** The real swb binary under this scenario's environment, run in the project dir; throws on a non-zero exit. */
	swb: (...args: string[]) => string;
	swbTry: (...args: string[]) => { code: number | null; out: string; err: string };
	/** A session's call of one of swb's tools, as every harness makes it: `swb __call`; throws on a non-zero exit. */
	call: (tool: string, from: string, args?: Record<string, unknown>) => string;
	callTry: (tool: string, from: string, args?: Record<string, unknown>) => { code: number | null; out: string; err: string };
	ls: () => LsEntry[];
	/** A fresh read connection to the scenario's db; the caller closes it. */
	db: () => Database;
	dbFile: string;
	query: <T>(sql: string, ...params: (string | number | null)[]) => T[];
	screen: () => string;
	keys: (...keys: string[]) => void;
	signal: (name: string) => string;
	servers: { sessions: string; drive: string };
	/**
	 * Every request a harness's fake model server saw, one JSON object each, but the ones Codex titles a thread with:
	 * those quote the prompt, and can land before the turn that answers it.
	 */
	requests: (harness: "claude" | "codex") => Record<string, unknown>[];
	/** The requests Codex titled its threads with. */
	titleRequests: () => Record<string, unknown>[];
	/** Trusts a directory for Claude Code and Codex, as a person would have once. */
	trust: (dir: string) => void;
	save: (file: string, content: string) => void;
	cleanup: () => Promise<void>;
};

const servers = new Set<string>();

/**
 * `harnesses` puts those on PATH, Codex alone by default: Claude Code and Codex with their fake model servers, any
 * other through the setup its test/e2e/<harness>/harness.ts exports, which `setups` can replace. `dist` is the build of swb and its lines to run, this
 * checkout's by default.
 */
export function scenario(
	phase: string,
	name: string,
	options: { harnesses?: Harness[]; setups?: Partial<Record<Harness, HarnessSetup>>; dist?: string } = {},
): Scenario {
	// Not tmpdir(): macOS's /var/folders/... pushes tmux sockets under root past the 104-byte sun_path limit.
	// Resolved because /tmp is a symlink there, and swb records the real cwd.
	const root = realpathSync(mkdtempSync("/tmp/swb-e2e-"));
	const home = join(root, "home");
	const bin = join(root, "bin");
	const project = join(root, "project");
	const instance = `e2e-${root.slice(-6).toLowerCase()}`;
	const artifacts = join(repo, "test/e2e/artifacts", phase, name);
	const dist = options.dist ?? join(repo, "dist");
	rmSync(artifacts, { recursive: true, force: true });
	for (const dir of [home, bin, project, join(root, "tmux"), artifacts]) mkdirSync(dir, { recursive: true });

	symlinkSync(tools.tmux, join(bin, "tmux"));
	symlinkSync(join(dist, "swb"), join(bin, "swb"));
	for (const name of ["wt", "git-wt"]) symlinkSync(tools.wt, join(bin, name));
	const harnesses = options.harnesses ?? [AGENT];
	for (const harness of harnesses.filter(scripted)) harnessBin(bin, harness, `exec -a "$0" "${tools[harness]}" "$@"`);

	const path = `${bin}:/usr/local/bin:/usr/bin:/bin`;
	const profile = `export PATH=${path}\n`;
	// Only the user's real login shell sets the marker; /bin/sh reads just .profile.
	writeFileSync(join(home, ".zshenv"), `${profile}export SWB_E2E_LOGIN_SHELL=1\n`);
	// macOS's /etc/zprofile runs path_helper after .zshenv, which puts /usr/bin ahead of this PATH; .zprofile runs after it.
	writeFileSync(join(home, ".zprofile"), profile);
	// One short prompt on every host. A shell's pane passes through narrow widths as the Deck rearranges, and the shell
	// redraws its prompt at each: one wider than the narrowest, such as a CI runner's user@host:path, can overwrite the line above.
	const prompt = "PS1='$ '\n";
	writeFileSync(join(home, ".bash_profile"), `${profile}${prompt}export SWB_E2E_LOGIN_SHELL=1\n`);
	// macOS's /etc/zshrc sets its own prompt after .zprofile.
	writeFileSync(join(home, ".zshrc"), prompt);
	writeFileSync(join(home, ".profile"), profile);
	const env: Record<string, string> = {
		PATH: path,
		HOME: home,
		SHELL: "/bin/sh",
		TERM: "xterm-256color",
		LANG: "C.UTF-8",
		// swb reads local time in the test's zone: bun test runs in UTC whatever the machine's zone is.
		TZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
		XDG_CONFIG_HOME: join(home, ".config"),
		XDG_STATE_HOME: join(home, ".local/state"),
		XDG_CACHE_HOME: join(home, ".cache"),
		TMUX_TMPDIR: join(root, "tmux"),
		SWB_INSTANCE: instance,
		// No session bus here: without an address, every Claude Code and Codex start autolaunches a dbus-daemon that
		// outlives the scenario. One that doesn't exist makes them go without.
		DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(root, "no-session-bus")}`,
	};
	for (const harness of harnesses.filter((h): boolean => !scripted(h))) {
		// Loaded when first asked for, not at import: its harness.ts imports this module.
		const setup =
			options.setups?.[harness] ?? (require(join(import.meta.dir, "..", harness, "harness.ts")) as { setup?: HarnessSetup }).setup;
		if (!setup) throw new Error(`no setup for ${harness}: test/e2e/${harness}/harness.ts exports none`);
		setup({ root, home, bin, env });
	}
	const fakes = harnesses.filter(scripted);
	for (const harness of fakes) unmanaged(harness);
	const fakeServers = startFakes(root, home, fakes, env);
	const trust = (dir: string) => trustHarnesses(home, fakes, dir);
	trust(project);

	const tmux = (server: string, ...args: string[]) => {
		servers.add(`${env.TMUX_TMPDIR}\0${server}`);
		return run([tools.tmux, "-L", server, ...args], env);
	};
	const named = { sessions: `swb-${instance}`, drive: `swb-drive-${instance}` };
	for (const server of Object.values(named)) servers.add(`${env.TMUX_TMPDIR}\0${server}`);
	const swbIn = (args: string[], stdin = "") => {
		const result = Bun.spawnSync([join(bin, "swb"), ...args], {
			env,
			cwd: project,
			stdin: Buffer.from(stdin),
			stdout: "pipe",
			stderr: "pipe",
		});
		return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
	};
	const checked = (args: string[], result: ReturnType<typeof swbIn>) => {
		if (result.code !== 0) throw new Error(`swb ${args.join(" ")} exited ${result.code}: ${result.err}`);
		return result.out;
	};
	const swbTry = (...args: string[]) => swbIn(args);
	const swb = (...args: string[]) => checked(args, swbTry(...args));
	const callTry = (tool: string, from: string, args: Record<string, unknown> = {}) =>
		swbIn(["__call", tool, "--from", from], JSON.stringify(args));
	const call = (tool: string, from: string, args: Record<string, unknown> = {}) =>
		checked(["__call", tool, "--from", from], callTry(tool, from, args));
	const dbFile = join(home, ".local/state/agent-switchboard/swb.db");
	const db = () => {
		const conn = new Database(dbFile, { readwrite: true, create: false });
		// A write waits out swb's, as swb's own connections do.
		conn.exec("PRAGMA busy_timeout = 5000");
		return conn;
	};
	const query = <T>(sql: string, ...params: (string | number | null)[]): T[] => {
		const conn = db();
		try {
			return conn.prepare(sql).all(...params) as T[];
		} finally {
			conn.close();
		}
	};

	const logged = (harness: "claude" | "codex"): Record<string, unknown>[] => {
		const log = join(root, `${harness}-requests.jsonl`);
		if (!existsSync(log)) return [];
		// The fake server may be partway through appending a line: only whole lines are requests yet.
		const text = readFileSync(log, "utf8");
		return text
			.slice(0, text.lastIndexOf("\n") + 1)
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	};

	return {
		name,
		root,
		home,
		bin,
		instance,
		artifacts,
		env,
		project,
		tmux,
		pane: (host) => {
			const line = tmux(named.sessions, "list-panes", "-a", "-F", "#{@swb_home}\t#{pane_id}")
				.split("\n")
				.find((l) => l.startsWith(`${host}\t`));
			if (!line) throw new Error(`no pane belongs to ${host}`);
			return line.split("\t")[1] as string;
		},
		swb,
		swbTry,
		call,
		callTry,
		ls: () => JSON.parse(swb("ls", "--json")) as LsEntry[],
		db,
		dbFile,
		query,
		screen: () => swb("drive", "capture"),
		keys: (...keys) => {
			swb("drive", "keys", ...keys);
		},
		signal: (name) => {
			const file = join(home, "e2e-signals", name);
			return existsSync(file) ? readFileSync(file, "utf8") : "";
		},
		servers: named,
		requests: (harness) => logged(harness).filter((request) => !request.titling),
		titleRequests: () => logged("codex").filter((request) => request.titling),
		trust,
		save: (file, content) => writeFileSync(join(artifacts, file), content),
		cleanup: async () => {
			// The sessions server last, once everything on the others is dead: a Deck still running restarts it.
			const sessions = `${env.TMUX_TMPDIR}\0${named.sessions}`;
			const keys = [...servers].sort((a, b) => Number(a === sessions) - Number(b === sessions));
			for (const key of keys) {
				const [tmpdir, server] = key.split("\0") as [string, string];
				if (tmpdir !== env.TMUX_TMPDIR) continue;
				servers.delete(key);
				const probe = Bun.spawnSync([tools.tmux, "-L", server, "display", "-p", "#{pid}"], { env });
				if (probe.exitCode !== 0) continue;
				const pids = [Number(probe.stdout.toString().trim())];
				const panes = Bun.spawnSync([tools.tmux, "-L", server, "list-panes", "-a", "-F", "#{pane_pid}"], { env });
				pids.push(...panes.stdout.toString().trim().split("\n").filter(Boolean).map(Number));
				Bun.spawnSync([tools.tmux, "-L", server, "kill-server"], { env });
				// A Codex host gives an app-server that won't drain over 5 s before it kills it.
				await until(() => pids.every((pid) => !alive(pid)), 15_000, `${server}: pids ${pids.join(",")} to die`);
			}
			// A harness killed mid-tool leaves its held command running, and a test that failed before releasing it would
			// leave it waiting forever on a directory that's about to go.
			const signals = join(home, "e2e-signals");
			for (const held of existsSync(signals) ? readdirSync(signals).filter((f) => f.endsWith(".entered")) : [])
				writeFileSync(join(signals, held.replace(/\.entered$/, ".release")), "");
			await until(() => !Bun.spawnSync(["ps", "-eo", "args="]).stdout.toString().includes(signals), 5000, "the held commands to finish");
			for (const fake of fakeServers) fake.kill();
			rmSync(root, { recursive: true, force: true });
		},
	};
}

/**
 * A harness on the scenario's PATH: `command` execs it, so a pane's pid is the harness itself, named as on PATH. Starting
 * a session from the user's login shell, it signals login-shell. While start.hold exists, it signals start.entered and
 * waits for start.release first, then keeps what was typed at it meanwhile as start.input. swb's own probes of it, its
 * version, model list, and app-server, do none of this.
 */
export function harnessBin(bin: string, name: string, command: string): void {
	const hold = [
		'signals="$HOME/e2e-signals"',
		'case "$1" in --version|--list-models|-p|app-server) ;; *)',
		'	[ -n "$SWB_E2E_LOGIN_SHELL" ] && date +%s > "$signals/login-shell"',
		'	if [ -e "$signals/start.hold" ]; then',
		'		date +%s > "$signals/start.entered"',
		'		until [ -e "$signals/start.release" ]; do sleep 0.05; done',
		// read gives up on the time limit with what arrived by then, and fails, so the write doesn't wait on its success.
		'		IFS= read -r -s -t 0.3 -n 64 typed; printf %s "$typed" > "$signals/start.input"',
		"	fi ;;",
		"esac",
	];
	writeFileSync(join(bin, name), `#!/bin/bash\n${hold.join("\n")}\n${command}\n`);
	chmodSync(join(bin, name), 0o755);
}

/** The id of the session `swb launch` printed, from its link. */
export function launchedId(out: string): string {
	return sessionId((JSON.parse(out) as { output: { link: string } }).output.link);
}

export function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

export async function until<T>(
	probe: () => T | undefined | false | Promise<T | undefined | false>,
	timeoutMs: number,
	what: string,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let interval = 20;
	for (;;) {
		const value = await probe();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
		await Bun.sleep(Math.min(interval, Math.max(0, deadline - Date.now())));
		interval = Math.min(interval * 2, 200);
	}
}

export function release(s: Scenario, name: string): void {
	mkdirSync(join(s.home, "e2e-signals"), { recursive: true });
	writeFileSync(join(s.home, "e2e-signals", `${name}.release`), "");
}

export function git(s: Scenario, cwd: string, ...args: string[]): string {
	return run(["git", "-c", "user.name=e2e", "-c", "user.email=e2e@example.com", ...args], s.env, cwd);
}

/** A git repository at dir with one empty commit on main. */
export function gitRepo(s: Scenario, dir: string): string {
	mkdirSync(dir, { recursive: true });
	git(s, dir, "init", "-q", "-b", "main");
	git(s, dir, "commit", "-q", "--allow-empty", "-m", "init");
	return dir;
}

/** A worktree of main on a new branch, beside it by default. */
export function gitWorktree(s: Scenario, main: string, branch: string, path = `${main}-${branch}`): string {
	git(s, main, "worktree", "add", "-q", "-b", branch, path);
	return path;
}

/** Switches a Codex feature on in the scenario's config.toml, beside the ones every scenario switches off. */
export function codexFeature(s: Scenario, name: string): void {
	const path = join(s.home, ".codex/config.toml");
	writeFileSync(path, readFileSync(path, "utf8").replace("\n[features]\n", `\n[features]\n${name} = true\n`));
}

/** The harness a scenario starts sessions on unless it names its harnesses, as the Deck labels it. */
export const AGENT = "codex";

export const budgets = { ready: 30_000, settle: 10_000, deckReady: 5_000 };

/**
 * The port a fake bound, which it prints once listening. It binds port 0 itself: a port probed free here and passed
 * in could be taken by another scenario's fake before this one listened.
 */
function boundPort(fake: Bun.Subprocess, out: string): number {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const printed = existsSync(out) ? readFileSync(out, "utf8") : "";
		if (printed.endsWith("\n")) {
			const port = Number(printed.trim());
			if (!Number.isInteger(port) || port <= 0) throw new Error(`fake model server printed invalid port: ${JSON.stringify(printed)}`);
			return port;
		}
		if (fake.exitCode !== null) throw new Error(`fake model server exited ${fake.exitCode} before listening`);
		if (Date.now() > deadline) throw new Error("fake model server didn't listen within 10 s");
		Bun.sleepSync(10);
	}
}

/**
 * The fake model servers that script Claude Code and Codex, each logging every request it answers. Their env reaches
 * every pane through the sessions server.
 */
function startFakes(root: string, home: string, harnesses: ("claude" | "codex")[], env: Record<string, string>): Bun.Subprocess[] {
	const signals = join(home, "e2e-signals");
	mkdirSync(signals, { recursive: true });
	return harnesses.map((harness) => {
		const out = join(root, `${harness}-fake.port`);
		const fake = Bun.spawn([tools.bun, join(repo, `test/e2e/fakes/${harness === "claude" ? "anthropic" : "openai"}.ts`)], {
			env: { ...process.env, FAKE_LOG: join(root, `${harness}-requests.jsonl`), FAKE_SIGNALS: signals },
			stdout: Bun.file(out),
			stderr: "inherit",
		});
		const port = boundPort(fake, out);
		if (harness === "claude") {
			env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`;
			env.ANTHROPIC_API_KEY = CLAUDE_KEY;
			env.DISABLE_AUTOUPDATER = "1";
			// Offline: no plugin marketplace download, telemetry, or GrowthBook feature-flag fetch; tests run against
			// Claude Code's built-in defaults so live flag flips cannot change results.
			env.CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL = "1";
			env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
			// Auto mode's built-in classifier, which the fake answers, rather than depending on feature flags.
			env.CLAUDE_CODE_AUTO_MODE_SERVER = "0";
			// No suggested next prompt after every turn: one more request, and one more render, that no test reads.
			env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION = "false";
			mkdirSync(join(home, ".claude"), { recursive: true });
			writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ permissions: { allow: ["Bash"], defaultMode: "default" } }));
		} else {
			env.FAKE_OPENAI_KEY = "fake";
			mkdirSync(join(home, ".codex"), { recursive: true });
			writeFileSync(
				join(home, ".codex/config.toml"),
				[
					'model = "gpt-5.5"',
					'model_provider = "fake"',
					'approval_policy = "never"',
					// The scenario types into the TUI faster than a person: as a paste burst, Codex would hold the Enter.
					"disable_paste_burst = true",
					'sandbox_mode = "danger-full-access"',
					"",
					"[model_providers.fake]",
					'name = "fake"',
					`base_url = "http://127.0.0.1:${port}/v1"`,
					'wire_api = "responses"',
					'env_key = "FAKE_OPENAI_KEY"',
					"requires_openai_auth = false",
					"",
					// Without these, every new TUI stops on a model announcement first.
					"[notice.model_migrations]",
					'"gpt-5.5" = "gpt-6-sol"',
					"",
					"[tui.model_availability_nux]",
					'"gpt-6-sol" = 1',
					'"gpt-6.1-sol" = 1',
					'"gpt-6.2-sol" = 1',
					"",
					// Each start would otherwise clone OpenAI's plugin repository from GitHub and snapshot a login shell.
					"[features]",
					"plugins = false",
					"shell_snapshot = false",
					"",
				].join("\n"),
			);
		}
		return fake;
	});
}

/**
 * Fails when this machine's managed settings point a harness at a model of their own: they outrank every config a
 * scenario writes, so the harness would never reach its fake.
 */
function unmanaged(harness: "claude" | "codex"): void {
	const [path, overridden] =
		harness === "claude"
			? [
					process.platform === "darwin"
						? "/Library/Application Support/ClaudeCode/managed-settings.json"
						: "/etc/claude-code/managed-settings.json",
					(text: string) => (JSON.parse(text) as { env?: Record<string, string> }).env?.ANTHROPIC_BASE_URL !== undefined,
				]
			: [
					"/etc/codex/managed_config.toml",
					(text: string) => (Bun.TOML.parse(text) as { model_provider?: string }).model_provider !== undefined,
				];
	if (existsSync(path) && overridden(readFileSync(path, "utf8")))
		throw new Error(`${path} sends ${harness} to its own model provider, past any fake; run the e2e suite on a machine without it`);
}

const CLAUDE_KEY = "sk-ant-api03-e2e-fake-key-0000000000000000";

function trustHarnesses(home: string, harnesses: ("claude" | "codex")[], dir: string): void {
	if (harnesses.includes("claude")) {
		const path = join(home, ".claude.json");
		const config = existsSync(path)
			? (JSON.parse(readFileSync(path, "utf8")) as { projects: Record<string, unknown> })
			: {
					hasCompletedOnboarding: true,
					// With GrowthBook off, tengu_maple_pier falls back to true and pops up the auto-mode default nudge
					// after turn 1 because settings.json pins defaultMode: "default".
					hasSeenAutoDefaultNudge: true,
					theme: "dark",
					customApiKeyResponses: { approved: [CLAUDE_KEY.slice(-20)], rejected: [] },
					projects: {} as Record<string, unknown>,
				};
		config.projects[dir] = { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true };
		writeFileSync(path, JSON.stringify(config));
	}
	if (harnesses.includes("codex")) {
		const path = join(home, ".codex/config.toml");
		writeFileSync(path, `${readFileSync(path, "utf8")}\n[projects.${JSON.stringify(dir)}]\ntrust_level = "trusted"\n`);
	}
}
