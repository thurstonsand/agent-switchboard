import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config, entry, reply, seed, state, waitState } from "../harness/deck.ts";
import { budgets, type Scenario, until } from "../harness/index.ts";
import { piScenario } from "./harness.ts";

let s: Scenario;
afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
	} catch {}
	await s.cleanup();
});

// A user extension, so it runs after the Operator's project extension, and sees what the system prompt will carry.
const PEEK = `import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export default function peek(pi) {
	pi.on("before_agent_start", (event) => {
		const dir = join(process.env.HOME, "e2e-signals");
		mkdirSync(dir, { recursive: true });
		const files = event.systemPromptOptions.contextFiles ?? [];
		writeFileSync(join(dir, "context"), JSON.stringify(files.map((f) => f.path)));
		writeFileSync(join(dir, "context-text"), files.map((f) => f.content).join("\\n"));
	});
}
`;

test("n then Enter on Operators starts a trusted pi that reads only swb's current AGENTS.md, with my instructions, and can't start subagents", async () => {
	s = piScenario("phase6", "operators", { packages: ["pi-sessions"], recorder: true });
	const agentDir = s.env.PI_CODING_AGENT_DIR as string;
	// A symlinked config dir, as dotfile managers leave it: pi's cwd is the physical path.
	const physical = join(s.root, "dotfiles");
	mkdirSync(physical);
	symlinkSync(physical, join(s.home, ".config-link"));
	s.env.XDG_CONFIG_HOME = join(s.home, ".config-link");
	const operator = join(physical, "agent-switchboard/operator");
	mkdirSync(operator, { recursive: true });
	writeFileSync(join(operator, "AGENTS.md"), "# a stale copy from an older swb\n");
	config(s, '[operator]\ninstructions = "SWB-MY-INSTRUCTIONS\\nsecond line"\n');
	writeFileSync(join(s.home, "AGENTS.md"), "# an ancestor's instructions\n");
	writeFileSync(join(agentDir, "AGENTS.md"), "# the user's instructions\n");
	mkdirSync(join(agentDir, "extensions"));
	writeFileSync(join(agentDir, "extensions/peek.js"), PEEK);
	await seed(s, { turns: ["work"] });

	s.swb("drive", "start");
	await waitState(s, "ready", (x) => x.ready);
	s.keys("Home");
	await waitState(s, "cursor on the Operators section", (x) => x.cursorRow === 0);
	s.keys("n");
	await waitState(s, "the picker, on pi", (x) => x.picker !== null && x.picker.harness === "pi");
	s.keys("Enter");
	const st = await waitState(
		s,
		"the Operator's pi live with the keyboard",
		(x) => x.staged.kind === "live" && x.focus === "stage",
		budgets.ready,
	);
	await reply(s, "ok");
	const id = st.staged.id as string;
	expect(entry(s, id)).toMatchObject({ operator: true, cwd: operator });
	expect(JSON.parse(s.signal("context"))).toEqual([join(operator, "AGENTS.md")]);
	expect(readFileSync(join(operator, "AGENTS.md"), "utf8")).toContain("CAPCOM");
	expect(s.signal("context-text")).toContain("CAPCOM");
	expect(s.signal("context-text")).toContain("\n## My preferences\n\nSWB-MY-INSTRUCTIONS\nsecond line\n");

	const before = s.ls().map((e) => e.id);
	s.keys("-l", "tools", "Enter");
	await until(() => s.signal("tools") !== "", budgets.settle, "the Operator's tool list");
	const tools = JSON.parse(s.signal("tools")) as string[];
	expect(tools).toContain("session_launch");
	expect(tools.filter((name) => name.startsWith("subagent_") || name === "session_handoff")).toEqual([]);
	s.keys("-l", "subagent subagent1", "Enter");
	await until(() => s.screen().includes("tool done subagent1"), budgets.ready, "the refused subagent");
	expect(s.signal("child.subagent1.entered")).toBe("");
	expect(s.ls().map((e) => e.id)).toEqual(before);
	const rows = state(s).rows;
	expect(rows[0]).toMatchObject({ kind: "section", label: "Operators", count: 1 });
	expect(rows[1]).toMatchObject({ kind: "session", id });
	s.save("operator.txt", s.screen());
});
