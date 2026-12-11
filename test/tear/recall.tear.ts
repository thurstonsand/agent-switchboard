import { mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, type Choice, choice, host, test } from "@anomaly/tear/mbt";
import { parseQuery } from "../../packages/cli/src/recall/query.ts";
import { recallBegin, recallMap, recallRead } from "../../packages/cli/src/recall/read.ts";
import { matches } from "../../packages/cli/src/recall/search.ts";
import { openRecall } from "../../packages/cli/src/recall/store.ts";
import { type Indexed, syncSessions } from "../../packages/cli/src/recall/sync.ts";
import { openStore } from "../../packages/cli/src/store.ts";
import { claudePermissionMode } from "../../packages/cli/src/transcripts/claude.ts";
import type { Db } from "../../packages/shared/src/index.ts";
import { startHosting, startTurn } from "../../packages/shared/src/record.ts";
import { ensureStubTmux } from "./helpers.ts";

// Model test over recall/sync.ts + recall/search.ts + recall/read.ts + transcripts/claude.ts:
// Appends main & subagent transcripts (including partial mid-write lines & meta files, branches,
// and touched files), runs syncSessions, claudePermissionMode, FTS matches, and recall_map/read.

type Act =
	| { op: "appendMain"; word: string; partial: boolean; fileTouched: string | null; branchFromFirst: boolean }
	| { op: "addSubagent"; subId: string; word: string; partialMeta: boolean }
	| { op: "appendSubagent"; subId: string; word: string }
	| { op: "deleteSubagent"; subId: string }
	| { op: "deleteMain" }
	| { op: "sync" }
	| { op: "checkPermMode" }
	| { op: "checkRecallReader" };

interface App {
	dir: string;
	cwd: string;
	mainPath: string;
	subDir: string;
	swbDb: Db;
	index: Db;
	mainLines: string[];
	firstUuid: string | null;
	lastUuid: string | null;
	subLines: Record<string, string[]>;
	subWords: Record<string, string[]>;
	mainWords: string[];
	mtimeStep: number;
	uuidCounter: number;
	prevStateHome: string | undefined;
	prevConfigHome: string | undefined;
}

interface Snap {
	mainExists: boolean;
	mainWords: string[];
	subWords: Record<string, string[]>;
	indexedTexts: string[];
}

interface ModelState {
	steps: number;
}

const recallHost = host<App, Act, Record<string, unknown>, Snap>({
	open: () => {
		const dir = mkdtempSync(join(tmpdir(), "swb-tear-recall-"));
		const stateHome = join(dir, "state");
		const configHome = join(dir, "config");
		const cwd = join(dir, "repo");
		const projDir = join(dir, "claude");
		const mainPath = join(projDir, "sess1.jsonl");
		const subDir = join(projDir, "sess1", "subagents");
		mkdirSync(stateHome, { recursive: true });
		mkdirSync(configHome, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		mkdirSync(projDir, { recursive: true });
		const prevStateHome = process.env.XDG_STATE_HOME;
		const prevConfigHome = process.env.XDG_CONFIG_HOME;
		process.env.XDG_STATE_HOME = stateHome;
		process.env.XDG_CONFIG_HOME = configHome;
		ensureStubTmux();
		const swbDb = openStore({ create: true });
		startHosting(swbDb, { host: "h1", harness: "claude", sessionId: "s1", cwd, transcript: mainPath, pid: process.pid, idle: true });
		startTurn(swbDb, { harness: "claude", host: "h1", sessionId: "s1", cwd, transcript: mainPath, title: "Recall test" });
		const index = openRecall();
		return {
			dir,
			cwd,
			mainPath,
			subDir,
			swbDb,
			index,
			mainLines: [],
			firstUuid: null,
			lastUuid: null,
			subLines: {},
			subWords: {},
			mainWords: [],
			mtimeStep: 1_780_000_000,
			uuidCounter: 0,
			prevStateHome,
			prevConfigHome,
		};
	},
	close: (app) => {
		if (app.prevStateHome === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = app.prevStateHome;
		if (app.prevConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
		else process.env.XDG_CONFIG_HOME = app.prevConfigHome;
		try {
			app.index.close();
		} catch {}
		try {
			app.swbDb.close();
		} catch {}
		rmSync(app.dir, { recursive: true, force: true });
	},
	act: (app, a) => {
		const bumpMtime = (p: string) => {
			app.mtimeStep += 2;
			utimesSync(p, app.mtimeStep, app.mtimeStep);
		};
		switch (a.op) {
			case "appendMain": {
				const hex = String(++app.uuidCounter).padStart(8, "0");
				const uuid = `${hex}-0000-0000-0000-000000000001`;
				const parentUuid = a.branchFromFirst && app.firstUuid ? app.firstUuid : app.lastUuid;
				if (!app.firstUuid) app.firstUuid = uuid;
				app.lastUuid = uuid;
				const content: unknown[] = [{ type: "text", text: `msg ${a.word}` }];
				if (a.fileTouched) {
					content.push({ type: "tool_use", id: `call-${app.uuidCounter}`, name: "Edit", input: { file_path: a.fileTouched } });
				}
				const line = JSON.stringify({
					type: a.fileTouched ? "assistant" : "user",
					uuid,
					parentUuid,
					timestamp: "2026-06-15T12:00:00.000Z",
					permissionMode: "default",
					message: { role: a.fileTouched ? "assistant" : "user", content },
				});
				app.mainLines.push(line);
				app.mainWords.push(a.word);
				const body = app.mainLines.join("\n") + (a.partial ? '\n{"type":"user","permissionMode":"auto' : "\n");
				writeFileSync(app.mainPath, body);
				bumpMtime(app.mainPath);
				return { ok: true };
			}
			case "addSubagent": {
				mkdirSync(app.subDir, { recursive: true });
				const p = join(app.subDir, `agent-${a.subId}.jsonl`);
				const meta = join(app.subDir, `agent-${a.subId}.meta.json`);
				const uuid = `20000000-0000-0000-0000-${String(++app.uuidCounter).padStart(12, "0")}`;
				const line = JSON.stringify({
					type: "assistant",
					uuid,
					parentUuid: null,
					isSidechain: true,
					timestamp: "2026-06-15T12:00:00.000Z",
					message: { role: "assistant", content: `submsg ${a.word}` },
				});
				app.subLines[a.subId] = [line];
				app.subWords[a.subId] = [a.word];
				writeFileSync(p, `${line}\n`);
				bumpMtime(p);
				if (a.partialMeta) {
					writeFileSync(meta, '{"agentType": "explore"');
				} else {
					writeFileSync(meta, JSON.stringify({ agentType: "explore", description: `task ${a.subId}` }));
				}
				return { ok: true };
			}
			case "appendSubagent": {
				const p = join(app.subDir, `agent-${a.subId}.jsonl`);
				const existing = app.subLines[a.subId];
				if (!existing) return { ok: false };
				const uuid = `20000000-0000-0000-0000-${String(++app.uuidCounter).padStart(12, "0")}`;
				const line = JSON.stringify({
					type: "assistant",
					uuid,
					parentUuid: null,
					isSidechain: true,
					timestamp: "2026-06-15T12:00:00.000Z",
					message: { role: "assistant", content: `submsg ${a.word}` },
				});
				existing.push(line);
				app.subWords[a.subId]?.push(a.word);
				writeFileSync(p, `${existing.join("\n")}\n`);
				bumpMtime(p);
				return { ok: true };
			}
			case "deleteSubagent": {
				const p = join(app.subDir, `agent-${a.subId}.jsonl`);
				try {
					unlinkSync(p);
				} catch {}
				delete app.subLines[a.subId];
				delete app.subWords[a.subId];
				return { ok: true };
			}
			case "deleteMain": {
				try {
					unlinkSync(app.mainPath);
				} catch {}
				app.mainLines = [];
				app.mainWords = [];
				app.firstUuid = null;
				app.lastUuid = null;
				return { ok: true };
			}
			case "sync": {
				const sessions: Indexed[] = [{ id: "s1", harness: "claude", cwd: app.cwd, transcript: app.mainPath }];
				try {
					syncSessions(app.index, sessions);
					return { ok: true };
				} catch (error) {
					return { ok: false, error: (error as Error).message };
				}
			}
			case "checkPermMode": {
				if (app.mainLines.length === 0) return { ok: true, mode: null };
				try {
					const mode = claudePermissionMode(app.mainPath);
					return { ok: true, mode };
				} catch (error) {
					return { ok: false, error: (error as Error).message };
				}
			}
			case "checkRecallReader": {
				if (app.mainLines.length === 0) return { ok: true };
				try {
					recallBegin(app.swbDb, "s1", "what happened?");
					recallMap(app.swbDb, "s1", { section: "turns" });
					recallMap(app.swbDb, "s1", { section: "branches" });
					recallMap(app.swbDb, "s1", { section: "subagents" });
					if (app.lastUuid) recallRead(app.swbDb, "s1", { ref: app.lastUuid.slice(0, 8), before: 5 });
					// Also verify FTS query executes cleanly
					const q = parseQuery("alpha OR delta");
					matches(app.index, q, ["s1"], 10);
					return { ok: true };
				} catch (error) {
					return { ok: false, error: (error as Error).message };
				}
			}
		}
	},
	observe: (app): Snap => ({
		mainExists: app.mainLines.length > 0,
		mainWords: [...app.mainWords],
		subWords: Object.fromEntries(Object.entries(app.subWords).map(([k, v]) => [k, [...v]])),
		indexedTexts: app.index.all("SELECT text FROM chunks").map((r) => r.text as string),
	}),
});

export default test<Act, ModelState, { rc: typeof recallHost }>({
	id: "swb-recall-sync",
	maxSteps: 16,
	hosts: { rc: recallHost },
	state: () => ({ steps: 0 }),
	choices(w): Choice<Act>[] {
		const snap = w.snapshots.rc;
		const out: Choice<Act>[] = [
			choice({ op: "appendMain", word: "alpha", partial: false, fileTouched: null, branchFromFirst: false }, 3),
			choice({ op: "appendMain", word: "beta", partial: true, fileTouched: null, branchFromFirst: false }, 2),
			choice({ op: "appendMain", word: "gamma", partial: false, fileTouched: "src/app.ts", branchFromFirst: true }, 2),
			choice({ op: "addSubagent", subId: "sub1", word: "delta", partialMeta: false }, 3),
			choice({ op: "addSubagent", subId: "sub2", word: "epsilon", partialMeta: true }, 2),
			choice({ op: "sync" }, 4),
			choice({ op: "checkPermMode" }, 2),
			choice({ op: "checkRecallReader" }, 2),
		];
		if (snap.subWords.sub1) {
			out.push(choice({ op: "appendSubagent", subId: "sub1", word: "zeta" }, 2));
			out.push(choice({ op: "deleteSubagent", subId: "sub1" }, 1));
		}
		if (snap.mainExists) out.push(choice({ op: "deleteMain" }, 1));
		return out;
	},
	act(w, a) {
		w.state.steps += 1;
		w.hosts.rc.send(a);
	},
	reply(_w, sent, rep) {
		const a = sent.action;
		const r = rep as { ok: boolean; error?: string };
		const snap = _w.snapshots.rc;
		if (a.op === "checkPermMode") {
			assert(r.ok, "perm-mode-survives-partial-line", `claudePermissionMode threw: ${r.error}`);
		}
		if (a.op === "checkRecallReader") {
			assert(r.ok, "recall-reader-succeeds", `recall reader threw: ${r.error}`);
		}
		if (a.op === "sync") {
			assert(r.ok, "sync-survives-partial-writes", `syncSessions threw: ${r.error}`);
			if (r.ok && snap.mainExists) {
				const allIndexed = snap.indexedTexts.join(" ");
				for (const word of snap.mainWords) {
					assert(allIndexed.includes(word), "sync-indexes-main-word", `missing main word "${word}" after sync`);
				}
				for (const [subId, words] of Object.entries(snap.subWords)) {
					for (const word of words) {
						assert(allIndexed.includes(word), "sync-indexes-subagent-word", `missing subagent ${subId} word "${word}" after sync`);
					}
				}
			}
		}
	},
});
