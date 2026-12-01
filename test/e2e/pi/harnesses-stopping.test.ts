import { afterEach, expect, test } from "bun:test";
import { launched, ready, type } from "../harness/agents.ts";
import { entry } from "../harness/deck.ts";
import { type Scenario, until } from "../harness/index.ts";
import { piScenario } from "./harness.ts";

let s: Scenario;
afterEach(async () => {
	await s.cleanup();
});

test("pi archiving itself from its shell, not its tool, quits when the turn ends", async () => {
	s = piScenario("harnesses", "archive-pi");
	const pi = await launched(s, "pi", "reply pi up");
	type(s, pi.id, `call bash {"command":"${s.bin}/swb archive ${pi.id} --from ${pi.id}"}`);
	await until(() => !entry(s, pi.id).open && !entry(s, pi.id).live, ready, "pi archived and quit");
	expect(entry(s, pi.id).cutOff).toBeNull();
});
