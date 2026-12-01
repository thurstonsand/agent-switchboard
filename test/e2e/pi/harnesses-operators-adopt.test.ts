import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launched } from "../harness/agents.ts";
import { entry } from "../harness/deck.ts";
import { git, gitRepo, type Scenario } from "../harness/index.ts";
import { piScenario } from "./harness.ts";

// Claude Code and Codex, as swb hosts them: the real TUIs in the sessions server, scripted by fake model servers.

let s: Scenario;
afterEach(async () => {
	try {
		for (const { session_id, tmux_session } of s.query<{ session_id: string; tmux_session: string }>(
			"select session_id, tmux_session from runtimes",
		))
			s.save(`pane-${session_id}.txt`, s.tmux(s.servers.sessions, "capture-pane", "-p", "-J", "-S", "-200", "-t", s.pane(tmux_session)));
		s.save("ls.json", JSON.stringify(s.ls(), null, 2));
		for (const harness of ["claude", "codex"] as const) s.save(`${harness}-requests.json`, JSON.stringify(s.requests(harness), null, 1));
	} catch {}
	await s.cleanup();
});

test("swb adopt --all tracks every session pi, Claude Code, and Codex ran outside swb, archived and searchable, and skips what isn't one", async () => {
	s = piScenario("harnesses", "adopt-all", { harnesses: ["claude", "codex"] });
	const codexConfig = join(s.home, ".codex/config.toml");
	writeFileSync(codexConfig, `${readFileSync(codexConfig, "utf8")}\n[features]\nmulti_agent_v2 = true\n`);
	const outside = (argv: string[], cwd = s.project) => {
		const proc = Bun.spawnSync(argv, { cwd, env: s.env, stdout: "pipe", stderr: "pipe" });
		if (proc.exitCode !== 0)
			throw new Error(`${argv[0]} exited ${proc.exitCode}: ${proc.stderr.toString().slice(-1500)}${proc.stdout.toString().slice(-1500)}`);
	};
	// Each session ran on main; the project has moved on since.
	gitRepo(s, s.project);
	const tracked = await launched(s, "pi", "reply SWB-import-tracked");
	outside([join(s.bin, "pi"), "-p", "reply SWB-import-pi"]);
	// A worktree since deleted: its session is still worth finding.
	const gone = join(s.root, "old-worktree");
	mkdirSync(gone);
	outside([join(s.bin, "pi"), "-p", "reply SWB-import-gone"], gone);
	rmSync(gone, { recursive: true });
	outside([join(s.bin, "claude"), "-p", "reply SWB-import-claude"]);
	const task = `gAAAAA${Buffer.from("reply SWB-import-child").toString("base64url")}`;
	outside([
		join(s.bin, "codex"),
		"exec",
		"--skip-git-repo-check",
		`call spawn_agent ${JSON.stringify({ message: task, task_name: "imported" })}`,
	]);
	git(s, s.project, "checkout", "-q", "-b", "later");
	// A pi-sessions subagent, and sessions that never had a turn: neither is one to track. A handoff's child is.
	const piDir = join(s.env.PI_CODING_AGENT_DIR as string, "sessions", `--${s.project.slice(1).replaceAll("/", "-")}--`);
	const now = new Date().toISOString();
	const pi = (id: string, ...entries: object[]) =>
		writeFileSync(
			join(piDir, `2026-01-01T00-00-00-000Z_${id}.jsonl`),
			`${[{ type: "session", version: 3, id, timestamp: now, cwd: s.project }, ...entries].map((e) => JSON.stringify(e)).join("\n")}\n`,
		);
	const bootstrap = (data: object) => ({ type: "custom", customType: "pi-sessions.handoff-bootstrap", data, timestamp: now });
	const typed = (id: string, text: string) => ({
		type: "message",
		id,
		parentId: null,
		timestamp: now,
		message: { role: "user", content: [{ type: "text", text }], timestamp: 0 },
	});
	pi("child-x", bootstrap({ subagent: { depth: 1 } }));
	pi("handoff-x", bootstrap({ mode: "generate", bootstrapMode: "review", launch: "down" }), typed("h1", "SWB-import-handoff"));
	// An extension's last entry can lead back to the start, leaving the turns on a branch.
	pi("review-x", typed("r1", "SWB-import-review"), {
		type: "custom",
		customType: "review-session",
		id: "r2",
		parentId: null,
		timestamp: now,
		data: { active: false },
	});
	pi("empty-y");
	pi(
		"settled-y",
		{ type: "session_info", name: "named, never asked" },
		{ type: "model_change", id: "m1", parentId: null, timestamp: now, provider: "faux", modelId: "faux" },
	);
	// Claude Code leaves files with no conversation in them; and Codex wrote no session_meta before late 2025.
	const claudeDir = join(s.home, ".claude/projects", s.project.replaceAll(/[^A-Za-z0-9]/g, "-"));
	writeFileSync(join(claudeDir, "00000000-0000-4000-8000-000000000001.jsonl"), "");
	writeFileSync(
		join(claudeDir, "00000000-0000-4000-8000-000000000002.jsonl"),
		`${JSON.stringify({ type: "summary", summary: "Earlier work", leafUuid: "x" })}\n`,
	);
	mkdirSync(join(s.home, ".codex/sessions/2025/08/30"), { recursive: true });
	writeFileSync(
		join(s.home, ".codex/sessions/2025/08/30/rollout-2025-08-30T19-04-54-01ce8a5e-024f-4bfb-ac6f-df0e74b92739.jsonl"),
		`${JSON.stringify({ id: "01ce8a5e-024f-4bfb-ac6f-df0e74b92739", timestamp: "2025-08-30T23:04:54.000Z", instructions: null, git: {} })}\n${JSON.stringify({ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] })}\n`,
	);
	// A subagent from a Codex before `thread_source`, which says so only in `source`.
	const elder = "019dfb10-b4ef-73a3-83de-e5ec372365e5";
	const at = new Date().toISOString();
	const line = (type: string, payload: object) => JSON.stringify({ timestamp: at, type, payload });
	const said = (role: string, kind: string, text: string) =>
		line("response_item", { type: "message", role, content: [{ type: kind, text }] });
	mkdirSync(join(s.home, ".codex/archived_sessions"), { recursive: true });
	writeFileSync(
		join(s.home, `.codex/archived_sessions/rollout-2026-05-05T22-14-29-${elder}.jsonl`),
		`${[
			line("session_meta", {
				id: elder,
				timestamp: at,
				cwd: s.project,
				cli_version: "0.128.0-alpha.1",
				source: { subagent: { thread_spawn: { parent_thread_id: "019dfb0c-3559-74f3-896b-e121ec2f6f15", depth: 1 } } },
			}),
			said("user", "input_text", "check the tests"),
			said("assistant", "output_text", "they pass"),
		].join("\n")}\n`,
	);

	const run = s.swbTry("adopt", "--all");
	s.save("adopt-all.txt", `${run.out}\n${run.err}`);
	console.log(run.out, run.err);
	expect(run.code).toBe(0);
	expect(run.out).toContain("Adopted 6 sessions, archived and indexed: 4 pi, 1 Claude Code, 1 Codex.");
	expect(run.out).toContain(
		"Skipped 4 with no turns, 3 subagents and threads another session ran, 1 from a Codex too old for swb to read.",
	);
	expect(run.out).not.toContain("Couldn't read");

	const adopted = s.ls().filter((e) => e.id !== tracked.id);
	expect(adopted.map((e) => [e.harness, e.archivedAt !== null]).sort()).toEqual([
		["claude", true],
		["codex", true],
		["pi", true],
		["pi", true],
		["pi", true],
		["pi", true],
	]);
	// Claude Code and Codex say which branch they ran on; pi doesn't, and what's checked out now isn't it.
	expect(Object.fromEntries(adopted.filter((e) => e.cwd === s.project).map((e) => [e.harness, e.branch]))).toEqual({
		pi: null,
		claude: "main",
		codex: "main",
	});
	expect(adopted.find((e) => e.cwd === gone)).toMatchObject({ harness: "pi" });
	expect(entry(s, tracked.id).archivedAt).toBeNull();

	// Every one is in the index, the Codex subagent's reply under its parent.
	const found = (query: string) => {
		const out = Bun.spawnSync([`${s.bin}/swb`, "search", "--from", "nobody"], { env: s.env, stdin: Buffer.from(query) });
		return out.stdout.toString();
	};
	for (const marker of ["pi", "gone", "claude", "handoff", "review"])
		expect(found(`SWB-import-${marker}`)).toContain(`SWB-import-${marker}`);
	expect(found("SWB-import-child")).toContain('"subagent":"imported"');

	// Again: nothing new.
	expect(s.swbTry("adopt", "--all").out.trim()).toBe(
		"No new sessions to adopt.\nSkipped 4 with no turns, 3 subagents and threads another session ran, 1 from a Codex too old for swb to read.",
	);
	expect(s.ls()).toHaveLength(7);
});
