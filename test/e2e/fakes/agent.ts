// What a scripted agent does with swb's tools, the same in every harness's fake model:
//   tell <harness> <message>      find that harness's session with session_list, then message it
//   flood <harness> <n>                tell it a message of <n> characters
//   launch <harness> <title>      start a session there with session_launch, whose briefing is the title
//   show <title>                       find the session with that title with session_list, then swb_show_session it
//   update <title> <json>              find it the same way, then swb_update_session it with those arguments
//   ask <title> :: <question>          find it the same way, then session_recall it the question; answers "asked: <result>"
//   ask-id <id> :: <question>          session_recall that session directly, archived or not
//   search <query>                     session_search the query; answers "searched"
//   question <text>                    swb_ask_user, then answers "<text>", then a paragraph of context
//   archive <text>                     swb_update_session itself archived, then answers "tool done <text>"; a fake
//                                      fails its reply to `archive flaky`'s tool result once, retryably
// session_recall's reader, whose first message is "Question about session <id>:", the question, then a map, searches the
// session for SWB with recall_search, skims around its first hit, and answers
// "reader found: <every SWB- marker it read>", or "reader found nothing".
// Each call gets the prompt and the output of the tool it called last (null for a fresh turn), and answers the next
// tool call, or the final text, or null when the prompt isn't one of these.

import { HARNESSES, type Harness, linkTitle, sessionId } from "../../../packages/shared/src/index.ts";
import { harnessName } from "../../../packages/shared/src/mailbox.ts";

/** A title for a session from its first prompt, the way a model would shorten it; a message's title is its body's. */
export function titleOf(prompt: string): string {
	const body = prompt.startsWith("Message from [") ? (prompt.split("\n\n")[1] ?? prompt) : prompt;
	const first = (body.split("\n")[0] ?? "").replace(/^(reply|hold|call|tell \S+|launch \S+)\s+/, "").trim() || "Session";
	const short = first.length > 40 ? `${first.slice(0, 40).trim()}…` : first;
	return short.charAt(0).toUpperCase() + short.slice(1);
}

/**
 * The signal a scripted reply raises, named for its text: a `/` in it would name a directory instead, and a long one,
 * such as a reply carrying links, is cut to fit a file name's 255 bytes.
 */
export function repliedSignal(text: string): string {
	return `replied.${text.replaceAll("/", "%2F").slice(0, 80)}`;
}

/** The marker a message's body asks to be replied with, as `reply <n> …` or `wake-reply <n> …`; null for any other body. */
export function repliedTo(body: string): string | null {
	return /^(?:wake-)?reply (\S+)/.exec(body.trim())?.[1] ?? null;
}

export type Step = { tool: string; args: Record<string, unknown> } | { text: string } | null;

/** swb's output where a harness hands its model the JSON, which Codex wraps in a header of its own; null where it hands the text. */
function outputOf(toolOutput: string): Record<string, unknown> | null {
	const json = /\{[\s\S]*\}/.exec(toolOutput)?.[0];
	if (!json) return null;
	try {
		return JSON.parse(json) as Record<string, unknown>;
	} catch {
		return null;
	}
}

type Listed = { id: string; harness: string; title: string };

/** The sessions in session_list's output, as JSON or as its text; null in any other tool's. */
function listing(toolOutput: string): Listed[] | null {
	if (toolOutput.startsWith("No other open sessions")) return [];
	if (toolOutput.startsWith("Open sessions")) {
		const harnesses = Object.fromEntries(HARNESSES.map((h) => [harnessName(h), h]));
		return [...toolOutput.matchAll(/^- (\[.*\]\(\S+\)) · (.+?) · /gm)].map(([, link, name]) => ({
			id: sessionId(link as string),
			harness: harnesses[name as string] as string,
			title: linkTitle(link as string),
		}));
	}
	const sessions = outputOf(toolOutput)?.sessions;
	return Array.isArray(sessions)
		? (sessions as { link: string; harness: string }[]).map((s) => ({
				id: sessionId(s.link),
				harness: s.harness,
				title: linkTitle(s.link),
			}))
		: null;
}

/** The session titled `title` in session_list's output; undefined in any other tool's. */
function listedId(toolOutput: string, title: string): string | undefined {
	return listing(toolOutput)?.find((session) => session.title === title)?.id;
}

/** What a tool that only acts said, from its JSON or its text. */
function said(toolOutput: string): string {
	return String(outputOf(toolOutput)?.response ?? toolOutput);
}

/** The question in a reader's first message, between its header and the map; null in any other prompt. */
export function readerQuestion(prompt: string): string | null {
	return /^Question about session \S+:\n\n([\s\S]*?)\n\n---\n/.exec(prompt.trim())?.[1] ?? null;
}

export function agentStep(prompt: string, toolOutput: string | null): Step {
	const rq = readerQuestion(prompt);
	if (rq !== null) {
		if (toolOutput === null) {
			if (rq.startsWith("reader-grep ")) return { tool: "recall_grep", args: { pattern: rq.slice(12), literal: true } };
			const map = /^reader-map(?:\s+(turns|branches|subagents))?\b/.exec(rq);
			if (map) return { tool: "recall_map", args: map[1] ? { section: map[1] } : {} };
			return { tool: "recall_search", args: { query: "SWB" } };
		}
		const hit = /^(\S+):(\d+): /.exec(toolOutput);
		if (hit && rq.startsWith("reader-grep ")) return { tool: "recall_read", args: { ref: hit[1], offset: Number(hit[2]), limit: 1 } };
		if (toolOutput.startsWith("Hits") || toolOutput.startsWith("Nothing matches")) {
			const hit = /^- (\S+) · (?:turn (\S+) · )?/m.exec(toolOutput);
			const ref = hit?.[1];
			const to = /last entry (\S+)\./.exec(prompt)?.[1];
			if (hit?.[2] && to) return { tool: "recall_skim", args: { ref: hit[2], to } };
			return { tool: "recall_skim", args: ref ? { ref, before: 100, after: 100 } : {} };
		}
		if (/^(Active turns and summaries|Abandoned branches|Subagents) /.test(toolOutput)) {
			const ref = /^- \[\d+\] (?:(?:compaction|branch summary) )?(\S+) · /m.exec(toolOutput)?.[1];
			const to = /^- last entry: (\S+)/m.exec(toolOutput)?.[1];
			return { tool: "recall_skim", args: ref ? { ref, to } : {} };
		}
		const markers = [...new Set([...toolOutput.matchAll(/SWB-[A-Za-z0-9-]+/g)].map((m) => m[0]))];
		return { text: markers.length > 0 ? `reader found: ${markers.join(" ")}` : "reader found nothing" };
	}
	const archiving = /^archive (.+)$/.exec(prompt.trim());
	if (archiving)
		return toolOutput === null ? { tool: "swb_update_session", args: { archived: true } } : { text: `tool done ${archiving[1]}` };
	const question = /^question (.+)$/s.exec(prompt.trim());
	if (question)
		return toolOutput === null
			? { tool: "swb_ask_user", args: {} }
			: { text: `${question[1]}\n\nRebuilding drops errored_at in the same migration.` };
	const searching = /^search (.+)$/s.exec(prompt.trim());
	if (searching) return toolOutput === null ? { tool: "session_search", args: { query: searching[1] } } : { text: "searched" };
	const asking = /^(ask|ask-id) (.+?) :: (.+)$/s.exec(prompt.trim());
	if (asking) {
		const [, verb, target, question] = asking as unknown as [string, string, string, string];
		if (verb === "ask-id" || (toolOutput !== null && listing(toolOutput) === null)) {
			if (toolOutput === null) return { tool: "session_recall", args: { session: target, question } };
			return { text: `asked: ${said(toolOutput)}` };
		}
		if (toolOutput === null) return { tool: "session_list", args: {} };
		const id = listedId(toolOutput, target);
		if (!id) return { text: toolOutput };
		return { tool: "session_recall", args: { session: id, question } };
	}
	const named = /^(show|update) (.+?)(?: (\{.*\}))?$/.exec(prompt.trim());
	if (named) {
		const [, verb, title, json] = named;
		if (toolOutput === null) return { tool: "session_list", args: {} };
		const id = listedId(toolOutput, title as string);
		if (!id) return { text: toolOutput };
		if (verb === "show") return { tool: "swb_show_session", args: { session: id } };
		return { tool: "swb_update_session", args: { ...JSON.parse(json ?? "{}"), session: id } };
	}
	const [verb, harness, ...rest] = prompt.trim().split(" ");
	const name = HARNESSES.includes(harness as Harness) ? harnessName(harness as Harness) : undefined;
	if (!name || (verb !== "tell" && verb !== "launch" && verb !== "flood")) return null;
	const words = verb === "flood" ? "x".repeat(Number(rest[0])) : rest.join(" ");
	if (verb === "launch") {
		if (toolOutput === null) return { tool: "session_launch", args: { harness, title: words, briefing: words, report_back: false } };
		return { text: said(toolOutput) };
	}
	if (toolOutput === null) return { tool: "session_list", args: {} };
	const sessions = listing(toolOutput);
	if (sessions) {
		const id = sessions.find((session) => session.harness === harness)?.id;
		if (!id) return { text: `No ${name} session is open.` };
		return { tool: "session_send_message", args: { session: id, message: words, report_back: false } };
	}
	return { text: said(toolOutput) };
}
