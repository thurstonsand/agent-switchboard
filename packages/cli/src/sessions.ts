import { existsSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import {
	bootId,
	branch,
	type Db,
	dbPath,
	type Harness,
	linkedWorktree,
	operatorDir,
	type PendingMove,
	projectRoot,
	type ReloadMode,
	stateDir,
} from "@swb/shared";
import { isArchived, markArchived, recordTx, titleOf } from "@swb/shared/record";
import { OPEN, PENDING_SCHEDULE } from "@swb/shared/states";
import { now, since } from "@swb/shared/trace";
import { type Effort, loadConfig } from "./config.ts";
import { DECK, deckConf } from "./deck/conf.ts";
import { displayName, type RuntimeRow, runtimeLive, states } from "./derive.ts";
import { MCP_ENV, toolsQuery } from "./endpoint.ts";
import { SwbError } from "./errors.ts";
import { HARNESS } from "./harness/index.ts";
import { trustClaudeFolder } from "./lines.ts";
import { openStore, pendingMove, setPendingMove, setReload } from "./store.ts";
import {
	CLIENT_CWD,
	cleanEnv,
	hook,
	hostPane,
	killHome,
	killServer,
	listHosts,
	listPanes,
	listSessions,
	quote,
	SESSIONS,
	SWB,
	seedPalette,
	tmux,
	tmuxClient,
	tmuxTry,
} from "./tmux.ts";
import { archivedInCodex } from "./transcripts/codex.ts";
import { VERSION } from "./version.ts";
import { execWtSync, isWtInstalled, pathContains } from "./wt.ts";

/** The whole config of swb's server, the Deck's included: the user's tmux config never loads here. */
function serverConf(): string {
	return [
		"set -g default-terminal tmux-256color",
		"set -g default-shell /bin/sh",
		"set -as terminal-features ',*:RGB:hyperlinks:extkeys:sync'",
		"set -s extended-keys always",
		"set -s extended-keys-format csi-u",
		"set -s escape-time 0",
		"set -s focus-events on",
		// Its default, external, drops a pane's OSC 52.
		"set -s set-clipboard on",
		"set -s exit-empty off",
		"set -g mouse on",
		"set -g mode-keys vi",
		"set -g history-limit 50000",
		"set -g prefix2 None",
		// -q: once emptied, the table no longer exists, and a re-source would fail on it.
		"unbind -aq -T prefix",
		"set -g remain-on-exit off",
		"set -g destroy-unattached off",
		"set -g exit-unattached off",
		"set -g detach-on-destroy on",
		"set -g status off",
		"set -g pane-border-status off",
		// tmux 3.8 restyled popups and copy mode in its own theme colours, whatever the terminal's: help a dark grey
		// box, copy mode's highlights fixed X11 colours. These are 3.7's, which take the terminal's palette.
		"set -g popup-style default",
		"set -g mode-style noattr,bg=yellow,fg=black",
		"set -g copy-mode-match-style bg=cyan,fg=black",
		"set -g copy-mode-current-match-style bg=magenta,fg=black",
		"set -g copy-mode-mark-style bg=red,fg=black",
		...deckConf(),
		hook("session-closed", "gc"),
	].join("\n");
}

function confVersion(conf: string): string {
	return Bun.hash(conf).toString(16);
}

/** Whether release a is newer than b. A server from before swb stamped its version has none, which is oldest. */
export function newer(a: string, b: string): boolean {
	const parse = (v: string) => (/^(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number) ?? [-1, -1, -1]) as number[];
	const [x, y] = [parse(a), parse(b)];
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] as number) > (y[i] as number);
	return false;
}

/**
 * Brings a server in line with this swb. A newer swb's server is left alone, so an old Deck can't drag it back;
 * the old Deck says so instead. An older one is restarted when `upgrade` finds it safe, and reloaded in place
 * otherwise; the same version with a changed config just reloads. Two swbs upgrading at once serialize on the
 * db's write lock, so the second finds the first's fresh server instead of killing it.
 */
export function ensureServer(server: string, conf: string, start: (confPath: string) => void, upgrade: () => boolean): void {
	const version = confVersion(conf);
	if (current(server, version)) return;
	const db = openStore();
	try {
		db.tx(() => {
			if (current(server, version)) return;
			const dir = join(stateDir(), "tmux");
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const path = join(dir, `${server}.conf`);
			writeFileSync(path, `${conf}\nset -g @swb_conf_version ${version}\nset -g @swb_version ${VERSION}\n`);
			const up = tmuxTry(server, "show", "-gqv", "@swb_version");
			if (up.ok && newer(VERSION, up.out) && upgrade()) killServer(server);
			else if (up.ok) {
				tmux(server, "source-file", path);
				return;
			}
			try {
				start(path);
			} catch (error) {
				// An swb from before this lock started the server between the check and the start.
				if (!tmuxTry(server, "show", "-gqv", "@swb_conf_version").ok) throw error;
				tmux(server, "source-file", path);
			}
		});
	} finally {
		db.close();
	}
}

/** Up, and either on this config or owned by a newer swb. A server shutting down can answer one read and not the next. */
function current(server: string, version: string): boolean {
	const conf = tmuxTry(server, "show", "-gqv", "@swb_conf_version");
	const running = tmuxTry(server, "show", "-gqv", "@swb_version");
	if (!conf.ok || !running.ok) return false;
	return newer(running.out, VERSION) || (running.out === VERSION && conf.out === version);
}

/** An upgrade ends every idle session, so the next wake runs the new swb. Their shutdown writes the db, so this runs outside its lock. */
function stopIdleAgents(): void {
	const hosts = new Set(listHosts().map(([host]) => host as string));
	const db = openStore();
	let idle: RuntimeRow[];
	try {
		idle = db.all("SELECT r.* FROM runtimes r JOIN sessions s USING (session_id) WHERE s.phase = 'idle'") as RuntimeRow[];
	} finally {
		db.close();
	}
	stopAgents(idle.filter((runtime) => runtimeLive(runtime, bootId(), hosts)));
}

/**
 * Closing a pane hangs the agent up on a dead terminal, and it exits before its shutdown hooks run; SIGTERM lets the
 * recorder save the draft and clear its runtime. One that ignores it has its pane closed after STOP_GRACE_MS.
 */
export function stopAgents(stopping: RuntimeRow[]): void {
	const deadline = Date.now() + STOP_GRACE_MS;
	for (const runtime of stopping) term(runtime, deadline);
	const hosts = stopping.map((runtime) => runtime.tmux_session);
	while (stillRunning(hosts).length > 0 && Date.now() < deadline) Bun.sleepSync(20);
	for (const host of hosts) killHome(host);
}

/** Claude Code's own shutdown failsafe fires at 5 s at the earliest, so this leaves its shutdown room to finish. */
const STOP_GRACE_MS = 10_000;

/**
 * SIGTERMs a harness, and marks its pane with when its stopper closes it, so every swb, whichever stops it,
 * reads it as gone already and starts its session again only once it is. False when it was gone before the signal.
 */
function term(runtime: RuntimeRow, deadline: number): boolean {
	try {
		process.kill(runtime.pid, "SIGTERM");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		throw error;
	}
	const pane = hostPane(runtime.tmux_session);
	if (pane) tmuxTry(SESSIONS, "set", "-p", "-t", pane, "@swb_stopping", String(deadline));
	return true;
}

/**
 * The hosts whose harness still runs. A pane that remain-on-exit keeps, as it does until the clock sees its harness
 * register, outlives the harness, and its dead pane counts as quit.
 */
export function stillRunning(hosts: string[]): string[] {
	const running = new Set(
		listHosts("#{pane_dead}")
			.filter(([, dead]) => dead !== "1")
			.map(([host]) => host as string),
	);
	return hosts.filter((host) => running.has(host));
}

/**
 * stopAgents for one harness, for a caller that has already moved on. It resolves once the harness is gone, true when it
 * outlived its grace and swb closed its pane, which cut the rest of its shutdown short.
 */
async function stopInBackground(runtime: RuntimeRow): Promise<boolean> {
	const deadline = Date.now() + STOP_GRACE_MS;
	const host = runtime.tmux_session;
	if (!term(runtime, deadline)) return false;
	while (stillRunning([host]).length > 0 && Date.now() < deadline) await Bun.sleep(20);
	const late = stillRunning([host]).length > 0;
	killHome(host);
	return late;
}

/** The harness hosting a session that some swb is stopping, and when its stopper closes it, if one is. */
export function beingStopped(db: Db, id: string): { host: string; deadline: number } | null {
	const host = db.get("SELECT tmux_session FROM runtimes WHERE session_id = ?", id)?.tmux_session as string | undefined;
	if (!host) return null;
	const marked = listHosts("#{@swb_stopping}").find(([name]) => name === host)?.[1];
	return marked ? { host, deadline: Number(marked) } : null;
}

/** Waits out a harness some swb is stopping, closing it at its stopper's deadline, as the stopper would. */
function awaitStop(db: Db, id: string): void {
	const stop = beingStopped(db, id);
	if (!stop) return;
	while (stillRunning([stop.host]).length > 0 && Date.now() < stop.deadline) Bun.sleepSync(20);
	killHome(stop.host);
}

/**
 * Hosts nothing a restart would lose: swb's clock, and the Deck with its placeholder, which come back with it, while no
 * terminal shows the Deck.
 */
function onlySwb(): boolean {
	const swb = new Set(["control", "deck", "placeholder"]);
	return (
		listSessions(SESSIONS, "#{@swb_kind}").every(([, kind]) => swb.has(kind as string)) &&
		tmuxTry(SESSIONS, "list-clients", "-t", `=${DECK}`).out === ""
	);
}

/** Starts the server from a scrubbed environment, so project credentials from mise or direnv stay out of it. */
export function startScrubbed(server: string, args: string[]): void {
	const script = [
		'if command -v mise >/dev/null 2>&1; then eval "$(mise -C / hook-env -s bash 2>/dev/null)"; fi',
		'if command -v direnv >/dev/null 2>&1; then exec direnv exec / "$@"; fi',
		'exec "$@"',
	].join("\n");
	const result = Bun.spawnSync(["/bin/sh", "-c", script, "sh", ...tmuxClient(server), ...args], {
		cwd: CLIENT_CWD,
		env: cleanEnv(),
		stdout: "pipe",
		stderr: "pipe",
	});
	if (result.exitCode !== 0) throw new SwbError(`starting tmux -L ${server}: ${result.stderr.toString().trim()}`);
}

export function ensureSessionsServer(): void {
	const running = tmuxTry(SESSIONS, "show", "-gqv", "@swb_version");
	if (running.ok && newer(VERSION, running.out)) stopIdleAgents();
	ensureServer(
		SESSIONS,
		serverConf(),
		(path) => startScrubbed(SESSIONS, ["-f", path, "new-session", "-d", "-s", CONTROL, ...clockArgs()]),
		onlySwb,
	);
	ensureClock();
}

/** The sessions server's own session, whose pane runs the clock that fires schedules. */
const CONTROL = "swb-ctl";

/**
 * Which swb a long-lived process runs, as the clock and the Deck's roster record it: its release, and this binary's
 * mtime, which a reinstall of the same release still moves.
 */
export function buildStamp(): string {
	return `${VERSION}:${statSync(SWB).mtimeMs}`;
}

/** The clock command, then its session's options: a clock that exits leaves its pane, for the next swb to respawn. */
function clockArgs(): string[] {
	const target = `=${CONTROL}:`;
	return [
		`exec ${quote(SWB)} __clock`,
		";",
		"set",
		"-t",
		CONTROL,
		"@swb_kind",
		"control",
		";",
		"set",
		"-t",
		CONTROL,
		"@swb_clock",
		buildStamp(),
		";",
		"set",
		"-p",
		"-t",
		target,
		"remain-on-exit",
		"on",
	];
}

/**
 * Starts the clock if it's gone, or restarts it on this swb if it runs another; a newer swb's is left alone. Two swbs
 * at once serialize on the db's write lock, so the second finds the first's clock instead of replacing it.
 */
function ensureClock(): void {
	if (clockCurrent()) return;
	const db = openStore();
	try {
		db.tx(() => {
			const current = clockCurrent();
			if (current) return;
			if (current === null) tmux(SESSIONS, "new-session", "-d", "-s", CONTROL, ...clockArgs());
			else
				tmux(
					SESSIONS,
					"respawn-pane",
					"-k",
					"-t",
					`=${CONTROL}:`,
					`exec ${quote(SWB)} __clock`,
					";",
					"set",
					"-t",
					CONTROL,
					"@swb_clock",
					buildStamp(),
				);
		});
	} finally {
		db.close();
	}
}

/** Whether the clock runs this swb or a newer one; null when its session is gone. */
function clockCurrent(): boolean | null {
	const info = tmuxTry(SESSIONS, "display", "-p", "-t", `=${CONTROL}:`, "#{pane_dead}\t#{@swb_clock}");
	if (!info.ok) return null;
	const [dead, stamp = ""] = info.out.split("\t");
	return dead !== "1" && (stamp === buildStamp() || newer(stamp.split(":")[0] ?? "", VERSION));
}

/**
 * From the passwd entry: inside swb's tmux servers $SHELL is always their default-shell, /bin/sh,
 * and Bun's os.userInfo() reads $SHELL instead of the passwd entry.
 */
export function loginShell(): string {
	const query = process.platform === "darwin" ? ["/usr/bin/id", "-P"] : ["getent", "passwd", String(process.getuid?.())];
	const result = Bun.spawnSync(query, { stdout: "pipe", stderr: "pipe" });
	const shell = result.stdout.toString().trim().split(":").at(-1);
	if (result.exitCode !== 0 || !shell) throw new SwbError(`no login shell from ${query.join(" ")}: ${result.stderr.toString().trim()}`);
	return shell;
}

export function randomHex(bytes: number): string {
	return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A tmux session name under `prefix` that no session has. Its caller holds the db's write lock, as every swb that names one does. */
function unusedName(prefix: string): string {
	const base = prefix.replaceAll(/[.:]/g, "_");
	let name = `${base}-${randomHex(2)}`;
	while (tmuxTry(SESSIONS, "has-session", "-t", `=${name}`).ok) name = `${base}-${randomHex(2)}`;
	return name;
}

export type LaunchSpec = {
	harness: Harness;
	cwd: string;
	/** The session to resume, when it has run before, its recorded transcript, and whether to continue a cut-off turn. */
	resume: { id: string; transcript: string; continueTurn: boolean; notice: string | null; moved?: boolean } | null;
	/** A new session's id, for the harnesses that take one up front: all but Codex. */
	sessionId?: string;
	/** The first turn's prompt. */
	prompt?: string;
	/** The name a launcher gave it, which Claude Code and Codex take at launch as the session's own. */
	title?: string;
	/** What runs it, beyond the harness's own defaults: a provider, a model, an effort, and a Claude Code agent. */
	provider?: string;
	model?: string;
	effort?: Effort;
	agent?: string;
	/** The session that launched this one. */
	parentId?: string;
	/**
	 * Its folder is trusted without asking, as an agent's launch needs: no one is at a trust prompt. pi and Codex take it
	 * as a flag. Claude Code has none, so launchSession writes it to Claude Code's config under the folder's Project root,
	 * which a wake that moves the session there finds trusted already.
	 */
	trust: boolean;
	/** The Group its first session starts in. */
	group?: string | null;
};

/** The harness's own command line for a launch, run by the user's login shell. */
function harnessCommand(spec: LaunchSpec, host: string): string[] {
	const harness = HARNESS[spec.harness];
	const first = spec.prompt ?? (spec.resume?.continueTurn ? CONTINUE : undefined);
	return harness.command(spec, {
		host,
		model: spec.model ? ["--model", spec.model] : [],
		effort: spec.effort ? [harness.effortFlag, spec.effort] : [],
		prompt: first ? [first] : [],
	});
}

/**
 * Starts a managed session in the background and returns its tmux session; the harness comes up on its own time. Its
 * launch row, which its line takes when it records the first session, is written in the caller's db.tx, so gc, which
 * prunes the rows of tmux sessions that are gone, can't land between the row and the session.
 */
export function launch(db: Db, spec: LaunchSpec): string {
	const at = now();
	const { cwd, resume } = spec;
	if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new SwbError(`no directory ${cwd}`);
	const name = unusedName(basename(projectRoot(cwd)));
	db.run(
		"INSERT OR REPLACE INTO launches (tmux_session, resume_id, parent_id, group_name, created_at) VALUES (?, ?, ?, ?, ?)",
		name,
		resume?.id ?? null,
		spec.parentId ?? null,
		spec.group ?? null,
		Date.now(),
	);
	const shell = loginShell();
	const command = `exec ${harnessCommand(spec, name).map(quote).join(" ")}`;
	const operator = spec.cwd === operatorDir();
	// Every line offers worktree tools only when wt is available, and swb_show_file only when the Editor can open a file.
	const wt = isWtInstalled(cwd);
	const showFile = nvimEditor(loadConfig().editor);
	tmux(
		SESSIONS,
		"new-session",
		"-d",
		"-s",
		name,
		"-c",
		cwd,
		"-e",
		"SWB_MANAGED=1",
		"-e",
		`SWB_DB=${dbPath()}`,
		"-e",
		`SWB_TMUX_SESSION=${name}`,
		"-e",
		`SWB_BIN=${SWB}`,
		...(spec.resume?.notice ? ["-e", `SWB_RECOVERY_NOTICE=${spec.resume.notice}`] : []),
		...HARNESS[spec.harness].env.flatMap((pair) => ["-e", pair]),
		...(operator ? ["-e", "SWB_OPERATOR=1"] : []),
		...(wt ? ["-e", "SWB_WT=1"] : []),
		...(showFile ? ["-e", "SWB_SHOW_FILE=1"] : []),
		// Claude Code's and Codex's swb tools come from the clock's server, which lists them as the query says.
		"-e",
		`${MCP_ENV.query}=${toolsQuery({ host: name, cwd, operator, wt, showFile })}`,
		`exec env -u TMUX -u TMUX_PANE SHELL=${shell} ${shell} -lic ${quote(command)}`,
		";",
		"set",
		"-p",
		"-t",
		`=${name}:`,
		"@swb_host",
		name,
		";",
		"set",
		"-p",
		"-t",
		`=${name}:`,
		"@swb_home",
		name,
		";",
		"set",
		"-t",
		name,
		"@swb_kind",
		"harness",
		// Until it registers, Esc on the Stage goes back to the roster rather than to a harness that would take it as typeahead,
		// and a new session's row names its harness from here.
		";",
		"set",
		"-p",
		"-t",
		`=${name}:`,
		"@swb_starting",
		spec.harness,
		// Kept until the agent registers, so one that dies on startup leaves its last words for the Deck to show.
		";",
		"set",
		"-p",
		"-t",
		`=${name}:`,
		"remain-on-exit",
		"on",
		";",
		"set",
		"-p",
		"-t",
		`=${name}:`,
		"remain-on-exit-format",
		"",
		...seedPalette(name),
	);
	since(`launch.${spec.harness}`, at);
	return name;
}

/** The Editor for a directory, started if missing. Two Decks asking at once serialize on the db's write lock. */
export function ensureEditor(db: Db, dir: string, editor: string): string {
	const nvim = nvimEditor(editor);
	const command = (name: string) => {
		if (!nvim) return editor;
		const socket = editorSocket(name);
		mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
		// Left by an Editor of the same name that died, it would keep this one from listening.
		rmSync(socket, { force: true });
		return `${editor} --listen ${quote(socket)} -c ${quote(`lua dofile(${JSON.stringify(nvimLua())})`)}`;
	};
	return ensureDirSession(db, "editor", dir, command, nvim);
}

/** Only nvim gets swb's ctrl-hjkl and swb_show_file; any other Editor keeps those keys to itself. */
export function nvimEditor(editor: string): boolean {
	return basename(editor.trim().split(/\s+/)[0] ?? "") === "nvim";
}

/** Hashed: a unix socket's path can't pass 104 bytes on macOS, and an Editor's name grows with its directory's. */
function editorSocket(name: string): string {
	return join(stateDir(), "editors", `${Bun.hash(name).toString(36)}.sock`);
}

/**
 * The socket of the directory's nvim Editor, started if missing, once it listens. An Editor already running keeps
 * running whatever `editor` says now, so one started as another program, or by an swb from before swb_show_file, has no
 * socket to name. Its pane may be on the Deck, so it's found by its home.
 */
export async function listeningEditor(db: Db, dir: string, editor: string): Promise<string> {
	if (!nvimEditor(editor)) throw new SwbError(`swb opens files only in nvim, and the Editor is ${editor}`);
	const name = ensureEditor(db, dir, editor);
	const socket = listPanes(SESSIONS, "#{@swb_home}", "#{@swb_socket}").find(([home]) => home === name)?.[1];
	if (!socket)
		throw new SwbError(
			`the Editor running for ${dir} isn't one swb can open files in; ask the user to quit it, so the next call starts a new one`,
		);
	// nvim listens before it reads any config, so only one that dies at once never does.
	while (!existsSync(socket)) {
		if (!tmuxTry(SESSIONS, "has-session", "-t", `=${name}`).ok) throw new SwbError(`${editor} exited as it started in ${dir}`);
		await Bun.sleep(20);
	}
	return socket;
}

const OPEN_TIMEOUT_MS = 60_000;

/** A file at a line in the Editor listening on `socket`, which `listeningEditor` gave. */
export async function openInEditor(socket: string, editor: string, file: string, line: number): Promise<void> {
	const bin = editor.trim().split(/\s+/)[0] as string;
	// nvim answers RPC before its config is done and swb's own script has run and, since 0.13, while "Press ENTER" is up.
	// Check for both in the same request that opens the file.
	const expr = `mode() ==# 'r' || luaeval('swb_show_file == nil') ? 'waiting' : v:lua.swb_show_file('${file.replaceAll("'", "''")}', ${line})`;
	const deadline = performance.now() + OPEN_TIMEOUT_MS;
	for (let remaining = OPEN_TIMEOUT_MS; remaining > 0; remaining = Math.ceil(deadline - performance.now())) {
		const run = Bun.spawn([bin, "--server", socket, "--remote-expr", expr], {
			stdout: "pipe",
			stderr: "pipe",
			timeout: remaining,
		});
		const [code, out, err] = await Promise.all([run.exited, new Response(run.stdout).text(), new Response(run.stderr).text()]);
		if (run.signalCode) break;
		if (code !== 0) throw new SwbError(`nvim couldn't open ${file}: ${(err || out).trim() || `exited ${code}`}`);
		if (out.trim() !== "waiting") return;
		await Bun.sleep(Math.min(100, Math.max(0, deadline - performance.now())));
	}
	throw new SwbError(`nvim didn't finish starting within ${OPEN_TIMEOUT_MS / 1000} s; it may be waiting on the user at a prompt`);
}

/** The directory's shell for the Stage; it ends with its shell, which hides it. */
export function ensureShell(db: Db, dir: string): string {
	return ensureDirSession(db, "shell", dir, null, false);
}

/**
 * command: the program, by the tmux session it gets; none runs a shell. nvim: the Deck's ctrl-hjkl reach it, which hands
 * moves off its own edge back through `swb __nav`, and it listens on the socket its pane names.
 */
function ensureDirSession(
	db: Db,
	kind: "editor" | "shell",
	dir: string,
	command: ((name: string) => string) | null,
	nvim: boolean,
): string {
	ensureSessionsServer();
	return db.tx(() => {
		const existing = listSessions(SESSIONS, "#{@swb_kind}", "#{@swb_dir}").find(([, k, d]) => k === kind && d === dir);
		if (existing) return existing[0] as string;
		const name = unusedName(`${basename(dir)}-${kind === "editor" ? "edit" : "sh"}`);
		const shell = loginShell();
		const run = command
			? `SWB_EDITOR=${quote(name)} SHELL=${shell} ${shell} -lic ${quote(`exec ${command(name)}`)}`
			: `SHELL=${shell} ${shell} -l`;
		// At the Stage's size, so moving onto it resizes nothing: nvim resized as it first draws keeps a scroll region
		// from the size it started at, and shifts what it draws below that region off the top for good.
		const stage = listPanes(SESSIONS, "#{session_name}", "#{@swb_slot}", "#{pane_width}", "#{pane_height}").find(
			([session, slot]) => session === DECK && slot === "main",
		);
		tmux(
			SESSIONS,
			"new-session",
			"-d",
			...(stage ? ["-x", stage[2] as string, "-y", stage[3] as string] : []),
			"-s",
			name,
			"-c",
			dir,
			`exec env -u TMUX -u TMUX_PANE ${run}`,
			";",
			"set",
			"-t",
			name,
			"@swb_kind",
			kind,
			";",
			"set",
			"-t",
			name,
			"@swb_dir",
			dir,
			";",
			"set",
			"-p",
			"-t",
			`=${name}:`,
			"@swb_home",
			name,
			";",
			"set",
			"-p",
			"-t",
			`=${name}:`,
			"@swb_role",
			kind,
			...(nvim
				? [";", "set", "-p", "-t", `=${name}:`, "@swb_editor", "1", ";", "set", "-p", "-t", `=${name}:`, "@swb_socket", editorSocket(name)]
				: []),
			...seedPalette(name),
		);
		return name;
	});
}

/**
 * What swb adds to an nvim Editor. ctrl-hjkl: between its own windows, and at an edge on into the Deck's panes, which
 * the Deck's bindings hand ctrl-hjkl to whenever the Editor has the keyboard. swb_show_file: a file at a line, in a
 * window already showing it or a new tab, so no layout of mine changes under me.
 */
function nvimLua(): string {
	const path = join(stateDir(), "nvim.lua");
	const lua = `-- Written by swb for its Editors.
local function maps(buffer)
  for _, k in ipairs({ "h", "j", "k", "l" }) do
    vim.keymap.set("n", "<C-" .. k .. ">", function()
      if vim.fn.winnr(k) ~= vim.fn.winnr() then
        vim.cmd("wincmd " .. k)
      else
        vim.fn.jobstart({ ${JSON.stringify(SWB)}, "__nav", k })
      end
    end, { buffer = buffer, desc = "swb: window or Deck pane " .. k })
  end
end
maps(false)
-- LazyVim maps its own window keys at lazy.nvim's VeryLazy, after -c ran this, so take them back once it has.
vim.api.nvim_create_autocmd("User", { pattern = "VeryLazy", once = true, callback = function() maps(false) end })
-- netrw maps <C-h> and <C-l> in its own buffers, over the global ones.
vim.api.nvim_create_autocmd("FileType", { pattern = "netrw", callback = function(ev) maps(ev.buf) end })
-- Out of focus, the Editor's line highlight goes with its cursor, and back in, each window gets back exactly its own.
vim.api.nvim_create_autocmd("FocusLost", { callback = function()
  for _, win in ipairs(vim.api.nvim_list_wins()) do
    if vim.wo[win].cursorline then
      vim.w[win].swb_cursorline = true
      vim.wo[win].cursorline = false
    end
  end
end })
vim.api.nvim_create_autocmd("FocusGained", { callback = function()
  for _, win in ipairs(vim.api.nvim_list_wins()) do
    if vim.w[win].swb_cursorline then
      vim.w[win].swb_cursorline = nil
      vim.wo[win].cursorline = true
    end
  end
end })
-- swb_show_file: a window showing the file, this tab's first, else a new tab, or the empty one nvim started on. A tab
-- with a diff in it, such as a Diffview's, is left as it is.
local function showing(tab, path)
  local found
  for _, win in ipairs(vim.api.nvim_tabpage_list_wins(tab)) do
    if vim.wo[win].diff then return nil end
    if not found and vim.api.nvim_buf_get_name(vim.api.nvim_win_get_buf(win)) == path then found = win end
  end
  return found
end
function _G.swb_show_file(path, line)
  vim.cmd("stopinsert")
  local here = vim.api.nvim_get_current_tabpage()
  local win = showing(here, path)
  for _, tab in ipairs(vim.api.nvim_list_tabpages()) do
    if win then break end
    if tab ~= here then win = showing(tab, path) end
  end
  if win then
    vim.api.nvim_set_current_win(win)
  else
    local blank = #vim.api.nvim_tabpage_list_wins(here) == 1 and vim.api.nvim_buf_get_name(0) == "" and vim.bo.buftype == ""
      and not vim.bo.modified and vim.api.nvim_buf_line_count(0) == 1 and vim.api.nvim_buf_get_lines(0, 0, 1, true)[1] == ""
    vim.cmd((blank and "edit " or "tabedit ") .. vim.fn.fnameescape(path))
    win = vim.api.nvim_get_current_win()
  end
  vim.api.nvim_win_set_cursor(win, { math.min(line, vim.api.nvim_buf_line_count(vim.api.nvim_win_get_buf(win))), 0 })
  vim.cmd("normal! zz")
  return ""
end
`;
	mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
	writeFileSync(path, lua);
	return path;
}

/**
 * The tmux session hosting a session, starting its agent on it if nothing does. Two Decks waking one session at once
 * serialize on the db's write lock, so only one agent ever starts: the second finds the first's live runtime, or its
 * launch still in flight (tagged with the id, no runtime row yet). Unlike a tmux wait-for lock, the kernel releases
 * it when a waker dies mid-launch.
 */
/**
 * What waking a cut-off session tells pi and Claude Code, which pick a turn back up only from a prompt; T3 Code's
 * wording, which its adapters send the same way.
 */
const CONTINUE = "Continue where you left off.";

/** What a session reloaded to carry on is told when it wasn't cut off mid-turn, which CONTINUE picks back up instead. */
const RELOADED = "This session was restarted to reload its configuration; continue where you left off.";

/**
 * What a woken session does first. `idle`, a wake to deliver a message, does nothing, since the message is its next
 * turn. `resume`, a person's wake, has an open session cut off mid-turn pick that turn back up. `continue`, a reload's,
 * does that too, and has one that wasn't carry on anyway.
 */
export type Wake = "idle" | "resume" | "continue";

/** The last lines a harness left in its pane, kept by remain-on-exit when it dies before it registers. */
export function lastWords(host: string): string[] {
	const pane = hostPane(host);
	const tail = pane ? tmuxTry(SESSIONS, "capture-pane", "-p", "-t", pane) : null;
	return tail?.ok
		? tail.out
				.split("\n")
				.filter((line) => line.trim() !== "")
				.slice(-5)
		: [];
}

/** The tmux sessions among `hosts` of harnesses started on a session that haven't registered yet. */
function startingHosts(db: Db, id: string, hosts: Set<string>): string[] {
	return db
		.all("SELECT tmux_session FROM launches WHERE resume_id = ? AND tmux_session NOT IN (SELECT tmux_session FROM runtimes)", id)
		.map((row) => row.tmux_session as string)
		.filter((host) => hosts.has(host));
}

/** A harness started on a session that is still up and hasn't registered yet, which may be waiting on the user. */
export function startingHost(db: Db, id: string): string | null {
	const up = listHosts("#{pane_dead}").filter(([, dead]) => dead !== "1");
	return startingHosts(db, id, new Set(up.map(([host]) => host as string)))[0] ?? null;
}

/** Starts a dormant session, unless something already hosts it, and returns its tmux session. */
export function wake(db: Db, id: string, then: Wake): string {
	ensureSessionsServer();
	// Outside the tx: the harness's shutdown writes the db.
	awaitStop(db, id);
	// Run any deferred post-quit wt cleanup (merge --defer-removal / rm --validate-only) once the old harness is gone.
	const initialHosts = new Set(
		listHosts("#{pane_dead}")
			.filter(([, dead]) => dead !== "1")
			.map(([name]) => name as string),
	);
	if (!liveHost(db, id, initialHosts)) {
		const pending = pendingMove(db, id);
		if (pending?.postOp) {
			if (existsSync(pending.postOp.cwd)) {
				if (pathContains(pending.postOp.cwd, process.cwd())) process.chdir(pending.cwd);
				const res = execWtSync(pending.postOp.args, pending.postOp.cwd);
				if (res.code !== 0) throw new SwbError(res.stderr.trim() || `wt ${pending.postOp.args[0] ?? ""} exited ${res.code}`);
			}
			// Clear postOp once applied so a retry never re-runs it.
			const remaining: PendingMove = {
				cwd: pending.cwd,
				...(pending.prompt ? { prompt: pending.prompt } : {}),
				...(pending.notice ? { notice: pending.notice } : {}),
			};
			recordTx(db, () => setPendingMove(db, id, remaining));
		}
	}
	return db.tx(() => {
		const listed = listHosts("#{pane_dead}");
		const resuming = new Set(db.all("SELECT tmux_session FROM launches WHERE resume_id = ?", id).map((row) => row.tmux_session as string));
		// An agent that died before it registered leaves a dead pane behind its launch.
		for (const [name, dead] of listed) {
			if (resuming.has(name as string) && dead === "1") killHome(name as string);
		}
		const hosts = listed.filter(([, dead]) => dead !== "1");
		const host = liveHost(db, id, new Set(hosts.map(([name]) => name as string)));
		if (host) return host;
		const inFlight = startingHosts(db, id, new Set(hosts.map(([name]) => name as string)))[0];
		if (inFlight) return inFlight;
		const session = db.get(
			"SELECT cwd, project_root, harness, transcript, phase, effort, parent_id FROM sessions WHERE session_id = ?",
			id,
		);
		if (!session) throw new SwbError(`no session ${id}`);
		const pending = pendingMove(db, id);
		let sessionCwd = session.cwd as string;
		let transcript = session.transcript as string;
		let moved = false;
		if (pending) {
			if (!statSync(pending.cwd, { throwIfNoEntry: false })?.isDirectory())
				throw new SwbError(`target directory ${pending.cwd} is no longer available`);
			const targetCwd = realpathSync(pending.cwd);
			if (sessionCwd !== targetCwd) {
				transcript = HARNESS[session.harness as Harness].move(transcript, targetCwd);
				const newProject = projectRoot(targetCwd);
				const newBranch = branch(targetCwd);
				db.run(
					"UPDATE sessions SET cwd = ?, project_root = ?, branch = ?, transcript = ? WHERE session_id = ?",
					targetCwd,
					newProject,
					newBranch,
					transcript,
					id,
				);
				if (newProject !== (session.project_root as string)) {
					db.run("UPDATE marks SET group_name = NULL WHERE session_id = ?", id);
				}
				sessionCwd = targetCwd;
			}
			moved = true;
		}
		// tmux starts a missing directory in $HOME, away from the session's Project.
		const cwd = statSync(sessionCwd, { throwIfNoEntry: false })?.isDirectory() ? sessionCwd : (session.project_root as string);
		if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
			throw new SwbError(
				`session directory ${sessionCwd} and Project root ${session.project_root} are unavailable; restore a directory before waking this conversation`,
			);
		const notice =
			pending?.notice ??
			(cwd === sessionCwd
				? null
				: `swb: This conversation moved from ${sessionCwd} to ${cwd} because its directory no longer exists. The files and branch here may differ; check them before continuing.`);
		const harness = session.harness as Harness;
		HARNESS[harness].beforeResume(transcript, cwd);
		// Not live, so a phase other than idle means its process died mid-turn.
		const cutOff = session.phase !== "idle" && !isArchived(db, id);
		// Claude Code resumes on its last model but its own default effort, so the effort its line last saw goes back in.
		const effort = harness === "claude" ? (session.effort as Effort | null) : null;
		// Any start reads its configuration afresh, so it starts a reload waiting for one, which its harness completes
		// by registering.
		db.run("UPDATE marks SET reload_started_at = ? WHERE session_id = ? AND reload IS NOT NULL", Date.now(), id);
		const prompt = pending?.prompt ?? (then === "continue" && !cutOff ? RELOADED : undefined);
		return launch(db, {
			harness,
			cwd,
			resume: { id, transcript, continueTurn: then !== "idle" && cutOff, notice, ...(moved ? { moved: true } : {}) },
			// No one may be at a trust prompt: an agent started it, it moved to its Project root, or it was explicitly moved.
			trust: session.parent_id !== null || notice !== null || moved,
			...(prompt ? { prompt } : {}),
			...(effort && HARNESS.claude.efforts.includes(effort) ? { effort } : {}),
		});
	});
}

/**
 * Checks whether a worktree can be safely removed or renamed without disturbing any other session, starting launch,
 * scheduled launch, or stored transcript. `selfId` (if given) is allowed to be inside `targetPath` because it will move out.
 */
export function assertWorktreeSafeToModify(db: Db, targetPath: string, selfId: string | null): void {
	const root = existsSync(targetPath) ? realpathSync(targetPath) : targetPath;
	const inside = (path: string) => {
		const canonical = existsSync(path) ? realpathSync(path) : path;
		return canonical === root || canonical.startsWith(root + sep);
	};
	for (const s of states(db)) {
		if (s.id !== selfId && (s.open || s.live) && inside(s.cwd))
			throw new SwbError(`worktree is still used by "${displayName(s)}"; move or archive that session first`);
	}
	const listedHosts = listHosts("#{pane_start_path}", "#{pane_dead}");
	const hosts = new Set(listedHosts.map(([name]) => name as string));
	const starting = new Set(
		db
			.all("SELECT tmux_session FROM launches WHERE tmux_session NOT IN (SELECT tmux_session FROM runtimes)")
			.map((row) => row.tmux_session as string),
	);
	for (const [host, cwd, dead] of listedHosts) {
		if (starting.has(host as string) && dead !== "1" && inside(cwd as string))
			throw new SwbError(`worktree has a session starting (${host}); wait for it to register first`);
	}
	for (const r of db.all("SELECT session_id, cwd FROM runtimes")) {
		if (r.session_id !== selfId && inside(r.cwd as string) && liveRuntime(db, r.session_id as string, hosts))
			throw new SwbError(`worktree is still used by session ${r.session_id}; stop it first`);
	}
	for (const schedule of db.all(
		`SELECT id, source_id, schedule_label, launch FROM schedules WHERE ${PENDING_SCHEDULE} AND launch IS NOT NULL`,
	)) {
		const launch = JSON.parse(schedule.launch as string) as { cwd: string };
		if (inside(launch.cwd))
			throw new SwbError(`worktree is used by schedule "${schedule.schedule_label}" (${schedule.id}); unschedule it first`);
	}
	for (const s of db.all("SELECT transcript FROM sessions WHERE transcript IS NOT NULL")) {
		if (inside(s.transcript as string)) throw new SwbError("worktree contains a session transcript; move it before modifying the worktree");
	}
}

/**
 * Moves a session immediately for a human action (Deck or CLI). Live idle sessions restart in `targetCwd`; dormant
 * sessions update in place without waking, holding `notice` for their next wake.
 */
export async function applyMoveNow(
	db: Db,
	id: string,
	targetCwd: string,
	options: { notice?: string; postOp?: { args: string[]; cwd: string } } = {},
): Promise<{ live: boolean; cwd: string }> {
	const target = states(db).find((s) => s.id === id);
	if (!target) throw new SwbError(`no session ${id}`);
	if (target.operator) throw new SwbError("Operator sessions cannot be moved.");
	if (target.live && target.activity !== "idle") throw new SwbError("turn running: wait for it to complete");
	const dir = realpathSync(targetCwd);
	if (target.harness === "claude") await trustClaudeFolder(dir);
	const move: PendingMove = {
		cwd: dir,
		...(options.notice ? { notice: options.notice } : {}),
		...(options.postOp ? { postOp: options.postOp } : {}),
	};
	if (target.live) {
		recordTx(db, () => setPendingMove(db, id, move, "idle"));
		const runtime = liveRuntime(db, id, new Set(listHosts().map(([host]) => host as string)));
		if (runtime) stopAgents([runtime]);
		wake(db, id, "idle");
		gc(db);
		return { live: true, cwd: dir };
	}
	// Dormant session: run any deferred wt cleanup right away, relocate transcript + DB in place, and keep notice for next wake.
	if (options.postOp && existsSync(options.postOp.cwd)) {
		if (pathContains(options.postOp.cwd, process.cwd())) process.chdir(dir);
		const res = execWtSync(options.postOp.args, options.postOp.cwd);
		if (res.code !== 0) throw new SwbError(res.stderr.trim() || `wt ${options.postOp.args[0] ?? ""} exited ${res.code}`);
	}
	const row = db.get("SELECT harness, project_root, transcript FROM sessions WHERE session_id = ?", id);
	if (!row) throw new SwbError(`no session ${id}`);
	const transcript = HARNESS[row.harness as Harness].move(row.transcript as string, dir);
	const newProject = projectRoot(dir);
	const newBranch = branch(dir);
	recordTx(db, () => {
		db.run(
			"UPDATE sessions SET cwd = ?, project_root = ?, branch = ?, transcript = ? WHERE session_id = ?",
			dir,
			newProject,
			newBranch,
			transcript,
			id,
		);
		if (newProject !== (row.project_root as string)) {
			db.run("UPDATE marks SET group_name = NULL WHERE session_id = ?", id);
		}
		setPendingMove(db, id, { cwd: dir, ...(options.notice ? { notice: options.notice } : {}) });
	});
	gc(db);
	return { live: false, cwd: dir };
}

/** The live runtime hosting a session, if any. */
export function liveRuntimeOf(db: Db, id: string): RuntimeRow | null {
	return liveRuntime(db, id, new Set(listHosts().map(([host]) => host as string)));
}

/**
 * Restarts a session's harness on its conversation now, stopping it first if it runs, mid-turn or not, and returns its
 * new tmux session. A reload waiting for its turn to end is taken over by this one.
 */
export function restart(db: Db, id: string, then: ReloadMode): string {
	if (isArchived(db, id)) throw new SwbError("archived: unarchive it first");
	// Taken over now, so the clock doesn't start it on the old reload's terms once it stops, and every Deck sees it
	// coming back rather than quitting. The clock may start it first; the wake below then finds that start, and
	// whichever start comes up completes the reload.
	recordTx(db, () => setReload(db, id, then));
	const runtime = liveRuntime(db, id, new Set(listHosts().map(([host]) => host as string)));
	if (runtime) stopAgents([runtime]);
	return wake(db, id, then);
}

/** The tmux session a live agent hosts this session in, if any. */
function liveHost(db: Db, id: string, hosts: Set<string>): string | null {
	return liveRuntime(db, id, hosts)?.tmux_session ?? null;
}

function liveRuntime(db: Db, id: string, hosts: Set<string>): RuntimeRow | null {
	const runtime = db.get("SELECT tmux_session, boot_id, pid FROM runtimes WHERE session_id = ?", id) as RuntimeRow | null;
	return runtime && runtimeLive(runtime, bootId(), hosts) ? runtime : null;
}

/** Stop the selected family before removing its checkout; recheck under the lifecycle lock before committing the archive. */
export async function archiveWorktree(
	db: Db,
	id: string,
	ids: string[],
	from: string | null,
	cancel: ((ids: string[]) => Promise<void>) | null = null,
): Promise<string> {
	const selected = new Set([id, ...ids]);
	const check = (allowWorking: boolean) => {
		const all = states(db);
		const target = all.find((s) => s.id === id);
		if (!target) throw new SwbError(`no session ${id}`);
		const tree = linkedWorktree(target.cwd);
		if (!tree) throw new SwbError("not a linked worktree; the main checkout cannot be deleted");
		const root = realpathSync(tree.path);
		const inside = (path: string) => {
			const canonical = existsSync(path) ? realpathSync(path) : path;
			return canonical === root || canonical.startsWith(root + sep);
		};
		for (const s of all) {
			if (!allowWorking && selected.has(s.id) && s.id !== from && s.live && s.activity !== "idle")
				throw new SwbError("turn running: wait for it to complete before deleting the worktree");
			if (!selected.has(s.id) && (s.open || s.live) && inside(s.cwd))
				throw new SwbError(`worktree is still used by "${displayName(s)}"; archive that session first`);
		}
		const listedHosts = listHosts("#{pane_start_path}", "#{pane_dead}");
		const hosts = new Set(listedHosts.map(([name]) => name as string));
		const starting = new Set(
			db
				.all("SELECT tmux_session FROM launches WHERE tmux_session NOT IN (SELECT tmux_session FROM runtimes)")
				.map((row) => row.tmux_session as string),
		);
		for (const [host, cwd, dead] of listedHosts) {
			if (starting.has(host as string) && dead !== "1" && inside(cwd as string))
				throw new SwbError(`worktree has a session starting (${host}); wait for it to register before archiving`);
		}
		for (const r of db.all("SELECT session_id, cwd FROM runtimes")) {
			if (!selected.has(r.session_id as string) && inside(r.cwd as string) && liveRuntime(db, r.session_id as string, hosts))
				throw new SwbError(`worktree is still used by session ${r.session_id}; stop it first`);
		}
		for (const schedule of db.all(
			`SELECT id, source_id, schedule_label, launch FROM schedules WHERE ${PENDING_SCHEDULE} AND launch IS NOT NULL`,
		)) {
			// One a selected session set goes with its archive.
			if (selected.has(schedule.source_id as string)) continue;
			const launch = JSON.parse(schedule.launch as string) as { cwd: string };
			if (inside(launch.cwd))
				throw new SwbError(`worktree is used by schedule "${schedule.schedule_label}" (${schedule.id}); unschedule it first`);
		}
		for (const s of db.all("SELECT transcript FROM sessions WHERE transcript IS NOT NULL")) {
			if (inside(s.transcript as string))
				throw new SwbError("worktree contains a session transcript; move it before deleting the worktree");
		}
		const listed = Bun.spawnSync(["git", "--git-dir", tree.common, "worktree", "list", "--porcelain", "-z"], {
			stdout: "pipe",
			stderr: "pipe",
		});
		if (listed.exitCode !== 0) throw new SwbError(listed.stderr.toString().trim());
		const record = listed.stdout
			.toString()
			.split("\0\0")
			.find((row) => row.startsWith(`worktree ${tree.path}\0`));
		if (record?.split("\0").some((field) => field === "locked" || field.startsWith("locked ")))
			throw new SwbError("worktree is locked; unlock it first");
		const dirty = Bun.spawnSync(["git", "-C", tree.path, "status", "--porcelain", "--untracked-files=all"], {
			stdout: "pipe",
			stderr: "pipe",
		});
		if (dirty.exitCode !== 0) throw new SwbError(dirty.stderr.toString().trim());
		if (dirty.stdout.length > 0) throw new SwbError("worktree has modified or untracked files; save them before deleting it");
		return { tree, inside, all, hosts };
	};
	const initial = recordTx(db, () => check(cancel !== null));
	const working = initial.all.filter((s) => selected.has(s.id) && s.id !== from && s.live && s.activity !== "idle").map((s) => s.id);
	if (cancel && working.length > 0) {
		await cancel(working);
		const deadline = Date.now() + 15_000;
		while (states(db).some((s) => working.includes(s.id) && s.live && s.activity !== "idle")) {
			if (Date.now() >= deadline) throw new SwbError("cancelled turns have not stopped; the worktree was not deleted");
			await Bun.sleep(100);
		}
	}
	const stopping = recordTx(db, () => {
		const { hosts } = check(false);
		return [...selected].flatMap((id) => {
			const runtime = id === from ? null : liveRuntime(db, id, hosts);
			return runtime ? [runtime] : [];
		});
	});
	if (stopping.length > 0) stopAgents(stopping);
	const { path, self } = recordTx(db, () => {
		const { tree, inside, all, hosts } = check(false);
		if (all.some((s) => selected.has(s.id) && s.id !== from && s.live))
			throw new SwbError("a selected session restarted; retry archiving before deleting its worktree");
		// This swb command (or Deck worker) can itself have started inside the checkout it is removing.
		if (inside(process.cwd())) process.chdir(dirname(tree.common));
		const result = Bun.spawnSync(["git", "--git-dir", tree.common, "worktree", "remove", "--", tree.path], {
			cwd: dirname(tree.common),
			stdout: "pipe",
			stderr: "pipe",
		});
		if (result.exitCode !== 0) throw new SwbError(`worktree not deleted: ${result.stderr.toString().trim()}`);
		for (const id of selected) markArchived(db, id);
		// The caller's line quits as its turn ends, unless Esc ended it before this call did.
		const over = from !== null && selected.has(from) && db.get("SELECT phase FROM sessions WHERE session_id = ?", from)?.phase === "idle";
		return { path: tree.path, self: over ? liveRuntime(db, from, hosts) : null };
	});
	if (self) stopAgents([self]);
	gc(db);
	return path;
}

/**
 * Archives sessions, refusing any mid-turn, and returns without waiting for their idle live harnesses to quit, which can
 * take seconds; editors nobody needs any more go at once. Of several, the rest are archived and `refused` says why
 * the others weren't. `stopped` settles once the harnesses are gone, rejecting with any that had to be closed.
 */
export function archive(db: Db, ids: string[], from: string | null): { refused: SwbError | null; stopped: Promise<void> } {
	const hosts = new Set(listHosts().map(([host]) => host as string));
	const quitting: { runtime: RuntimeRow; name: string }[] = [];
	const refused: string[] = [];
	for (const id of ids) {
		try {
			const runtime = db.tx(() => {
				const session = db.get("SELECT phase FROM sessions WHERE session_id = ?", id);
				if (!session) throw new SwbError(`no session ${id}`);
				const runtime = liveRuntime(db, id, hosts);
				if (runtime && session.phase !== "idle") {
					if (id !== from) throw new SwbError("turn running: wait for it to complete");
					// The caller's line quits as this turn ends.
					markArchived(db, id);
					return null;
				}
				markArchived(db, id);
				return runtime;
			});
			if (runtime) quitting.push({ runtime, name: titleOf(db, id) ?? id });
		} catch (error) {
			if (!(error instanceof SwbError)) throw error;
			refused.push(error.message);
		}
	}
	gc(db);
	const stopped = Promise.all(quitting.map(({ runtime }) => stopInBackground(runtime))).then((closed) => {
		const late = quitting.filter((_, i) => closed[i]).map(({ name }) => `"${name}"`);
		// The roster's message line is narrow: what happened comes first, and the names are what get cut.
		if (late.length > 0) throw new SwbError(`didn't quit in ${STOP_GRACE_MS / 1000}s; swb closed it: ${late.join(", ")}`);
	});
	if (refused.length === 0) return { refused: null, stopped };
	const why =
		refused.length === 1 && ids.length === 1 ? (refused[0] as string) : `${refused.length} of ${ids.length} not archived: ${refused[0]}`;
	return { refused: new SwbError(why), stopped };
}

/**
 * Stops a live idle agent, keeping its session open to wake later; refuses mid-turn, as archive does. One before its
 * first prompt has no session to keep, and leaves the roster. A harness still starting on it is closed outright: it may
 * never register, and until it does it has recorded nothing to save.
 */
export function stop(db: Db, id: string): void {
	const hosts = new Set(listHosts().map(([host]) => host as string));
	const session = db.get("SELECT phase FROM sessions WHERE session_id = ?", id);
	const runtime = liveRuntime(db, id, hosts);
	if (runtime) {
		// No row yet means no prompt yet, so no turn to wait for.
		if (session && session.phase !== "idle") throw new SwbError("turn running: wait for it to complete");
		stopAgents([runtime]);
		return;
	}
	if (!session) throw new SwbError(`no session ${id}`);
	const starting = startingHosts(db, id, hosts);
	if (starting.length === 0) throw new SwbError("not running");
	for (const host of starting) killHome(host);
}

/**
 * Closes a new session's harness that hasn't registered yet; until it does, it has recorded nothing to lose. In one tx,
 * which its registering waits on, so it can't kill a harness that registered after the check.
 */
export function callOff(db: Db, host: string): void {
	db.tx(() => {
		const unregistered = db.get(
			"SELECT 1 FROM launches WHERE tmux_session = ? AND resume_id IS NULL AND tmux_session NOT IN (SELECT tmux_session FROM runtimes)",
			host,
		);
		if (!unregistered) throw new SwbError("it started meanwhile");
		killHome(host);
	});
}

/** Back to open; nothing restarts. */
export function unarchive(db: Db, id: string): void {
	unarchiveInCodex(db, id);
	db.tx(() => markUnarchived(db, id));
}

/** A thread Codex archived itself is unarchived there too, so Codex's own picker lists it again. */
export function unarchiveInCodex(db: Db, id: string): void {
	const session = db.get("SELECT harness, transcript FROM sessions WHERE session_id = ?", id);
	if (!session) throw new SwbError(`no session ${id}`);
	if (session.harness === "codex" && archivedInCodex(session.transcript as string)) {
		const result = Bun.spawnSync(["codex", "unarchive", id], { stdout: "pipe", stderr: "pipe" });
		if (result.exitCode !== 0) throw new SwbError(`codex unarchive ${id}: ${result.stderr.toString().trim()}`);
	}
}

export function markUnarchived(db: Db, id: string): void {
	db.run("INSERT INTO marks (session_id, archived_at) VALUES (?, NULL) ON CONFLICT (session_id) DO UPDATE SET archived_at = NULL", id);
}

/** Drops the launch rows of hosts that are gone, and kills each Editor and shell no open session uses any more. */
export function gc(db: Db): void {
	const hosts = db.tx(() => {
		const hosts = new Set(listHosts().map(([host]) => host as string));
		for (const row of db.all("SELECT tmux_session FROM launches"))
			if (!hosts.has(row.tmux_session as string)) db.run("DELETE FROM launches WHERE tmux_session = ?", row.tmux_session as string);
		return hosts;
	});
	const owned = listSessions(SESSIONS, "#{@swb_kind}", "#{@swb_dir}").filter(([, kind]) => kind === "editor" || kind === "shell");
	if (owned.length === 0) return;
	const open = db.all(`SELECT s.cwd FROM sessions s LEFT JOIN marks m USING (session_id) WHERE ${OPEN}`);
	const provisional = db
		.all("SELECT cwd, tmux_session FROM runtimes WHERE session_id NOT IN (SELECT session_id FROM sessions)")
		.filter((row) => hosts.has(row.tmux_session as string));
	const used = new Set([...open, ...provisional].map((row) => row.cwd as string));
	for (const [name, , dir] of owned) {
		if (!used.has(dir as string)) killHome(name as string);
	}
}
