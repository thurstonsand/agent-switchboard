import { afterEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionId } from "../../packages/shared/src/index.ts";
import { answered, host, launched, pane, ready, settled, type } from "./harness/agents.ts";
import { config, cursorTo, entry, waitState } from "./harness/deck.ts";
import { AGENT, budgets, git, gitRepo, release, type Scenario, scenario, until } from "./harness/index.ts";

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

test("Claude Code and Codex replace the standalone wt skill only where worktree tools are offered", async () => {
	s = scenario("worktrees", "wt-skill", { harnesses: ["claude", "codex"] });
	const market = join(s.root, "market");
	mkdirSync(join(market, ".claude-plugin"), { recursive: true });
	writeFileSync(
		join(market, ".claude-plugin/marketplace.json"),
		JSON.stringify({ name: "wt", owner: { name: "test" }, plugins: [{ name: "wt", source: "./wt" }] }),
	);
	mkdirSync(join(market, "wt/.claude-plugin"), { recursive: true });
	writeFileSync(join(market, "wt/.claude-plugin/plugin.json"), JSON.stringify({ name: "wt", version: "1.0.0" }));
	for (const dir of [join(market, "wt/skills"), join(s.home, ".agents/skills")]) {
		for (const name of ["wt", "other"]) {
			mkdirSync(join(dir, name), { recursive: true });
			writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: standalone-${name}\n---\nmanual-${name}\n`);
		}
	}
	const skills = join(s.home, ".agents/skills");
	symlinkSync(join(market, "wt/skills/wt"), join(skills, "linked-wt"));
	mkdirSync(join(skills, "disabled"));
	writeFileSync(join(skills, "disabled/SKILL.md"), "---\nname: disabled\ndescription: disabled by user\n---\n");
	appendFileSync(join(s.home, ".codex/config.toml"), '\n[[skills.config]]\nname="disabled"\nenabled=false\n');
	for (const args of [
		["marketplace", "add", market],
		["install", "wt@wt"],
	]) {
		const result = Bun.spawnSync([join(s.bin, "claude"), "plugin", ...args], { env: s.env, cwd: s.project });
		expect(result.exitCode, result.stderr.toString()).toBe(0);
	}
	for (const git of [false, true]) {
		if (git) gitRepo(s, s.project);
		await Promise.all(
			(["claude", "codex"] as const).map(async (harness) => {
				const prompt = `reply ${harness}-${git}`;
				const { id } = await launched(s, harness, prompt);
				const context = String(
					s.requests(harness).find((r) => String(r.context).includes(prompt) && Array.isArray(r.tools) && r.tools.length)?.context,
				);
				expect(context.includes("swb_worktree_*")).toBe(git);
				if (harness === "codex") {
					expect(context).toContain("other/SKILL.md");
					expect(context).not.toContain("disabled/SKILL.md");
					expect(context.includes("- wt: (file:")).toBe(!git);
					expect(context.includes("- wt:wt: (file:")).toBe(!git);
				} else {
					expect(context).toContain("standalone-other");
					expect(context.includes("standalone-wt")).toBe(!git);
					const since = type(s, id, "/wt:wt fork example");
					await settled(s, id, "explicit wt skill", since);
					const expanded = String(
						s.requests(harness).findLast((r) => String(r.context).includes(prompt) && String(r.lastText).includes("fork example"))
							?.lastText,
					);
					expect(expanded).toContain("fork example");
					expect(expanded.includes("swb_worktree")).toBe(git);
					expect(expanded.includes("manual-wt")).toBe(!git);
				}
			}),
		);
	}
});

test("a Codex move asked for before swb has recorded its turn still carries on in the new directory", async () => {
	s = scenario("worktrees", "codex-move-unrecorded");
	const dest = join(s.root, "dest");
	mkdirSync(dest);
	const codex = await launched(s, "codex", "reply up");
	const before = pid(codex.id) as number;

	// The call gets to swb first, as Codex makes it, and the turn it's from is recorded a moment later.
	const move = Bun.spawn([join(s.bin, "swb"), "__call", "swb_move_session", "--from", codex.id, "--mid-turn"], {
		env: s.env,
		cwd: s.project,
		stdin: new Blob([JSON.stringify({ cwd: dest })]),
	});
	await Bun.sleep(500);
	type(s, codex.id, "hold moving");
	await until(() => s.signal("moving.entered") !== "", ready, "the turn running");
	expect(await move.exited).toBe(0);
	expect(pid(codex.id)).toBe(before);
	release(s, "moving");

	await until(
		() => s.requests("codex").some((r) => JSON.stringify(r.texts).includes(`Session moved to ${realpathSync(dest)}.`)),
		15_000,
		"the turn carried on after the move",
	);
	await restartedIn(codex.id, before, dest, "Codex moved");
});

test("Claude Code native unprefixed /mv and /wt run with 0 LLM tokens", async () => {
	s = scenario("worktrees", "claude-native-slash", { harnesses: ["claude"] });
	gitRepo(s, s.project);
	const project = realpathSync(s.project);
	const elsewhere = join(s.root, "elsewhere");
	mkdirSync(elsewhere);
	const elsewhereReal = realpathSync(elsewhere);

	const claude = await launched(s, "claude", "reply claude-ready");
	const reqsBefore = s.requests("claude").length;

	// /wt list runs without an LLM call.
	type(s, claude.id, "/wt list");
	await until(() => pane(s, claude.id).includes("main"), budgets.settle, "Claude /wt list output");
	expect(s.requests("claude").length).toBe(reqsBefore);

	// /wt fork creates worktree and restarts Claude there with 0 LLM tokens.
	const pidBeforeFork = pid(claude.id);
	type(s, claude.id, "/wt fork cc-slash");
	await until(
		() => {
			const e = entry(s, claude.id);
			return e.live && e.activity === "idle" && e.branch === "cc-slash" && pid(claude.id) !== pidBeforeFork;
		},
		ready,
		"Claude moved into cc-slash worktree",
	);
	expect(entry(s, claude.id)).toMatchObject({ project, branch: "cc-slash", live: true });
	expect(s.requests("claude").length).toBe(reqsBefore);

	// /mv moves Claude cross-project with 0 LLM tokens.
	const pidBeforeMv = pid(claude.id);
	type(s, claude.id, `/mv ${elsewhere}`);
	await restartedIn(claude.id, pidBeforeMv, elsewhereReal, "Claude moved to elsewhere via /mv");
	expect(entry(s, claude.id)).toMatchObject({ cwd: elsewhereReal, project: elsewhereReal, live: true });
	expect(s.requests("claude").length).toBe(reqsBefore);
});

test("Claude Code woken with no prompt registers even when the user's own /wt holds the name", async () => {
	s = scenario("worktrees", "claude-user-wt", { harnesses: ["claude"] });
	gitRepo(s, s.project);
	const { id } = await launched(s, "claude", "reply claude-ready");
	s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(host(s, id)));
	await until(() => !entry(s, id).live, budgets.settle, "dormant");
	mkdirSync(join(s.home, ".claude/commands"), { recursive: true });
	writeFileSync(join(s.home, ".claude/commands/wt.md"), "---\ndescription: the user's own wt\n---\nRun wt $ARGUMENTS\n");
	s.swb("wake", id);
	await until(() => entry(s, id).live, ready, "woken session registered");
	await until(() => pane(s, id).includes("swb's /wt is off"), budgets.settle, "the line saying its /wt is off");
});

test("Deck m opens Move menu in git repos (dirty merge disables rebase/squash) and skips straight to directory picker outside git", async () => {
	s = scenario("worktrees", "deck-move");
	const plainDir = join(s.root, "plain");
	const otherDir = join(s.root, "other");
	mkdirSync(plainDir);
	mkdirSync(otherDir);
	gitRepo(s, s.project);
	const project = realpathSync(s.project);
	const plainReal = realpathSync(plainDir);
	const otherReal = realpathSync(otherDir);
	config(s, `[dirs]\ninclude = [${JSON.stringify(plainReal)}, ${JSON.stringify(otherReal)}]\n`);

	// Launch one session in the git repo and one outside git.
	const gitSession = await launched(s, AGENT, "reply in-git");
	const plainOut = JSON.parse(
		await Bun.spawn([`${s.bin}/swb`, "launch", "--harness", AGENT, "--cwd", plainDir, "--title", "Plain"], {
			env: s.env,
			cwd: plainDir,
			stdin: new Blob(["reply in-plain"]),
			stdout: "pipe",
			stderr: "inherit",
		}).stdout.text(),
	) as { output: { link: string } };
	await settled(s, sessionId(plainOut.output.link), "plain session idle", 0);
	const plainId = sessionId(plainOut.output.link);

	s.swb("drive", "start", "--size", "160x40");
	await waitState(s, "deck ready", (x) => x.ready);

	// Verify g opens Group (remapped from m).
	await cursorTo(s, gitSession.id);
	s.keys("g");
	await waitState(s, "group overlay", (x) => x.mode === "name");
	expect(s.screen()).toContain("Group");
	s.keys("Escape");
	await waitState(s, "roster", (x) => x.mode === "roster");

	// Outside git: m skips straight to directory picker (`move session to`), no Launch card.
	await cursorTo(s, plainId);
	const plainPid = pid(plainId);
	s.keys("m");
	await waitState(s, "directory picker for move", (x) => x.mode === "picker");
	expect(s.screen()).toContain("move session to");
	expect(s.screen()).not.toContain("Launch");
	s.keys("-l", "other");
	await waitState(s, "other selected in picker", (x) => x.picker?.rows[x.picker.choice]?.path === otherReal);
	s.keys("Enter");
	await restartedIn(plainId, plainPid, otherReal, "plain session moved via Deck picker");
	expect(entry(s, plainId)).toMatchObject({ cwd: otherReal, project: otherReal, live: true });

	// Dormant session outside git also moves cleanly via Deck m.
	s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(host(s, plainId)));
	await until(() => !entry(s, plainId).live, budgets.settle, "plain session dormant");
	await cursorTo(s, plainId);
	s.keys("m");
	await waitState(s, "directory picker for dormant move", (x) => x.mode === "picker");
	s.keys("-l", "plain");
	await waitState(s, "plain selected in picker", (x) => x.picker?.rows[x.picker.choice]?.path === plainReal);
	s.keys("Enter");
	await until(() => entry(s, plainId).cwd === plainReal, budgets.settle, "dormant session moved");
	expect(entry(s, plainId)).toMatchObject({ cwd: plainReal, project: plainReal, live: false });

	// Inside git repo with wt: m opens Move menu (`Move · ⎇ main`), Fork sub-form creates worktree & moves session.
	await cursorTo(s, gitSession.id);
	const gitPidBeforeFork = pid(gitSession.id);
	s.keys("m");
	await waitState(s, "move menu", (x) => x.mode === "move");
	await until(() => s.screen().includes("Move · ⎇ main") && s.screen().includes("Fork"), budgets.settle, "Move menu loaded");
	s.save("move-menu.txt", s.screen());
	s.keys("2");
	await waitState(s, "Fork sub-form", (x) => x.move?.step === "fork");
	s.keys("-l", "deck-feat");
	s.keys("Enter");
	await until(
		() => {
			const e = entry(s, gitSession.id);
			return e.live && e.activity === "idle" && e.branch === "deck-feat" && pid(gitSession.id) !== gitPidBeforeFork;
		},
		ready,
		"git session moved into deck-feat worktree",
	);
	const deckWt = entry(s, gitSession.id).cwd;

	// Make deck-feat dirty and open Merge sub-form: Rebase and Squash are dimmed/disabled (`requires clean tree`), Staged works.
	writeFileSync(join(deckWt, "dirty.txt"), "uncommitted change\n");
	// Start a second open session inside deck-feat: Deck Merge must refuse BEFORE mutating main.
	const bystanderOut = JSON.parse(
		await Bun.spawn([`${s.bin}/swb`, "launch", "--harness", AGENT, "--cwd", deckWt, "--title", "Bystander"], {
			env: s.env,
			cwd: deckWt,
			stdin: new Blob(["reply bystander"]),
			stdout: "pipe",
			stderr: "inherit",
		}).stdout.text(),
	) as { output: { link: string } };
	await settled(s, sessionId(bystanderOut.output.link), "bystander idle", 0);
	await cursorTo(s, gitSession.id);
	s.keys("m");
	await waitState(s, "move menu in worktree", (x) => x.mode === "move");
	await until(() => s.screen().includes("Move · ⎇ deck-feat") && s.screen().includes("Merge"), budgets.settle, "Worktree Move menu");
	s.keys("4");
	await waitState(s, "Merge sub-form", (x) => x.move?.step === "merge");
	await until(() => s.screen().includes("requires clean tree"), budgets.settle, "Dirty merge warning and disabled options");
	s.save("move-merge-dirty.txt", s.screen());
	s.keys("Enter");
	await until(() => s.screen().includes("still used by"), budgets.settle, "Deck merge refused while bystander is open");
	expect(existsSync(join(project, "dirty.txt"))).toBe(false);
	expect(existsSync(deckWt)).toBe(true);

	// Archive the bystander, then Merge succeeds cleanly and returns session to main.
	s.swb("archive", sessionId(bystanderOut.output.link));
	await cursorTo(s, gitSession.id);
	s.keys("m");
	await waitState(s, "move menu in worktree after archive", (x) => x.mode === "move");
	await until(() => s.screen().includes("Move · ⎇ deck-feat") && s.screen().includes("Merge"), budgets.settle, "Worktree Move menu");
	s.keys("4");
	await waitState(s, "Merge sub-form after archive", (x) => x.move?.step === "merge");
	const gitPidBeforeMerge = pid(gitSession.id);
	s.keys("Enter");
	await restartedIn(gitSession.id, gitPidBeforeMerge, project, "git session merged back to main");
	expect(existsSync(deckWt)).toBe(false);
	expect(existsSync(join(project, "dirty.txt"))).toBe(true);
});

for (const harness of ["claude", "codex"] as const)
	test(`${harness}: Esc while a worktree fork that moves the session runs doesn't stop it halfway, and the move lands`, async () => {
		s = scenario("worktrees", `escape-fork-${harness}`, { harnesses: [harness] });
		gitRepo(s, s.project);
		const hooked = join(s.root, "hooked");
		const hook = join(s.project, ".git/hooks/post-checkout");
		writeFileSync(hook, `#!/bin/sh\ntouch ${hooked}\nsleep 4\n`, { mode: 0o755 });
		const { id } = await launched(s, harness, "reply ready");
		const before = pid(id);
		type(s, id, `discover swb_worktree_fork ${JSON.stringify({ name: "esc-wt", clean: true, move_session: true })}`);
		await until(() => existsSync(hooked), ready, "the fork's checkout hook running");
		s.tmux(s.servers.sessions, "send-keys", "-t", s.pane(host(s, id)), "Escape");
		const asked = s.requests(harness).length;
		await until(
			() => {
				const e = entry(s, id);
				return e.live && e.activity === "idle" && e.branch === "esc-wt" && pid(id) !== before;
			},
			ready,
			"the session moved into esc-wt despite Esc",
		);
		// Stopped stays idle: the move doesn't carry the turn Esc ended back on.
		await Bun.sleep(2000);
		expect(s.requests(harness).length).toBe(asked);
		s.save("escaped.txt", pane(s, id));
	});

test("an Operator forks a worktree in the repository it names, stays put, and launches a session there", async () => {
	s = scenario("worktrees", "operator");
	gitRepo(s, s.project);
	const project = realpathSync(s.project);
	const operatorDir = join(s.env.XDG_CONFIG_HOME as string, "agent-switchboard", "operator");
	mkdirSync(operatorDir, { recursive: true });
	const launch = async (cwd: string, briefing: string, from?: string) => {
		const since = Date.now();
		const out = JSON.parse(
			await Bun.spawn([`${s.bin}/swb`, "launch", "--harness", AGENT, "--cwd", cwd, ...(from ? ["--from", from] : [])], {
				env: s.env,
				cwd,
				stdin: new Blob([briefing]),
				stdout: "pipe",
				stderr: "inherit",
			}).stdout.text(),
		) as { output: { link: string } };
		const id = sessionId(out.output.link);
		await settled(s, id, `${briefing}'s first turn`, since);
		return id;
	};
	const op = await launch(operatorDir, "reply op-up");
	expect(entry(s, op)).toMatchObject({ operator: true, cwd: realpathSync(operatorDir) });
	const opPid = pid(op);
	const fork = async (args: Record<string, unknown>, what: string) => {
		const at = type(s, op, `discover swb_worktree_fork ${JSON.stringify({ name: "op-wt", clean: true, ...args })}`);
		await answered(s, op, "tool done", what, at);
		return s.requests(AGENT).findLast((r) => r.toolOutput !== null)?.toolOutput as string;
	};

	expect(await fork({ move_session: false }, "fork without repo")).toContain("name the one to act on with repo");
	expect(await fork({ repo: project, move_session: true }, "fork moving the Operator")).toContain("An Operator never moves");
	expect(git(s, project, "branch", "--list", "op-wt")).toBe("");

	expect(await fork({ repo: project, move_session: false }, "fork in the named repo")).toContain("Created worktree");
	const worktree = git(s, project, "worktree", "list", "--porcelain")
		.split("\n\n")
		.find((block) => block.includes("branch refs/heads/op-wt"))
		?.match(/^worktree (.+)$/m)?.[1] as string;
	expect(worktree).toBeDefined();
	expect(entry(s, op)).toMatchObject({ cwd: realpathSync(operatorDir), live: true });
	expect(pid(op)).toBe(opPid);

	const worker = await launch(worktree, "reply worker-up", op);
	expect(entry(s, worker)).toMatchObject({ project, branch: "op-wt", operator: false });
});
