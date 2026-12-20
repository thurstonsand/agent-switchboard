import type { Db, Harness } from "@swb/shared";
import { harnessName } from "@swb/shared/mailbox";
import { parsed, type ReaderResult, type ToolArgs } from "@swb/shared/tools";
import { displayName, sessionState } from "../derive.ts";
import { SwbError } from "../errors.ts";
import { activePath, type Conversation, type Entry, pathTo } from "../transcripts/conversation.ts";
import { locateTranscript, readConversation } from "../transcripts/read.ts";
import { parseQuery } from "./query.ts";
import { filePatterns, stamp as localStamp, matches } from "./search.ts";
import { openRecall } from "./store.ts";
import { fileCheckpoint, syncSessions } from "./sync.ts";

// What session_recall's reader works with, the same in every harness: a fixed-size overview header, paginated
// structural maps on demand, search within the session, and reading entries by ref along their branch.

const EXCERPT = 160;
const PAGE_MAX = 50 * 1024;
const MAP_PAGE_MAX = 32_000;
const MAP_LIMIT_DEFAULT = 40;
const TRIMMED_MAX = 300;
const HITS = 20;

type Target = {
	id: string;
	harness: Harness;
	cwd: string;
	title: string;
	transcript: string;
	located: string;
	checkpoint: { size: number; mtime: number } | null;
	conversation: Conversation;
};

type ConversationIndex = {
	conversation: Conversation;
	byRef: Map<string, Entry>;
	active: Entry[];
	/** Active-branch entry ref -> ref of the prompt starting its turn, or null if before the first prompt. */
	activeTurnByRef: Map<string, string | null>;
	entrySizes: Map<string, number>;
};

type TurnItem =
	| { kind: "turn"; ref: string; at: string | null; count: number; text: string }
	| { kind: "compaction" | "branch"; ref: string; at: string | null; size: number };

type AbandonedBranch = {
	startRef: string;
	parentRef: string | null;
	leafRef: string;
	leaves: number;
	count: number;
	lastAt: string | null;
	prompt: string | null;
};

function target(db: Db, id: string): Target {
	const row = db.get("SELECT harness, cwd, transcript FROM sessions WHERE session_id = ?", id);
	if (!row) throw new SwbError(`no session ${id}`);
	const harness = row.harness as Harness;
	const transcript = row.transcript as string;
	const located = locateTranscript(transcript, harness);
	const checkpoint = fileCheckpoint(located);
	const conversation = readConversation(located, harness);
	return {
		id,
		harness,
		cwd: row.cwd as string,
		title: displayName(sessionState(db, id)),
		transcript,
		located,
		checkpoint,
		conversation,
	};
}

const SUB = /^sub:([^/]+)\/(.*)$/;

/** The conversation a ref is in: the session's, or a subagent's under sub:<id>/. */
function conversationOf(t: Target, ref: string | undefined): { conversation: Conversation; prefix: string; ref: string | undefined } {
	const sub = ref === undefined ? null : SUB.exec(ref);
	if (!sub) return { conversation: t.conversation, prefix: "", ref };
	const subagent = t.conversation.subagents.find((s) => s.id === sub[1]);
	if (!subagent) throw new SwbError(`no subagent ${sub[1]}; recall_map with section "subagents" lists them`);
	return { conversation: readConversation(subagent.path, t.harness, true), prefix: `sub:${subagent.id}/`, ref: sub[2] || undefined };
}

function indexConversation(conversation: Conversation): ConversationIndex {
	const byRef = new Map<string, Entry>();
	for (const e of conversation.entries) byRef.set(e.ref, e);
	const active = pathTo(byRef, conversation.leaf);
	const activeTurnByRef = new Map<string, string | null>();
	let currentPrompt: string | null = null;
	for (const e of active) {
		if (isPrompt(e)) currentPrompt = e.ref;
		activeTurnByRef.set(e.ref, currentPrompt);
	}
	return { conversation, byRef, active, activeTurnByRef, entrySizes: new Map() };
}

function childrenOf(entries: Entry[]): Map<string | null, Entry[]> {
	const children = new Map<string | null, Entry[]>();
	for (const e of entries) {
		let list = children.get(e.parent);
		if (!list) {
			list = [];
			children.set(e.parent, list);
		}
		list.push(e);
	}
	return children;
}

function find(idx: ConversationIndex, ref: string): Entry {
	const exact = idx.byRef.get(ref);
	if (exact) return exact;
	const found = idx.conversation.entries.filter((e) => e.ref.startsWith(ref));
	if (found.length === 1) return found[0] as Entry;
	throw new SwbError(found.length === 0 ? `no entry ${ref}` : `${ref} names ${found.length} entries; give more of it`);
}

const stamp = (at: string | null) => (at ? localStamp(Date.parse(at)) : "");
const oneLine = (text: string, max: number) => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};
const textOf = (e: Entry) =>
	e.parts
		.flatMap((p) => (p.type === "text" ? [p.text] : []))
		.join("\n")
		.trim();
const isPrompt = (e: Entry) => e.role === "user" && textOf(e) !== "";
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function entrySize(idx: ConversationIndex, e: Entry): number {
	const cached = idx.entrySizes.get(e.ref);
	if (cached !== undefined) return cached;
	const measured = render(e, "full").length;
	idx.entrySizes.set(e.ref, measured);
	return measured;
}

/** The active branch's turns as prompts start them, and compactions or branch summaries where they fall. */
function activeItems(path: Entry[]): TurnItem[] {
	const items: TurnItem[] = [];
	let turn: { ref: string; at: string | null; count: number; text: string } | null = null;
	const close = () => {
		if (turn) items.push({ kind: "turn", ...turn });
		turn = null;
	};
	for (const e of path) {
		if (isPrompt(e)) {
			close();
			turn = { ref: e.ref, at: e.at, count: 0, text: textOf(e) };
		}
		if (e.role === "compaction" || e.role === "branch") {
			close();
			items.push({ kind: e.role, ref: e.ref, at: e.at, size: textOf(e).length });
		}
		if (turn) turn.count++;
	}
	close();
	return items;
}

/** Rewinds the session left: each branch off the active one that says something, traversed iteratively in O(N). */
function abandonedBranches(idx: ConversationIndex): AbandonedBranch[] {
	const children = childrenOf(idx.conversation.entries);
	const active = idx.activeTurnByRef;
	const branches: AbandonedBranch[] = [];
	for (const start of idx.conversation.entries) {
		if (active.has(start.ref) || (start.parent !== null && !active.has(start.parent))) continue;
		let count = 0;
		let hasSaid = false;
		let prompt: string | null = null;
		let lastAt = "";
		let leaves = 0;
		let leafRef = start.ref;
		const stack: Entry[] = [start];
		while (stack.length > 0) {
			const cur = stack.pop() as Entry;
			count++;
			const body = cur.role === "user" || cur.role === "agent" ? textOf(cur) : "";
			if (body !== "") {
				hasSaid = true;
				if (prompt === null && cur.role === "user") prompt = body;
			}
			const at = cur.at ?? "";
			if (at >= lastAt) lastAt = at;
			const kids = children.get(cur.ref);
			if (!kids || kids.length === 0) {
				leaves++;
				leafRef = cur.ref;
			} else {
				for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i] as Entry);
			}
		}
		if (!hasSaid) continue;
		branches.push({
			startRef: start.ref,
			parentRef: start.parent,
			leafRef,
			leaves,
			count,
			lastAt: lastAt || null,
			prompt,
		});
	}
	return branches;
}

/** session_recall's first message to its reader: the question and a fixed-size overview with active anchors. */
export function recallBegin(db: Db, id: string, question: string): ReaderResult {
	const t = target(db, id);
	const idx = indexConversation(t.conversation);
	const path = idx.active;
	const first = path[0];
	const last = path.at(-1);
	const items = activeItems(path);
	const turnCount = items.filter((item) => item.kind === "turn").length;
	const compactionCount = items.filter((item) => item.kind === "compaction").length;
	const branchSummaryCount = items.filter((item) => item.kind === "branch").length;
	const abandonedCount = abandonedBranches(idx).length;
	const subagentCount = t.conversation.subagents.length;

	const anchors: string[] = [];
	if (first) anchors.push(`first ${first.ref}`);
	const lastSummary = items.findLast((item) => item.kind === "compaction" || item.kind === "branch");
	if (lastSummary) {
		const summaryAt = path.findIndex((e) => e.ref === lastSummary.ref);
		const after = summaryAt === -1 ? 0 : path.length - 1 - summaryAt;
		anchors.push(`last ${lastSummary.kind === "compaction" ? "compaction" : "branch summary"} ${lastSummary.ref} (${after} entries after)`);
	}
	const lastTurn = items.findLast((item) => item.kind === "turn");
	if (lastTurn) anchors.push(`last turn ${lastTurn.ref} (${lastTurn.count} entries)`);
	if (last) anchors.push(`last entry ${last.ref}`);

	const structure = [
		plural(turnCount, "active turn"),
		plural(compactionCount, "compaction"),
		...(branchSummaryCount > 0 ? [plural(branchSummaryCount, "branch summary", "branch summaries")] : []),
		plural(abandonedCount, "abandoned branch", "abandoned branches"),
		plural(subagentCount, "subagent"),
	].join(", ");

	const text = [
		`Question about session ${id}:`,
		"",
		question.trim(),
		"",
		"---",
		`The session: "${t.title}", ${harnessName(t.harness)}, in ${t.cwd}; ${t.conversation.entries.length} entries${path.length !== t.conversation.entries.length ? ` (${path.length} active)` : ""}${first ? `, ${stamp(first.at)} to ${stamp(last?.at ?? null)}` : ""}.`,
		`Structure: ${structure}.`,
		`Active anchors: ${anchors.length > 0 ? anchors.join(", ") : "none yet"}.`,
		"",
		"Refs name entries (subagents under sub:<id>/). recall_map browses turns, compactions, abandoned branches, and subagents in pages.",
	].join("\n");
	return { text };
}

function paginate(
	total: number,
	rawOffset: number | undefined,
	rawLimit: number | undefined,
	renderItem: (index: number) => string,
): { offset: number; lines: string[]; nextOffset: number | undefined } {
	const offset = rawOffset === undefined ? 0 : rawOffset < 0 ? Math.max(0, total + rawOffset) : rawOffset;
	if (offset >= total) return { offset, lines: [], nextOffset: undefined };
	const limit = rawLimit ?? MAP_LIMIT_DEFAULT;
	const end = Math.min(total, offset + limit);
	const lines: string[] = [];
	let used = 0;
	for (let i = offset; i < end; i++) {
		const line = renderItem(i);
		if (lines.length > 0 && used + line.length + 1 > MAP_PAGE_MAX) return { offset, lines, nextOffset: i };
		lines.push(line);
		used += line.length + 1;
	}
	const nextOffset = offset + lines.length < total ? offset + lines.length : undefined;
	return { offset, lines, nextOffset };
}

function spans(c: Conversation) {
	const children = childrenOf(c.entries);
	const starts = (e: Entry) =>
		e.parent === null || e.parent === c.leaf || children.get(e.parent)?.length !== 1 || e.role === "compaction" || e.role === "branch";
	return c.entries.filter(starts).map((first) => {
		const entries = [first];
		let last = first;
		for (;;) {
			const next = children.get(last.ref)?.[0];
			if (!next || starts(next)) break;
			entries.push(next);
			last = next;
		}
		return { first, last, entries };
	});
}

/** recall_map: paginated browsing of active turns/summaries, spans, abandoned branches, or subagents. */
function recallMap(db: Db, id: string, args: ToolArgs<"recall_map">): ReaderResult {
	const t = target(db, id);
	const section = args.section ?? "turns";
	const subId = args.subagent === undefined ? undefined : args.subagent.replace(/^sub:/, "").replace(/\/.*$/, "");
	if (subId === "") throw new SwbError("recall_map: subagent must name a subagent id");
	if (subId !== undefined && section === "subagents") throw new SwbError("recall_map: subagents are only listed at the session root");
	const { conversation: c, prefix } =
		subId !== undefined ? conversationOf(t, `sub:${subId}/`) : { conversation: t.conversation, prefix: "" };
	const subHint = subId !== undefined ? ` and subagent "${subId}"` : "";

	if (section === "subagents") {
		const subagents = t.conversation.subagents;
		if (subagents.length === 0) return { text: "No subagents." };
		const page = paginate(subagents.length, args.offset, args.limit, (i) => {
			const s = subagents[i] as (typeof subagents)[number];
			try {
				const sc = readConversation(s.path, t.harness, true);
				const prompt = activePath(sc).find(isPrompt);
				return `- [${i}] sub:${s.id}/ · "${oneLine(s.label, EXCERPT)}" · ${sc.entries.length} entries · ${stamp(sc.entries.at(-1)?.at ?? null)}${prompt ? ` · "${oneLine(textOf(prompt), EXCERPT)}"` : ""}`;
			} catch (error) {
				return `- [${i}] sub:${s.id}/ · "${oneLine(s.label, EXCERPT)}" · unreadable: ${(error as Error).message}`;
			}
		});
		if (page.lines.length === 0) return { text: `No subagents at offset ${page.offset} (total: ${subagents.length}).` };
		const lastIndex = page.offset + page.lines.length - 1;
		return {
			text: [
				`Subagents ${page.offset}..${lastIndex} of ${subagents.length}:`,
				...page.lines,
				...(page.nextOffset !== undefined ? ["", `Next page: recall_map with section "subagents" and offset ${page.nextOffset}.`] : []),
			].join("\n"),
		};
	}

	const idx = indexConversation(c);

	if (section === "spans") {
		const ranges = spans(c);
		const page = paginate(ranges.length, args.offset, args.limit, (i) => {
			const { first, last, entries } = ranges[i] as (typeof ranges)[number];
			const prompt = entries.find(isPrompt);
			return `- [${i}] ${prefix}${first.ref}..${prefix}${last.ref} · ${idx.activeTurnByRef.has(first.ref) ? "active" : "abandoned"} · ${entries.length} entries${first.parent ? ` · from ${prefix}${first.parent}` : ""}${prompt ? ` · "${oneLine(textOf(prompt), EXCERPT)}"` : ""}`;
		});
		if (!page.lines.length) return { text: `No spans at offset ${page.offset} (total: ${ranges.length}).` };
		if (page.nextOffset !== undefined) page.lines.push(`Next page: recall_map with section "spans", offset ${page.nextOffset}${subHint}.`);
		return { text: ["Spans (first..last):", ...page.lines].join("\n") };
	}

	if (section === "branches") {
		const branches = abandonedBranches(idx);
		if (branches.length === 0) return { text: `No abandoned branches${prefix ? ` in ${prefix}` : ""}.` };
		const page = paginate(branches.length, args.offset, args.limit, (i) => {
			const b = branches[i] as AbandonedBranch;
			const leafPart =
				b.leaves > 1
					? `, ${b.leaves} leaves, latest ${prefix}${b.leafRef}`
					: b.leafRef !== b.startRef
						? `, leaf ${prefix}${b.leafRef}`
						: "";
			return `- [${i}] ${prefix}${b.startRef} · ${stamp(b.lastAt)} · ${b.count} entries${b.parentRef ? `, off ${prefix}${b.parentRef}` : ""}${leafPart}${b.prompt ? ` · "${oneLine(b.prompt, EXCERPT)}"` : ""}`;
		});
		if (page.lines.length === 0) return { text: `No abandoned branches at offset ${page.offset} (total: ${branches.length}).` };
		const lastIndex = page.offset + page.lines.length - 1;
		return {
			text: [
				`Abandoned branches ${page.offset}..${lastIndex} of ${branches.length}${prefix ? ` in ${prefix}` : ""}:`,
				...page.lines,
				...(page.nextOffset !== undefined
					? ["", `Next page: recall_map with section "branches", offset ${page.nextOffset}${subHint}.`]
					: []),
			].join("\n"),
		};
	}

	const items = activeItems(idx.active);
	if (items.length === 0) return { text: `No turns yet${prefix ? ` in ${prefix}` : ""}.` };
	const page = paginate(items.length, args.offset, args.limit, (i) => {
		const item = items[i] as TurnItem;
		if (item.kind === "turn")
			return `- [${i}] ${prefix}${item.ref} · ${stamp(item.at)} · ${item.count} entries · "${oneLine(item.text, EXCERPT)}"`;
		return item.kind === "compaction"
			? `- [${i}] compaction ${prefix}${item.ref} · ${stamp(item.at)} · ${item.size.toLocaleString("en-US")} chars: a summary of what came before, which the session read in its place`
			: `- [${i}] branch summary ${prefix}${item.ref} · ${stamp(item.at)} · ${item.size.toLocaleString("en-US")} chars: a summary of the branch the session rewound away from here`;
	});
	if (page.lines.length === 0) return { text: `No turns at offset ${page.offset} (total: ${items.length}).` };
	const lastIndex = page.offset + page.lines.length - 1;
	const last = idx.active.at(-1);
	return {
		text: [
			`Active turns and summaries ${page.offset}..${lastIndex} of ${items.length}${prefix ? ` in ${prefix}` : ""}:`,
			...page.lines,
			...(page.nextOffset === undefined && last ? [`- last entry: ${prefix}${last.ref}`] : []),
			...(page.nextOffset !== undefined ? ["", `Next page: recall_map with section "turns", offset ${page.nextOffset}${subHint}.`] : []),
		].join("\n"),
	};
}

/** recall_search: the index, within the one session. */
function recallSearch(db: Db, id: string, args: ToolArgs<"recall_search">): ReaderResult {
	const t = target(db, id);
	const query = parseQuery(args.query);
	const f = query.filters;
	if (f.harness || f.project || f.group || f.archived !== null)
		throw new SwbError("recall_search: harness:, project:, group:, and archived: filter sessions; this is one");
	const limit = args.limit ?? HITS;
	const index = openRecall();
	try {
		syncSessions(index, [
			{
				id,
				harness: t.harness,
				cwd: t.cwd,
				transcript: t.transcript,
				...(t.checkpoint ? { loaded: { path: t.located, ...t.checkpoint, conversation: t.conversation } } : {}),
			},
		]);
		let mainIndex: ConversationIndex | null = null;
		const subIndexes = new Map<string, ConversationIndex>();
		const indexOf = (subagent: string | null): ConversationIndex => {
			if (!subagent) {
				mainIndex ??= indexConversation(t.conversation);
				return mainIndex;
			}
			let cached = subIndexes.get(subagent);
			if (!cached) {
				cached = indexConversation(conversationOf(t, `sub:${subagent}/`).conversation);
				subIndexes.set(subagent, cached);
			}
			return cached;
		};
		/** Where a hit sits: its ref, the subagent it's in, the turn whose prompt began it or the abandoned branch, and its size. */
		const where = (subagent: string | null, label: string | null, ref: string) => {
			const idx = indexOf(subagent);
			const prefix = subagent ? `sub:${subagent}/` : "";
			const onActive = idx.activeTurnByRef.has(ref);
			const promptRef = idx.activeTurnByRef.get(ref);
			const entry = idx.byRef.get(ref);
			const branch = !onActive ? "abandoned branch" : promptRef ? `turn ${prefix}${promptRef}` : "before the first prompt";
			return `${prefix}${ref} · ${subagent ? `subagent "${label}", ` : ""}${branch}${entry ? ` · ${entrySize(idx, entry).toLocaleString("en-US")} chars` : ""}`;
		};
		const lines: string[] = [];
		if (f.file) {
			const touches = index.all(
				`SELECT s.subagent, s.label, t.ref, t.path, t.op, t.at FROM touches t JOIN sources s ON s.id = t.source
				 WHERE s.session_id = ?1 AND (t.path LIKE ?2 ESCAPE '\\' OR t.path LIKE ?3 ESCAPE '\\') AND (?4 IS NULL OR t.at >= ?4) AND (?5 IS NULL OR t.at <= ?5)
				 ORDER BY t.at LIMIT ?6`,
				id,
				...filePatterns(f.file),
				f.after,
				f.before,
				limit,
			);
			for (const r of touches)
				lines.push(`- ${where(r.subagent as string | null, r.label as string | null, r.ref as string)}: ${r.op} ${r.path}`);
		}
		const hits = matches(index, query, [id], limit).slice(0, limit);
		for (const h of hits)
			lines.push(
				`- ${where(h.subagent, h.label, h.ref)} · ${h.kind === "call" ? "tool call" : h.kind === "result" ? "tool result" : h.kind}${h.at ? ` · ${localStamp(h.at)}` : ""}: ${h.snippet}`,
			);
		const text =
			lines.length === 0 ? "Nothing matches." : ["Hits, best first (ref · where · size · who · time: passage):", ...lines].join("\n");
		return { text };
	} finally {
		index.close();
	}
}

function head(text: string, length: number): string {
	const last = text.charCodeAt(length - 1);
	return text.slice(0, last >= 0xd800 && last <= 0xdbff ? length - 1 : length);
}

function render(e: Entry, mode: "skim" | "full", prefix = ""): string {
	let omitted = 0;
	const preview = (text: string) => {
		if (mode === "full" || text.length <= TRIMMED_MAX) return text;
		const shown = `${head(text, TRIMMED_MAX - 1)}…`;
		omitted += text.length - shown.length;
		return shown;
	};
	const who = {
		user: "user",
		agent: "agent",
		tool: "tool result",
		context: "harness context",
		compaction: "compaction summary",
		branch: "branch summary",
	}[e.role];
	const lines: string[] = [`[${prefix}${e.ref} · ${who}${e.at ? ` · ${stamp(e.at)}` : ""}]`];
	for (const p of e.parts) {
		if (p.type === "text") lines.push(e.role === "context" ? preview(p.text) : p.text);
		else if (p.type === "thinking") lines.push(`[thinking] ${preview(p.text)}`);
		else if (p.type === "call") {
			const args = typeof p.args === "string" ? p.args : JSON.stringify(p.args ?? {});
			lines.push(`→ ${p.name} ${preview(args)}`);
		} else lines.push(`← ${preview(p.text)}`);
	}
	if (e.ending) lines.push(e.ending.kind === "stopped" ? "[the turn was stopped]" : `[the turn failed: ${e.ending.message}]`);
	const text = lines.join("\n");
	if (mode === "full") return text;
	const previewLines = splitLines(text);
	const page = truncateHead(previewLines, 0, previewLines.length);
	if (!omitted && page.end === previewLines.length) return text;
	const hint = `Full entry: ${(text.length + omitted).toLocaleString("en-US")} chars. Use recall_read ref=${prefix}${e.ref} for full content.`;
	if (page.end < previewLines.length) return `${page.text}\n[Showing lines 1-${page.end} of ${previewLines.length}. ${hint}]`;
	return `${text}\n[Shortened preview. ${hint}]`;
}

function recallSkim(db: Db, id: string, args: ToolArgs<"recall_skim">): ReaderResult {
	if (args.to !== undefined && (args.before !== undefined || args.after !== undefined))
		throw new SwbError("recall_skim accepts either to or before/after, not both.");
	const t = target(db, id);
	const { conversation: c, prefix, ref } = conversationOf(t, args.ref);
	const idx = indexConversation(c);
	const start = ref === undefined ? idx.active[0] : find(idx, ref);
	if (!start) return { text: "The session has no entries yet." };
	let range: Entry[];
	if (args.to !== undefined) {
		if (SUB.test(args.to) && (!prefix || !args.to.startsWith(prefix))) throw new SwbError("Both refs must be in the same conversation");
		const last = find(idx, args.to.replace(SUB, "$2"));
		const path = pathTo(idx.byRef, last.ref);
		const at = path.indexOf(start);
		if (at < 0) throw new SwbError(`${last.ref} isn't later on ${start.ref}'s branch`);
		range = path.slice(at);
	} else if (!ref && args.before === undefined && args.after === undefined) {
		range = idx.active;
	} else {
		const span = spans(c).find((s) => s.entries.includes(start));
		if (!span) throw new SwbError(`No span for ${start.ref}`);
		const at = span.entries.indexOf(start);
		const after = args.after ?? (args.before === undefined ? span.entries.length : 0);
		range = span.entries.slice(Math.max(0, at - (args.before ?? 0)), at + after + 1);
	}
	const last = range.at(-1) as Entry;
	const out: string[] = [];
	let used = 0;
	for (const e of range) {
		if (e.parts.length === 0 && !e.ending) continue;
		const text = render(e, "skim", prefix);
		if (out.length > 0 && used + text.length > PAGE_MAX) {
			out.push(`[Use recall_skim ref=${prefix}${e.ref} to=${prefix}${last.ref} to continue.]`);
			break;
		}
		out.push(text);
		used += text.length + 2;
	}
	return { text: out.join("\n\n") || "No entries with anything in them there." };
}

// Grep and read share line numbers. A UTF-16 code unit takes at most three UTF-8 bytes, so even
// a single oversized JSON line can be paged through without access to the original file.
function splitLines(text: string): string[] {
	const lines: string[] = [];
	const segment = Math.floor(PAGE_MAX / 3);
	for (let line of text.split("\n")) {
		if (Buffer.byteLength(line) > PAGE_MAX) {
			while (line.length > segment) {
				const part = head(line, segment);
				lines.push(part);
				line = line.slice(part.length);
			}
		}
		lines.push(line);
	}
	return lines;
}

function truncateHead(lines: string[], start: number, requested: number) {
	let end = start;
	let bytes = 0;
	while (end < requested && end - start < 2000) {
		bytes += Buffer.byteLength(lines[end] as string) + (end === start ? 0 : 1);
		if (bytes > PAGE_MAX) break;
		end++;
	}
	return { text: lines.slice(start, end).join("\n"), end, byteLimit: bytes > PAGE_MAX };
}

function recallRead(db: Db, id: string, args: ToolArgs<"recall_read">): ReaderResult {
	const { conversation, prefix, ref } = conversationOf(target(db, id), args.ref);
	if (!ref) throw new SwbError("recall_read needs an entry ref after the subagent prefix");
	const lines = splitLines(render(find(indexConversation(conversation), ref), "full", prefix));
	const offset = args.offset ?? 1;
	if (offset > lines.length) throw new SwbError(`Offset ${offset} is beyond end of entry ${args.ref} (${lines.length} lines total)`);
	const start = offset - 1;
	const requested = Math.min(lines.length, start + (args.limit ?? lines.length));
	const { text: content, end, byteLimit } = truncateHead(lines, start, requested);
	let text = content;
	if (end < requested) {
		const limit = byteLimit ? " (50.0KB limit)" : "";
		text += `\n\n[Showing lines ${offset}-${end} of ${lines.length}${limit}. Use offset=${end + 1} to continue.]`;
	} else if (end < lines.length) text += `\n\n[${lines.length - end} more lines in entry. Use offset=${end + 1} to continue.]`;
	return { text };
}

function* grepEntries(t: Target, scope: string | undefined) {
	const { conversation, prefix, ref } = conversationOf(t, scope);
	const entries = ref ? [find(indexConversation(conversation), ref)] : conversation.entries;
	for (const entry of entries) yield { entry, prefix };
	if (scope === undefined) {
		for (const sub of conversation.subagents) {
			const prefix = `sub:${sub.id}/`;
			try {
				for (const entry of readConversation(sub.path, t.harness, true).entries) yield { entry, prefix };
			} catch (error) {
				if (!(error instanceof SwbError)) throw error;
				yield { entry: null, prefix };
			}
		}
	}
}

function recallGrep(db: Db, id: string, args: ToolArgs<"recall_grep">): ReaderResult {
	const regex = new RegExp(args.literal ? RegExp.escape(args.pattern) : args.pattern, args.ignore_case ? "i" : "");
	const limit = args.limit ?? 100;
	const context = args.context ?? 0;
	const output: string[] = [];
	const notices: string[] = [];
	let count = 0;
	let bytes = 0;
	let shortened = false;
	const unreadable: string[] = [];
	entries: for (const { entry, prefix } of grepEntries(target(db, id), args.ref)) {
		if (!entry) {
			unreadable.push(prefix);
			continue;
		}
		const lines = splitLines(render(entry, "full", prefix));
		const matches = new Set<number>();
		for (const [i, line] of lines.entries()) {
			if (!regex.test(line)) continue;
			if (count === limit) {
				notices.push(`${limit} matches limit reached. Use limit=${limit * 2} for more, or refine pattern`);
				break;
			}
			matches.add(i);
			count++;
		}
		let next = 0;
		for (const match of matches) {
			for (next = Math.max(next, match - context); next <= match + context && next < lines.length; next++) {
				const line = lines[next] as string;
				const sep = matches.has(next) ? ":" : "-";
				const text = `${prefix}${entry.ref}${sep}${next + 1}${sep} ${line.length > 500 ? `${head(line, 500)}... [truncated]` : line}`;
				bytes += Buffer.byteLength(text) + (output.length ? 1 : 0);
				if (bytes > PAGE_MAX) {
					notices.push("50.0KB limit reached");
					break entries;
				}
				shortened ||= line.length > 500;
				output.push(text);
			}
		}
		if (notices.length) break;
	}
	if (!count) output.push("No matches found");
	if (unreadable.length) notices.push(`Skipped unreadable subagents: ${oneLine(unreadable.join(", "), EXCERPT)}`);
	if (shortened) notices.push("Some lines truncated. Use recall_read to see full lines");
	if (notices.length) output.push(`\n[${notices.join(". ")}]`);
	return { text: output.join("\n") };
}

export function readerTool(db: Db, id: string, name: unknown, input: unknown): ReaderResult {
	switch (name) {
		case "recall_map":
			return recallMap(db, id, parsed(name, input));
		case "recall_search":
			return recallSearch(db, id, parsed(name, input));
		case "recall_grep":
			return recallGrep(db, id, parsed(name, input));
		case "recall_skim":
			return recallSkim(db, id, parsed(name, input));
		case "recall_read":
			return recallRead(db, id, parsed(name, input));
		default:
			throw new SwbError(`reader: unknown tool ${name}`);
	}
}
