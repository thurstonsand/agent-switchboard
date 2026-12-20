import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type Conversation, type Entry, forest, lines, type Part, type Subagent, textOf } from "./conversation.ts";

type ClaudeBlock = {
	type?: string;
	thinking?: string;
	id?: string;
	name?: string;
	input?: unknown;
	tool_use_id?: string;
	content?: unknown;
};
type ClaudeEntry = {
	type?: string;
	subtype?: string;
	uuid?: string;
	parentUuid?: string | null;
	logicalParentUuid?: string;
	compactMetadata?: {
		preservedMessages?: { anchorUuid: string; uuids: string[] };
		preservedSegment?: { anchorUuid: string; headUuid: string; tailUuid: string };
	};
	timestamp?: string;
	isSidechain?: boolean;
	isMeta?: boolean;
	isCompactSummary?: boolean;
	isApiErrorMessage?: boolean;
	message?: { role: string; content: unknown };
};

/** What Claude Code writes as the user's message when Esc stops a turn. */
const CLAUDE_STOPPED = "[Request interrupted by user";

function entry(e: ClaudeEntry): Pick<Entry, "role" | "parts" | "ending"> {
	if ((e.type !== "user" && e.type !== "assistant") || !e.message) return { role: "context", parts: [], ending: null };
	const body = textOf(e.message.content).trim();
	const text: Part[] = body === "" ? [] : [{ type: "text", text: body }];
	const blocks = Array.isArray(e.message.content) ? (e.message.content as ClaudeBlock[]) : [];
	if (e.isApiErrorMessage) return { role: "agent", parts: [], ending: { kind: "error", message: body.replace(/^API Error: /, "") } };
	if (e.type === "assistant") {
		const thinking = blocks.flatMap((b): Part[] => (b.type === "thinking" && b.thinking ? [{ type: "thinking", text: b.thinking }] : []));
		const calls = blocks.flatMap((b): Part[] =>
			b.type === "tool_use" ? [{ type: "call", id: b.id ?? null, name: b.name ?? "tool", args: b.input }] : [],
		);
		return { role: e.isMeta ? "context" : "agent", parts: [...thinking, ...text, ...calls], ending: null };
	}
	if (e.isCompactSummary) return { role: "compaction", parts: text, ending: null };
	if (body.startsWith(CLAUDE_STOPPED)) return { role: "user", parts: [], ending: { kind: "stopped" } };
	const results = blocks.flatMap((b): Part[] =>
		b.type === "tool_result" ? [{ type: "result", id: b.tool_use_id ?? null, text: textOf(b.content) }] : [],
	);
	// Claude Code wraps its own commands and reminders in tags; only what was typed or answered is the user's.
	if (e.isMeta || body.startsWith("<")) return { role: "context", parts: [...text, ...results], ending: null };
	return { role: text.length === 0 && results.length > 0 ? "tool" : "user", parts: [...text, ...results], ending: null };
}

/** Older compactions name a contiguous range. Newer ones list the kept messages in resume order. */
function preserved(meta: ClaudeEntry["compactMetadata"], byId: Map<string, Entry>) {
	if (meta?.preservedMessages) return meta.preservedMessages;
	const segment = meta?.preservedSegment;
	if (!segment) return;
	const uuids: string[] = [];
	for (let e = byId.get(segment.tailUuid); e; e = e.parent === null ? undefined : byId.get(e.parent)) {
		uuids.push(e.ref);
		if (e.ref === segment.headUuid) return { anchorUuid: segment.anchorUuid, uuids: uuids.reverse() };
	}
}

/** Insert the kept messages after the boundary (prefix) or summary (suffix), before its existing children. */
function splicePreserved(byId: Map<string, Entry>, { anchorUuid, uuids }: { anchorUuid: string; uuids: string[] }, logical: string | null) {
	const anchor = byId.get(anchorUuid);
	const tail = uuids.at(-1);
	const kept = new Set(uuids);
	if (!anchor || !tail || kept.size !== uuids.length) return logical;
	for (let e: Entry | undefined = anchor; e; e = e.parent === null ? undefined : byId.get(e.parent)) {
		if (kept.has(e.ref)) return logical;
	}
	const messages: Entry[] = [];
	for (const uuid of uuids) {
		const message = byId.get(uuid);
		if (!message) return logical;
		messages.push(message);
	}
	// A prefix's logical parent is its own tail. Keep the history preceding it instead.
	if (logical && kept.has(logical)) logical = messages[0]?.parent ?? null;
	for (const e of byId.values()) if (e.parent === anchorUuid && !kept.has(e.ref)) e.parent = tail;
	let previous = anchorUuid;
	for (const message of messages) {
		message.parent = previous;
		previous = message.ref;
	}
	return logical;
}

/**
 * Claude Code: entries link by parentUuid, and a compaction's boundary by logicalParentUuid to the history it
 * summarized. The session continues from the last leaf, not simply the last line: a conversation Claude Code writes as
 * it exits can come out of order, a branch of its attachments last. Refs are a uuid's first 8 characters, or all of it
 * where two share them. A subagent's own transcript holds only its sidechain.
 */
export function readClaude(path: string, sidechain = false): Conversation {
	const raw = (lines(path) as (ClaudeEntry & { uuid: string })[]).filter((e) => e.uuid && Boolean(e.isSidechain) === sidechain);
	const heads = new Map<string, number>();
	for (const { uuid } of raw) heads.set(uuid.slice(0, 8), (heads.get(uuid.slice(0, 8)) ?? 0) + 1);
	const boundaries = new Map<Entry, ClaudeEntry>();
	const physical = raw.map((e): Entry => {
		const record = { ref: e.uuid, parent: e.parentUuid ?? null, at: e.timestamp ?? null, ...entry(e) };
		if (e.subtype === "compact_boundary") boundaries.set(record, e);
		return record;
	});
	const byId = forest(physical);
	for (const [boundary, { logicalParentUuid, compactMetadata }] of boundaries) {
		if (byId.get(boundary.ref) !== boundary) continue;
		const keep = preserved(compactMetadata, byId);
		const logical = keep ? splicePreserved(byId, keep, logicalParentUuid ?? null) : logicalParentUuid;
		// A compacted sidechain can retain the very messages its boundary points to, below that boundary.
		if (!logical || !byId.has(logical)) continue;
		let ancestor = byId.get(logical);
		while (ancestor && ancestor !== boundary) ancestor = ancestor.parent === null ? undefined : byId.get(ancestor.parent);
		if (!ancestor) boundary.parent = logical;
	}
	const ref = (uuid: string) => (heads.get(uuid.slice(0, 8)) === 1 ? uuid.slice(0, 8) : uuid);
	const entries = [...byId.values()];
	for (const e of entries) {
		e.ref = ref(e.ref);
		e.parent = e.parent && byId.has(e.parent) ? ref(e.parent) : null;
	}
	const parents = new Set(entries.map((e) => e.parent));
	return { entries, leaf: entries.findLast((e) => !parents.has(e.ref))?.ref ?? null, subagents: sidechain ? [] : claudeSubagents(path) };
}

/** session_recall's own readers are swb's, not the session's work. */
const READER_TYPE = "swb:reader";

/** Claude Code keeps each subagent's transcript beside the session's, with its type and task in a sidecar. */
export function claudeSubagents(path: string): Subagent[] {
	const dir = join(dirname(path), basename(path, ".jsonl"), "subagents");
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.sort()
		.flatMap((name) => {
			const id = /^agent-(.+)\.jsonl$/.exec(name)?.[1];
			if (!id) return [];
			const sidecar = join(dir, `agent-${id}.meta.json`);
			let meta: { agentType?: string; description?: string } = {};
			if (existsSync(sidecar)) {
				try {
					meta = JSON.parse(readFileSync(sidecar, "utf8")) as { agentType?: string; description?: string };
				} catch (error) {
					if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
			}
			if (meta.agentType === READER_TYPE) return [];
			return [{ id, label: meta.description ?? meta.agentType ?? id, path: join(dir, name) }];
		});
}

/**
 * The permission mode the transcript last recorded (`default`, `auto`, ...), which no mod event names. Claude Code
 * records it with each prompt, and now and then on a line of its own.
 */
export function claudePermissionMode(path: string): string | null {
	const raw = readFileSync(path, "utf8").split("\n").reverse();
	let seenNonEmpty = false;
	for (const line of raw) {
		if (line === "") continue;
		const isLastLine = !seenNonEmpty;
		seenNonEmpty = true;
		if (!line.includes('"permissionMode"')) continue;
		try {
			const mode = (JSON.parse(line) as { permissionMode?: string }).permissionMode;
			if (mode) return mode;
		} catch (error) {
			if (isLastLine && error instanceof SyntaxError) continue;
			throw error;
		}
	}
	return null;
}

/** The session's latest given name (`--name`, `/rename`), else the latest title Claude Code generated for it. */
export function claudeTitle(path: string): string | null {
	let custom: string | null = null;
	let ai: string | null = null;
	for (const entry of lines(path) as { type?: string; aiTitle?: string; customTitle?: string }[]) {
		if (entry.type === "custom-title" && entry.customTitle) custom = entry.customTitle;
		else if (entry.type === "ai-title" && entry.aiTitle) ai = entry.aiTitle;
	}
	return custom ?? ai;
}
