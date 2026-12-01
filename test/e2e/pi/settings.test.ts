import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DeckState } from "../../../packages/cli/src/deck/protocol.ts";
import { config, click as deckClick, state, waitState } from "../harness/deck.ts";
import { budgets, type Scenario, until } from "../harness/index.ts";
import { piScenario } from "./harness.ts";

let s: Scenario;
afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
	} catch {}
	await s.cleanup();
});

const file = () => join(s.env.XDG_CONFIG_HOME as string, "agent-switchboard", "config.toml");
const read = () => readFileSync(file(), "utf8");

/** Clicks `text` once tmux's double-click time has passed: two clicks inside it, anywhere, are a double click. */
async function click(text: string): Promise<void> {
	await Bun.sleep(350);
	deckClick(s, text);
}

test("the shortlist is automatic until its first edit writes it out; ↺ brings the automatic one back", async () => {
	s = piScenario("settings", "shortlist");
	config(s, "# mine\n");
	s.swb("drive", "start", "--size", "160x40");
	await waitState(s, "ready", (x) => x.ready);
	s.keys(",", "]");
	// Once pi has listed its models: until then, faux-1 shows at pi's default effort.
	const st = await waitState(
		s,
		"the automatic shortlist",
		(x) => x.settings?.section === "Harnesses" && (x.settings.items.some((i) => i.kind === "preset" && i.value?.endsWith(" off")) ?? false),
		budgets.ready,
	);
	const items = st.settings?.items ?? [];
	// Only pi is on this PATH: Claude Code and Codex say why they can't start.
	expect(items.filter((i) => i.kind === "harness").map((i) => [i.label, i.problem])).toEqual([
		["claude", "not found on PATH"],
		["codex", "not found on PATH"],
		["pi", null],
	]);
	const presets = items.filter((i) => i.kind === "preset");
	expect(presets).toEqual([expect.objectContaining({ label: "faux-1⁻³", set: false, default: true })]);
	s.save("automatic.txt", s.screen());

	// The first edit, a note, writes the list out with it. faux-1 doesn't reason, so its only effort is off.
	// The selected harness's explanation above the shortlist isn't a list item or a mouse target.
	await click("faux-1");
	await waitState(s, "the preset selected below the harness explanation", (x) => x.settings?.items[x.settings.cursor]?.kind === "preset");
	s.keys("Enter", "-l", "Scripted turns", "Enter");
	await waitState(s, "written", (x) => x.settings?.items.find((i) => i.kind === "preset")?.set === true);
	expect(read()).toBe(
		'# mine\n\n[[presets]]\nharness = "pi"\nprovider = "faux"\nmodel = "faux-1"\neffort = "off"\nuse = "Scripted turns"\ndefault = true\n',
	);
	s.save("written.txt", s.screen());

	s.keys("r");
	await waitState(s, "automatic again", (x) => x.settings?.items.find((i) => i.kind === "preset")?.set === false);
	expect(read()).toBe("# mine\n");
});

test("a model listing that fails keeps the last list found beside the error", async () => {
	s = piScenario("settings", "listing-failed");
	s.swb("drive", "start", "--size", "160x40");
	await waitState(s, "ready", (x) => x.ready);
	s.keys(",", "]");
	const listedOff = (x: DeckState) => x.settings?.items.find((i) => i.kind === "preset")?.value?.endsWith(" off") ?? false;
	await waitState(s, "pi's models listed", listedOff, budgets.ready);

	// pi still starts; only its listing breaks.
	const pi = join(s.bin, "pi");
	writeFileSync(pi, readFileSync(pi, "utf8").replace("\n", '\n[ "$1" = --list-models ] && { echo "listing broke" >&2; exit 1; }\n'));
	const catalog = join(s.env.XDG_STATE_HOME as string, "agent-switchboard/catalog.json");
	const listedAt = JSON.parse(readFileSync(catalog, "utf8")).listedAt.pi;
	s.keys("R");
	await until(() => JSON.parse(readFileSync(catalog, "utf8")).errors.pi !== null, budgets.ready, "pi's listing failed");
	expect(JSON.parse(readFileSync(catalog, "utf8"))).toMatchObject({
		errors: { pi: "pi --list-models: listing broke" },
		listedAt: { pi: listedAt },
		models: { pi: [expect.objectContaining({ model: "faux-1" })] },
	});
	// faux-1 doesn't reason: the shortlist still knows its only effort is off.
	expect(listedOff(state(s))).toBe(true);
});
