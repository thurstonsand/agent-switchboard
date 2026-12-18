import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type Adoptable, type AdoptEntry, hasTurn, type Skip, scan, timestamps } from "../../commands/adopt.ts";
import { SwbError } from "../../errors.ts";
import { piAgentDir, readPiSettings } from "./settings.ts";
import { readPi } from "./transcript.ts";

const expand = (dir: string): string => resolve(dir.replace(/^~(?=$|\/)/, homedir()));

function settingsSessionDir(file: string): string | undefined {
	return (readPiSettings(file) as { sessionDir?: string } | null)?.sessionDir;
}

/** The directory `pi --session-id` searches for a session started in cwd; mirrors pi's resolution chain. */
function piSessionDir(cwd: string): string {
	const custom =
		process.env.PI_CODING_AGENT_SESSION_DIR ??
		settingsSessionDir(join(cwd, ".pi/settings.json")) ??
		settingsSessionDir(join(piAgentDir(), "settings.json"));
	return custom ? expand(custom) : join(piAgentDir(), "sessions", `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
}

/** Where pi keeps sessions: its own directory, and any it's set to use instead. */
function piRoots(): string[] {
	const custom = process.env.PI_CODING_AGENT_SESSION_DIR ?? settingsSessionDir(join(piAgentDir(), "settings.json"));
	return [join(piAgentDir(), "sessions"), ...(custom ? [expand(custom)] : [])];
}

/** pi's transcripts, by the id after the last underscore in each file's name. */
export function piTranscripts(): { id: string; path: string }[] {
	return piRoots()
		.flatMap((root) => scan(root, ["*/*.jsonl", "*.jsonl"]))
		.flatMap((path) => {
			const id = /_([^_]+)\.jsonl$/.exec(path)?.[1];
			return id ? [{ id, path }] : [];
		});
}

export function adoptPi(transcript: string, entries: AdoptEntry[]): Adoptable | Skip {
	const header = entries[0] as AdoptEntry;
	if (!header.id || !header.cwd || !header.timestamp) throw new SwbError(`adopt: ${transcript} has no pi session header`);
	const { id, cwd } = header;
	if (entries.some((e) => e.customType === "pi-sessions.handoff-bootstrap" && e.data?.subagent))
		return { skip: "owned", why: `${id} is a pi-sessions subagent; its parent owns it` };
	if (!hasTurn(readPi(transcript))) return { skip: "empty", why: `${id} has no turns yet` };
	if (existsSync(cwd) && dirname(transcript) !== piSessionDir(cwd))
		return { skip: "elsewhere", why: `pi won't find ${id} from ${cwd}; move it to ${piSessionDir(cwd)}` };
	return {
		harness: "pi",
		id,
		cwd,
		transcript,
		title: entries.findLast((e) => e.type === "session_info")?.name ?? null,
		branch: null,
		createdAt: Date.parse(header.timestamp),
		lastAt: Math.max(...timestamps(entries)),
	};
}
