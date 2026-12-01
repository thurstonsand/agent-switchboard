import { homedir } from "node:os";
import { join } from "node:path";
import { EFFORTS, type Effort } from "../../config.ts";
import { type Model, readJson, shell } from "../../harnesses.ts";
import { HARNESS } from "../index.ts";

function piSettings(): Record<string, unknown> {
	const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	return readJson(join(dir, "settings.json")) ?? {};
}

/** pi's catalog, from `pi --list-models`: every model a provider it's logged into offers. */
export async function piModels(): Promise<Model[]> {
	const settings = piSettings();
	const level = EFFORTS.includes(settings.defaultThinkingLevel as Effort) ? (settings.defaultThinkingLevel as Effort) : "medium";
	const result = await shell("exec pi --list-models", undefined, 30_000);
	if (result.code !== 0) throw new Error(`pi --list-models: ${result.err.trim().split("\n").at(-1) ?? `exited ${result.code}`}`);
	const rows = result.out.split("\n").map((line) => line.trim().split(/\s{2,}/));
	const header = rows.findIndex((cols) => cols[0] === "provider" && cols[1] === "model");
	if (header === -1) return [];
	return rows.slice(header + 1).flatMap((cols): Model[] => {
		const [provider, model, , , thinking] = cols;
		if (!provider || !model) return [];
		const efforts = thinking === "yes" ? HARNESS.pi.efforts : (["off"] as Effort[]);
		return [
			{
				harness: "pi",
				provider,
				model,
				agent: null,
				group: provider,
				note: "",
				effort: efforts.includes(level) ? level : "off",
				efforts,
				isDefault: provider === settings.defaultProvider && model === settings.defaultModel,
				superseded: false,
			},
		];
	});
}

/** pi's own list: its default, then its Ctrl+P cycle. Patterns that aren't one model can't be a preset. */
function piCurated(): Model[] {
	const settings = piSettings();
	const level = EFFORTS.includes(settings.defaultThinkingLevel as Effort) ? (settings.defaultThinkingLevel as Effort) : "medium";
	const entry = (provider: string, model: string, effort: Effort, isDefault: boolean): Model => ({
		harness: "pi",
		provider,
		model,
		agent: null,
		group: provider,
		note: "",
		effort,
		efforts: HARNESS.pi.efforts,
		isDefault,
		superseded: false,
	});
	const out: Model[] = [];
	if (typeof settings.defaultProvider === "string" && typeof settings.defaultModel === "string")
		out.push(entry(settings.defaultProvider, settings.defaultModel, level, true));
	const enabled = Array.isArray(settings.enabledModels) ? settings.enabledModels : [];
	for (const pattern of enabled) {
		if (typeof pattern !== "string" || /[*?[]/.test(pattern)) continue;
		const match = /^([^/:]+)\/([^:]+)(?::(\w+))?$/.exec(pattern);
		if (!match) continue;
		const [provider, model, suffix] = [match[1] as string, match[2] as string, match[3]];
		if (out.some((m) => m.provider === provider && m.model === model)) continue;
		out.push(entry(provider, model, EFFORTS.includes(suffix as Effort) ? (suffix as Effort) : level, false));
	}
	return out;
}

/** pi's own list as its catalog describes each model: a model that doesn't reason takes only off. */
export function piListed(catalog: Model[]): Model[] {
	return piCurated().map((m) => {
		const found = catalog.find((c) => c.provider === m.provider && c.model === m.model);
		if (!found) return m;
		const effort = m.effort !== null && found.efforts.includes(m.effort) ? m.effort : (found.efforts.at(-1) as Effort);
		return { ...m, efforts: found.efforts, effort };
	});
}
