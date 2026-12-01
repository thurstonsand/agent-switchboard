import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { host, launched, ready, send, settled, type } from "../harness/agents.ts";
import { config, entry } from "../harness/deck.ts";
import { budgets, git, gitRepo, gitWorktree, type Scenario, until } from "../harness/index.ts";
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

test("session_launch with no preset carries the caller's harness and model forward, not the default", async () => {
	s = piScenario("harnesses", "carry-forward", { harnesses: ["claude"] });
	config(
		s,
		[
			["claude", "sonnet", "default = true"],
			["claude", "opus", ""],
		]
			.map(
				([harness, model, extra]) =>
					`[[presets]]\nharness = "${harness}"\nmodel = "${model}"\neffort = "medium"\nuse = "${model}"\n${extra}\n`,
			)
			.concat('[[presets]]\nharness = "pi"\nprovider = "faux"\nmodel = "faux-1"\neffort = "off"\nuse = "scripted"\n')
			.join("\n"),
	);
	const call = (title: string) => `call session_launch {"briefing":"reply ${title}","title":"${title}","report_back":false}`;
	/** The model of a Claude Code session's latest request, as its line saw it go out. */
	const claudeModel = (id: string) => s.query<{ model: string }>("select model from sessions where session_id = ?", id)[0]?.model;
	const child = (parent: string, title: string, since: number) =>
		until(
			() => s.ls().find((e) => e.parentId === parent && e.title === title && e.activity === "idle" && e.activityAt >= since),
			ready,
			`${title} launched`,
		);

	let since = Date.now();
	const pi = await launched(s, "pi", call("from pi"));
	expect(await child(pi.id, "from pi", since)).toMatchObject({ harness: "pi" });

	since = Date.now();
	const opus = await launched(s, "claude", call("from opus"), undefined, ["--model", "opus"]);
	expect(claudeModel(opus.id)).toContain("opus");
	const carried = await child(opus.id, "from opus", since);
	expect(carried.harness).toBe("claude");
	expect(claudeModel(carried.id)).toContain("opus");
});

test("session_launch and a scheduled launch, from pi, Claude Code, or Codex, start their child in the launcher's Group, the Group named, or none", async () => {
	s = piScenario("harnesses", "launch-group", { harnesses: ["claude", "codex"] });
	const parents = await Promise.all(
		(["pi", "claude", "codex"] as const).map((harness) => launched(s, harness, `reply ${harness} up`, undefined, ["--group", "base"])),
	);
	expect(parents.map((p) => p.group)).toEqual(["base", "base", "base"]);
	const cases = [
		["kept", undefined, "base"],
		["named", "ops", "ops"],
		["none", null, null],
	] as const;
	for (const parent of parents)
		for (const [name, group, expected] of cases) {
			const title = `${parent.harness} ${name}`;
			const asked = group === undefined ? "" : `,"group":${JSON.stringify(group)}`;
			const since = type(
				s,
				parent.id,
				`call session_launch {"harness":"pi","briefing":"reply ${title}","title":"${title}"${asked},"report_back":false}`,
			);
			const child = await until(
				() => s.ls().find((e) => e.parentId === parent.id && e.title === title && e.activity === "idle" && e.activityAt >= since),
				ready,
				`${title} launched`,
			);
			expect(child.group).toBe(expected);
			await settled(s, parent.id, `${parent.harness} done launching ${name}`, since);
			s.tmux(s.servers.sessions, "kill-pane", "-t", s.pane(host(s, child.id)));
		}
	const scheduling = Date.now();
	for (const parent of parents) {
		const title = `${parent.harness} scheduled`;
		const since = type(
			s,
			parent.id,
			`call session_launch {"harness":"pi","briefing":"reply ${title}","title":"${title}","group":"night shift","report_back":false,"at":"PT1S","schedule_label":"now"}`,
		);
		await settled(s, parent.id, `${parent.harness} done scheduling`, since);
	}
	const fired = await until(
		() => {
			const children = s.ls().filter((e) => e.title?.endsWith(" scheduled") && e.activity === "idle" && e.activityAt >= scheduling);
			return children.length === 3 && children;
		},
		ready,
		"the scheduled launches",
	);
	expect(fired.map((e) => [e.title, e.group]).sort()).toEqual([
		["claude scheduled", "night shift"],
		["codex scheduled", "night shift"],
		["pi scheduled", "night shift"],
	]);
});

test("sessions an agent starts in a worktree no harness has trusted start, and a message still reaches each after a wake, in place or moved out of the deleted worktree", async () => {
	s = piScenario("harnesses", "trust", { harnesses: ["claude", "codex"] });
	const parent = await launched(s, "pi", "reply parent up");
	const main = gitRepo(s, join(s.root, "repo"));
	const wt = gitWorktree(s, main, "feat");
	mkdirSync(join(wt, ".codex"));
	writeFileSync(join(wt, ".codex/config.toml"), 'developer_instructions = "SWB-trusted-codex"\n');
	const ids = {} as Record<"pi" | "claude" | "codex", string>;
	for (const harness of ["pi", "claude", "codex"] as const) {
		// A folder below the worktree's root, which none of the harnesses keys its trust by.
		const dir = join(wt, harness);
		mkdirSync(dir);
		// Files that make pi ask whether to trust the folder.
		if (harness === "pi") {
			mkdirSync(join(dir, ".pi"));
			writeFileSync(join(dir, ".pi/settings.json"), "{}\n");
		}
		const since = Date.now();
		const launch = Bun.spawnSync([join(s.bin, "swb"), "launch", "--harness", harness, "--cwd", dir, "--from", parent.id], {
			env: s.env,
			stdin: new Blob([`reply SWB-unseen-${harness}`]),
		});
		expect(launch.stderr.toString()).toBe("");
		ids[harness] = (JSON.parse(launch.stdout.toString()).output as { id: string }).id;
		await settled(s, ids[harness], `${harness}'s first turn`, since);
	}
	expect(String(s.requests("codex").find((r) => String(r.context).includes("SWB-unseen-codex"))?.context)).toContain("SWB-trusted-codex");
	// Claude Code's own key for a worktree: its main checkout, which covers the worktree and the checkout alike.
	const claudeJson = JSON.parse(readFileSync(join(s.home, ".claude.json"), "utf8")) as { projects: Record<string, unknown> };
	expect(claudeJson.projects[main]).toMatchObject({ hasTrustDialogAccepted: true });
	expect(claudeJson.projects[wt]).toBeUndefined();

	const wakeWith = async (harness: "pi" | "claude" | "codex", body: string) => {
		s.tmux(s.servers.sessions, "kill-session", "-t", `=${host(s, ids[harness])}`);
		await until(() => !entry(s, ids[harness]).live, budgets.settle, `${harness} dormant`);
		expect((await send(s, parent.id, ids[harness], body)).output.delivered).toBe(true);
	};
	// In place: pi's --approve covered its first run only.
	await wakeWith("pi", "reply SWB-woken-pi");
	// Moved: the worktree is gone, so each wakes in the main checkout, which no one has trusted for Codex.
	git(s, main, "worktree", "remove", "--force", wt);
	for (const harness of ["claude", "codex"] as const) {
		await wakeWith(harness, `SWB-moved-${harness} are you there`);
		expect(entry(s, ids[harness]).cwd).toBe(main);
	}
});
