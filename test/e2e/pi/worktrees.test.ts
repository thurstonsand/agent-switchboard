import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionId } from "../../../packages/shared/src/index.ts";
import { answered, host, launched, pane, ready, settled, type } from "../harness/agents.ts";
import { entry, reply, waitState } from "../harness/deck.ts";
import { budgets, git, gitRepo, type Scenario, until } from "../harness/index.ts";
import { piScenario } from "./harness.ts";

let s: Scenario;
afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
	} catch {}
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

const pid = (id: string) => s.query<{ pid: number }>("select pid from runtimes where session_id = ?", id)[0]?.pid;

function setGroup(id: string, group: string | null): void {
	s.call("swb_update_session", id, { group });
}

function transcript(id: string): string {
	const [row] = s.query<{ t: string }>("select transcript as t from sessions where session_id = ?", id) as [{ t: string }];
	return row.t;
}

async function restartedIn(id: string, beforePid: number | undefined, dest: string, what: string): Promise<void> {
	const target = realpathSync(dest);
	await until(
		() => {
			const e = entry(s, id);
			return e.live && e.activity === "idle" && e.cwd === target && pid(id) !== beforePid;
		},
		ready,
		what,
	);
}

test("native pi /mv and /wt work without pi-wt installed, using 0 LLM tokens", async () => {
	s = piScenario("worktrees", "pi-native-slash");
	gitRepo(s, s.project);
	const project = realpathSync(s.project);
	const elsewhere = join(s.root, "elsewhere");
	mkdirSync(elsewhere);
	const elsewhereReal = realpathSync(elsewhere);

	s.swb("drive", "start", "--", "new");
	const st = await waitState(s, "pi live with keyboard", (x) => x.staged.kind === "live" && x.focus === "stage", budgets.ready);
	await reply(s, "native-start");
	const id = st.staged.id as string;
	const origTranscript = transcript(id);

	// Group the session so cross-project /mv verifies group clearing.
	setGroup(id, "focus");
	expect(entry(s, id).group).toBe("focus");

	// /wt list works in-place without moving or calling the LLM.
	const promptsBefore = (s.query<{ n: number }>("select last_prompt_at as n from sessions where session_id = ?", id)[0] as { n: number }).n;
	s.keys("-l", "\x1b[200~/wt list\x1b[201~", "Enter");
	await until(() => pane(s, id).includes("main"), budgets.settle, "/wt list output");
	expect(entry(s, id).cwd).toBe(project);
	expect((s.query<{ n: number }>("select last_prompt_at as n from sessions where session_id = ?", id)[0] as { n: number }).n).toBe(
		promptsBefore,
	);

	// /wt fork creates a worktree and moves pi into it (same project, keeps group).
	const pidBeforeFork = pid(id);
	s.keys("-l", "\x1b[200~/wt fork feat-native\x1b[201~", "Enter");
	await until(
		() => {
			const e = entry(s, id);
			return e.live && e.activity === "idle" && e.branch === "feat-native" && pid(id) !== pidBeforeFork;
		},
		ready,
		"pi moved into feat-native worktree",
	);
	const wtPath = entry(s, id).cwd;
	expect(wtPath).not.toBe(project);
	expect(entry(s, id)).toMatchObject({ project, branch: "feat-native", group: "focus", live: true });
	expect(existsSync(origTranscript)).toBe(false);
	expect(existsSync(transcript(id))).toBe(true);
	await until(() => pane(s, id).includes("native-start"), budgets.settle, "conversation preserved after /wt fork");

	// /wt merge --staged merges back to main, removes the worktree, and moves pi back to main.
	writeFileSync(join(wtPath, "hello.txt"), "from feat-native\n");
	git(s, wtPath, "add", "hello.txt");
	git(s, wtPath, "commit", "-q", "-m", "add hello");
	const pidBeforeMerge = pid(id);
	s.keys("-l", "\x1b[200~/wt merge --staged\x1b[201~", "Enter");
	await restartedIn(id, pidBeforeMerge, project, "pi returned to main after /wt merge");
	expect(existsSync(wtPath)).toBe(false);
	expect(existsSync(join(project, "hello.txt"))).toBe(true);

	// /mv moves cross-project, clears group, and preserves conversation.
	const pidBeforeMv = pid(id);
	s.keys("-l", `\x1b[200~/mv ${elsewhere}\x1b[201~`, "Enter");
	await restartedIn(id, pidBeforeMv, elsewhereReal, "pi moved to elsewhere");
	expect(entry(s, id)).toMatchObject({ cwd: elsewhereReal, project: elsewhereReal, group: null, live: true });
	expect((s.query<{ n: number }>("select last_prompt_at as n from sessions where session_id = ?", id)[0] as { n: number }).n).toBe(
		promptsBefore,
	);
});

test("swb_move_session moves pi, Claude Code, and Codex with wake prompt, and Operators cannot move", async () => {
	s = piScenario("worktrees", "agent-move-all", { harnesses: ["claude", "codex"] });
	const destPi = join(s.root, "dest-pi");
	const destClaude = join(s.root, "dest-claude");
	const destCodex = join(s.root, "dest-codex");
	mkdirSync(destPi);
	mkdirSync(destClaude);
	mkdirSync(destCodex);

	const [piS, claudeS, codexS] = await Promise.all([
		launched(s, "pi", "reply pi-up"),
		launched(s, "claude", "reply claude-up"),
		launched(s, "codex", "reply codex-up"),
	]);

	for (const session of [piS, claudeS, codexS]) setGroup(session.id, "moving");

	const [piPid, claudePid, codexPid] = [pid(piS.id), pid(claudeS.id), pid(codexS.id)];
	const since = Date.now();
	type(s, piS.id, `discover swb_move_session ${JSON.stringify({ cwd: destPi })}`);
	type(s, claudeS.id, `discover swb_move_session ${JSON.stringify({ cwd: destClaude })}`);
	type(s, codexS.id, `discover swb_move_session ${JSON.stringify({ cwd: destCodex })}`);

	await Promise.all([
		restartedIn(piS.id, piPid, destPi, "pi restarted in dest-pi"),
		restartedIn(claudeS.id, claudePid, destClaude, "Claude restarted in dest-claude"),
		restartedIn(codexS.id, codexPid, destCodex, "Codex restarted in dest-codex"),
	]);

	// All three woke with the Session moved prompt and cleared their cross-project group.
	await until(() => s.signal("moved.prompt").includes(realpathSync(destPi)), ready, "pi received move wake prompt");
	await until(
		() => s.requests("claude").some((r) => String(r.prompt).includes(`Session moved to ${realpathSync(destClaude)}.`)),
		ready,
		"Claude received move wake prompt",
	);
	await until(
		() => s.requests("codex").some((r) => JSON.stringify(r.texts).includes(`Session moved to ${realpathSync(destCodex)}.`)),
		ready,
		"Codex received move wake prompt",
	);
	await Promise.all([
		settled(s, piS.id, "pi settled after move", since),
		settled(s, claudeS.id, "Claude settled after move", since),
		settled(s, codexS.id, "Codex settled after move", since),
	]);

	expect(entry(s, piS.id)).toMatchObject({ cwd: realpathSync(destPi), project: realpathSync(destPi), group: null, live: true });
	expect(entry(s, claudeS.id)).toMatchObject({ cwd: realpathSync(destClaude), project: realpathSync(destClaude), group: null, live: true });
	expect(entry(s, codexS.id)).toMatchObject({ cwd: realpathSync(destCodex), project: realpathSync(destCodex), group: null, live: true });

	// CLI refusals: nonexistent directory, non-directory file, same directory, and Operator sessions.
	const file = join(s.root, "not-a-dir.txt");
	writeFileSync(file, "x");
	expect(s.swbTry("move", piS.id, join(s.root, "missing"))).toMatchObject({ code: 1, err: expect.stringContaining("does not exist") });
	expect(s.swbTry("move", piS.id, file)).toMatchObject({ code: 1, err: expect.stringContaining("Not a directory") });
	expect(s.swbTry("move", piS.id, destPi)).toMatchObject({ code: 1, err: expect.stringContaining("Already in") });

	// Operators do not get the move tool and cannot be moved.
	const operatorDir = join(s.env.XDG_CONFIG_HOME as string, "agent-switchboard", "operator");
	mkdirSync(operatorDir, { recursive: true });
	const opOut = JSON.parse(
		await Bun.spawn([`${s.bin}/swb`, "launch", "--harness", "pi", "--cwd", operatorDir, "--title", "Op"], {
			env: s.env,
			cwd: s.project,
			stdin: new Blob(["tools op"]),
			stdout: "pipe",
			stderr: "inherit",
		}).stdout.text(),
	) as { output: { link: string } };
	await until(() => s.signal("tools.op") !== "", ready, "Operator tools recorded");
	const opTools = JSON.parse(s.signal("tools.op")) as string[];
	expect(opTools).not.toContain("swb_move_session");
	expect(s.swbTry("move", sessionId(opOut.output.link), destPi)).toMatchObject({ code: 1, err: expect.stringContaining("Operator") });
});

test("pi: Esc while a worktree fork that moves the session runs lets the fork finish, and the session moves without carrying the turn on", async () => {
	s = piScenario("worktrees", "escape-fork-pi");
	gitRepo(s, s.project);
	const hooked = join(s.root, "hooked");
	writeFileSync(join(s.project, ".git/hooks/post-checkout"), `#!/bin/sh\ntouch ${hooked}\nsleep 4\n`, { mode: 0o755 });
	const { id } = await launched(s, "pi", "reply ready");
	const before = pid(id);
	type(s, id, `discover swb_worktree_fork ${JSON.stringify({ name: "esc-wt", clean: true, move_session: true })}`);
	await until(() => existsSync(hooked), ready, "the fork's checkout hook running");
	const prompted = () => s.query<{ n: number }>("select last_prompt_at as n from sessions where session_id = ?", id)[0]?.n;
	const asked = prompted();
	s.tmux(s.servers.sessions, "send-keys", "-t", s.pane(host(s, id)), "Escape");
	await until(
		() => {
			const e = entry(s, id);
			return e.live && e.activity === "idle" && e.branch === "esc-wt" && pid(id) !== before;
		},
		ready,
		"the session moved into esc-wt despite Esc",
	);
	await Bun.sleep(2000);
	expect(prompted()).toBe(asked);
	expect(entry(s, id).activity).toBe("idle");
	s.save("escaped.txt", pane(s, id));
});

test("pi advertises session-aware tools instead of pi-wt's skill only in git", async () => {
	s = piScenario("worktrees", "pi-wt-skill", { packages: ["@thurstonsand/pi-wt"] });
	const other = join(s.home, ".pi/agent/skills/other");
	mkdirSync(other, { recursive: true });
	writeFileSync(join(other, "SKILL.md"), "---\nname: other\ndescription: unrelated skill\n---\n");
	await launched(s, "pi", "tools plain");
	expect(s.signal("context.plain")).toContain("wt/SKILL.md");
	expect(s.signal("context.plain")).not.toContain("swb_worktree");
	gitRepo(s, s.project);
	await launched(s, "pi", "tools repo");
	expect(s.signal("context.repo")).toContain("other/SKILL.md");
	expect(s.signal("context.repo")).not.toContain("wt/SKILL.md");
	expect(s.signal("context.repo")).toContain("swb_worktree");
	s.save("context.json", s.signal("context.repo"));
});

test("deferred swb_worktree_* tools are discovered via tool_search/ToolSearch across pi, Claude Code, and Codex, and enforce safety guards", async () => {
	s = piScenario("worktrees", "agent-worktree-all", { harnesses: ["claude", "codex"] });
	gitRepo(s, s.project);
	const project = realpathSync(s.project);

	const [piS, claudeS, codexS] = await Promise.all([
		launched(s, "pi", "tools pi-init"),
		launched(s, "claude", "reply claude-init"),
		launched(s, "codex", "reply codex-init"),
	]);

	// Deferred check: move and worktree tools are NOT upfront active in pi; tool_search IS active.
	const piActive = JSON.parse(s.signal("tools.pi-init")) as string[];
	expect(piActive).not.toContain("swb_move_session");
	expect(piActive).toContain("tool_search");
	expect(piActive.some((t) => t.startsWith("swb_worktree_"))).toBe(false);

	// Deferred check: Claude Code defers swb_move_session and all 6 swb_worktree_* tools behind ToolSearch.
	const claudeInit = s.requests("claude").find((r) => Array.isArray(r.tools) && r.tools.length > 0);
	const claudeTools = (claudeInit?.tools ?? []) as string[];
	expect(claudeTools.some((t) => t.endsWith("__swb_move_session"))).toBe(false);
	expect(claudeTools.some((t) => t.includes("__swb_worktree_"))).toBe(false);
	const claudeCtx = String(claudeInit?.context ?? "");
	expect(claudeCtx).toContain("mcp__plugin_swb_swb__swb_move_session");
	for (const name of ["list", "fork", "checkout", "merge", "remove", "rebranch"]) {
		expect(claudeCtx).toContain(`mcp__plugin_swb_swb__swb_worktree_${name}`);
	}
	expect(claudeCtx).not.toContain("swb_worktree_rebase");

	// Deferred check: Codex hides swb_move_session and swb_worktree_* behind tool_search.
	const codexInit = s.requests("codex").find((r) => Array.isArray(r.tools) && r.tools.length > 0);
	const codexTools = (codexInit?.tools ?? []) as string[];
	expect(codexTools).not.toContain("swb_move_session");
	expect(codexTools.some((t) => t.startsWith("swb_worktree_"))).toBe(false);

	// 1. pi discovers and calls swb_worktree_fork (move_session: true), swb_worktree_list, swb_worktree_rebranch, swb_worktree_merge.
	const piPidBeforeFork = pid(piS.id);
	type(s, piS.id, `discover swb_worktree_fork ${JSON.stringify({ name: "pi-wt", clean: false, move_session: true })}`);
	await until(
		() => {
			const e = entry(s, piS.id);
			return e.live && e.activity === "idle" && e.branch === "pi-wt" && pid(piS.id) !== piPidBeforeFork;
		},
		ready,
		"pi forked and moved into pi-wt",
	);
	const piWtPath = entry(s, piS.id).cwd;
	expect(piWtPath).not.toBe(project);

	// 2. Claude Code discovers and calls swb_worktree_fork (move_session: false -> stays in main) and swb_worktree_list.
	const claudePidBefore = pid(claudeS.id);
	const claudeForkAt = type(
		s,
		claudeS.id,
		`discover swb_worktree_fork ${JSON.stringify({ name: "cc-stay", clean: true, move_session: false })}`,
	);
	await answered(s, claudeS.id, "tool done", "Claude forked without moving", claudeForkAt);
	expect(entry(s, claudeS.id).cwd).toBe(project);
	expect(pid(claudeS.id)).toBe(claudePidBefore);
	const claudeListAt = type(s, claudeS.id, `discover swb_worktree_list ${JSON.stringify({})}`);
	await answered(s, claudeS.id, "tool done", "Claude listed worktrees", claudeListAt);
	expect(s.requests("claude").some((r) => String(r.toolOutput).includes("cc-stay") && String(r.toolOutput).includes(piWtPath))).toBe(true);

	// Cross-session safety guard: Claude cannot remove pi-wt while piS is open in it.
	const claudeGuardAt = type(s, claudeS.id, `discover swb_worktree_remove ${JSON.stringify({ name: "pi-wt", preserve_branch: false })}`);
	await answered(s, claudeS.id, "tool done", "Claude remove refused by cross-session guard", claudeGuardAt);
	expect(s.requests("claude").some((r) => String(r.toolOutput).includes("still used by"))).toBe(true);
	expect(existsSync(piWtPath)).toBe(true);

	// 3. Codex discovers and calls swb_worktree_checkout (move_session: true) on a branch, then swb_worktree_remove (preserve_branch: true).
	git(s, project, "branch", "codex-branch");
	const codexPidBeforeCo = pid(codexS.id);
	type(s, codexS.id, `discover swb_worktree_checkout ${JSON.stringify({ branch: "codex-branch", move_session: true })}`);
	await until(
		() => {
			const e = entry(s, codexS.id);
			return e.live && e.activity === "idle" && e.branch === "codex-branch" && pid(codexS.id) !== codexPidBeforeCo;
		},
		ready,
		"Codex checked out and moved into codex-branch",
	);
	const codexWtPath = entry(s, codexS.id).cwd;
	expect(codexWtPath).not.toBe(project);

	const codexPidBeforeRm = pid(codexS.id);
	type(s, codexS.id, `discover swb_worktree_remove ${JSON.stringify({ name: "codex-branch", preserve_branch: true })}`);
	await restartedIn(codexS.id, codexPidBeforeRm, project, "Codex returned to main after removing its own worktree");
	expect(existsSync(codexWtPath)).toBe(false);
	expect(git(s, project, "branch", "--list", "codex-branch")).toContain("codex-branch");

	// 4. pi rebranches pi-wt -> pi-rebranched (simulating a landed PR whose remote branch was deleted), commits a file, and merges back to main.
	const bareOrigin = join(s.root, "origin.git");
	git(s, s.root, "init", "--bare", "-q", bareOrigin);
	git(s, project, "remote", "add", "origin", bareOrigin);
	git(s, project, "push", "-q", "-u", "origin", "main");
	git(s, piWtPath, "push", "-q", "-u", "origin", "pi-wt");
	git(s, piWtPath, "push", "-q", "origin", "--delete", "pi-wt");
	git(s, project, "fetch", "-q", "--prune");
	const piPidBeforeRebranch = pid(piS.id);
	type(s, piS.id, `call swb_worktree_rebranch ${JSON.stringify({ name: "pi-wt", branch: "pi-rebranched" })}`);
	await until(
		() => {
			const e = entry(s, piS.id);
			return e.live && e.activity === "idle" && e.branch === "pi-rebranched" && pid(piS.id) !== piPidBeforeRebranch;
		},
		ready,
		"pi rebranched to pi-rebranched",
	);
	const rebranchedPath = entry(s, piS.id).cwd;
	writeFileSync(join(rebranchedPath, "merged.txt"), "from rebranch\n");
	git(s, rebranchedPath, "add", "merged.txt");
	git(s, rebranchedPath, "commit", "-q", "-m", "rebranched commit");
	const piPidBeforeMerge = pid(piS.id);
	type(s, piS.id, `call swb_worktree_merge ${JSON.stringify({ name: "pi-rebranched", mode: "staged" })}`);
	await restartedIn(piS.id, piPidBeforeMerge, project, "pi merged and returned to main");
	expect(existsSync(rebranchedPath)).toBe(false);
	expect(existsSync(join(project, "merged.txt"))).toBe(true);
});
