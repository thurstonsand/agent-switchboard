import { parseArgs } from "node:util";
import { parsed, TOOLS, type ToolName, type ToolResult } from "@swb/shared/tools";
import { askCodex } from "./codex/tools.ts";
import { askUser, launchSession, list, send, show, showFile, update } from "./coordinate.ts";
import { SwbError, UsageError } from "./errors.ts";
import { search } from "./recall/search.ts";
import { listSchedules, schedule, unschedule } from "./schedules.ts";
import { openStore } from "./store.ts";
import { moveSession, worktreeCheckout, worktreeFork, worktreeList, worktreeMerge, worktreeRebranch, worktreeRemove } from "./worktree.ts";

// swb's tools, as the clock's server (serve.ts) runs them, each call in a process of its own. The sender is the
// caller's own session, as its harness names it, never a tool argument.

export async function callTool(
	name: ToolName,
	args: unknown,
	from: string,
	callId: string | null,
	signal: AbortSignal,
): Promise<ToolResult> {
	const db = openStore();
	switch (name) {
		case "session_list":
			parsed(name, args);
			return list(db, from);
		case "session_send_message": {
			const a = parsed(name, args);
			return send(db, {
				from,
				to: a.session,
				body: a.message,
				reportBack: a.report_back,
				requestId: callId,
				kind: "message",
			});
		}
		case "session_launch": {
			const a = parsed(name, args);
			if (a.at !== undefined || a.cron !== undefined || a.schedule_label !== undefined)
				return schedule(db, {
					from,
					to: null,
					launch: {
						harness: a.harness ?? null,
						model: a.model ?? null,
						effort: a.effort ?? null,
						agent: a.agent ?? null,
						cwd: a.cwd ?? null,
						title: a.title,
						group: a.group,
					},
					body: a.briefing,
					at: a.at ?? null,
					cron: a.cron ?? null,
					scheduleLabel: a.schedule_label ?? "",
					reportBack: a.report_back,
					snooze: false,
					requestId: callerId(callId),
				});
			return launchSession(db, {
				from,
				harness: a.harness ?? null,
				model: a.model ?? null,
				effort: a.effort ?? null,
				agent: a.agent ?? null,
				briefing: a.briefing,
				cwd: a.cwd ?? null,
				title: a.title,
				group: a.group,
				reportBack: a.report_back,
				scheduled: null,
			});
		}
		case "session_schedule": {
			const a = parsed(name, args);
			return schedule(db, {
				from,
				to: a.session ?? null,
				launch: null,
				body: a.message,
				at: a.at ?? null,
				cron: a.cron ?? null,
				scheduleLabel: a.schedule_label,
				reportBack: a.report_back ?? false,
				snooze: a.snooze ?? false,
				requestId: callerId(callId),
			});
		}
		case "session_list_schedules":
			parsed(name, args);
			return listSchedules(db, from);
		case "session_unschedule":
			return unschedule(db, from, parsed(name, args).schedule);
		case "swb_show_session": {
			const a = parsed(name, args);
			return show(db, from, a.session, a.view ?? null);
		}
		case "swb_show_file": {
			const a = parsed(name, args);
			return showFile(db, from, a.path, a.line ?? 1);
		}
		case "session_search": {
			const a = parsed(name, args);
			return search(db, from, a.query, a.limit);
		}
		case "session_recall": {
			const a = parsed(name, args);
			return askCodex(db, from, a.session, a.question, signal);
		}
		case "swb_update_session": {
			const a = parsed(name, args);
			return update(db, from, a.session ?? from, a);
		}
		case "swb_ask_user":
			parsed(name, args);
			return askUser(db, from);
		case "swb_move_session": {
			const a = parsed(name, args);
			return moveSession(db, from, a.cwd);
		}
		case "swb_worktree_list":
			return worktreeList(db, from, parsed(name, args));
		case "swb_worktree_fork":
			return worktreeFork(db, from, parsed(name, args));
		case "swb_worktree_checkout":
			return worktreeCheckout(db, from, parsed(name, args));
		case "swb_worktree_merge":
			return worktreeMerge(db, from, parsed(name, args));
		case "swb_worktree_remove":
			return worktreeRemove(db, from, parsed(name, args));
		case "swb_worktree_rebranch":
			return worktreeRebranch(db, from, parsed(name, args));
	}
}

/** A schedule's request id: a retried call must not schedule twice, which only the call's id can tell. */
function callerId(callId: string | null): string {
	if (!callId) throw new SwbError("swb: the harness gave this call no id");
	return callId;
}

const RECORD_WAIT_MS = 5000;

/**
 * Waits for the caller's running turn to be recorded. A Codex host hears of a turn on its own connection, so a call can
 * get here first; idle would then read as Esc having ended the turn, and a move or reload would drop the rest of it. An
 * Esc that did end it is never recorded as a turn, so the wait runs out and the call goes on.
 */
async function turnRecorded(from: string): Promise<void> {
	const db = openStore();
	const deadline = Date.now() + RECORD_WAIT_MS;
	while (Date.now() < deadline && db.get("SELECT phase FROM sessions WHERE session_id = ?", from)?.phase === "idle") await Bun.sleep(20);
}

/**
 * `swb __call TOOL --from ID|--host NAME [--mid-turn] [--call-id ID]`, the arguments as JSON on stdin: one call from a session, or
 * from whichever session a tmux session runs, which the clock's server runs in a process of its own, and stops with
 * SIGTERM when the harness stops waiting for it.
 */
export async function callCommand(args: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		options: {
			from: { type: "string" },
			host: { type: "string" },
			"mid-turn": { type: "boolean", default: false },
			"call-id": { type: "string" },
		},
		allowPositionals: true,
	});
	const [name] = positionals;
	if (!name || !(values.from || values.host)) throw new UsageError("__call: TOOL and --from ID or --host NAME are required");
	if (!Object.hasOwn(TOOLS, name)) throw new UsageError(`__call: no tool ${name}`);
	const from =
		values.from ??
		(openStore().get("SELECT session_id FROM runtimes WHERE tmux_session = ?", values.host as string)?.session_id as string | undefined);
	if (!from) throw new SwbError(`no session runs in ${values.host}`);
	if (values["mid-turn"]) await turnRecorded(from);
	const stopped = new AbortController();
	// Only a recall can stop partway; any other call dies with the signal, before or after it acted.
	if (name === "session_recall") process.once("SIGTERM", () => stopped.abort());
	const result = await callTool(name as ToolName, JSON.parse(await Bun.stdin.text()), from, values["call-id"] ?? null, stopped.signal);
	console.log(JSON.stringify(result));
}
