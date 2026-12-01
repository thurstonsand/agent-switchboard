import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { config, cursorTo, entry, hosts, seed, waitState } from "../harness/deck.ts";
import { alive, budgets, release, type Scenario, until } from "../harness/index.ts";
import { piScenario } from "./harness.ts";

let s: Scenario;

afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
		s.save("final-tmux.txt", s.tmux(s.servers.sessions, "list-sessions", "-F", "#{session_name} #{session_attached} #{@swb_kind}"));
	} catch {}
	await s.cleanup();
});

test("an idle, unviewed pi is reaped after reap_after with one SIGTERM, then SIGKILL when its shutdown hangs; the one on view is not", async () => {
	s = piScenario("phase2", "reap");
	const [a, b] = (await seed(s, { turns: ["a"] }, { turns: ["b"] })) as [string, string];
	config(s, 'reap_after = "2s"\n');
	s.swb("drive", "start");
	await cursorTo(s, a);
	s.keys("w");
	await waitState(s, "a live", (x) => x.staged.id === a && x.staged.kind === "live", budgets.ready);
	const pid = Number(s.tmux(s.servers.sessions, "display", "-p", "-t", s.pane(hosts(s)[0] as string), "#{pane_pid}"));
	writeFileSync(join(s.home, "e2e-signals", "shutdown.hold"), "");
	await cursorTo(s, b);
	s.keys("w");
	await waitState(s, "b live", (x) => x.staged.id === b && x.staged.kind === "live", budgets.ready);
	await until(() => s.signal("shutdown.entered") !== "", 8000, "a's shutdown hung");
	await Bun.sleep(3000);
	expect(alive(pid)).toBe(true);
	await until(() => !alive(pid), 12_000, "a's pi killed");
	await until(() => !entry(s, a).live, budgets.settle, "a reaped");
	expect(s.signal("sigterm")).toBe(`${pid}\n`);
	expect(entry(s, b).live).toBe(true);
	expect(s.tmux(s.servers.sessions, "display", "-p", "-t", s.pane(hosts(s)[0] as string), "#{pane_in_mode}")).toBe("0");
	release(s, "shutdown");
	s.save("reaped.txt", `${s.screen()}\n${JSON.stringify(s.ls(), null, 2)}`);
});
