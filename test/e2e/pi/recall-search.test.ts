import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { idsOf, launched, pane, settled, type } from "../harness/agents.ts";
import { entry } from "../harness/deck.ts";
import { budgets, type Scenario, until } from "../harness/index.ts";
import { piScenario } from "./harness.ts";

let s: Scenario;
afterEach(async () => {
	if (!s) return;
	try {
		s.save("ls.json", JSON.stringify(s.ls(), null, 2));
		for (const session of s.ls().filter((session) => session.live))
			s.save(`pane-${session.harness}-${session.id}.txt`, pane(s, session.id));
	} finally {
		await s.cleanup();
	}
});

type Harness = "pi" | "claude" | "codex";

/** What session_search gave the caller's model for this query, typed into the caller's own TUI. */
async function searched(caller: { id: string; harness: Harness }, query: string): Promise<string> {
	const prompt = `search ${query}`;
	const seen = () => {
		if (caller.harness === "pi")
			return s
				.signal("recall.jsonl")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as { prompt: string; role: string; text: string })
				.findLast((r) => r.prompt === prompt && r.role === "toolResult")?.text;
		if (caller.harness === "claude")
			return s.requests("claude").findLast((r) => r.prompt === prompt && r.toolOutput)?.toolOutput as string | undefined;
		return s.requests("codex").findLast((r) => (r.texts as string[]).at(-1)?.trim() === prompt && r.toolOutput)?.toolOutput as
			| string
			| undefined;
	};
	const before = seen();
	const since = type(s, caller.id, prompt);
	const output = await until(
		() => {
			const now = seen();
			return now !== before && now;
		},
		budgets.ready,
		`${caller.harness}'s session_search for ${query}`,
	);
	await settled(s, caller.id, `${caller.harness} caller idle`, since);
	s.save(`search-${caller.harness}-${query.replace(/[^\w-]+/g, "_")}.txt`, output);
	return output;
}

test("each harness's session_search finds the others' conversations, filters them, and sees a turn as soon as it lands", async () => {
	s = piScenario("search", "harnesses", { harnesses: ["claude", "codex"] });
	const pi = { ...(await launched(s, "pi", "reply SWB-find-pi lantern")), harness: "pi" as const };
	const claude = { ...(await launched(s, "claude", "reply SWB-find-claude lantern")), harness: "claude" as const };
	const codex = { ...(await launched(s, "codex", "reply SWB-find-codex lantern")), harness: "codex" as const };

	// Every harness finds another's conversation through its own tool, and never lists itself.
	for (const [caller, target, marker] of [
		[pi, claude, "SWB-find-claude"],
		[claude, codex, "SWB-find-codex"],
		[codex, pi, "SWB-find-pi"],
	] as const) {
		const output = await searched(caller, marker);
		expect(idsOf(output)).toContain(target.id);
		expect(idsOf(output)).not.toContain(caller.id);
		console.log(`${caller.harness} → ${target.harness}: ${output.split("\n").slice(0, 3).join(" | ")}`);
	}

	const all = await searched(pi, "lantern");
	expect(idsOf(all)).toContain(claude.id);
	expect(idsOf(all)).toContain(codex.id);
	const onlyCodex = await searched(pi, "lantern harness:codex");
	expect(idsOf(onlyCodex)).toEqual([codex.id]);
	// Claude's own conversation has the marker, as does pi's search for it; Codex's doesn't.
	const excluded = await searched(pi, "lantern -SWB-find-claude");
	expect(idsOf(excluded)).toContain(codex.id);
	expect(idsOf(excluded)).not.toContain(claude.id);

	// A file Claude Code read, by its name and by its path.
	const notes = join(s.project, "notes.md");
	writeFileSync(notes, "the notes\n");
	type(s, claude.id, `call Read ${JSON.stringify({ file_path: notes })}`);
	const [{ transcript }] = s.query<{ transcript: string }>("SELECT transcript FROM sessions WHERE session_id = ?", claude.id) as [
		{ transcript: string },
	];
	// Claude Code writes its transcript behind the idle event.
	await until(() => readFileSync(transcript, "utf8").includes("the notes"), budgets.settle, "Claude's read in its transcript");
	for (const file of ["notes.md", notes]) {
		const touched = await searched(codex, `file:${file}`);
		expect(idsOf(touched)).toContain(claude.id);
		expect(idsOf(touched)).not.toContain(pi.id);
	}

	// A turn that just landed, before anything else could have indexed it.
	const fresh = type(s, codex.id, "reply SWB-fresh-codex");
	await settled(s, codex.id, "Codex's fresh turn", fresh);
	expect(idsOf(await searched(pi, "SWB-fresh-codex"))).toContain(codex.id);

	s.swb("archive", claude.id);
	await until(() => !entry(s, claude.id).live, budgets.settle, "Claude archived and quit");
	const archived = await searched(pi, "lantern archived:yes");
	expect(idsOf(archived)).toEqual([claude.id]);
	const open = await searched(pi, "lantern archived:no");
	expect(idsOf(open)).toContain(codex.id);
	expect(idsOf(open)).not.toContain(claude.id);

	const malformed = await searched(pi, "lantern harness:gemini");
	expect(malformed).toContain("harness:gemini: pi, claude, or codex");
});
