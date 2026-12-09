import { parseArgs } from "node:util";
import { harness, sessionId } from "@swb/shared";
import { parsed } from "@swb/shared/tools";
import { launchSession, send as sendMessage } from "../coordinate.ts";
import { UsageError } from "../errors.ts";
import { recallBegin, recallMap, recallRead, recallSearch } from "../recall/read.ts";
import { syncAll } from "../recall/search.ts";
import { schedule as scheduleMessage } from "../schedules.ts";
import { openStore } from "../store.ts";
import { humanMove, humanWt } from "../worktree.ts";

// The lines' commands: each prints { output } as JSON, what the calling model reads.

function print(result: unknown): void {
	console.log(JSON.stringify(result));
}

/**
 * What every line's reader runs, bound to the session it was asked about, named as a session argument is: `swb recall
 * begin ID` writes its first message from the question, and `map`, `search`, and `read` are its tools, each taking its
 * arguments as JSON on stdin. The clock's `swb recall sync` keeps the index warm.
 */
export async function recall(args: string[]): Promise<void> {
	const [op, ref, ...rest] = args;
	const id = ref && sessionId(ref);
	if (op === "sync" && !id) {
		syncAll(openStore());
		return;
	}
	if (!id || rest.length > 0 || (op !== "begin" && op !== "map" && op !== "search" && op !== "read"))
		throw new UsageError("recall: begin|map|search|read ID | sync");
	const input = JSON.parse((await Bun.stdin.text()) || "{}") as unknown;
	const db = openStore();
	if (op === "begin") {
		const { question } = input as { question?: unknown };
		if (typeof question !== "string") throw new UsageError('recall begin: {"question": "…"} on stdin');
		print(recallBegin(db, id, question));
	} else if (op === "map") print(recallMap(db, id, parsed("recall_map", input)));
	else if (op === "search") print(recallSearch(db, id, parsed("recall_search", input)));
	else print(recallRead(db, id, parsed("recall_read", input)));
}

export async function send(args: string[]): Promise<void> {
	const { values } = parseArgs({
		args,
		options: {
			from: { type: "string" },
			to: { type: "string" },
			"report-back": { type: "boolean", default: false },
			"request-id": { type: "string" },
			cancel: { type: "boolean", default: false },
		},
	});
	if (!values.from || !values.to) throw new UsageError("send: --from and --to are required");
	const body = values.cancel ? "" : await Bun.stdin.text();
	print(
		await sendMessage(openStore(), {
			from: values.from,
			to: values.to,
			body,
			reportBack: values["report-back"],
			requestId: values["request-id"] ?? null,
			kind: values.cancel ? "cancel" : "message",
		}),
	);
}

export async function launch(args: string[]): Promise<void> {
	const { values } = parseArgs({
		args,
		options: {
			harness: { type: "string" },
			effort: { type: "string" },
			agent: { type: "string" },
			cwd: { type: "string" },
			from: { type: "string" },
			title: { type: "string" },
			group: { type: "string" },
			"no-group": { type: "boolean", default: false },
			model: { type: "string" },
			"report-back": { type: "boolean", default: false },
			at: { type: "string" },
			cron: { type: "string" },
			"schedule-label": { type: "string" },
			"request-id": { type: "string" },
		},
	});
	const db = openStore();
	const preset = {
		harness: values.harness ? harness(values.harness) : null,
		model: values.model ?? null,
		effort: values.effort ?? null,
		agent: values.agent ?? null,
	};
	const briefing = await Bun.stdin.text();
	const group = groupOf(values.group, values["no-group"]);
	if (values.at === undefined && values.cron === undefined && values["schedule-label"] === undefined) {
		print(
			await launchSession(db, {
				from: values.from ?? null,
				...preset,
				briefing,
				cwd: values.cwd ?? null,
				title: values.title ?? null,
				group,
				reportBack: values["report-back"],
				scheduled: null,
			}),
		);
		return;
	}
	if (!values.from || values.title === undefined)
		throw new UsageError("launch: --at, --cron, and --schedule-label need --from and --title");
	const result = await scheduleMessage(db, {
		from: values.from,
		to: null,
		launch: { ...preset, cwd: values.cwd ?? null, title: values.title, group },
		body: briefing,
		at: values.at ?? null,
		cron: values.cron ?? null,
		scheduleLabel: values["schedule-label"] ?? "",
		reportBack: values["report-back"],
		snooze: false,
		requestId: values["request-id"] ?? null,
	});
	print(result);
}

export async function schedule(args: string[]): Promise<void> {
	const { values } = parseArgs({
		args,
		options: {
			from: { type: "string" },
			to: { type: "string" },
			at: { type: "string" },
			cron: { type: "string" },
			"schedule-label": { type: "string" },
			"report-back": { type: "boolean", default: false },
			snooze: { type: "boolean", default: false },
			"request-id": { type: "string" },
		},
	});
	if (!values.from || values["schedule-label"] === undefined) throw new UsageError("schedule: --from and --schedule-label are required");
	const result = await scheduleMessage(openStore(), {
		from: values.from,
		to: values.to ?? null,
		launch: null,
		body: await Bun.stdin.text(),
		at: values.at ?? null,
		cron: values.cron ?? null,
		scheduleLabel: values["schedule-label"],
		reportBack: values["report-back"],
		snooze: values.snooze,
		requestId: values["request-id"] ?? null,
	});
	print(result);
}

/** A launch's Group: named, none (--no-group), or omitted to keep the launcher's. */
function groupOf(name: string | undefined, none: boolean): string | null | undefined {
	if (name !== undefined && none) throw new UsageError("--group and --no-group conflict");
	return none ? null : name;
}

/**
 * Moves a session to another directory:
 * - Slash command (`--from ID --defer [--stop-host] DIR`): schedules an idle move and prints JSON.
 * - CLI (`swb move ID DIR`): moves immediately and prints a plain message.
 */
export async function move(args: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args,
		options: {
			from: { type: "string" },
			defer: { type: "boolean", default: false },
			"stop-host": { type: "boolean", default: false },
		},
		allowPositionals: true,
	});
	const db = openStore();
	if (values.from) {
		const dir = positionals[0];
		if (!dir) throw new UsageError("move: DIR is required");
		print(await humanMove(db, values.from, dir, { defer: values.defer, stopHost: values["stop-host"] }));
		return;
	}
	const [id, dir] = positionals;
	if (!id || !dir) throw new UsageError("move: ID and DIR are required");
	const result = await humanMove(db, id, dir);
	console.log(result.text);
}

/** Human /wt slash command: `swb wt --from ID [--defer] [--stop-host]`, raw argument string on stdin. */
export async function wtSlash(args: string[]): Promise<void> {
	const { values } = parseArgs({
		args,
		options: {
			from: { type: "string" },
			defer: { type: "boolean", default: false },
			"stop-host": { type: "boolean", default: false },
		},
	});
	if (!values.from) throw new UsageError("wt: --from ID is required");
	const rawInput = await Bun.stdin.text();
	print(await humanWt(openStore(), values.from, rawInput, { defer: values.defer, stopHost: values["stop-host"] }));
}
