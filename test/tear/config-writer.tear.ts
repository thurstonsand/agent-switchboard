import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, type Choice, choice, expect, host, test } from "@anomaly/tear/mbt";
import { configPath, type Loaded, readConfig, SETTINGS } from "../../packages/cli/src/config.ts";
import { type PresetsShape, setOrReset, withValue, writeConfig } from "../../packages/cli/src/write-config.ts";

// Model test driving the AST-splicing TOML editor (writeConfig) through arbitrary sequences of
// top-level edits, [dirs] table edits, [[presets]] add/edit/move/remove/clear operations,
// comment preservation checks, and concurrent external hand-edit conflict checks.

type PresetDraft = { harness: "claude" | "codex"; model: string; effort?: string; use: string; default?: boolean };

type Act =
	| { op: "setTop"; key: "wake_on_highlight" | "roster_width" | "shell_position" | "inactive_after"; value: unknown }
	| { op: "setOperator"; value: string }
	| { op: "setDir"; key: "depth" | "sort" | "exclude" | "include"; value: unknown }
	| { op: "addPreset"; preset: PresetDraft }
	| { op: "editPreset"; index: number; use: string; makeDefault: boolean }
	| { op: "movePreset"; from: number; to: number }
	| { op: "removePreset"; index: number }
	| { op: "clearPresets" }
	| { op: "externalEdit" }
	| { op: "reload" };

interface App {
	dir: string;
	loaded: Loaded;
	externallyModified: boolean;
	prevConfigHome: string | undefined;
}

interface Snap {
	text: string;
	raw: Record<string, unknown>;
	presetCount: number;
	presetModels: string[];
	externallyModified: boolean;
	hasTopComment: boolean;
	hasDirsComment: boolean;
}

interface ModelState {
	writes: number;
}

const INITIAL_TOML = `# top-level comment that must stay
wake_on_highlight = true

# dirs section comment
[dirs]
depth = 3
`;

const settingByKey = (k: string[]) => {
	const s = SETTINGS.find((x) => x.key.join(".") === k.join("."));
	if (!s) throw new Error(`missing setting ${k.join(".")}`);
	return s;
};

const configHost = host<App, Act, Record<string, unknown>, Snap>({
	open: () => {
		const dir = mkdtempSync(join(tmpdir(), "swb-tear-cfg-"));
		const configHome = join(dir, "config");
		mkdirSync(configHome, { recursive: true });
		const prevConfigHome = process.env.XDG_CONFIG_HOME;
		process.env.XDG_CONFIG_HOME = configHome;
		const path = configPath();
		mkdirSync(join(configHome, "agent-switchboard"), { recursive: true });
		writeFileSync(path, INITIAL_TOML);
		const loaded = readConfig();
		return { dir, loaded, externallyModified: false, prevConfigHome };
	},
	close: (app) => {
		if (app.prevConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
		else process.env.XDG_CONFIG_HOME = app.prevConfigHome;
		rmSync(app.dir, { recursive: true, force: true });
	},
	act: (app, a) => {
		const save = (updated: Record<string, unknown>, shape?: PresetsShape) => {
			const wasExternal = app.externallyModified;
			try {
				app.loaded = writeConfig(app.loaded, updated, shape);
				return { ok: true, wasExternal };
			} catch (error) {
				return { ok: false, wasExternal, error: (error as Error).message };
			}
		};
		switch (a.op) {
			case "setTop": {
				const s = settingByKey([a.key]);
				const updated = setOrReset(app.loaded.raw, s, a.value);
				return save(updated);
			}
			case "setOperator": {
				const s = settingByKey(["operator", "instructions"]);
				const updated = setOrReset(app.loaded.raw, s, a.value);
				return save(updated);
			}
			case "setDir": {
				const s = settingByKey(["dirs", a.key]);
				const updated = setOrReset(app.loaded.raw, s, a.value);
				return save(updated);
			}
			case "addPreset": {
				const cur = (app.loaded.raw.presets as Record<string, unknown>[] | undefined) ?? [];
				const next = [...cur, a.preset];
				const updated = withValue(app.loaded.raw, ["presets"], next);
				return save(updated, { kind: "add" });
			}
			case "editPreset": {
				const cur = (app.loaded.raw.presets as Record<string, unknown>[] | undefined) ?? [];
				if (a.index >= cur.length) return { ok: false, error: "oob" };
				const next = cur.map((p, i) => {
					const copy = { ...p };
					if (a.makeDefault) {
						if (i === a.index) copy.default = true;
						else delete copy.default;
					}
					if (i === a.index) copy.use = a.use;
					return copy;
				});
				const updated = withValue(app.loaded.raw, ["presets"], next);
				return save(updated);
			}
			case "movePreset": {
				const cur = (app.loaded.raw.presets as Record<string, unknown>[] | undefined) ?? [];
				if (a.from >= cur.length || a.to >= cur.length || a.from === a.to) return { ok: false, error: "oob" };
				const next = [...cur];
				next.splice(a.to, 0, ...next.splice(a.from, 1));
				const updated = withValue(app.loaded.raw, ["presets"], next);
				return save(updated, { kind: "move", from: a.from, to: a.to });
			}
			case "removePreset": {
				const cur = (app.loaded.raw.presets as Record<string, unknown>[] | undefined) ?? [];
				if (a.index >= cur.length) return { ok: false, error: "oob" };
				const next = cur.filter((_, i) => i !== a.index);
				const updated = withValue(app.loaded.raw, ["presets"], next.length === 0 ? undefined : next);
				return save(updated, next.length === 0 ? undefined : { kind: "remove", index: a.index });
			}
			case "clearPresets": {
				const updated = withValue(app.loaded.raw, ["presets"], undefined);
				return save(updated);
			}
			case "externalEdit": {
				const path = configPath();
				const text = readFileSync(path, "utf8");
				writeFileSync(path, `${text}\n# hand edit\n`);
				app.externallyModified = true;
				return { ok: true };
			}
			case "reload": {
				app.loaded = readConfig();
				app.externallyModified = false;
				return { ok: true };
			}
		}
	},
	observe: (app): Snap => {
		const text = readFileSync(configPath(), "utf8");
		const presets = (app.loaded.raw.presets as Record<string, unknown>[] | undefined) ?? [];
		return {
			text,
			raw: app.loaded.raw,
			presetCount: presets.length,
			presetModels: presets.map((p) => String(p.model ?? "")),
			externallyModified: app.externallyModified,
			hasTopComment: text.includes("# top-level comment that must stay"),
			hasDirsComment: text.includes("# dirs section comment"),
		};
	},
});

export default test<Act, ModelState, { cfg: typeof configHost }>({
	id: "swb-config-writer",
	maxSteps: 20,
	hosts: { cfg: configHost },
	state: () => ({ writes: 0 }),
	choices(w): Choice<Act>[] {
		const snap = w.snapshots.cfg;
		const out: Choice<Act>[] = [
			choice({ op: "setTop", key: "wake_on_highlight", value: false }, 2),
			choice({ op: "setTop", key: "wake_on_highlight", value: true }, 2),
			choice({ op: "setTop", key: "roster_width", value: "30%" }, 2),
			choice({ op: "setTop", key: "roster_width", value: 42 }, 2),
			choice({ op: "setTop", key: "shell_position", value: "beside" }, 2),
			choice({ op: "setTop", key: "shell_position", value: "auto" }, 1),
			choice({ op: "setTop", key: "inactive_after", value: "24h" }, 2),
			choice({ op: "setOperator", value: 'Line 1\nLine 2 with "quotes"' }, 2),
			choice({ op: "setOperator", value: "" }, 1),
			choice({ op: "setDir", key: "depth", value: 2 }, 2),
			choice({ op: "setDir", key: "depth", value: 4 }, 2),
			choice({ op: "setDir", key: "sort", value: "recent" }, 2),
			choice({ op: "setDir", key: "sort", value: "name" }, 2),
			choice({ op: "setDir", key: "exclude", value: ["vendor", "tmp/build"] }, 2),
			choice({ op: "setDir", key: "exclude", value: [] }, 2),
			choice({ op: "externalEdit" }, 1),
		];
		const candidatePresets: PresetDraft[] = [
			{ harness: "claude", model: "sonnet", use: "fast work" },
			{ harness: "claude", model: "opus", effort: "high", use: "hard bugs" },
			{ harness: "codex", model: "gpt-5.4", effort: "high", use: "deep review" },
			{ harness: "codex", model: "gpt-5.4-mini", use: "quick grep" },
		];
		for (const p of candidatePresets) {
			if (!snap.presetModels.includes(p.model)) out.push(choice({ op: "addPreset", preset: p }, 3));
		}
		if (snap.externallyModified) {
			out.push(choice({ op: "reload" }, 4));
		}
		if (snap.presetCount > 0) {
			out.push(choice({ op: "editPreset", index: 0, use: "updated use\nsecond line", makeDefault: true }, 2));
			out.push(choice({ op: "removePreset", index: snap.presetCount - 1 }, 2));
			out.push(choice({ op: "clearPresets" }, 1));
		}
		if (snap.presetCount >= 2) {
			out.push(choice({ op: "movePreset", from: 0, to: snap.presetCount - 1 }, 3));
			out.push(choice({ op: "movePreset", from: snap.presetCount - 1, to: 0 }, 2));
			out.push(choice({ op: "editPreset", index: 1, use: "secondary", makeDefault: true }, 2));
		}
		return out;
	},
	act(w, a) {
		w.state.writes += 1;
		w.hosts.cfg.send(a);
	},
	reply(_w, sent, rep) {
		const a = sent.action;
		const r = rep as { ok: boolean; wasExternal?: boolean; error?: string };
		if (a.op === "externalEdit" || a.op === "reload") return;
		if (r.wasExternal) {
			assert(!r.ok, "refuse-overwrite-external-edit", `writeConfig overwrote an externally modified file on ${a.op}`);
		} else {
			assert(r.ok, "valid-config-edit-succeeds", `writeConfig failed on valid ${a.op}: ${r.error}`);
		}
	},
	check(w) {
		const snap = w.snapshots.cfg;
		assert(snap.hasTopComment, "preserves-top-comment", `top-level comment was lost:\n${snap.text}`);
		if (!snap.externallyModified) {
			const fresh = readConfig();
			expect(fresh.raw, "config-file-parses-to-loaded-raw").toEqual(snap.raw);
		}
	},
});
