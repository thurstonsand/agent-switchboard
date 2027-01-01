import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pidAlive } from "../../../packages/shared/src/index.ts";
import { entry, reply, state, waitState } from "../harness/deck.ts";
import { budgets, git, gitRepo, gitWorktree, type Scenario, until } from "../harness/index.ts";
import { piScenario } from "./harness.ts";

let s: Scenario;
afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
		s.save("final-ls.json", JSON.stringify(s.ls(), null, 2));
	} catch {}
	await s.cleanup();
});

function transcript(id: string): string {
	const [row] = s.query<{ t: string }>("select transcript as t from sessions where session_id = ?", id) as [{ t: string }];
	return row.t;
}

/** Closes a pi's pane and waits for its process, which can outlive the pane and keeps any other pi from taking its session. */
async function killed(host: string): Promise<void> {
	const [{ pid }] = s.query<{ pid: number }>("select pid from runtimes where tmux_session = ?", host) as [{ pid: number }];
	s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(host));
	await until(() => !pidAlive(pid), budgets.settle, "the killed pi gone");
}

/** A live session on the Stage with the keyboard and one turn in, then moved by a pi-wt command until swb follows it somewhere new. */
async function moved(command: string): Promise<{ id: string; from: string; cwd: string }> {
	s.swb("drive", "start", "--", "new");
	const st = await waitState(s, "the new pi live with the keyboard", (x) => x.staged.kind === "live" && x.focus === "stage", budgets.ready);
	await reply(s, "before the move");
	const id = st.staged.id as string;
	const from = transcript(id);
	s.save("before.txt", s.screen());
	// Paste the complete command so Enter submits it instead of confirming argument completion.
	s.keys("-l", `\x1b[200~${command}\x1b[201~`, "Enter");
	const { cwd } = await until(
		() => entry(s, id).cwd !== s.project && entry(s, id),
		budgets.settle,
		`swb following the session after ${command}`,
	);
	s.save("after.txt", s.screen());
	return { id, from, cwd };
}

/** Quits the moved session's pi, then wakes it from the roster: it must come back where it went, with its conversation. */
async function wakesWhereItWent(id: string, cwd: string): Promise<void> {
	const host = state(s).staged.host as string;
	await killed(host);
	await waitState(s, "the exited card", (x) => x.staged.id === id && x.staged.kind === "exited");
	await until(() => s.screen().includes("before the move"), budgets.settle, "the conversation on the exited card");
	s.save("exited.txt", s.screen());
	s.keys("w");
	await waitState(s, "woken", (x) => x.staged.id === id && x.staged.kind === "live", budgets.ready);
	const shown = cwd.replace(s.env.HOME as string, "~");
	await until(() => s.screen().includes(shown) && s.screen().includes("before the move"), budgets.settle, "pi back in the new directory");
	s.save("woken.txt", s.screen());
	expect(s.query<{ cwd: string }>("select cwd from runtimes where session_id = ?", id)).toEqual([{ cwd }]);
	expect(s.ls().map((e) => e.id)).toEqual([id]);
}

test("/mv to another directory: swb follows the session there, into that directory's project, and it wakes there with its conversation", async () => {
	s = piScenario("phase6", "mv", { packages: ["@thurstonsand/pi-wt"] });
	const elsewhere = join(s.root, "elsewhere");
	mkdirSync(elsewhere);
	const { id, from, cwd } = await moved(`/mv ${elsewhere}`);
	expect(cwd).toBe(elsewhere);
	expect(existsSync(from)).toBe(false);
	await until(() => existsSync(transcript(id)), budgets.settle, "the transcript column pointing at the moved file");
	expect(entry(s, id)).toMatchObject({ cwd: elsewhere, project: elsewhere, open: true, live: true });
	await wakesWhereItWent(id, elsewhere);
});

test("a session whose directory is gone wakes into its own transcript from its project, never a fresh session under its id", async () => {
	s = piScenario("phase6", "gone-cwd");
	gitRepo(s, s.project);
	const worktree = gitWorktree(s, s.project, "feature");
	s.swb("drive", "start", "--", "new", "--cwd", worktree);
	const st = await waitState(s, "the new pi live with the keyboard", (x) => x.staged.kind === "live" && x.focus === "stage", budgets.ready);
	const id = st.staged.id as string;
	await reply(s, "before the move");
	await killed(st.staged.host as string);
	await waitState(s, "the exited card", (x) => x.staged.id === id && x.staged.kind === "exited");
	git(s, s.project, "worktree", "remove", "--force", worktree);
	s.keys("Enter");
	await waitState(s, "woken", (x) => x.staged.id === id && x.staged.kind === "live", budgets.ready);
	await until(() => s.screen().includes("before the move"), budgets.settle, "the conversation, continued in the project");
	await until(() => s.screen().includes("This conversation moved from"), budgets.settle, "relocation notice");
	s.save("woken.txt", s.screen());
	expect(s.query<{ cwd: string }>("select cwd from runtimes where session_id = ?", id)).toEqual([{ cwd: realpathSync(s.project) }]);
	expect(s.ls().map((e) => e.id)).toEqual([id]);
});

test("a session resumed with Continue at pi's prompt for its gone directory wakes there, past the prompt", async () => {
	s = piScenario("phase6", "continued-cwd");
	gitRepo(s, s.project);
	const worktree = gitWorktree(s, s.project, "feature");
	s.swb("drive", "start", "--", "new", "--cwd", worktree);
	const gone = await waitState(s, "pi live in the worktree", (x) => x.staged.kind === "live" && x.focus === "stage", budgets.ready);
	const id = gone.staged.id as string;
	await reply(s, "SWB-in-the-worktree");
	await killed(gone.staged.host as string);
	await until(() => !entry(s, id).live, budgets.settle, "dormant");
	git(s, s.project, "worktree", "remove", "--force", worktree);

	s.swb("drive", "stop");
	s.swb("drive", "start", "--", "new");
	const other = await waitState(
		s,
		"another pi live in the project",
		(x) => x.staged.kind === "live" && x.focus === "stage" && x.staged.id !== id,
		budgets.ready,
	);
	await reply(s, "SWB-in-the-project");
	s.keys("-l", "/resume");
	s.keys("Enter");
	await until(() => s.screen().includes("Resume Session (Current Folder)"), budgets.settle, "pi's session selector");
	s.keys("Tab");
	s.keys("-l", "SWB-in-the-worktree");
	await until(() => s.screen().includes("› reply SWB-in-the-worktree"), budgets.settle, "the worktree's session selected");
	s.keys("Enter");
	await until(() => s.screen().includes(`Session cwd does not exist: ${worktree}`), budgets.settle, "pi's prompt");
	s.keys("Enter");
	await until(() => entry(s, id).live, budgets.settle, "continued in the project");
	const project = realpathSync(s.project);
	expect(entry(s, id).cwd).toBe(project);

	await killed(other.staged.host as string);
	await until(() => !entry(s, id).live, budgets.settle, "dormant again");
	s.swb("wake", id);
	await until(() => entry(s, id).live, budgets.ready, "woken past pi's prompt");
	expect(JSON.parse(readFileSync(transcript(id), "utf8").split("\n")[0] as string).cwd).toBe(project);
	expect(s.query<{ cwd: string }>("select cwd from runtimes where session_id = ?", id)).toEqual([{ cwd: project }]);
});

test("/wt fork: swb follows the session into the new worktree, in the same project, and it wakes there", async () => {
	s = piScenario("phase6", "wt-fork", { packages: ["@thurstonsand/pi-wt"] });
	git(s, s.project, "init", "-q", "-b", "main");
	git(s, s.project, "commit", "-q", "--allow-empty", "-m", "init");
	const { id, cwd: worktree } = await moved("/wt fork feature");
	const worktrees = git(s, s.project, "worktree", "list", "--porcelain")
		.split("\n")
		.filter((line) => line.startsWith("worktree "))
		.map((line) => line.slice("worktree ".length));
	expect(worktrees).toEqual([realpathSync(s.project), worktree]);
	expect(entry(s, id)).toMatchObject({ cwd: worktree, branch: "feature", project: realpathSync(s.project), live: true });
	await wakesWhereItWent(id, worktree);
});
