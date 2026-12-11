import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, type Choice, choice, host, test } from "@anomaly/tear/mbt";
import { addDir, completions, type DirsConfig, removeDir, targetName, targets } from "../../packages/cli/src/dirs.ts";
import { openStore } from "../../packages/cli/src/store.ts";
import type { Db } from "../../packages/shared/src/index.ts";

// Model test driving real dirs.ts (targets, addDir, removeDir, completions) against real git repos,
// linked git worktrees, plain directories, and swb.db's dirs table.

type DirKey = "repoA" | "wtA1" | "plainB" | "excludedC";

type Act =
	| { op: "addDir"; key: DirKey }
	| { op: "removeDir"; key: DirKey }
	| { op: "deleteDir"; key: "plainB" | "excludedC" }
	| { op: "recreateDir"; key: "plainB" | "excludedC" }
	| { op: "setSort"; sort: "name" | "recent" }
	| { op: "toggleExclude"; on: boolean };

interface App {
	dir: string;
	scanRoot: string;
	paths: Record<DirKey, string>;
	deleted: Set<string>;
	db: Db;
	sort: "name" | "recent";
	excludeOn: boolean;
	prevStateHome: string | undefined;
	prevConfigHome: string | undefined;
}

interface Snap {
	treeRoots: string[];
	allPaths: string[];
	dbMarks: Record<string, string>;
	deleted: string[];
	excludeOn: boolean;
	completionsCount: number;
}

interface ModelState {
	steps: number;
}

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
}

const dirsHost = host<App, Act, Record<string, unknown>, Snap>({
	open: () => {
		const dir = mkdtempSync(join(tmpdir(), "swb-tear-dirs-"));
		const stateHome = join(dir, "state");
		const configHome = join(dir, "config");
		const scanRoot = join(dir, "code");
		const repoA = join(scanRoot, "repo-a");
		const wtA1 = join(dir, "wt-a1");
		const plainB = join(dir, "plain-b");
		const excludedC = join(scanRoot, "ignored-c");
		mkdirSync(stateHome, { recursive: true });
		mkdirSync(configHome, { recursive: true });
		mkdirSync(repoA, { recursive: true });
		mkdirSync(plainB, { recursive: true });
		mkdirSync(excludedC, { recursive: true });
		git(repoA, "init", "-b", "main");
		git(repoA, "config", "user.email", "tear@test");
		git(repoA, "config", "user.name", "tear");
		writeFileSync(join(repoA, "README.md"), "hi\n");
		git(repoA, "add", ".");
		git(repoA, "commit", "-m", "init");
		git(repoA, "worktree", "add", "-b", "feat", wtA1);
		// Give excludedC a .git so scan() finds it unless excluded.
		git(excludedC, "init", "-b", "main");

		const prevStateHome = process.env.XDG_STATE_HOME;
		const prevConfigHome = process.env.XDG_CONFIG_HOME;
		process.env.XDG_STATE_HOME = stateHome;
		process.env.XDG_CONFIG_HOME = configHome;
		const db = openStore({ create: true });
		return {
			dir,
			scanRoot,
			paths: { repoA, wtA1, plainB, excludedC },
			deleted: new Set(),
			db,
			sort: "name",
			excludeOn: true,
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
			app.db.close();
		} catch {}
		rmSync(app.dir, { recursive: true, force: true });
	},
	act: (app, a) => {
		switch (a.op) {
			case "addDir": {
				const p = app.paths[a.key];
				if (app.deleted.has(p)) return { ok: false };
				addDir(app.db, p);
				return { ok: true, path: p };
			}
			case "removeDir": {
				const p = app.paths[a.key];
				removeDir(app.db, p);
				return { ok: true, path: p };
			}
			case "deleteDir": {
				const p = app.paths[a.key];
				rmSync(p, { recursive: true, force: true });
				app.deleted.add(p);
				return { ok: true, path: p };
			}
			case "recreateDir": {
				const p = app.paths[a.key];
				mkdirSync(p, { recursive: true });
				if (a.key === "excludedC") git(p, "init", "-b", "main");
				app.deleted.delete(p);
				return { ok: true, path: p };
			}
			case "setSort":
				app.sort = a.sort;
				return { ok: true };
			case "toggleExclude":
				app.excludeOn = a.on;
				return { ok: true };
		}
	},
	observe: (app): Snap => {
		const cfg: DirsConfig = {
			scan: [app.scanRoot],
			depth: 2,
			exclude: app.excludeOn ? ["ignored-c"] : [],
			include: [],
			sort: app.sort,
		};
		const trees = targets(app.db, cfg);
		const treeRoots = trees.map((t) => t.root.path);
		const allPaths: string[] = [];
		for (const t of trees) {
			allPaths.push(t.root.path);
			// Exercise targetName on every target.
			targetName(t.root);
			for (const w of t.worktrees) {
				allPaths.push(w.path);
				targetName(w);
			}
		}
		const dbMarks: Record<string, string> = {};
		for (const r of app.db.all("SELECT path, state FROM dirs")) dbMarks[r.path as string] = r.state as string;
		const comp = completions(`${app.scanRoot}/`, app.dir);
		return {
			treeRoots,
			allPaths,
			dbMarks,
			deleted: [...app.deleted],
			excludeOn: app.excludeOn,
			completionsCount: comp.length,
		};
	},
});

export default test<Act, ModelState, { dr: typeof dirsHost }>({
	id: "swb-dirs",
	maxSteps: 15,
	hosts: { dr: dirsHost },
	state: () => ({ steps: 0 }),
	choices(w): Choice<Act>[] {
		const snap = w.snapshots.dr;
		return [
			choice({ op: "addDir", key: "repoA" }, 2),
			choice({ op: "addDir", key: "wtA1" }, 3),
			choice({ op: "addDir", key: "plainB" }, 3),
			choice({ op: "addDir", key: "excludedC" }, 2),
			choice({ op: "removeDir", key: "repoA" }, 3),
			choice({ op: "removeDir", key: "wtA1" }, 2),
			choice({ op: "removeDir", key: "plainB" }, 2),
			choice({ op: "removeDir", key: "excludedC" }, 1),
			choice({ op: "deleteDir", key: "plainB" }, 2),
			choice({ op: "recreateDir", key: "plainB" }, 2),
			choice({ op: "deleteDir", key: "excludedC" }, 1),
			choice({ op: "recreateDir", key: "excludedC" }, 1),
			choice({ op: "setSort", sort: "recent" }, 1),
			choice({ op: "setSort", sort: "name" }, 1),
			choice({ op: "toggleExclude", on: !snap.excludeOn }, 2),
		];
	},
	act(w, a) {
		w.state.steps += 1;
		w.hosts.dr.send(a);
	},
	reply(w, sent, rep) {
		const a = sent.action;
		const r = rep as { ok: boolean; path?: string };
		const snap = w.snapshots.dr;
		if (a.op === "addDir" && r.ok && r.path) {
			assert(snap.allPaths.includes(r.path), "added-dir-appears-in-targets", `addDir(${r.path}) missing from targets`);
		}
		if (a.op === "removeDir" && r.ok && r.path) {
			assert(!snap.allPaths.includes(r.path), "removed-dir-hidden-from-targets", `removeDir(${r.path}) still present in targets`);
		}
	},
	check(w) {
		const snap = w.snapshots.dr;
		// 1. No duplicate target paths across trees/worktrees
		const unique = new Set(snap.allPaths);
		assert(unique.size === snap.allPaths.length, "unique-target-paths", `duplicate paths in targets: ${JSON.stringify(snap.allPaths)}`);
		// 2. Deleted directories never appear in targets and are cleaned from dirs table
		for (const del of snap.deleted) {
			assert(!snap.allPaths.includes(del), "deleted-dir-not-in-targets", `deleted dir ${del} still in targets`);
			assert(!(del in snap.dbMarks), "deleted-dir-pruned-from-db", `deleted dir ${del} left stale mark in dirs table`);
		}
		// 3. Explicitly removed directories never appear in targets
		for (const [p, state] of Object.entries(snap.dbMarks)) {
			if (state === "removed") {
				assert(!snap.allPaths.includes(p), "removed-mark-stays-hidden", `removed dir ${p} still in targets`);
			}
		}
	},
});
