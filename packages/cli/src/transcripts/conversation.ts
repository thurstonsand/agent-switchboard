import { readFileSync } from "node:fs";
import { SwbError } from "../errors.ts";

// A session's conversation as every harness's transcript reduces to it: entries with stable refs, each linked to the
// one before it. Every harness branches, pi and Claude Code by tree and Codex by revert, so several entries can share a parent.

/** How a turn ended without a reply: you stopped it, or its provider failed. */
export type Ending = { kind: "stopped" } | { kind: "error"; message: string };

export type Part =
	| { type: "text"; text: string }
	| { type: "thinking"; text: string }
	| { type: "call"; id: string | null; name: string; args: unknown }
	| { type: "result"; id: string | null; text: string };

/**
 * user and agent are what was typed and answered; tool carries results; context is what the harness put in the
 * conversation itself (instructions, reminders, command output, metadata); compaction and branch are summaries
 * standing in for history that is out of the model's context.
 */
export type Role = "user" | "agent" | "tool" | "context" | "compaction" | "branch";

export type Entry = {
	/** pi's entry id, the head of Claude Code's uuid, or the line number in a Codex rollout. */
	ref: string;
	parent: string | null;
	at: string | null;
	role: Role;
	parts: Part[];
	ending: Ending | null;
};

/** A subagent the session ran, whose own transcript is evidence the session owns. */
export type Subagent = { id: string; label: string; path: string };

export type Conversation = { entries: Entry[]; leaf: string | null; subagents: Subagent[] };

/** A transcript's JSON lines; the last may be mid-write, and is skipped until it parses. */
export function lines(path: string): unknown[] {
	const raw = path.endsWith(".zst") ? new TextDecoder().decode(Bun.zstdDecompressSync(readFileSync(path))) : readFileSync(path, "utf8");
	const out: unknown[] = [];
	let start = 0;
	let lineNo = 0;
	while (start < raw.length) {
		const nl = raw.indexOf("\n", start);
		const end = nl === -1 ? raw.length : nl;
		if (end > start) {
			lineNo++;
			try {
				out.push(JSON.parse(raw.slice(start, end)));
			} catch (error) {
				let hasMore = false;
				if (nl !== -1) {
					for (let k = end + 1; k < raw.length; k++) {
						if (raw.charCodeAt(k) !== 10) {
							hasMore = true;
							break;
						}
					}
				}
				if (!hasMore) break;
				throw new SwbError(`${path} line ${lineNo}: ${(error as Error).message}`);
			}
		}
		if (nl === -1) break;
		start = nl + 1;
	}
	return out;
}

/** Index the last occurrence of each ref in transcript order, cutting physical parent cycles in place. */
export function forest(entries: Entry[]): Map<string, Entry> {
	const byRef = new Map<string, Entry>();
	for (const e of entries) {
		byRef.delete(e.ref);
		byRef.set(e.ref, e);
	}
	const visitedFrom = new Map<Entry, Entry>();
	for (const start of byRef.values()) {
		let current = start;
		while (!visitedFrom.has(current) && current.parent !== null) {
			visitedFrom.set(current, start);
			const parent = byRef.get(current.parent);
			if (!parent) break;
			if (visitedFrom.get(parent) === start) {
				current.parent = null;
				break;
			}
			current = parent;
		}
	}
	return byRef;
}

/** The entries from the first to `ref`, following parents. */
export function pathTo(byRef: Map<string, Entry>, ref: string | null): Entry[] {
	const path: Entry[] = [];
	for (let entry = ref === null ? undefined : byRef.get(ref); entry; entry = entry.parent === null ? undefined : byRef.get(entry.parent))
		path.push(entry);
	return path.reverse();
}

/** The branch the session continues from. */
export function activePath(conversation: Conversation): Entry[] {
	return pathTo(new Map(conversation.entries.map((e) => [e.ref, e])), conversation.leaf);
}

/** Text from content that is a string or a list of typed parts, keeping the parts of one type. */
export function textOf(content: unknown, type = "text"): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return (content as { type?: string; text?: string }[])
		.filter((part) => part?.type === type && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");
}
