import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DeckState, SettingsItem } from "../../packages/cli/src/deck/protocol.ts";
import { config, click as deckClick, state, waitState } from "./harness/deck.ts";
import { budgets, type Scenario, scenario, until } from "./harness/index.ts";

let s: Scenario;
afterEach(async () => {
	try {
		s.save("final-screen.txt", s.screen());
	} catch {}
	await s.cleanup();
});

const file = () => join(s.env.XDG_CONFIG_HOME as string, "agent-switchboard", "config.toml");
const read = () => readFileSync(file(), "utf8");
const item = (st: DeckState, key: string): SettingsItem | undefined =>
	st.settings?.items.find((i) => i.kind === "setting" && i.key === key);

/** The column and row of `text` on screen. */
function find(text: string): [string, string] {
	const lines = s.screen().split("\n");
	const y = lines.findIndex((line) => line.includes(text));
	if (y === -1) throw new Error(`${text} not on screen:\n${lines.join("\n")}`);
	return [String((lines[y] as string).indexOf(text) + 1), String(y)];
}

/** Clicks `text` once tmux's double-click time has passed: two clicks inside it, anywhere, are a double click. */
async function click(text: string): Promise<void> {
	await Bun.sleep(350);
	deckClick(s, text);
}

const COMMENTED = `# mine: every comment here outlives Settings' edits
inactive_after = "96h" # long weekends

[dirs]
# where my code lives
scan = ["~/code"]
`;

test("Settings edits config.toml by keyboard and mouse, keeps its comments, and a value set back to its default leaves the file", async () => {
	s = scenario("settings", "edits");
	config(s, COMMENTED);
	s.swb("drive", "start", "--size", "160x40");
	await waitState(s, "ready", (x) => x.ready);
	s.keys(",");
	let st = await waitState(s, "Settings open across the Deck", (x) => x.mode === "settings" && x.layout.width === 160);
	expect(st.settings?.section).toBe("General");
	// Defaults are unset; the one the file sets is set.
	expect(item(st, "wake_on_highlight")).toMatchObject({ value: "off", set: false });
	expect(item(st, "inactive_after")).toMatchObject({ value: "96h", set: true });
	s.save("general.txt", s.screen());

	// ⏎ toggles a bool and saves it; the rest of the file is untouched.
	s.keys("Enter");
	await waitState(s, "wake on", (x) => item(x, "wake_on_highlight")?.value === "on");
	expect(read()).toBe(COMMENTED.replace("# long weekends\n", "# long weekends\nwake_on_highlight = true\n"));
	s.keys("j", "Enter");
	await until(() => s.screen().includes("⏎ save"), budgets.settle, "editing the roster width");
	expect(s.screen()).toContain("• Wake on highlight");
	expect(s.screen()).toContain("Columns, or a share of the Deck like 25%.");
	expect(s.screen()).not.toContain("saves · esc cancels");
	s.keys("Escape", "k");
	// Back to its default takes the key out again: the file is as it was.
	s.keys("Enter");
	await waitState(s, "wake off", (x) => item(x, "wake_on_highlight")?.set === false);
	expect(read()).toBe(COMMENTED);
	expect(s.screen()).not.toContain("• Wake on highlight");

	// A duration typed in, read back as it's typed.
	s.keys("j", "j", "j", "j", "Enter", "C-u", "-l", "3d");
	await until(() => s.screen().includes("= 3 days"), budgets.settle, "the duration read back");
	s.keys("Enter");
	await waitState(s, "3d saved", (x) => item(x, "inactive_after")?.value === "3d");
	expect(read()).toContain('inactive_after = "3d" # long weekends');

	// A bad value is refused in place and nothing is written.
	s.keys("k", "k", "Enter", "C-u", "-l", "5", "Enter");
	await until(() => s.screen().includes("must be columns (20 or more)"), budgets.settle, "the width refused");
	expect(read()).not.toContain("roster_width");
	s.keys("Escape");

	// The mouse: a section in the rail, then a value, which cycles.
	await click("Directories");
	st = await waitState(s, "Directories", (x) => x.settings?.section === "Directories");
	await click("name");
	await waitState(s, "dirs.sort cycled", (x) => item(x, "dirs.sort")?.value === "recent");
	expect(read()).toContain('[dirs]\n# where my code lives\nscan = ["~/code"]\nsort = "recent"\n');
	s.save("directories.txt", s.screen());

	// Search finds a setting by a word only its synonyms have, across sections.
	s.keys("/", "-l", "sidebar");
	st = await waitState(s, "a search", (x) => x.settings?.search === "sidebar");
	expect(st.settings?.items.filter((i) => i.kind === "setting").map((i) => i.key)).toEqual(["roster_width"]);
	s.keys("Escape");
	await waitState(s, "search cleared", (x) => x.settings?.search === null);
	s.swb("drive", "resize", "80x28");
	await until(() => s.screen().includes("‹ Directories ›"), budgets.settle, "narrow Settings section");
	expect(s.screen()).toMatch(/all +c • changed/);
	s.keys("c");
	await waitState(s, "changed settings across sections", (x) => x.settings?.changedOnly === true);
	await until(() => !s.screen().includes("‹ Directories ›"), budgets.settle, "filtered header has no section scope");
	expect(s.screen()).toContain("General");
	expect(s.screen()).toContain("Directories");
	s.keys("Escape");
	await until(() => s.screen().includes("‹ Directories ›"), budgets.settle, "section scope restored");
	s.swb("drive", "resize", "160x40");

	// esc goes back to sessions, and the roster has its width back.
	s.keys("Escape");
	st = await waitState(s, "back to the roster", (x) => x.mode === "roster");
	await until(
		() => s.tmux(s.servers.sessions, "display", "-p", "-t", "=deck:", "#{window_zoomed_flag}") === "0",
		budgets.settle,
		"the roster unzoomed",
	);
});

test("a hand edit applies to an open Deck at once; an invalid one stops new swb commands, and the Deck keeps going and says where", async () => {
	s = scenario("settings", "invalid");
	config(s, "wake_on_highlight = false\n");
	s.swb("drive", "start", "--size", "160x40");
	await waitState(s, "ready", (x) => x.ready);
	s.keys(",");
	await waitState(s, "Settings", (x) => x.mode === "settings");

	// Saved the way editors do, by renaming a new file into place.
	writeFileSync(`${file()}.new`, "wake_on_highlight = true\n");
	renameSync(`${file()}.new`, file());
	await waitState(s, "the hand edit applied", (x) => item(x, "wake_on_highlight")?.value === "on");

	writeFileSync(file(), "wake_on_highlight = true\n\n[dirs]\ndept = 3\n");
	const st = await waitState(s, "the error reported", (x) => x.configError !== null);
	expect(st.configError).toContain("config.toml:4: unknown key dirs.dept (did you mean dirs.depth?)");
	await until(() => s.screen().includes("O open config.toml at that line"), budgets.settle, "Settings showing the error");
	s.save("invalid-settings.txt", s.screen());
	const ls = s.swbTry("ls");
	expect(ls.code).toBe(1);
	expect(ls.err).toContain("config.toml:4: unknown key dirs.dept");

	s.keys("Escape");
	await waitState(s, "back to the roster", (x) => x.mode === "roster");
	await until(() => / O config\.toml:4: unknown key dirs\.dept/.test(s.screen()), budgets.settle, "the roster's red line");
	s.save("invalid-roster.txt", s.screen());

	writeFileSync(file(), "wake_on_highlight = true\n\n[dirs]\ndepth = 3\n");
	await waitState(s, "the error cleared", (x) => x.configError === null);
	expect(s.swbTry("ls").code).toBe(0);
});

test("a new prefix, pressed rather than typed, moves the open Deck to it at once", async () => {
	s = scenario("settings", "prefix");
	s.swb("drive", "start", "--size", "160x40");
	await waitState(s, "ready", (x) => x.ready);
	s.keys(",");
	await waitState(s, "Settings", (x) => x.mode === "settings");
	s.keys("]", "]", "]", "]");
	await waitState(s, "Keys & commands", (x) => x.settings?.section === "Keys & commands");
	s.keys("Enter");
	await waitState(s, "waiting for a chord", (x) => x.settings?.editing === "chord");
	s.keys("C-b");
	await until(() => s.screen().includes("C-b"), budgets.settle, "the chord shown as tmux spells it");
	s.keys("Enter");
	await waitState(s, "the prefix saved", (x) => item(x, "keys.prefix")?.value === "C-b");
	expect(read()).toBe('[keys]\nprefix = "C-b"\n');
	await until(() => s.tmux(s.servers.sessions, "show", "-gv", "prefix") === "C-b", budgets.settle, "the server on C-b");
	// The new prefix's , comes back to Settings from the Stage.
	s.keys("Escape");
	await waitState(s, "the roster", (x) => x.mode === "roster");
	s.keys("C-b", ",");
	await waitState(s, "Settings by C-b ,", (x) => x.mode === "settings");
});

test("the shortlist is automatic until its first edit writes it out; ↺ brings the automatic one back", async () => {
	s = scenario("settings", "shortlist");
	config(s, "# mine\n");
	s.swb("drive", "start", "--size", "160x40");
	await waitState(s, "ready", (x) => x.ready);
	s.keys(",", "]");
	// Once pi has listed its models: until then, faux-1 shows at pi's default effort.
	const st = await waitState(
		s,
		"the automatic shortlist",
		(x) => x.settings?.section === "Harnesses" && (x.settings.items.some((i) => i.kind === "preset" && i.value?.endsWith(" off")) ?? false),
		budgets.piReady,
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

const SHORTLIST = `# my shortlist

[[presets]]
harness = "pi"
provider = "faux"
model = "faux-1"
effort = "off"
use = "Scripted turns" # the one tests use
default = true

# a second opinion
[[presets]]
harness = "claude"
model = "opus"
effort = "high"
use = "Hard design"

[[presets]]
harness = "claude"
model = "sonnet"
use = "Quick fixes"
default = false # set by hand

# the end
`;

test("starring, moving, removing, and adding presets keep every comment, each with the entry it sits on", async () => {
	s = scenario("settings", "shortlist-shape");
	config(s, SHORTLIST);
	s.swb("drive", "start", "--size", "160x40");
	await waitState(s, "ready", (x) => x.ready);
	s.keys(",", "]");
	const on = (x: DeckState) => x.settings?.items[x.settings.cursor];
	const presetsOf = (x: DeckState) => x.settings?.items.filter((i) => i.kind === "preset").map((i) => i.note) ?? [];
	await waitState(s, "the written shortlist", (x) => presetsOf(x).length === 3, budgets.piReady);
	const cursorTo = async (what: string, pick: (i: SettingsItem | undefined) => boolean) => {
		for (let n = 0; n < 20 && !pick(on(state(s))); n++) {
			s.keys("j");
			await Bun.sleep(60);
		}
		await waitState(s, what, (x) => pick(on(x)));
	};

	await cursorTo("on opus", (i) => i?.kind === "preset" && i.note === "Hard design");
	s.keys("*");
	await waitState(s, "opus starred", (x) => x.settings?.items.find((i) => i.note === "Hard design")?.default === true);
	const starred = SHORTLIST.replace("# the one tests use\ndefault = true\n", "# the one tests use\n").replace(
		'use = "Hard design"\n',
		'use = "Hard design"\ndefault = true\n',
	);
	expect(read()).toBe(starred);

	s.keys("K");
	await waitState(s, "opus first", (x) => presetsOf(x).join() === "Hard design,Scripted turns,Quick fixes");
	const [mine, pi, opus, sonnet, end] = starred.split(/\n\n(?=\[\[|#)/) as [string, string, string, string, string];
	expect(read()).toBe(`${mine}\n\n${opus}\n\n${pi}\n\n${sonnet}\n\n${end}`);

	// The last entry goes without the comment after it, which belongs to none.
	await cursorTo("on sonnet", (i) => i?.kind === "preset" && i.note === "Quick fixes");
	s.keys("x");
	await waitState(s, "sonnet removed", (x) => presetsOf(x).join() === "Hard design,Scripted turns");
	expect(read()).toBe(`${mine}\n\n${opus}\n\n${pi}\n\n${end}`);

	await cursorTo("on pi", (i) => i?.kind === "preset" && i.note === "Scripted turns");
	s.keys("x");
	await waitState(s, "pi removed", (x) => presetsOf(x).join() === "Hard design");
	expect(read()).toBe(`${mine}\n\n${opus}\n\n${end}`);

	await cursorTo("on add", (i) => i?.kind === "addPreset");
	s.keys("Enter", "-l", "faux-1");
	await waitState(s, "faux-1 found", (x) => (x.settings?.adding?.rows.length ?? 0) > 0);
	s.keys("Enter");
	await waitState(s, "its effort", (x) => x.settings?.adding?.step === "effort");
	s.keys("Enter");
	await waitState(s, "its note", (x) => x.settings?.adding?.step === "note");
	s.keys("-l", "Again", "Enter");
	await waitState(s, "added", (x) => presetsOf(x).join() === "Hard design,Again");
	expect(read()).toBe(
		`${mine}\n\n${opus}\n\n${end}\n[[presets]]\nharness = "pi"\nprovider = "faux"\nmodel = "faux-1"\neffort = "off"\nuse = "Again"\n`,
	);
	s.save("reshaped.txt", s.screen());
});

test("presets written inline aren't reshaped in place: Settings says so and leaves the file alone", async () => {
	s = scenario("settings", "shortlist-inline");
	const inline =
		'presets = [{ harness = "pi", provider = "faux", model = "faux-1", effort = "off", use = "Scripted" }, { harness = "claude", model = "opus", use = "Hard" }]\n';
	config(s, inline);
	s.swb("drive", "start", "--size", "160x40");
	await waitState(s, "ready", (x) => x.ready);
	s.keys(",", "]");
	await waitState(s, "the written shortlist", (x) => x.settings?.items.filter((i) => i.kind === "preset").length === 2, budgets.piReady);
	await click("opus");
	await waitState(s, "on opus", (x) => x.settings?.items[x.settings.cursor]?.note === "Hard");
	s.keys("K");
	await until(() => s.screen().includes("Settings can't edit presets as config.toml writes it"), budgets.settle, "the refusal");
	expect(read()).toBe(inline);
});

test("a model listing that fails keeps the last list found beside the error", async () => {
	s = scenario("settings", "listing-failed");
	s.swb("drive", "start", "--size", "160x40");
	await waitState(s, "ready", (x) => x.ready);
	s.keys(",", "]");
	const listedOff = (x: DeckState) => x.settings?.items.find((i) => i.kind === "preset")?.value?.endsWith(" off") ?? false;
	await waitState(s, "pi's models listed", listedOff, budgets.piReady);

	// pi still starts; only its listing breaks.
	const pi = join(s.bin, "pi");
	writeFileSync(pi, readFileSync(pi, "utf8").replace("\n", '\n[ "$1" = --list-models ] && { echo "listing broke" >&2; exit 1; }\n'));
	const catalog = join(s.env.XDG_STATE_HOME as string, "agent-switchboard/catalog.json");
	const listedAt = JSON.parse(readFileSync(catalog, "utf8")).listedAt.pi;
	s.keys("R");
	await until(() => JSON.parse(readFileSync(catalog, "utf8")).errors.pi !== null, budgets.piReady, "pi's listing failed");
	expect(JSON.parse(readFileSync(catalog, "utf8"))).toMatchObject({
		errors: { pi: "pi --list-models: listing broke" },
		listedAt: { pi: listedAt },
		models: { pi: [expect.objectContaining({ model: "faux-1" })] },
	});
	// faux-1 doesn't reason: the shortlist still knows its only effort is off.
	expect(listedOff(state(s))).toBe(true);
});

test("an edit stays on its setting while the wheel scrolls the list, and a click elsewhere is done with it", async () => {
	s = scenario("settings", "edit-wheel");
	config(s, COMMENTED);
	s.swb("drive", "start", "--size", "160x24");
	await waitState(s, "ready", (x) => x.ready);
	s.keys(",");
	await waitState(s, "Settings", (x) => x.mode === "settings" && x.settings?.section === "General");
	s.keys("j", "j", "j", "j", "Enter");
	const editing = await waitState(
		s,
		"inactive_after in edit",
		(x) => x.settings?.editing === "text" && x.settings.items[x.settings.cursor]?.key === "inactive_after",
	);
	const at = editing.settings?.cursor;
	s.swb("drive", "wheel", "down", ...find("Move sessions to Inactive after"));
	s.swb("drive", "wheel", "down", ...find("Move sessions to Inactive after"));
	await Bun.sleep(400);
	expect(state(s).settings).toMatchObject({ cursor: at, editing: "text" });
	s.keys("C-u", "-l", "48h", "Enter");
	await waitState(s, "48h saved", (x) => item(x, "inactive_after")?.value === "48h" && x.settings?.editing === null);
	expect(read()).toContain('inactive_after = "48h" # long weekends');
	expect(state(s).settings?.cursor).toBe(at);

	// Clicking another setting mid-edit leaves the edit unsaved and selects what was clicked.
	s.keys("Enter", "C-u", "-l", "12h");
	await waitState(s, "in edit again", (x) => x.settings?.editing === "text");
	await click("Roster width");
	const clicked = await waitState(s, "the edit done with", (x) => x.settings?.editing === null);
	expect(clicked.settings?.items[clicked.settings.cursor]?.key).toBe("roster_width");
	expect(read()).toContain('inactive_after = "48h" # long weekends');
});

test("an Operator's instructions are written straight into Settings' Operators section, save themselves, and stop at the cap", async () => {
	s = scenario("settings", "operator");
	s.swb("drive", "start", "--size", "160x40");
	await waitState(s, "ready", (x) => x.ready);
	const agents = join(s.env.XDG_CONFIG_HOME as string, "agent-switchboard", "operator", "AGENTS.md");
	const shipped = readFileSync(agents, "utf8");
	expect(shipped).toContain("CAPCOM");
	expect(shipped).not.toContain("## My preferences");
	const text = () => state(s).settings?.prose?.text;

	// ] lands in the editor itself; until something's typed, ] and [ pass on through.
	s.keys(",", "]", "]");
	const st = await waitState(
		s,
		"Operators, in the editor",
		(x) => x.settings?.section === "Operators" && x.settings.prose?.focused === true,
	);
	expect(st.settings?.prose?.text).toBe("");
	s.keys("]");
	await waitState(s, "passed through to Directories", (x) => x.settings?.section === "Directories");
	s.keys("[");
	await waitState(s, "back in the editor", (x) => x.settings?.prose?.focused === true);

	// No save key: a second after the last keystroke it's in config.toml, and in the Operator's AGENTS.md.
	s.keys("-l", "Prefer Codex for anything in Rust.", "Enter", "-l", "Ask before releasing.");
	await until(() => existsSync(file()) && read().includes("Ask before releasing."), budgets.settle, "saved by itself");
	expect(read()).toBe('[operator]\ninstructions = "Prefer Codex for anything in Rust.\\nAsk before releasing."\n');
	await until(() => readFileSync(agents, "utf8") !== shipped, budgets.settle, "AGENTS.md rewritten");
	expect(readFileSync(agents, "utf8")).toBe(`${shipped}\n## My preferences\n\nPrefer Codex for anything in Rust.\nAsk before releasing.\n`);
	expect(s.screen()).toContain("56 / 16,000");
	s.save("operator-saved.txt", s.screen());

	// pi's undo, ctrl+-, reaches the editor through tmux.
	s.keys("-l", " Oops");
	await until(() => text()?.endsWith(" Oops") ?? false, budgets.settle, "typed");
	s.keys("C--");
	await until(() => text() === "Prefer Codex for anything in Rust.\nAsk before releasing.", budgets.settle, "undone");

	// A paste past the cap goes in as far as the cap and no further; typing past it adds nothing. Nothing is refused.
	const paste = join(s.root, "paste.txt");
	writeFileSync(paste, `\n${"x".repeat(16_000)}`);
	s.tmux(s.servers.drive, "load-buffer", "-b", "big", paste);
	s.tmux(s.servers.drive, "paste-buffer", "-p", "-b", "big", "-t", "=drive:");
	await until(() => text()?.length === 16_000, budgets.settle, "the paste cut at the cap");
	s.keys("-l", "zz", "Enter");
	await Bun.sleep(300);
	expect(text()?.length).toBe(16_000);
	expect(text()).not.toContain("z");
	await until(() => readFileSync(agents, "utf8").endsWith("xxxx\n"), budgets.settle, "the full text saved");
	expect(s.screen()).toContain("16,000 / 16,000");
	expect(s.screen()).not.toContain("✗");
	s.save("operator-full.txt", s.screen());

	// Tab gives the keyboard back to the rail; a hand edit to the file shows in the editor.
	s.keys("Tab");
	await waitState(s, "the rail", (x) => x.settings?.prose?.focused === false);
	config(s, '[operator]\ninstructions = "short"\n');
	await until(() => text() === "short", budgets.settle, "the hand edit shown");

	// esc leaves at once, and what was typed a moment before is saved on the way out.
	s.keys("Enter", "-l", "!", "Escape");
	await waitState(s, "back to the roster", (x) => x.mode === "roster");
	expect(read()).toBe('[operator]\ninstructions = "short!"\n');

	// Emptied, it leaves the file, and the Operator's AGENTS.md is swb's alone again.
	s.keys(",", "]", "]");
	await waitState(s, "the editor again", (x) => x.settings?.prose?.focused === true);
	s.keys("C-u");
	await waitState(s, "cleared", (x) => item(x, "operator.instructions")?.set === false);
	expect(read().trim()).toBe("");
	await until(() => readFileSync(agents, "utf8") === shipped, budgets.settle, "AGENTS.md swb's alone");
});
