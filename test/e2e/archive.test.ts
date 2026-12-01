import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { entry, hosts, reply, seed, sessionRows, waitState } from "./harness/deck.ts";
import { budgets, type Scenario, scenario, until } from "./harness/index.ts";
import { liveSession } from "./harness/lifecycle.ts";

let s: Scenario;
afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
		s.save("final-marks.json", JSON.stringify(s.query("SELECT * FROM marks"), null, 2));
		s.save("final-ls.json", JSON.stringify(s.ls(), null, 2));
	} catch {}
	await s.cleanup();
});

test("swb_update_session archives from inside a turn, and the agent quits only once the turn's final message lands", async () => {
	s = scenario("phase3", "archive-tool");
	const { id, host } = await liveSession(s, "ready");
	s.keys("-l", "archive now", "Enter");
	await until(() => !hosts(s).includes(host), budgets.settle, "the agent quit");
	expect(entry(s, id)).toMatchObject({ open: false, live: false, cutOff: null });
	const { transcript } = s.query("SELECT transcript FROM sessions WHERE session_id = ?", id)[0] as { transcript: string };
	expect(readFileSync(transcript, "utf8")).toContain("tool done now");
	expect(s.query("SELECT tmux_session FROM runtimes")).toHaveLength(0);
	s.save("archived-by-tool.txt", `${s.screen()}\n${JSON.stringify(s.ls(), null, 2)}`);
});

test("a provider retry inside the archiving turn does not reopen the session", async () => {
	s = scenario("phase3", "archive-retry");
	const { id, host } = await liveSession(s, "ready");
	s.keys("-l", "archive flaky", "Enter");
	await until(() => !hosts(s).includes(host), budgets.settle, "the agent quit");
	expect(existsSync(join(s.env.HOME as string, "e2e-signals", "flaky.failed"))).toBe(true);
	expect(entry(s, id)).toMatchObject({ open: false, live: false, cutOff: null });
	const { transcript } = s.query("SELECT transcript FROM sessions WHERE session_id = ?", id)[0] as { transcript: string };
	expect(readFileSync(transcript, "utf8")).toContain("tool done flaky");
	s.save("archived-through-retry.txt", `${s.screen()}\n${JSON.stringify(s.ls(), null, 2)}`);
});

test("swb_update_session refused for an archived session changes none of what it was given", async () => {
	s = scenario("phase3", "update-refused");
	const [id, from] = (await seed(s, { turns: ["before"] }, { turns: ["other"] })) as [string, string];
	s.swb("archive", id);
	const update = (args: Record<string, unknown>) =>
		Bun.spawnSync([`${s.bin}/swb`, "update", "--from", from], { env: s.env, stdin: Buffer.from(JSON.stringify({ session: id, ...args })) });
	const marks = () => s.query("SELECT title, group_name, snoozed_at FROM marks WHERE session_id = ?", id);
	const before = marks();

	const refused = update({ title: "retitled", group: "elsewhere", snooze: "one_hour" });
	expect(refused.exitCode).toBe(1);
	expect(refused.stderr.toString()).toContain("is archived; unarchive it first");
	expect(marks()).toEqual(before);

	// Unarchived in the same call, it all goes through.
	expect(update({ archived: false, title: "retitled", snooze: "one_hour" }).exitCode).toBe(0);
	expect(entry(s, id)).toMatchObject({ open: true, title: "retitled", snoozed: true });
});

test("a new prompt in an archived session unarchives it", async () => {
	s = scenario("phase3", "prompt-unarchives");
	const [id] = (await seed(s, { turns: ["before"] })) as [string];
	s.swb("archive", id);
	expect(entry(s, id).open).toBe(false);
	s.swb("drive", "start", "--", "open", id);
	await waitState(s, "archived row selected", (x) => x.cursor === id && x.staged.kind === "dormant");
	s.keys("Enter");
	await waitState(s, "live with the keyboard", (x) => x.staged.kind === "live" && x.focus === "stage", budgets.ready);
	expect(entry(s, id).open).toBe(false);
	await reply(s, "after");
	await until(() => entry(s, id).open, budgets.settle, "open again");
	await waitState(s, "the row open again", (x) => sessionRows(x).find((r) => r.id === id)?.state !== "archived");
	s.save("unarchived-by-prompt.txt", `${s.screen()}\n${JSON.stringify(s.ls(), null, 2)}`);
});
