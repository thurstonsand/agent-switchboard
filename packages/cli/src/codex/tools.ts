import { parseArgs } from "node:util";
import type { Db } from "@swb/shared";
import { parsed, READER_PROMPT, readerToolsAsJson, reply, TOOLS, type ToolName, type ToolResult } from "@swb/shared/tools";
import { askUser, launchSession, list, send, show, showFile, update } from "../coordinate.ts";
import { SwbError, UsageError } from "../errors.ts";
import { recallBegin, recallRead, recallSearch } from "../recall/read.ts";
import { search } from "../recall/search.ts";
import { listSchedules, schedule, unschedule } from "../schedules.ts";
import { openStore } from "../store.ts";
import { moveSession, worktreeCheckout, worktreeFork, worktreeList, worktreeMerge, worktreeRebranch, worktreeRemove } from "../worktree.ts";
import { CodexClient } from "./client.ts";
import { codexSocket, READER_SOURCE } from "./host.ts";

// The Codex line's tools, as the clock's server (serve.ts) runs them for the app-server that swb's Codex host runs. Codex puts the calling
// thread in every tools/call's _meta, so the sender is the caller's own session, never a tool argument.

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
			return ask(db, from, a.session, a.question, signal);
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
	if (!callId) throw new SwbError("swb: Codex gave this call no id");
	return callId;
}

/**
 * A reader runs as Codex runs its own read-only agents, like its guardian reviewer: its usual base prompt and shell,
 * under a read-only sandbox that never asks for approval, without what reaches past this machine, asks the person,
 * or starts other agents.
 */
const READER_CONFIG = {
	"features.goals": false,
	"tools.experimental_request_user_input.enabled": false,
	"features.request_permissions_tool": false,
	"features.plugins": false,
	"features.apps": false,
	"features.tool_suggest": false,
	"features.image_generation": false,
	web_search: "disabled",
	"agents.enabled": false,
	"features.multi_agent": false,
	"features.multi_agent_v2": false,
};

/**
 * A private, non-persistent turn on the caller's own authenticated app-server. It runs until it answers, or until
 * the caller stops waiting: Codex cancels the call, the caller's turn ends, or either connection closes.
 */
async function ask(db: Db, from: string, session: string, question: string, cancelled: AbortSignal): Promise<ToolResult<"session_recall">> {
	const row = db.get("SELECT tmux_session FROM runtimes WHERE session_id = ?", from);
	if (!row) throw new SwbError("session_recall: the caller has no running Codex host");
	const client = await CodexClient.connect(codexSocket(row.tmux_session as string), "swb-reader");
	let threadId: string | null = null;
	let turnId: string | null = null;
	let final = "";
	const completed = Promise.withResolvers<string>();
	// A startup failure or closed socket must not leave the eventual completion unhandled.
	void completed.promise.catch(() => {});
	const stop = (why: string) => completed.reject(new SwbError(`session_recall: ${why}`));
	client.onClose(() => stop("the caller's app-server closed"));
	cancelled.addEventListener("abort", () => stop("cancelled"), { once: true });
	client.onRequest(({ method, params }) => {
		if (method !== "item/tool/call" || params.threadId !== threadId) return undefined;
		try {
			const result =
				params.tool === "recall_search"
					? recallSearch(db, session, parsed("recall_search", params.arguments))
					: params.tool === "recall_read"
						? recallRead(db, session, parsed("recall_read", params.arguments))
						: null;
			if (!result) throw new SwbError(`reader: unknown tool ${params.tool}`);
			return { contentItems: [{ type: "inputText", text: result.text }], success: true };
		} catch (error) {
			return { contentItems: [{ type: "inputText", text: (error as Error).message }], success: false };
		}
	});
	client.onNotification(({ method, params }) => {
		// Every connection hears each thread's status. The call is part of the caller's turn, so an idle caller isn't waiting.
		if (method === "thread/status/changed" && params.threadId === from && (params.status as { type: string }).type !== "active")
			stop("the caller's turn ended");
		if (params.threadId !== threadId) return;
		if (method === "turn/started") turnId = (params.turn as { id: string }).id;
		if (method === "item/completed") {
			const item = params.item as { type: string; text?: string };
			if (item.type === "agentMessage") final = item.text ?? "";
		}
		if (method === "turn/completed") {
			const turn = params.turn as { status: string; error?: { message: string } };
			if (turn.status === "completed") completed.resolve(final);
			else stop(`reader ${turn.status}: ${turn.error?.message ?? "no answer"}`);
		}
	});
	const request = <T>(method: string, params: unknown) =>
		Promise.race([client.request<T>(method, params), completed.promise as Promise<never>]);
	try {
		if (cancelled.aborted) stop("cancelled");
		const { thread: caller } = await request<{
			thread: { cwd: string; model: string | null; modelProvider: string; status: { type: string } };
		}>("thread/read", { threadId: from });
		if (!caller.model) throw new SwbError("session_recall: the caller's model is unknown");
		if (caller.status.type !== "active") stop("the caller's turn ended");
		const cwd = caller.cwd;
		// Tables merge across config layers, so each of the person's MCP servers is switched off by name.
		const { config } = await request<{ config: { mcp_servers?: Record<string, unknown> } }>("config/read", { cwd });
		const servers = Object.keys(config.mcp_servers ?? {}).map((name) => [`mcp_servers.${name}.enabled`, false]);
		const started = await request<{ thread: { id: string } }>("thread/start", {
			ephemeral: true,
			threadSource: READER_SOURCE,
			model: caller.model,
			modelProvider: caller.modelProvider,
			cwd,
			sandbox: "read-only",
			approvalPolicy: "never",
			developerInstructions: READER_PROMPT,
			config: { ...READER_CONFIG, ...Object.fromEntries(servers) },
			dynamicTools: readerToolsAsJson(),
		});
		threadId = started.thread.id;
		const { turn } = await request<{ turn: { id: string } }>("turn/start", {
			threadId,
			input: [{ type: "text", text: recallBegin(db, session, question).text }],
		});
		turnId = turn.id;
		const text = await completed.promise;
		if (!text) throw new SwbError("session_recall: reader returned no final message");
		return reply(text);
	} finally {
		try {
			await Promise.race([
				(async () => {
					// An empty turn id interrupts whatever the reader is running, even a turn not yet reported.
					if (threadId) await client.request("turn/interrupt", { threadId, turnId: turnId ?? "" }).catch(() => {});
					if (threadId) await client.request("thread/backgroundTerminals/clean", { threadId }).catch(() => {});
					if (threadId) await client.request("thread/unsubscribe", { threadId }).catch(() => {});
				})(),
				Bun.sleep(1000),
			]);
		} finally {
			client.close();
		}
	}
}

/**
 * `swb __call TOOL --from ID [--call-id ID]`, the arguments as JSON on stdin: one call from a Codex session, which the
 * clock's server runs in a process of its own, and stops with SIGTERM when Codex stops waiting for it.
 */
export async function callCommand(args: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		options: { from: { type: "string" }, "call-id": { type: "string" } },
		allowPositionals: true,
	});
	const [name] = positionals;
	if (!name || !values.from) throw new UsageError("__call: TOOL and --from ID are required");
	if (!Object.hasOwn(TOOLS, name)) throw new UsageError(`__call: no tool ${name}`);
	const stopped = new AbortController();
	process.once("SIGTERM", () => stopped.abort());
	const result = await callTool(
		name as ToolName,
		JSON.parse(await Bun.stdin.text()),
		values.from,
		values["call-id"] ?? null,
		stopped.signal,
	);
	console.log(JSON.stringify(result));
}
