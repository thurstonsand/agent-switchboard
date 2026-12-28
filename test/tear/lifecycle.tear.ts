import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, type Choice, choice, expect, host, test } from "@anomaly/tear/mbt";
import { deriveSessions, type SessionState, sessionRows, type World } from "../../packages/cli/src/derive.ts";
import { fire, markSnoozed, nextDue, pendingBySession, snoozeChange } from "../../packages/cli/src/schedules.ts";
import { markUnarchived } from "../../packages/cli/src/sessions.ts";
import { markUnseen, markVisited, openStore, pendingMove, rename, setPendingMove, setReload } from "../../packages/cli/src/store.ts";
import { bootId, type Db, type ReloadMode, type SnoozePreset } from "../../packages/shared/src/index.ts";
import { markDelivered, pendingFor, unmarkDelivered } from "../../packages/shared/src/mailbox.ts";
import {
	asked,
	endHosting,
	isArchived,
	markArchived,
	pendingTitle,
	recordTx,
	setPhase,
	setTitle,
	settle,
	startHosting,
	startTurn,
	titleOf,
} from "../../packages/shared/src/record.ts";
import { ASKING, ERRORED, OPEN } from "../../packages/shared/src/states.ts";

type Sid = "s1" | "s2";
type HostName = "h1" | "h2";

type Act =
	| { op: "startHosting"; host: HostName; sid: Sid; idle: boolean }
	| { op: "startTurn"; host: HostName; sid: Sid; title: string | null; parent: Sid | null }
	| { op: "setPhase"; sid: Sid; phase: "working" | "blocked" }
	| { op: "asked"; sid: Sid }
	| { op: "settle"; host: HostName; sid: Sid; title: string | null; errored: boolean; stopped: boolean }
	| { op: "endHosting"; host: HostName }
	| { op: "killHost"; host: HostName }
	| { op: "reboot" }
	| { op: "archive"; sid: Sid }
	| { op: "unarchive"; sid: Sid }
	| { op: "visit"; sid: Sid }
	| { op: "markUnseen"; sid: Sid; marked: boolean }
	| { op: "rename"; sid: Sid; title: string | null }
	| { op: "setTitle"; sid: Sid; title: string | null }
	| { op: "setReload"; sid: Sid; mode: ReloadMode | null }
	| { op: "setPendingMove"; sid: Sid; withPrompt: boolean; reload: ReloadMode | null }
	| { op: "snooze"; sid: Sid; kind: "timed" | "next_message" | "off" }
	| { op: "sendMessage"; from: Sid; to: Sid }
	| { op: "beginDeliver"; to: Sid }
	| { op: "finishDeliver"; msgId: string; accept: boolean }
	| { op: "addSchedule"; from: Sid; to: Sid; cron: string | null; snooze: boolean }
	| { op: "fireSchedules" }
	| { op: "tick"; deltaMs: number };

interface App {
	dir: string;
	cwd: string;
	db: Db;
	boot: string;
	hosts: Set<string>;
	inFlightDelivery: { id: string; to: Sid }[];
	schedCount: number;
	msgCount: number;
	prevStateHome: string | undefined;
	prevConfigHome: string | undefined;
}

interface Snap {
	now: number;
	states: Record<string, SessionState>;
	sqlOpen: Record<string, boolean>;
	sqlArchived: Record<string, boolean>;
	sqlErrored: Record<string, boolean>;
	sqlAsking: Record<string, boolean>;
	pendingMsgs: Record<string, string[]>;
	inFlight: { id: string; to: Sid }[];
	pendingScheds: Record<string, number>;
	nextDue: number | null;
	runtimes: { host: string; sid: string }[];
	titles: Record<string, { shown: string | null; pending: string | null; harness: string | null; mark: string | null }>;
	moves: Record<string, { hasPrompt: boolean; hasNotice: boolean } | null>;
}

interface ModelState {
	stepCount: number;
}

const INACTIVE_AFTER_MS = 3_600_000;
const BASE_TIME = 1_781_524_800_000; // 2026-06-15T12:00:00Z
const originalDateNow = Date.now;
let virtualNow = BASE_TIME;

function currentStates(app: App): SessionState[] {
	const w: World = {
		now: virtualNow,
		bootId: app.boot,
		hosts: app.hosts,
		inactiveAfterMs: INACTIVE_AFTER_MS,
	};
	return deriveSessions(sessionRows(app.db), w);
}

const swbHost = host<App, Act, Record<string, unknown>, Snap>({
	open: () => {
		const dir = mkdtempSync(join(tmpdir(), "swb-tear-life-"));
		const stateHome = join(dir, "state");
		const configHome = join(dir, "config");
		const cwd = join(dir, "repo");
		mkdirSync(stateHome, { recursive: true });
		mkdirSync(configHome, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		const prevStateHome = process.env.XDG_STATE_HOME;
		const prevConfigHome = process.env.XDG_CONFIG_HOME;
		process.env.XDG_STATE_HOME = stateHome;
		process.env.XDG_CONFIG_HOME = configHome;
		virtualNow = BASE_TIME;
		Date.now = () => virtualNow;
		const db = openStore({ create: true });
		return {
			dir,
			cwd,
			db,
			boot: bootId(),
			hosts: new Set(),
			inFlightDelivery: [],
			schedCount: 0,
			msgCount: 0,
			prevStateHome,
			prevConfigHome,
		};
	},
	close: (app) => {
		Date.now = originalDateNow;
		if (app.prevStateHome === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = app.prevStateHome;
		if (app.prevConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
		else process.env.XDG_CONFIG_HOME = app.prevConfigHome;
		try {
			app.db.close();
		} catch {}
		rmSync(app.dir, { recursive: true, force: true });
	},
	act: (app, a) => {
		const { db, cwd } = app;
		const transcript = join(cwd, `${"sid" in a ? a.sid : "x"}.jsonl`);
		const before = Object.fromEntries(currentStates(app).map((s) => [s.id, s]));
		const beforePhase = Object.fromEntries(
			db.all("SELECT session_id, phase FROM sessions").map((r) => [r.session_id as string, r.phase as string]),
		);
		try {
			switch (a.op) {
				case "tick":
					virtualNow += a.deltaMs;
					return { ok: true, now: virtualNow };
				case "startHosting": {
					app.hosts.add(a.host);
					startHosting(db, { host: a.host, harness: "codex", sessionId: a.sid, cwd, transcript, pid: process.pid, idle: a.idle });
					return { ok: true };
				}
				case "startTurn": {
					const wasArchived = before[a.sid] ? !before[a.sid]?.open : false;
					const wasPhase = beforePhase[a.sid] ?? null;
					if (a.parent && !db.get("SELECT 1 FROM sessions WHERE session_id = ?", a.sid)) {
						db.run(
							"INSERT OR REPLACE INTO launches (tmux_session, resume_id, parent_id, group_name, created_at) VALUES (?, NULL, ?, NULL, ?)",
							a.host,
							a.parent,
							virtualNow,
						);
					}
					virtualNow += 1;
					startTurn(db, { harness: "codex", host: a.host, sessionId: a.sid, cwd, transcript, title: a.title });
					return { ok: true, wasArchived, wasPhase };
				}
				case "setPhase":
					setPhase(db, a.sid, a.phase);
					return { ok: true };
				case "asked":
					asked(db, a.sid);
					return { ok: true };
				case "settle": {
					const res = settle(db, { host: a.host, sessionId: a.sid, cwd, title: a.title, errored: a.errored, stopped: a.stopped });
					return { ok: true, quit: res.quit };
				}
				case "endHosting":
					endHosting(db, a.host);
					app.hosts.delete(a.host);
					return { ok: true };
				case "killHost":
					app.hosts.delete(a.host);
					return { ok: true };
				case "reboot":
					app.hosts.clear();
					app.boot = `${app.boot}-next`;
					return { ok: true };
				case "archive": {
					const archived = recordTx(db, () => markArchived(db, a.sid));
					return { ok: true, archived };
				}
				case "unarchive":
					recordTx(db, () => markUnarchived(db, a.sid));
					return { ok: true };
				case "visit": {
					const cur = before[a.sid];
					recordTx(db, () => markVisited(db, a.sid, Boolean(cur?.unseen)));
					return { ok: true, wasOpen: Boolean(cur?.open), wasSnoozed: Boolean(cur?.snoozed) };
				}
				case "markUnseen":
					recordTx(db, () => markUnseen(db, a.sid, a.marked));
					return { ok: true };
				case "rename":
					recordTx(db, () => rename(db, a.sid, a.title));
					return { ok: true };
				case "setTitle":
					setTitle(db, a.sid, a.title);
					return { ok: true };
				case "setReload":
					recordTx(db, () => setReload(db, a.sid, a.mode));
					return { ok: true };
				case "setPendingMove":
					recordTx(db, () =>
						setPendingMove(db, a.sid, a.withPrompt ? { cwd, prompt: "continue here" } : { cwd, notice: "moved here" }, a.reload),
					);
					return { ok: true };
				case "snooze": {
					const target = before[a.sid];
					if (!target) return { ok: false, error: "no session" };
					const val =
						a.kind === "off" ? "off" : a.kind === "next_message" ? ("next_message" as SnoozePreset) : ("one_hour" as SnoozePreset);
					const change = snoozeChange(target, null, val, virtualNow);
					recordTx(db, () => {
						if (isArchived(db, a.sid)) throw new Error("archived");
						markSnoozed(db, a.sid, change.at, change.until);
					});
					return {
						ok: true,
						response: change.response,
						hadSnooze: target.snooze !== null,
					};
				}
				case "sendMessage": {
					const id = recordTx(db, () => {
						if (isArchived(db, a.to)) throw new Error("archived");
						const mid = `m-${++app.msgCount}`;
						db.run(
							`INSERT INTO messages (id, kind, source_id, target_id, body, report_back, request_id, created_at)
							 VALUES (?, 'message', ?, ?, ?, 0, NULL, ?)`,
							mid,
							a.from,
							a.to,
							`hello ${mid}`,
							virtualNow,
						);
						return mid;
					});
					return { ok: true, id };
				}
				case "beginDeliver": {
					const list = pendingFor(db, a.to);
					const msg = list[0];
					if (!msg) return { ok: false, error: "no pending" };
					recordTx(db, () => markDelivered(db, msg.id));
					app.inFlightDelivery.push({ id: msg.id, to: a.to });
					return { ok: true, id: msg.id };
				}
				case "finishDeliver": {
					const idx = app.inFlightDelivery.findIndex((x) => x.id === a.msgId);
					if (idx === -1) return { ok: false, error: "not in flight" };
					const [item] = app.inFlightDelivery.splice(idx, 1);
					if (!item) return { ok: false, error: "not in flight" };
					if (!a.accept) recordTx(db, () => unmarkDelivered(db, item.id));
					return { ok: true, id: item.id, to: item.to, accept: a.accept };
				}
				case "addSchedule": {
					const id = `sc-${++app.schedCount}`;
					recordTx(db, () => {
						if (isArchived(db, a.from) || isArchived(db, a.to)) throw new Error("archived");
						const nextAt = virtualNow + 60_000;
						db.run(
							`INSERT INTO schedules (id, source_id, target_id, launch, body, report_back, schedule_label, cron, request_id, created_at, next_at)
							 VALUES (?, ?, ?, NULL, ?, 0, 'test', ?, NULL, ?, ?)`,
							id,
							a.from,
							a.to,
							`sched ${id}`,
							a.cron,
							virtualNow,
							nextAt,
						);
						if (a.snooze) markSnoozed(db, a.to, virtualNow, nextAt);
					});
					return { ok: true, id };
				}
				case "fireSchedules": {
					const fired = fire(db, virtualNow);
					return { ok: true, targets: fired.targets };
				}
			}
		} catch (error) {
			return { ok: false, error: (error as Error).message };
		}
	},
	observe: (app): Snap => {
		const { db } = app;
		const derived = currentStates(app);
		const states: Record<string, SessionState> = {};
		const sqlOpen: Record<string, boolean> = {};
		const sqlArchived: Record<string, boolean> = {};
		const sqlErrored: Record<string, boolean> = {};
		const sqlAsking: Record<string, boolean> = {};
		const pendingMsgs: Record<string, string[]> = {};
		const titles: Snap["titles"] = {};
		const moves: Snap["moves"] = {};

		for (const s of derived) {
			states[s.id] = s;
			sqlOpen[s.id] = Boolean(
				db.get(`SELECT 1 FROM sessions s LEFT JOIN marks m USING (session_id) WHERE s.session_id = ? AND ${OPEN}`, s.id),
			);
			sqlArchived[s.id] = isArchived(db, s.id);
			sqlErrored[s.id] = Boolean(db.get(`SELECT 1 FROM sessions s WHERE s.session_id = ? AND ${ERRORED}`, s.id));
			sqlAsking[s.id] = Boolean(db.get(`SELECT 1 FROM sessions s WHERE s.session_id = ? AND ${ASKING}`, s.id));
			pendingMsgs[s.id] = pendingFor(db, s.id).map((m) => m.id);
			const srow = db.get("SELECT title FROM sessions WHERE session_id = ?", s.id);
			const mrow = db.get("SELECT title FROM marks WHERE session_id = ?", s.id);
			titles[s.id] = {
				shown: titleOf(db, s.id),
				pending: pendingTitle(db, s.id),
				harness: (srow?.title as string | null) ?? null,
				mark: (mrow?.title as string | null) ?? null,
			};
			const mv = pendingMove(db, s.id);
			moves[s.id] = mv ? { hasPrompt: Boolean(mv.prompt), hasNotice: Boolean(mv.notice) } : null;
		}
		const pendMap = pendingBySession(db);
		const pendingScheds: Record<string, number> = {};
		for (const [k, v] of pendMap) pendingScheds[k] = v.length;
		const runtimes = db
			.all("SELECT tmux_session, session_id FROM runtimes ORDER BY tmux_session")
			.map((r) => ({ host: r.tmux_session as string, sid: r.session_id as string }));

		return {
			now: virtualNow,
			states,
			sqlOpen,
			sqlArchived,
			sqlErrored,
			sqlAsking,
			pendingMsgs,
			inFlight: [...app.inFlightDelivery],
			pendingScheds,
			nextDue: nextDue(db),
			runtimes,
			titles,
			moves,
		};
	},
});

const SIDS: Sid[] = ["s1", "s2"];
const HOSTS: HostName[] = ["h1", "h2"];

export default test<Act, ModelState, { swb: typeof swbHost }>({
	id: "swb-lifecycle",
	maxSteps: 25,
	hosts: { swb: swbHost },
	state: () => ({ stepCount: 0 }),
	choices(w): Choice<Act>[] {
		const snap = w.snapshots.swb;
		const existing = Object.keys(snap.states) as Sid[];
		const out: Choice<Act>[] = [
			choice({ op: "tick", deltaMs: 0 }, 2),
			choice({ op: "tick", deltaMs: 1 }, 2),
			choice({ op: "tick", deltaMs: 60_000 }, 2),
			choice({ op: "tick", deltaMs: INACTIVE_AFTER_MS + 1000 }, 1),
		];
		for (const sid of SIDS) {
			for (const h of HOSTS) {
				out.push(choice({ op: "startHosting", host: h, sid, idle: true }, 2));
				out.push(choice({ op: "startTurn", host: h, sid, title: null, parent: sid === "s2" && existing.includes("s1") ? "s1" : null }, 3));
			}
		}
		for (const sid of existing) {
			out.push(choice({ op: "setPhase", sid, phase: "blocked" }, 2));
			out.push(choice({ op: "setPhase", sid, phase: "working" }, 1));
			out.push(choice({ op: "asked", sid }, 2));
			out.push(choice({ op: "settle", host: "h1", sid, title: null, errored: false, stopped: false }, 3));
			out.push(choice({ op: "settle", host: "h1", sid, title: "T2", errored: false, stopped: false }, 1));
			out.push(choice({ op: "settle", host: "h1", sid, title: null, errored: true, stopped: false }, 2));
			out.push(choice({ op: "settle", host: "h1", sid, title: null, errored: false, stopped: true }, 2));
			out.push(choice({ op: "archive", sid }, 3));
			out.push(choice({ op: "unarchive", sid }, 2));
			out.push(choice({ op: "visit", sid }, 2));
			out.push(choice({ op: "markUnseen", sid, marked: true }, 2));
			out.push(choice({ op: "markUnseen", sid, marked: false }, 1));
			out.push(choice({ op: "rename", sid, title: "Custom" }, 2));
			out.push(choice({ op: "rename", sid, title: null }, 1));
			out.push(choice({ op: "setTitle", sid, title: "Custom" }, 2));
			out.push(choice({ op: "setTitle", sid, title: "Other" }, 1));
			out.push(choice({ op: "setReload", sid, mode: "continue" }, 2));
			out.push(choice({ op: "setReload", sid, mode: "idle" }, 1));
			out.push(choice({ op: "setReload", sid, mode: null }, 1));
			out.push(choice({ op: "setPendingMove", sid, withPrompt: true, reload: "continue" }, 2));
			out.push(choice({ op: "snooze", sid, kind: "timed" }, 2));
			out.push(choice({ op: "snooze", sid, kind: "next_message" }, 2));
			out.push(choice({ op: "snooze", sid, kind: "off" }, 2));
			if ((snap.pendingMsgs[sid]?.length ?? 0) > 0) out.push(choice({ op: "beginDeliver", to: sid }, 4));
		}
		for (const inf of snap.inFlight) {
			out.push(choice({ op: "finishDeliver", msgId: inf.id, accept: false }, 4));
			out.push(choice({ op: "finishDeliver", msgId: inf.id, accept: true }, 2));
		}
		if (existing.length >= 2) {
			out.push(choice({ op: "sendMessage", from: "s1", to: "s2" }, 3));
			out.push(choice({ op: "addSchedule", from: "s1", to: "s2", cron: null, snooze: true }, 2));
		}
		if (snap.nextDue !== null) out.push(choice({ op: "fireSchedules" }, 3));
		for (const h of HOSTS) {
			out.push(choice({ op: "endHosting", host: h }, 1));
			out.push(choice({ op: "killHost", host: h }, 1));
		}
		out.push(choice({ op: "reboot" }, 1));
		return out;
	},
	act(w, a) {
		w.state.stepCount += 1;
		w.hosts.swb.send(a);
	},
	reply(w, sent, rep) {
		const snap = w.snapshots.swb;
		const a = sent.action;
		const r = rep as Record<string, unknown>;
		if (!r.ok) return;

		if (a.op === "archive" && r.archived) {
			assert(!snap.states[a.sid]?.open, "archive-closes-session", `${a.sid} stayed open after markArchived`);
			assert((snap.pendingMsgs[a.sid]?.length ?? 0) === 0, "archive-cancels-messages", `${a.sid} kept pending messages after archive`);
			assert((snap.pendingScheds[a.sid] ?? 0) === 0, "archive-cancels-schedules", `${a.sid} kept pending schedules after archive`);
		}
		if (a.op === "startTurn" && r.wasArchived && r.wasPhase === "idle") {
			assert(
				snap.states[a.sid]?.open === true,
				"startTurn-from-idle-unarchives",
				`archived idle ${a.sid} stayed archived after startTurn (now=${snap.now})`,
			);
		}
		if (a.op === "startTurn" && r.wasArchived && r.wasPhase !== "idle" && r.wasPhase !== null) {
			assert(
				snap.states[a.sid]?.open === false,
				"startTurn-midturn-keeps-archived",
				`archived mid-turn ${a.sid} became open on nested startTurn`,
			);
		}
		if (a.op === "unarchive") {
			assert(snap.states[a.sid]?.open === true, "unarchive-opens-session", `${a.sid} not open after unarchive`);
		}
		if (a.op === "snooze" && a.kind === "off" && r.hadSnooze) {
			assert(
				String(r.response).startsWith("Unsnoozed"),
				"snooze-off-acknowledges-active-snooze",
				`had active snooze but got response: ${String(r.response)}`,
			);
		}
		if (a.op === "fireSchedules") {
			assert(snap.nextDue === null || snap.nextDue > snap.now, "fire-advances-nextDue", `nextDue=${snap.nextDue} <= now=${snap.now}`);
		}
	},
	check(w) {
		const snap = w.snapshots.swb;
		for (const [id, s] of Object.entries(snap.states)) {
			expect(s.open, "sql-open-matches-derive").toEqual(Boolean(snap.sqlOpen[id]));
			expect(!s.open, "sql-archived-matches-derive").toEqual(Boolean(snap.sqlArchived[id]));
			expect(s.errored, "sql-errored-matches-derive").toEqual(Boolean(snap.sqlErrored[id]));
			if (s.open) expect(s.asking, "sql-asking-matches-derive").toEqual(Boolean(snap.sqlAsking[id]));

			if (!s.open) {
				assert(!s.unseen, "archived-not-unseen", `${id} is archived yet unseen`);
				assert(!s.asking, "archived-not-asking", `${id} is archived yet asking`);
				assert(!s.snoozed, "archived-not-snoozed", `${id} is archived yet snoozed`);
				assert(!s.inactive, "archived-not-inactive", `${id} is archived yet inactive`);
				assert(s.reload === null, "archived-no-reload", `${id} is archived yet reload=${s.reload}`);
				assert(
					(snap.pendingMsgs[id]?.length ?? 0) === 0,
					"archived-no-pending-messages",
					`archived ${id} has pending messages: ${JSON.stringify(snap.pendingMsgs[id])}`,
				);
			}
			if (s.snoozed) {
				assert(!s.unseen, "snoozed-not-unseen", `${id} is snoozed and unseen`);
				assert(!s.inactive, "snoozed-not-inactive", `${id} is snoozed and inactive`);
				assert(s.cutOff === null, "snoozed-not-cutoff", `${id} is snoozed and cutOff=${s.cutOff}`);
				assert(!s.errored, "snoozed-not-errored", `${id} is snoozed and errored`);
				assert(s.activity !== "blocked", "snoozed-not-blocked", `${id} is snoozed and blocked`);
			}
			if (s.asking) assert(!s.inactive, "asking-not-inactive", `${id} is asking and inactive`);
			if (s.unseen) assert(!s.inactive, "unseen-not-inactive", `${id} is unseen and inactive`);
			if (s.live) assert(s.cutOff === null, "live-not-cutoff", `${id} is live and cutOff=${s.cutOff}`);
			else assert(s.activity === "idle", "dormant-activity-idle", `dormant ${id} has activity=${s.activity}`);

			const t = snap.titles[id];
			if (t) {
				if (t.pending !== null) {
					assert(t.pending !== t.harness, "pending-title-differs-from-harness", `${id} pendingTitle equals harness title`);
				}
				expect(t.shown, "title-precedence").toEqual(t.mark ?? t.harness);
			}

			if (s.open && !s.operator && !s.snoozed && s.parentId) {
				const p = snap.states[s.parentId];
				if (p?.open && !p.operator && !p.snoozed) {
					assert(
						s.inactive === p.inactive,
						"family-inactivity-consistent",
						`child ${id} inactive=${s.inactive} disagrees with parent ${p.id} inactive=${p.inactive}`,
					);
				}
			}
		}

		const seenSids = new Set<string>();
		for (const rt of snap.runtimes) {
			assert(!seenSids.has(rt.sid), "unique-runtime-per-session", `session ${rt.sid} has multiple runtime rows`);
			seenSids.add(rt.sid);
		}
	},
});
