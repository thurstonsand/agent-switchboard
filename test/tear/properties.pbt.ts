import { afterAll, beforeAll, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { durationMs, durationWords } from "../../packages/cli/src/config.ts";
import { SwbError } from "../../packages/cli/src/errors.ts";
import { groupName } from "../../packages/cli/src/groups.ts";
import { parseQuery, parseTyped } from "../../packages/cli/src/recall/query.ts";
import { filePatterns } from "../../packages/cli/src/recall/search.ts";
import { openRecall } from "../../packages/cli/src/recall/store.ts";
import { nextRun, presetUntil, when } from "../../packages/cli/src/schedules.ts";
import { newer } from "../../packages/cli/src/sessions.ts";
import { codexProvider, readCodex } from "../../packages/cli/src/transcripts/codex.ts";
import { activePath, type Conversation, type Entry, lines } from "../../packages/cli/src/transcripts/conversation.ts";
import { type Db, linkTitle, sessionId, sessionLink } from "../../packages/shared/src/index.ts";

let dir: string;
let recallDb: Db;
let prevStateHome: string | undefined;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "swb-tear-pbt-"));
	prevStateHome = process.env.XDG_STATE_HOME;
	process.env.XDG_STATE_HOME = join(dir, "state");
	mkdirSync(process.env.XDG_STATE_HOME, { recursive: true });
	recallDb = openRecall();
	recallDb.run("INSERT INTO sources (id, path, session_id, harness) VALUES (1, '/a', 's1', 'codex')");
	const docs = ["hello world foo bar", "error_code 404 not found", "foo_bar baz qux", "alpha beta gamma delta", "path/to/file.ts line:42"];
	docs.forEach((text, i) => {
		recallDb.run("INSERT INTO chunks (id, source, ref, kind, at, active, text) VALUES (?, 1, ?, 'user', 1000, 1, ?)", i + 1, `r${i}`, text);
	});
});

afterAll(() => {
	recallDb?.close();
	if (prevStateHome === undefined) delete process.env.XDG_STATE_HOME;
	else process.env.XDG_STATE_HOME = prevStateHome;
	if (dir) rmSync(dir, { recursive: true, force: true });
});

const stringFrom = (chars: string, opts: { minLength?: number; maxLength?: number }) =>
	gen.array(gen.constantFrom(...chars.split("")), opts).map((a) => a.join(""));

// ── Recall query parser → real SQLite FTS5 ────────────────────────────

const queryTokenGen = gen.oneOf(
	gen.constantFrom(
		"foo",
		"bar",
		"AND",
		"OR",
		"NOT",
		"-",
		"--",
		"-foo",
		"-(foo)",
		'"foo bar"',
		'""',
		'"',
		"(",
		")",
		"()",
		"*",
		"foo*",
		"foo*bar",
		"harness:codex",
		"harness:bad",
		"harness:",
		"archived:yes",
		"archived:no",
		"archived:maybe",
		"after:2026-01-01",
		"after:2026-02-30",
		"after:P7D",
		"before:P1W",
		"project:foo",
		'project:"foo bar"',
		"file:src/a.ts",
		"group:g1",
		"a-b",
		"a+b",
		"NEAR(a b)",
		"\\",
		"\x00",
		"a\x00b",
		"émoji",
	),
	gen.string({ maxLength: 14 }),
);

const queryStrGen = gen.array(queryTokenGen, { minLength: 0, maxLength: 7 }).map((parts) => parts.join(" "));

function checkFtsValid(q: ReturnType<typeof parseQuery>) {
	if (q.match !== null) {
		const strictRows = recallDb.all("SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH ?", q.match).map((r) => r.rowid);
		if (q.relaxed !== null) {
			const relaxedSet = new Set(recallDb.all("SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH ?", q.relaxed).map((r) => r.rowid));
			for (const id of strictRows) expect(relaxedSet.has(id)).toBe(true);
		}
	}
	for (const ex of q.excludes) {
		recallDb.all("SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH ?", ex);
	}
}

propTest(
	"parseQuery outputs valid SQLite FTS5 queries or throws SwbError",
	{ maxRuns: 500 },
	property(queryStrGen, (input) => {
		let q: ReturnType<typeof parseQuery>;
		try {
			q = parseQuery(input);
		} catch (e) {
			expect(e).toBeInstanceOf(SwbError);
			return;
		}
		checkFtsValid(q);
	}),
);

propTest(
	"parseTyped never throws and always outputs valid SQLite FTS5 queries",
	{ maxRuns: 500 },
	property(queryStrGen, (input) => {
		const q = parseTyped(input);
		checkFtsValid(q);
	}),
);

propTest(
	"parseQuery rejects impossible calendar dates in after:/before: filters",
	{ maxRuns: 200 },
	property(gen.int({ min: 2025, max: 2030 }), gen.constantFrom(2, 4, 6, 9, 11), gen.constantFrom(29, 30, 31), (year, month, day) => {
		const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
		const maxDay = month === 2 ? (isLeap ? 29 : 28) : 30;
		if (day <= maxDay) return;
		const d = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
		expect(() => parseQuery(`after:${d}`)).toThrow(SwbError);
		expect(() => parseQuery(`before:${d}T12:00`)).toThrow(SwbError);
	}),
);

// ── File LIKE patterns ────────────────────────────────────────────────

propTest(
	"filePatterns matches exact and children, never sibling prefix, and never breaks SQLite LIKE",
	{ maxRuns: 400 },
	property(stringFrom("ab01_%\\.-", { minLength: 1, maxLength: 10 }), (seg) => {
		if (seg === "." || seg === "..") return;
		const [pExact, pUnder] = filePatterns(`src/${seg}`);
		const match = (path: string) =>
			Boolean(recallDb.get("SELECT 1 AS ok WHERE ?1 LIKE ?2 ESCAPE '\\' OR ?1 LIKE ?3 ESCAPE '\\'", path, pExact, pUnder));
		expect(match(`/repo/src/${seg}`)).toBe(true);
		expect(match(`/repo/src/${seg}/child.ts`)).toBe(true);
		expect(match(`/repo/src/${seg}extra`)).toBe(false);
	}),
);

// ── Schedule time, duration, cron, and snooze presets ─────────────────

propTest(
	"presetUntil('monday', now) lands on a future Monday at 09:00 local",
	{ maxRuns: 400 },
	property(gen.int({ min: 1_700_000_000_000, max: 1_850_000_000_000 }), (now) => {
		const at = presetUntil("monday", now);
		expect(at).not.toBeNull();
		expect(at as number).toBeGreaterThan(now);
		const d = new Date(at as number);
		expect(d.getDay()).toBe(1);
		expect(d.getHours()).toBe(9);
		expect(d.getMinutes()).toBe(0);
		expect(d.getSeconds()).toBe(0);
		expect(d.getMilliseconds()).toBe(0);
	}),
);

propTest(
	"when() rejects impossible Gregorian calendar dates like Feb 29 (non-leap), Feb 30, Apr 31",
	{ maxRuns: 300 },
	property(gen.int({ min: 2027, max: 2031 }), gen.constantFrom(2, 4, 6, 9, 11), gen.constantFrom(29, 30, 31), (year, month, day) => {
		const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
		const maxDay = month === 2 ? (isLeap ? 29 : 28) : 30;
		if (day <= maxDay) return;
		const text = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T12:00`;
		const now = 1_767_225_600_000;
		expect(() => when(text, now, "at")).toThrow(SwbError);
	}),
);

propTest(
	"nextRun() on valid 5-part crons is strictly in the future or null",
	{ maxRuns: 200 },
	property(
		gen.constantFrom("* * * * *", "0 * * * *", "*/15 9-17 * * 1-5", "0 0 1 1 *", "30 6 29 2 *"),
		gen.int({ min: 1_767_225_600_000, max: 1_850_000_000_000 }),
		(expr, now) => {
			const next = nextRun(expr, now);
			if (next !== null) expect(next).toBeGreaterThan(now);
		},
	),
);

// ── Session link codec, semver ordering, groups, durations ────────────

const idGen = stringFrom("abcdefghijklmnopqrstuvwxyz0123456789._-", { minLength: 1, maxLength: 16 });
const titleGen = gen.oneOf(gen.string({ maxLength: 30 }), stringFrom("abc []()\\*_`~<›/:\n\r\t\"'", { minLength: 0, maxLength: 24 }));

propTest(
	"sessionLink round-trips arbitrary titles and session IDs",
	{ maxRuns: 500 },
	property(idGen, titleGen, (id, title) => {
		const link = sessionLink(id, title);
		expect(sessionId(link)).toBe(id);
		expect(linkTitle(link)).toBe(title);
	}),
);

propTest(
	"newer() is a strict weak ordering",
	{ maxRuns: 300 },
	property(
		gen.constantFrom("", "0.0.0", "0.1.0", "0.1.1", "0.1.1-rc1", "0.2.0", "1.0.0", "10.0.0", "bad"),
		gen.constantFrom("", "0.0.0", "0.1.0", "0.1.1", "0.1.1-rc1", "0.2.0", "1.0.0", "10.0.0", "bad"),
		gen.constantFrom("", "0.0.0", "0.1.0", "0.1.1", "0.1.1-rc1", "0.2.0", "1.0.0", "10.0.0", "bad"),
		(a, b, c) => {
			expect(newer(a, a)).toBe(false);
			if (newer(a, b)) expect(newer(b, a)).toBe(false);
			if (newer(a, b) && newer(b, c)) expect(newer(a, c)).toBe(true);
		},
	),
);

propTest(
	"groupName rejects tmux-breaking/disallowed characters and trims valid names idempotently",
	{ maxRuns: 300 },
	property(
		stringFrom("abc123 ._-", { minLength: 1, maxLength: 12 }),
		gen.constantFrom(";", "\n", "$", "`", '"', "/", "\\"),
		(valid, badChar) => {
			if (valid.trim() !== "") {
				const out = groupName(`  ${valid}  `);
				expect(out).toBe(valid.trim());
				expect(groupName(out)).toBe(out);
			}
			expect(() => groupName(`a${badChar}z`)).toThrow(SwbError);
		},
	),
);

propTest(
	"durationMs computes exact milliseconds and durationWords formats zero and non-zero units",
	{ maxRuns: 200 },
	property(
		gen.int({ min: 0, max: 1000 }),
		gen.constantFrom(["s", 1000] as const, ["m", 60_000] as const, ["h", 3_600_000] as const, ["d", 86_400_000] as const),
		(n, [unit, mult]) => {
			const text = `${n}${unit}`;
			expect(durationMs(text)).toBe(n * mult);
			if (n === 0) expect(durationWords(text)).toBe("immediately");
			else expect(durationWords(text)).toMatch(/^\d+ (second|minute|hour|day)s?$/);
		},
	),
);

// ── Transcript JSONL lines(), tree activePath(), Codex rollouts ───────

propTest(
	"lines() reads valid JSONL, skips truncated final line, and rejects corrupt interior lines",
	{ maxRuns: 200 },
	property(gen.array(gen.int({ min: 0, max: 20 }), { minLength: 1, maxLength: 6 }), gen.bool(), (nums, trailingPartial) => {
		const file = join(dir, "sample.jsonl");
		const body = nums.map((n) => JSON.stringify({ n })).join("\n") + (trailingPartial ? '\n{"n":' : "\n");
		writeFileSync(file, body);
		const parsed = lines(file) as { n: number }[];
		expect(parsed.map((x) => x.n)).toEqual(nums);

		// Corrupt interior line must throw SwbError.
		const badFile = join(dir, "bad.jsonl");
		writeFileSync(badFile, `${JSON.stringify({ n: nums[0] })}\n{broken\n${JSON.stringify({ n: 99 })}\n`);
		expect(() => lines(badFile)).toThrow(SwbError);
	}),
);

propTest(
	"activePath() terminates and follows parent links from leaf to root without duplicates",
	{ maxRuns: 200 },
	property(gen.int({ min: 1, max: 8 }), gen.array(gen.int({ min: 0, max: 7 }), { minLength: 1, maxLength: 8 }), (count, parents) => {
		const entries: Entry[] = Array.from({ length: count }, (_, i) => ({
			ref: `e${i}`,
			parent: i === 0 ? null : `e${(parents[i % parents.length] as number) % i}`,
			at: null,
			role: "user",
			parts: [{ type: "text", text: `m${i}` }],
			ending: null,
		}));
		const conv: Conversation = { entries, leaf: `e${count - 1}`, subagents: [] };
		const path = activePath(conv);
		expect(path[0]?.ref).toBe("e0");
		expect(path.at(-1)?.ref).toBe(`e${count - 1}`);
		for (let i = 1; i < path.length; i++) {
			expect(path[i]?.parent).toBe(path[i - 1]?.ref);
		}
	}),
);

const uuidForMs = (ms: number, tail: string) => {
	const hex = ms.toString(16).padStart(12, "0");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-${tail}`;
};

propTest(
	"readCodex finds rollouts across local midnight (both subagents and multi-day reverts near midnight)",
	{ maxRuns: 50 },
	property(gen.int({ min: 1, max: 55 }), (secsBeforeMidnight) => {
		const codexHome = mkdtempSync(join(dir, "codex-"));
		try {
			const midnight16 = new Date(2026, 5, 16, 0, 0, 0, 0).getTime();
			const midnight17 = new Date(2026, 5, 17, 0, 0, 0, 0).getTime();
			// Case 1: subagent id minted moments before Jun 16 midnight, filed in Jun 16 dir.
			const parentId = uuidForMs(midnight16 - 10_000, "000000000001");
			const childId = uuidForMs(midnight16 - secsBeforeMidnight * 1000, "000000000002");
			// Case 2: revert chain where from=Jun 15 23:59:50, to=Jun 16 23:59:xx (<24h later, within 60s of Jun 17)
			// must still scan Jun 16 (day(to)), not skip straight from Jun 15 to Jun 17!
			const midRevertId = uuidForMs(midnight17 - secsBeforeMidnight * 1000 - 2000, "000000000003");
			const finalRevertId = uuidForMs(midnight17 - secsBeforeMidnight * 1000, "000000000004");

			const day15 = join(codexHome, "sessions", "2026", "06", "15");
			const day16 = join(codexHome, "sessions", "2026", "06", "16");
			mkdirSync(day15, { recursive: true });
			mkdirSync(day16, { recursive: true });

			const parentPath = join(day15, `rollout-2026-06-15T23-59-50-${parentId}.jsonl`);
			const childPath = join(day16, `rollout-2026-06-16T00-00-05-${childId}.jsonl`);
			const midPath = join(day16, `rollout-2026-06-16T23-59-00-${parentId}_${midRevertId}.jsonl`);
			const finalPath = join(day16, `rollout-2026-06-16T23-59-30-${parentId}_${finalRevertId}.jsonl`);

			writeFileSync(
				parentPath,
				[
					JSON.stringify({ type: "session_meta", payload: { id: parentId } }),
					JSON.stringify({
						type: "event_msg",
						payload: {
							type: "item_completed",
							item: { type: "CollabAgentToolCall", tool: "spawn_agent", receiver_agents: [{ thread_id: childId, agent_nickname: "kid" }] },
						},
					}),
				].join("\n"),
			);
			writeFileSync(childPath, JSON.stringify({ type: "session_meta", payload: { id: childId } }));
			writeFileSync(
				midPath,
				[
					JSON.stringify({
						type: "session_meta",
						payload: { id: parentId, history_base: { thread_id: parentId, end_ordinal_exclusive: 1 } },
					}),
					JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: "mid branch" } }),
				].join("\n"),
			);
			writeFileSync(
				finalPath,
				[
					JSON.stringify({
						type: "session_meta",
						payload: { id: parentId, history_base: { thread_id: parentId, end_ordinal_exclusive: 1 } },
					}),
					JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: "final branch" } }),
				].join("\n"),
			);

			const conv = readCodex(finalPath);
			expect(conv.subagents.map((s) => s.id)).toEqual([childId]);
			// midPath's abandoned branch must have been discovered and included in entries!
			const allText = conv.entries.flatMap((e) => e.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));
			expect(allText).toContain("mid branch");
			expect(allText).toContain("final branch");
		} finally {
			rmSync(codexHome, { recursive: true, force: true });
		}
	}),
);

propTest(
	"codexProvider handles event_msg entries without payload cleanly",
	{ maxRuns: 50 },
	property(gen.constantFrom("openai", "azure", null), (provider) => {
		const file = join(dir, "provider.jsonl");
		writeFileSync(
			file,
			[
				JSON.stringify({ type: "session_meta", payload: { id: "t1", model_provider: provider } }),
				JSON.stringify({ type: "event_msg" }),
			].join("\n"),
		);
		expect(codexProvider(file)).toBe(provider);
	}),
);
