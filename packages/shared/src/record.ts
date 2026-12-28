import { existsSync } from "node:fs";
import type { Db, Row } from "./db.ts";
import { bootId, branch, type Harness, isBusy, pidAlive, projectRoot, SCHEMA_VERSION } from "./index.ts";
import { ARCHIVED, PENDING_MESSAGE, PENDING_SCHEDULE, RELOAD_UNSTARTED } from "./states.ts";

// Every line records a session's lifecycle through these, so pi, Claude Code, and Codex rows mean the same thing.
// Each call is one write transaction that first asserts the schema it writes. Git facts are read before it, since every
// other line and swb command waits on the write lock; the directory check stays inside, where archiveWorktree's own
// transaction removes a checkout.

/** One write, refused when the db is on another schema: a line older or newer than swb must not write an old shape. */
export function recordTx<T>(db: Db, body: () => T): T {
	return db.tx(() => {
		const version = db.userVersion();
		if (version !== SCHEMA_VERSION) throw new Error(`db schema is v${version}, this line writes v${SCHEMA_VERSION}`);
		return body();
	});
}

const RETRY_MS = 1000;
const FLUSH_MS = 10_000;

/**
 * A line's writes, in the order its harness made them. One the db is too busy for waits, with every write after it,
 * and is tried again, while the session carries on; `behind` says how many wait, then 0 once they're through. Any
 * other failure goes to `failed`, and that write is dropped.
 */
export class Recorder {
	readonly #queue: (() => void)[] = [];
	#retry: ReturnType<typeof setTimeout> | undefined;
	// A write can set off another: a message handed to the agent can start its turn on the spot.
	#draining = false;

	constructor(
		private readonly failed: (error: unknown) => void,
		private readonly behind: (waiting: number) => void,
	) {}

	/** Writes waiting on a busy db. */
	get waiting(): number {
		return this.#queue.length;
	}

	write(body: () => void): void {
		this.#queue.push(body);
		if (this.#retry === undefined && !this.#draining) this.#drain();
	}

	/** For a process about to exit, which has no later: what still waits is tried until it gets through or FLUSH_MS passes. */
	flush(): void {
		this.#until = Date.now() + FLUSH_MS;
		if (!this.#draining) this.#drain();
	}
	#until: number | undefined;

	#drain(): void {
		const wasBehind = this.#retry !== undefined;
		clearTimeout(this.#retry);
		this.#retry = undefined;
		this.#draining = true;
		try {
			while (this.#queue.length > 0) {
				try {
					(this.#queue[0] as () => void)();
				} catch (error) {
					if (isBusy(error)) {
						if (this.#until === undefined) {
							this.behind(this.#queue.length);
							this.#retry = setTimeout(() => this.#drain(), RETRY_MS);
							this.#retry.unref?.();
							return;
						}
						// Each try already waits out busy_timeout.
						if (Date.now() < this.#until) continue;
					}
					this.failed(error);
				}
				this.#queue.shift();
			}
		} finally {
			this.#draining = false;
		}
		if (wasBehind) this.behind(0);
	}
}

/** Another process in this boot already hosts the session: two writers on one transcript would corrupt it. */
function liveHost(row: Row | undefined): string | undefined {
	if (row && row.boot_id === bootId() && pidAlive(row.pid as number)) return row.tmux_session as string;
	return undefined;
}

export function hostOfSession(db: Db, sessionId: string, exceptHost: string): string | undefined {
	return liveHost(
		db.get("SELECT tmux_session, boot_id, pid FROM runtimes WHERE session_id = ? AND tmux_session != ?", sessionId, exceptHost),
	);
}

export function hostOfTranscript(db: Db, transcript: string, exceptHost: string): string | undefined {
	return liveHost(
		db.get(
			"SELECT r.tmux_session, r.boot_id, r.pid FROM runtimes r JOIN sessions s USING (session_id) WHERE s.transcript = ? AND r.tmux_session != ?",
			transcript,
			exceptHost,
		),
	);
}

export type Hosting = { host: string; harness: Harness; sessionId: string; cwd: string; transcript: string; pid: number; idle: boolean };

/** A process starts hosting a session: its runtime row, keyed by its tmux session, now names it. */
export function startHosting(db: Db, h: Hosting): void {
	const project = projectRoot(h.cwd);
	const head = branch(h.cwd);
	recordTx(db, () => {
		if (!existsSync(h.cwd)) throw new Error(`session directory no longer exists: ${h.cwd}`);
		const other = hostOfSession(db, h.sessionId, h.host);
		if (other) throw new Error(`session ${h.sessionId} is already open in another process (${other})`);
		db.run("DELETE FROM runtimes WHERE session_id = ? AND tmux_session != ?", h.sessionId, h.host);
		// Back up, it has done the reload or pending move its start began.
		db.run(
			`UPDATE marks
			 SET reload = CASE WHEN reload_started_at IS NOT NULL THEN NULL ELSE reload END,
			     reload_started_at = NULL,
			     move_json = NULL
			 WHERE session_id = ? AND (reload_started_at IS NOT NULL OR (reload IS NULL AND move_json IS NOT NULL))`,
			h.sessionId,
		);
		db.run(
			`INSERT INTO runtimes (tmux_session, session_id, harness, cwd, project_root, boot_id, pid, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (tmux_session) DO UPDATE SET session_id = excluded.session_id, harness = excluded.harness, cwd = excluded.cwd,
			   project_root = excluded.project_root, boot_id = excluded.boot_id, pid = excluded.pid`,
			h.host,
			h.sessionId,
			h.harness,
			h.cwd,
			project,
			bootId(),
			h.pid,
			Date.now(),
		);
		// A move (pi's /mv and /wt, Codex's /cd) keeps the id in another directory, sometimes with a new transcript.
		// A turn can already be running: another pi extension's session_start may start one before the line's runs.
		db.run(
			"UPDATE sessions SET phase = CASE WHEN ? THEN 'idle' ELSE phase END, cwd = ?, project_root = ?, branch = ?, transcript = ? WHERE session_id = ?",
			h.idle ? 1 : 0,
			h.cwd,
			project,
			head,
			h.transcript,
			h.sessionId,
		);
	});
}

/** `host` is the tmux session of the process recording it. */
export type Turn = { harness: Harness; host: string; sessionId: string; cwd: string; transcript: string; title: string | null };

/**
 * A turn begins: the session's row is created at its first turn. Only a turn that starts from idle moves
 * last_prompt_at, so a retry or a queued message inside one turn can't undo an archive made during it.
 *
 * The first session its process records takes what the launch left for it, its parent and Group, and the launch's
 * row goes with it; a session after that one, from a /new or /clear, takes neither. Returns the parent it took.
 */
export function startTurn(db: Db, t: Turn): string | null {
	const project = projectRoot(t.cwd);
	const head = branch(t.cwd);
	return recordTx(db, () => {
		const phase = db.get("SELECT phase FROM sessions WHERE session_id = ?", t.sessionId)?.phase;
		if ((!phase || phase === "idle") && !existsSync(t.cwd)) throw new Error(`session directory no longer exists: ${t.cwd}`);
		const now = Date.now();
		const first = !db.get("SELECT 1 FROM sessions WHERE session_id = ?", t.sessionId);
		const launch = first ? db.get("DELETE FROM launches WHERE tmux_session = ? RETURNING parent_id, group_name", t.host) : undefined;
		const parentId = (launch?.parent_id as string | null | undefined) ?? null;
		const group = (launch?.group_name as string | null | undefined) ?? null;
		db.run(
			`INSERT INTO sessions (session_id, harness, parent_id, cwd, project_root, transcript, title, branch, phase, created_at, last_prompt_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'working', ?, ?)
			 ON CONFLICT (session_id) DO UPDATE SET phase = 'working',
			   last_prompt_at = CASE WHEN sessions.phase = 'idle' THEN excluded.last_prompt_at ELSE sessions.last_prompt_at END,
			   ending = CASE WHEN sessions.phase = 'idle' THEN NULL ELSE sessions.ending END`,
			t.sessionId,
			t.harness,
			parentId,
			t.cwd,
			project,
			t.transcript,
			t.title,
			head,
			now,
			now,
		);
		if (phase === "idle") {
			db.run("UPDATE marks SET archived_at = NULL WHERE session_id = ? AND archived_at IS NOT NULL", t.sessionId);
		}
		if (group !== null)
			db.run(
				"INSERT INTO marks (session_id, group_name) VALUES (?, ?) ON CONFLICT (session_id) DO UPDATE SET group_name = excluded.group_name",
				t.sessionId,
				group,
			);
		return parentId;
	});
}

/**
 * The model and effort of a session's latest model request, as its line saw it go out; effort is null when the request
 * named none. Claude Code's line records these, since its transcript has no effort; pi and Codex keep both in theirs.
 */
export function sawRequest(db: Db, sessionId: string, model: string, effort: string | null): void {
	recordTx(db, () => {
		if (!db.get("SELECT 1 FROM sessions WHERE session_id = ?", sessionId))
			throw new Error(`no session ${sessionId} to record a request on`);
		db.run("UPDATE sessions SET model = ?, effort = ? WHERE session_id = ?", model, effort, sessionId);
	});
}

/** Blocked on the person, or back to working; never reopens an idle session. */
export function setPhase(db: Db, sessionId: string, phase: "working" | "blocked"): void {
	recordTx(db, () => db.run("UPDATE sessions SET phase = ? WHERE session_id = ? AND phase != 'idle'", phase, sessionId));
}

/**
 * `errored`: the turn ended on its provider's error, which outranks a question it asked, since that likely never landed.
 * `stopped`: Esc ended it, as far as its line can tell; Codex's can't.
 */
export type Settle = { host: string; sessionId: string; cwd: string; title: string | null; errored: boolean; stopped: boolean };

/**
 * The turn finished with nothing queued. Reports whether its line should quit now: the session was archived during it,
 * or a reload waits for it, which the clock starts again.
 */
export function settle(db: Db, s: Settle): { quit: boolean } {
	const project = projectRoot(s.cwd);
	const head = branch(s.cwd);
	return recordTx(db, () => {
		harnessTitled(db, s.sessionId, s.title);
		db.run(
			"UPDATE sessions SET phase = 'idle', last_settled_at = ?, title = coalesce(?, title), ending = CASE WHEN ? THEN 'errored' ELSE ending END WHERE session_id = ?",
			Date.now(),
			s.title,
			s.errored ? 1 : 0,
			s.sessionId,
		);
		// An archive-and-delete turn keeps the checkout's last recorded Project and branch.
		if (existsSync(s.cwd)) {
			db.run("UPDATE sessions SET cwd = ?, project_root = ?, branch = ? WHERE session_id = ?", s.cwd, project, head, s.sessionId);
			db.run("UPDATE runtimes SET cwd = ?, project_root = ? WHERE tmux_session = ?", s.cwd, project, s.host);
		}
		// A move or reload the turn asked to carry on after it still happens, but a Stopped session stays idle.
		if (s.stopped)
			db.run(
				`UPDATE marks SET reload = 'idle',
				   move_json = CASE WHEN json_extract(move_json, '$.prompt') IS NULL THEN move_json
				     ELSE json_remove(json_set(move_json, '$.notice', json_extract(move_json, '$.prompt')), '$.prompt') END
				 WHERE session_id = ? AND reload = 'continue' AND ${RELOAD_UNSTARTED}`,
				s.sessionId,
			);
		const reloading = db.get(`SELECT 1 FROM marks WHERE session_id = ? AND ${RELOAD_UNSTARTED}`, s.sessionId);
		return { quit: isArchived(db, s.sessionId) || Boolean(reloading) };
	});
}

/** The running turn ends on a question for me, by swb_ask_user. It stands until the next turn starts from idle. */
export function asked(db: Db, sessionId: string): void {
	recordTx(db, () => {
		if (!db.get("SELECT 1 FROM sessions WHERE session_id = ?", sessionId)) throw new Error(`no session ${sessionId} to mark asking`);
		db.run("UPDATE sessions SET ending = 'asked' WHERE session_id = ?", sessionId);
	});
}

export function setTitle(db: Db, sessionId: string, title: string | null): void {
	recordTx(db, () => {
		harnessTitled(db, sessionId, title);
		db.run("UPDATE sessions SET title = ? WHERE session_id = ?", title, sessionId);
	});
}

/**
 * Clears a title set through swb once its harness takes it, or renames the session since, which wins. A harness's first
 * title for a session is no rename: Codex and Claude Code generate one, which can land before they take swb's.
 */
function harnessTitled(db: Db, sessionId: string, title: string | null): void {
	if (title === null) return;
	db.run(
		"UPDATE marks SET title = NULL WHERE session_id = ? AND (title = ? OR ? != (SELECT title FROM sessions WHERE session_id = ?))",
		sessionId,
		title,
		title,
		sessionId,
	);
}

/** A title set through swb that the session's harness hasn't taken yet: its line hands it over, and the harness reports it back. */
export function pendingTitle(db: Db, sessionId: string): string | null {
	const row = db.get(
		"SELECT m.title FROM marks m JOIN sessions s USING (session_id) WHERE m.session_id = ? AND m.title IS NOT NULL AND m.title IS NOT s.title",
		sessionId,
	);
	return (row?.title as string | undefined) ?? null;
}

/** A session's title as the roster shows it: one set through swb, else its harness's. */
export function titleOf(db: Db, sessionId: string): string | null {
	const row = db.get(
		"SELECT coalesce(m.title, s.title) AS title FROM sessions s LEFT JOIN marks m USING (session_id) WHERE s.session_id = ?",
		sessionId,
	);
	return (row?.title as string | null | undefined) ?? null;
}

/**
 * The process quit: its runtime row goes, and the phase stays, so a quit mid-turn reads as cut off. Its launch row goes
 * too, so a wake while its pane is still closing doesn't take that pane for a launch in flight.
 */
export function endHosting(db: Db, host: string): void {
	recordTx(db, () => {
		db.run("DELETE FROM runtimes WHERE tmux_session = ?", host);
		db.run("DELETE FROM launches WHERE tmux_session = ?", host);
	});
}

export function isArchived(db: Db, sessionId: string): boolean {
	return Boolean(db.get(`SELECT 1 FROM sessions s JOIN marks m USING (session_id) WHERE s.session_id = ? AND ${ARCHIVED}`, sessionId));
}

/**
 * Marks a session archived and cancels what it hasn't received, every schedule it set or that's aimed at it, its
 * snooze, and a reload waiting for it; false before its first turn, when there is nothing to archive.
 */
export function markArchived(db: Db, sessionId: string): boolean {
	if (!db.get("SELECT 1 FROM sessions WHERE session_id = ?", sessionId)) return false;
	const now = Date.now();
	db.run(
		`INSERT INTO marks (session_id, archived_at) VALUES (?, ?)
		 ON CONFLICT (session_id) DO UPDATE SET archived_at = excluded.archived_at, snoozed_at = NULL, snoozed_until = NULL, reload = NULL, reload_started_at = NULL, move_json = NULL`,
		sessionId,
		now,
	);
	db.run(`UPDATE messages SET cancelled_at = ? WHERE target_id = ? AND ${PENDING_MESSAGE}`, now, sessionId);
	db.run(`UPDATE schedules SET cancelled_at = ? WHERE (source_id = ? OR target_id = ?) AND ${PENDING_SCHEDULE}`, now, sessionId, sessionId);
	return true;
}
