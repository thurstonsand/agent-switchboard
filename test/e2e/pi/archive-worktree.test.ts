import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pane, ready, recalled, settled, type } from "../harness/agents.ts";
import { entry, launched } from "../harness/deck.ts";
import { git, gitRepo, gitWorktree, launchedId, type Scenario, until } from "../harness/index.ts";
import { swbIn } from "../harness/schedules.ts";
import { piScenario } from "./harness.ts";

let s: Scenario;
afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
		s.save("final-state.json", s.swb("drive", "state"));
	} catch {}
	s.save("final-ls.json", JSON.stringify(s.ls(), null, 2));
	await s.cleanup();
});

for (const harness of ["pi"] as ("pi" | "claude" | "codex")[]) {
	test(`${harness} sees deletion only in a linked worktree, archives itself, and keeps its final reply and branch`, async () => {
		s = piScenario("archive-worktree", harness);
		gitRepo(s, s.project);
		const tree = gitWorktree(s, s.project, "feature");
		const subdir = join(tree, "nested");
		mkdirSync(subdir);
		s.trust(tree);
		const start = async (cwd: string, label: string, from?: string) => {
			const since = Date.now();
			const proc = Bun.spawn([`${s.bin}/swb`, "launch", "--harness", harness, "--cwd", cwd, ...(from ? ["--from", from] : [])], {
				env: s.env,
				cwd: s.project,
				stdin: new Blob([`tools ${label}`]),
				stdout: "pipe",
				stderr: "pipe",
			});
			const [out, err, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
			expect({ code, err }).toEqual({ code: 0, err: "" });
			const id = launchedId(out);
			await settled(s, id, `${label} ready`, since);
			return id;
		};
		const specs = (label: string) =>
			harness === "pi"
				? s.signal(`tool-specs.${label}`)
				: JSON.stringify(
						s
							.requests(harness)
							.findLast(
								(r) =>
									JSON.stringify(r.prompt ?? r.texts).includes(`tools ${label}`) && JSON.stringify(r.tools).includes("swb_update_session"),
							)?.toolSpecs,
					);
		const main = await start(s.project, "main");
		expect(specs("main")).toContain("swb_update_session");
		expect(specs("main")).not.toContain("delete_worktree");
		type(s, main, 'call swb_update_session {"archived":true,"delete_worktree":true}');
		await until(
			() => (harness === "pi" ? pane(s, main) : JSON.stringify(s.requests(harness))).includes("main checkout cannot be deleted"),
			ready,
			"main checkout refused",
		);
		expect(entry(s, main).open).toBe(true);
		expect(existsSync(s.project)).toBe(true);
		const id = await start(subdir, "linked");
		expect(specs("linked")).toContain("delete_worktree");
		const peer = await start(tree, "archived-peer");
		s.swb("archive", peer);
		const child = await start(tree, "child", id);
		type(s, id, 'call swb_update_session {"archived":true,"family":true,"delete_worktree":true}');
		await until(() => !entry(s, id).open && !entry(s, id).live, ready, "archived and quit");
		expect(entry(s, child)).toMatchObject({ open: false, live: false });
		expect(entry(s, id)).toMatchObject({ cutOff: null, project: s.project, branch: "feature", cwd: subdir });
		expect(existsSync(tree)).toBe(false);
		expect(recalled(s, child)).toContain("tools child");
		expect(git(s, s.project, "branch", "--list", "feature").trim()).toBe("feature");
		expect(git(s, s.project, "worktree", "list", "--porcelain")).not.toContain(tree);
		const search = s.call("session_search", main, { query: '"tool done" archived:yes' });
		expect(JSON.parse(search).output.sessions).toContainEqual(
			expect.objectContaining({ link: expect.stringContaining(`/s/${id})`), state: "archived" }),
		);
		for (const [resumed, marker, previous] of [
			[id, "linked", subdir],
			// The child, archived with it, resumes as the peer does; its conversation is checked above.
			[peer, "archived-peer", tree],
		] as const) {
			s.swb("unarchive", resumed);
			s.swb("wake", resumed);
			await until(() => entry(s, resumed).live, ready, "resumed without a missing-directory prompt");
			// A wake starts no turn: it's ready once it's idle.
			await settled(s, resumed, "ready after resume", 0);
			type(s, resumed, `reply continued-${resumed}`);
			await until(
				() => pane(s, resumed).split(`continued-${resumed}`).length >= 3 && entry(s, resumed).activity === "idle",
				ready,
				"another completed turn",
			);
			expect(entry(s, resumed)).toMatchObject({ cwd: s.project, branch: "main", cutOff: null, errored: false });
			if (harness === "pi") {
				type(s, resumed, `tools continued-${resumed}`);
				await until(() => s.signal(`context.continued-${resumed}`) !== "", ready, "recovered model context");
			}
			const context =
				harness === "pi"
					? s.signal(`context.continued-${resumed}`)
					: String(s.requests(harness).find((r) => String(r.context).includes(`reply continued-${resumed}`))?.context);
			expect(context).toContain(`tools ${marker}`);
			expect(context).toContain(`This conversation moved from ${previous} to ${s.project}`);
		}
		expect(s.ls()).toHaveLength(4);
	});
}

test("family deletion cancels a running child before removal, and missing Project roots never launch in HOME", async () => {
	s = piScenario("archive-worktree", "cancel-turns-and-missing");
	gitRepo(s, s.project);
	const tree = gitWorktree(s, s.project, "feature");
	const id = await launched(s, "reply root", { cwd: tree });
	const child = await launched(s, "reply child", { cwd: tree, from: id });
	type(s, child, "hold still-working");
	await until(() => s.signal("still-working.entered") !== "", ready, "child running");
	const refused = await swbIn(s, '{"archived":true,"family":true,"delete_worktree":true}', "__call", "swb_update_session", "--from", id);
	expect(refused.err).toContain("Archive anyway with cancel_turns.");
	expect(existsSync(tree)).toBe(true);
	writeFileSync(join(s.home, "e2e-signals/cancel.hold"), "");
	const archiving = swbIn(
		s,
		'{"archived":true,"family":true,"delete_worktree":true,"cancel_turns":true}',
		"__call",
		"swb_update_session",
		"--from",
		id,
	);
	await until(() => s.signal("cancel.entered") !== "", ready, "child cancellation in progress");
	expect(existsSync(tree)).toBe(true);
	expect(entry(s, id).open).toBe(true);
	writeFileSync(join(s.home, "e2e-signals/cancel.release"), "");
	const archived = await archiving;
	expect(archived).toMatchObject({ code: 0, err: "" });
	expect(entry(s, child)).toMatchObject({ live: false, open: false });
	expect(existsSync(tree)).toBe(false);
	// Stop the caller too: this probe invoked its tool directly, rather than from a turn that would now settle.
	s.swb("archive", id);
	const plain = join(s.root, "plain");
	mkdirSync(plain);
	const nongit = await launched(s, "reply outside-git", { cwd: plain });
	s.swb("archive", nongit);
	rmSync(s.project, { recursive: true });
	rmSync(plain, { recursive: true });
	for (const missing of [id, nongit]) {
		const run = (...args: string[]) =>
			Bun.spawnSync([`${s.bin}/swb`, ...args], { env: s.env, cwd: s.root, stdout: "pipe", stderr: "pipe" });
		expect(run("unarchive", missing).exitCode).toBe(0);
		const wake = run("wake", missing);
		expect(wake.exitCode).not.toBe(0);
		expect(wake.stderr.toString()).toContain("restore a directory before waking this conversation");
		expect(JSON.parse(run("ls", "--json").stdout.toString()).find((e: { id: string }) => e.id === missing)).toMatchObject({
			live: false,
			open: true,
		});
	}
	writeFileSync(s.project, "not a directory");
	const invalid = Bun.spawnSync([`${s.bin}/swb`, "wake", id], { env: s.env, cwd: s.root, stdout: "pipe", stderr: "pipe" });
	expect(invalid.exitCode).not.toBe(0);
	expect(invalid.stderr.toString()).toContain("restore a directory before waking this conversation");
	rmSync(s.project);
	mkdirSync(s.project);
});
