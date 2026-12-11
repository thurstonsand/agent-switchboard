import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, type Choice, choice, host, test } from "@anomaly/tear/mbt";
import {
	fire,
	listSchedules,
	nextDue,
	pendingBySession,
	schedule,
	schedulesBySession,
	unschedule,
} from "../../packages/cli/src/schedules.ts";
import { markUnarchived } from "../../packages/cli/src/sessions.ts";
import { openStore } from "../../packages/cli/src/store.ts";
import type { Db } from "../../packages/shared/src/index.ts";
import { clockTime, pendingFor } from "../../packages/shared/src/mailbox.ts";
import { isArchived, markArchived, recordTx, settle, startHosting, startTurn } from "../../packages/shared/src/record.ts";
import { ensureStubTmux } from "./helpers.ts";

type Sid = "s1" | "s2";

type Act =
	| { op: "scheduleOnce"; from: Sid; to: Sid; delaySec: number; requestId: string | null; snooze: boolean }
	| { op: "scheduleCron"; from: Sid; to: Sid; cron: string; requestId: string | null; snooze: boolean }
	| { op: "unschedule"; by: Sid; id: string }
	| { op: "fire" }
	| { op: "archive"; sid: Sid }
	| { op: "unarchive"; sid: Sid }
	| { op: "tick"; deltaMs: number };

interface App {
	dir: string;
	cwd: string;
	db: Db;
	scheduleIds: string[];
	prevStateHome: string | undefined;
	prevConfigHome: string | undefined;
}

interface Snap {
	now: number;
	nextDue: number | null;
	scheduleIds: string[];
	pendingBySess: Record<string, string[]>;
	peekCounts: Record<Sid, number>;
	archived: Record<Sid, boolean>;
	msgCountBySched: Record<string, number>;
	pendingMsgs: Record<Sid, number>;
}

interface ModelState {
	oneShotIds: string[];
}

const BASE_TIME = 1_781_524_800_000; // 2026-06-15T12:00:00Z
const origDateNow = Date.now;
let virtualNow = BASE_TIME;

const schedHost = host<App, Act, Record<string, unknown>, Snap>({
	open: () => {
		const dir = mkdtempSync(join(tmpdir(), "swb-tear-sched-"));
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
		ensureStubTmux();
		virtualNow = BASE_TIME;
		Date.now = () => virtualNow;
		const db = openStore({ create: true });
		for (const sid of ["s1", "s2"] as const) {
			startHosting(db, {
				host: `h-${sid}`,
				harness: "codex",
				sessionId: sid,
				cwd,
				transcript: join(cwd, `${sid}.jsonl`),
				pid: process.pid,
				idle: true,
			});
			startTurn(db, { harness: "codex", host: `h-${sid}`, sessionId: sid, cwd, transcript: join(cwd, `${sid}.jsonl`), title: sid });
			settle(db, { host: `h-${sid}`, sessionId: sid, cwd, title: sid, errored: false, stopped: false });
		}
		return { dir, cwd, db, scheduleIds: [], prevStateHome, prevConfigHome };
	},
	close: (app) => {
		Date.now = origDateNow;
		if (app.prevStateHome === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = app.prevStateHome;
		if (app.prevConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
		else process.env.XDG_CONFIG_HOME = app.prevConfigHome;
		try {
			app.db.close();
		} catch {}
		rmSync(app.dir, { recursive: true, force: true });
	},
	act: async (app, a) => {
		virtualNow += 1000;
		const { db } = app;
		try {
			switch (a.op) {
				case "tick":
					virtualNow += a.deltaMs;
					return { ok: true, now: virtualNow };
				case "scheduleOnce": {
					const res = await schedule(db, {
						from: a.from,
						to: a.to,
						launch: null,
						body: `once-${a.delaySec}`,
						at: `PT${a.delaySec}S`,
						cron: null,
						scheduleLabel: `in ${a.delaySec}s`,
						reportBack: false,
						snooze: a.snooze,
						requestId: a.requestId,
					});
					if (!app.scheduleIds.includes(res.output.id)) app.scheduleIds.push(res.output.id);
					return { ok: true, id: res.output.id, response: res.output.response };
				}
				case "scheduleCron": {
					const res = await schedule(db, {
						from: a.from,
						to: a.to,
						launch: null,
						body: `cron-${a.cron}`,
						at: null,
						cron: a.cron,
						scheduleLabel: `cron ${a.cron}`,
						reportBack: false,
						snooze: a.snooze,
						requestId: a.requestId,
					});
					if (!app.scheduleIds.includes(res.output.id)) app.scheduleIds.push(res.output.id);
					return { ok: true, id: res.output.id, response: res.output.response };
				}
				case "unschedule": {
					const res = unschedule(db, a.by, a.id);
					return { ok: true, response: res.output.response };
				}
				case "fire": {
					const res = fire(db, virtualNow);
					return { ok: true, targets: res.targets, launches: res.launches.length };
				}
				case "archive": {
					recordTx(db, () => markArchived(db, a.sid));
					return { ok: true };
				}
				case "unarchive": {
					recordTx(db, () => markUnarchived(db, a.sid));
					return { ok: true };
				}
			}
		} catch (error) {
			return { ok: false, error: (error as Error).message };
		}
	},
	observe: (app): Snap => {
		const { db } = app;
		const pb = pendingBySession(db);
		const pendingBySess: Record<string, string[]> = {};
		for (const [k, v] of pb) pendingBySess[k] = v.map((x) => x.id);
		const sb = schedulesBySession(db);
		const msgCountBySched: Record<string, number> = {};
		for (const r of db.all("SELECT schedule_id, count(*) AS c FROM messages WHERE schedule_id IS NOT NULL GROUP BY schedule_id")) {
			msgCountBySched[r.schedule_id as string] = Number(r.c);
		}
		// Exercise listSchedules on every step so broken formatting surfaces too.
		listSchedules(db, "s1");
		listSchedules(db, "s2");
		return {
			now: virtualNow,
			nextDue: nextDue(db),
			scheduleIds: [...app.scheduleIds],
			pendingBySess,
			peekCounts: { s1: sb.get("s1")?.length ?? 0, s2: sb.get("s2")?.length ?? 0 },
			archived: { s1: isArchived(db, "s1"), s2: isArchived(db, "s2") },
			msgCountBySched,
			pendingMsgs: { s1: pendingFor(db, "s1").length, s2: pendingFor(db, "s2").length },
		};
	},
});

export default test<Act, ModelState, { sc: typeof schedHost }>({
	id: "swb-schedules",
	maxSteps: 20,
	hosts: { sc: schedHost },
	state: () => ({ oneShotIds: [] }),
	choices(w): Choice<Act>[] {
		const snap = w.snapshots.sc;
		const out: Choice<Act>[] = [
			choice({ op: "tick", deltaMs: 30_000 }, 2),
			choice({ op: "tick", deltaMs: 120_000 }, 3),
			choice({ op: "tick", deltaMs: 3_600_000 }, 2),
			choice({ op: "scheduleOnce", from: "s1", to: "s2", delaySec: 30, requestId: "r1", snooze: false }, 3),
			choice({ op: "scheduleOnce", from: "s1", to: "s2", delaySec: 30, requestId: null, snooze: true }, 2),
			choice({ op: "scheduleCron", from: "s1", to: "s2", cron: "*/5 * * * *", requestId: "r2", snooze: false }, 2),
			choice({ op: "archive", sid: "s1" }, 1),
			choice({ op: "archive", sid: "s2" }, 2),
			choice({ op: "unarchive", sid: "s1" }, 1),
			choice({ op: "unarchive", sid: "s2" }, 2),
		];
		for (const id of snap.scheduleIds) {
			out.push(choice({ op: "unschedule", by: "s1", id }, 2));
			out.push(choice({ op: "unschedule", by: "s2", id }, 1));
		}
		if (snap.nextDue !== null) out.push(choice({ op: "fire" }, 4));
		return out;
	},
	act(w, a) {
		w.hosts.sc.send(a);
	},
	reply(w, sent, rep) {
		const a = sent.action;
		const r = rep as { ok: boolean; id?: string; response?: string };
		if (!r.ok) return;
		if ((a.op === "scheduleOnce" || a.op === "scheduleCron") && r.id) {
			if (a.op === "scheduleOnce" && !w.state.oneShotIds.includes(r.id)) w.state.oneShotIds.push(r.id);
			assert(!String(r.response).includes(clockTime(0)), "schedule-response-no-epoch-zero", `${a.op} returned epoch-0 date: ${r.response}`);
		}
	},
	check(w) {
		const snap = w.snapshots.sc;
		for (const id of w.state.oneShotIds) {
			const c = snap.msgCountBySched[id] ?? 0;
			assert(c <= 1, "one-shot-fires-at-most-once", `one-shot ${id} fired ${c} times`);
		}
		for (const sid of ["s1", "s2"] as const) {
			if (snap.archived[sid]) {
				assert((snap.pendingBySess[sid]?.length ?? 0) === 0, "archived-no-pending-schedules", `archived ${sid} has pending schedules`);
				assert(
					snap.pendingMsgs[sid] === 0,
					"archived-no-pending-messages",
					`archived ${sid} has ${snap.pendingMsgs[sid]} pending messages`,
				);
			}
		}
	},
});
