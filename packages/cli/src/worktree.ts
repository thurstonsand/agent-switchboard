import { existsSync, realpathSync, statSync } from "node:fs";
import { basename } from "node:path";
import { type Db, inGitRepo, linkedWorktree, type PendingMove } from "@swb/shared";
import { recordTx } from "@swb/shared/record";
import { reply, type ToolArgs, type ToolResult } from "@swb/shared/tools";
import { type SessionState, sessionState } from "./derive.ts";
import { SwbError } from "./errors.ts";
import { trustClaudeFolder } from "./lines.ts";
import { applyMoveNow, assertWorktreeSafeToModify, ensureSessionsServer, liveRuntimeOf, restart } from "./sessions.ts";
import { setPendingMove } from "./store.ts";
import { SESSIONS, tmuxTry } from "./tmux.ts";
import {
	execWt,
	expandUserPath,
	gitWorktrees,
	injectFlag,
	isWtInstalled,
	listWorktrees,
	pathContains,
	runWt,
	shortenHome,
	tokenizeArgs,
	wtPaths,
} from "./wt.ts";

// Session mobility and git worktree operations, shared across every harness's agent tools,
// human slash commands (/mv, /wt), CLI (`swb move`), and the Deck's `m` Move menu.

const WT_SLASH_SUBCOMMANDS = ["fork", "checkout", "co", "rm", "merge", "rebranch", "list", "ls"] as const;
type WtSlashSubcommand = (typeof WT_SLASH_SUBCOMMANDS)[number];

function firstPositional(args: string[], valueFlags: Set<string>): string | null {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] as string;
		if (arg === "--") return args[i + 1] ?? null;
		if (valueFlags.has(arg)) {
			i++;
			continue;
		}
		if (arg.startsWith("-")) continue;
		return arg;
	}
	return null;
}

function flagValue(args: string[], short: string, long: string): string | null {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] as string;
		if (arg === "--") return null;
		if (arg === short || arg === long) return args[i + 1] ?? null;
		if (arg.startsWith(`${long}=`)) return arg.slice(long.length + 1);
	}
	return null;
}

/** Validates a destination directory for a move; returns canonical realpath. */
function validateDestination(input: string, baseCwd: string, currentCwd: string): string {
	const expanded = expandUserPath(input, baseCwd);
	let stats: ReturnType<typeof statSync> | undefined;
	try {
		stats = statSync(expanded);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") throw new SwbError(`Directory does not exist: ${expanded}.`);
		if (code === "ENOTDIR") throw new SwbError(`Not a directory: ${expanded}.`);
		throw error;
	}
	if (!stats.isDirectory()) throw new SwbError(`Not a directory: ${expanded}.`);
	const canonical = realpathSync(expanded);
	const currentCanonical = existsSync(currentCwd) ? realpathSync(currentCwd) : currentCwd;
	if (canonical === currentCanonical) throw new SwbError(`Already in ${shortenHome(canonical)}.`);
	return canonical;
}

/** The Deck and /wt act on, and move, the session itself, which an Operator never is in a repository to do. */
function assertWorktreeCapable(session: SessionState): void {
	if (session.operator) throw new SwbError("Operator sessions cannot use worktree tools.");
	worktreeBase(session, undefined);
}

/**
 * Where an agent's worktree tool runs wt: the repository it names, else the session's own. An Operator is in none, so
 * it names one, except to list every repository's worktrees.
 */
function worktreeBase(session: SessionState, repo: string | undefined, options: { anyRepo?: boolean } = {}): string {
	if (repo === undefined && session.operator && !options.anyRepo)
		throw new SwbError("An Operator is in no repository: name the one to act on with repo.");
	const base = repo === undefined ? session.cwd : expandUserPath(repo, session.cwd);
	if (!existsSync(base)) throw new SwbError(`No such directory: ${base}.`);
	if (!options.anyRepo && !inGitRepo(base)) throw new SwbError(`Not in a git repository: ${base}.`);
	if (!isWtInstalled(base)) throw new SwbError("wt is not installed or not on PATH.");
	return base;
}

/** An Operator coordinates from its own folder, so a worktree tool never moves one. */
function assertMovable(session: SessionState, move: boolean): void {
	if (move && session.operator) throw new SwbError("An Operator never moves: leave move_session false, and launch a session there.");
}

/** Resolves a worktree name to its filesystem path via `wt path`, falling back to `git worktree list`. */
async function resolveWorktreePath(name: string, cwd: string): Promise<string | null> {
	const viaWt = await execWt(["path", name], cwd);
	if (viaWt.code === 0 && viaWt.stdout.trim()) return viaWt.stdout.trim();
	const found = gitWorktrees(cwd).find((w) => basename(w.path) === name || w.branch === name);
	return found?.path ?? null;
}

/** Schedules a mid-turn move so the harness quits when its turn settles and the clock wakes it in `dest`. */
async function scheduleAgentMove(
	db: Db,
	session: SessionState,
	dest: string,
	options: { prompt?: string; postOp?: { args: string[]; cwd: string } } = {},
): Promise<void> {
	const canonical = realpathSync(dest);
	if (session.harness === "claude") await trustClaudeFolder(canonical);
	const said = options.prompt ?? `Session moved to ${canonical}.`;
	const postOp = options.postOp ? { postOp: options.postOp } : {};
	// Read with the write, so a turn settling meanwhile either sees the move and quits for it, or is over and moves now.
	// The turn is only over when Esc ended it under this call: the session moves, and stays idle, as Esc left it.
	const over = recordTx(db, () => {
		const over = db.get("SELECT phase FROM sessions WHERE session_id = ?", session.id)?.phase === "idle";
		const move: PendingMove = { cwd: canonical, ...(over ? { notice: said } : { prompt: said }), ...postOp };
		setPendingMove(db, session.id, move, over ? "idle" : "continue");
		return over;
	});
	if (over) restart(db, session.id, "idle");
	else ensureSessionsServer();
}

/** Schedules an idle move for an in-harness slash command (/mv or /wt); optional `stopHost` SIGTERMs Claude cleanly. */
async function scheduleSlashMove(
	db: Db,
	session: SessionState,
	dest: string,
	options: { notice?: string; postOp?: { args: string[]; cwd: string }; stopHost?: boolean } = {},
): Promise<string> {
	const canonical = realpathSync(dest);
	if (session.harness === "claude") await trustClaudeFolder(canonical);
	const move: PendingMove = {
		cwd: canonical,
		notice: options.notice ?? `Switched session to ${canonical}.`,
		...(options.postOp ? { postOp: options.postOp } : {}),
	};
	recordTx(db, () => setPendingMove(db, session.id, move, "idle"));
	ensureSessionsServer();
	if (options.stopHost) {
		const runtime = liveRuntimeOf(db, session.id);
		if (runtime) tmuxTry(SESSIONS, "run-shell", "-b", `sleep 0.1; kill -TERM ${runtime.pid} 2>/dev/null || :`);
	}
	return canonical;
}

/** swb_move_session (agent tool): moves this session to a different directory. */
export async function moveSession(db: Db, from: string, target: string): Promise<ToolResult<"swb_move_session">> {
	const session = sessionState(db, from);
	if (session.operator) throw new SwbError("Operator sessions cannot be moved.");
	const dest = validateDestination(target, session.cwd, session.cwd);
	await scheduleAgentMove(db, session, dest);
	return reply(`Moving this session to ${dest}. End your turn now, it will continue after the move.`);
}

/** swb_worktree_list (agent tool): lists git worktrees with branch, parent, state, and path. */
export async function worktreeList(db: Db, from: string, args: ToolArgs<"swb_worktree_list">): Promise<ToolResult<"swb_worktree_list">> {
	const session = sessionState(db, from);
	const all = args.all ?? false;
	const { entries } = await listWorktrees(worktreeBase(session, args.repo, { anyRepo: all }), all);
	return { output: { worktrees: entries } };
}

/** swb_worktree_fork (agent tool): creates a new git worktree on a new branch. */
export async function worktreeFork(db: Db, from: string, args: ToolArgs<"swb_worktree_fork">): Promise<ToolResult<"swb_worktree_fork">> {
	const session = sessionState(db, from);
	const base = worktreeBase(session, args.repo);
	assertMovable(session, args.move_session);
	const wtArgs = [
		"fork",
		args.name,
		args.clean ? "--clean" : "--no-clean",
		...(args.base ? ["--base", args.base] : []),
		...(args.with ?? []).flatMap((pattern) => ["--with", pattern]),
	];
	const result = await runWt(wtArgs, base);
	const [target] = wtPaths(result);
	if (!target) throw new SwbError("wt fork did not report a destination");
	const dest = realpathSync(target);
	if (args.move_session) {
		await scheduleAgentMove(db, session, dest);
		return {
			output: {
				path: dest,
				response: `Created worktree "${args.name}". Moving this session there. End your turn now, it will continue after the move.`,
			},
		};
	}
	return { output: { path: dest, response: `Created worktree "${args.name}".` } };
}

/** swb_worktree_checkout (agent tool): checks out an existing branch into a new worktree. */
export async function worktreeCheckout(
	db: Db,
	from: string,
	args: ToolArgs<"swb_worktree_checkout">,
): Promise<ToolResult<"swb_worktree_checkout">> {
	const session = sessionState(db, from);
	const base = worktreeBase(session, args.repo);
	assertMovable(session, args.move_session);
	const wtArgs = [
		"checkout",
		args.branch,
		...(args.parent ? ["--parent", args.parent] : []),
		...(args.with ?? []).flatMap((pattern) => ["--with", pattern]),
	];
	const result = await runWt(wtArgs, base);
	const [target] = wtPaths(result);
	if (!target) throw new SwbError("wt checkout did not report a destination");
	const dest = realpathSync(target);
	if (args.move_session) {
		await scheduleAgentMove(db, session, dest);
		return {
			output: {
				path: dest,
				response: `Checked out "${args.branch}". Moving this session there. End your turn now, it will continue after the move.`,
			},
		};
	}
	return { output: { path: dest, response: `Checked out "${args.branch}".` } };
}

/** swb_worktree_merge (agent tool): merges a worktree back into its parent branch and deletes it. */
export async function worktreeMerge(db: Db, from: string, args: ToolArgs<"swb_worktree_merge">): Promise<ToolResult<"swb_worktree_merge">> {
	const session = sessionState(db, from);
	const base = worktreeBase(session, args.repo);
	const prePath = await resolveWorktreePath(args.name, base);
	if (prePath) assertWorktreeSafeToModify(db, prePath, from);
	const wtArgs = [
		"merge",
		args.name,
		`--${args.mode}`,
		"--defer-removal",
		...(args.base ? ["--base", args.base] : []),
		...(args.force ? ["--force"] : []),
	];
	const result = await runWt(wtArgs, base);
	const [sourcePath, target] = wtPaths(result);
	if (!sourcePath) throw new SwbError("wt merge did not report the source worktree");
	assertWorktreeSafeToModify(db, sourcePath, from);
	const inSource = pathContains(sourcePath, session.cwd);
	if (inSource) {
		if (!target) throw new SwbError("wt merge did not report a landing worktree");
		const landing = realpathSync(target);
		await scheduleAgentMove(db, session, landing, {
			prompt: `Session moved to ${landing}.`,
			postOp: { args: ["rm", "--force"], cwd: sourcePath },
		});
		return reply(
			`Merged "${args.name}" (${args.mode}) and queued worktree removal. Moving this session to ${landing}. End your turn now, it will continue after the move.`,
		);
	}
	await runWt(["rm", "--force"], sourcePath);
	return reply(`Merged "${args.name}" (${args.mode}) and removed its worktree.`);
}

/** swb_worktree_remove (agent tool): removes a git worktree and its local branch. */
export async function worktreeRemove(
	db: Db,
	from: string,
	args: ToolArgs<"swb_worktree_remove">,
): Promise<ToolResult<"swb_worktree_remove">> {
	const session = sessionState(db, from);
	const base = worktreeBase(session, args.repo);
	const rmArgs = ["rm", args.name, ...(args.preserve_branch ? ["--preserve-branch"] : []), ...(args.force ? ["--force"] : [])];
	const validation = await runWt(injectFlag(rmArgs, "--validate-only"), base);
	const [sourcePath, target] = wtPaths(validation);
	if (!sourcePath) throw new SwbError("wt rm did not report the source worktree");
	assertWorktreeSafeToModify(db, sourcePath, from);
	const inSource = pathContains(sourcePath, session.cwd);
	if (inSource) {
		if (!target) throw new SwbError("wt rm did not report a landing worktree");
		const landing = realpathSync(target);
		await scheduleAgentMove(db, session, landing, {
			prompt: `Session moved to ${landing}.`,
			postOp: { args: rmArgs, cwd: sourcePath },
		});
		return reply(
			`Validated removal of "${args.name}". Moving this session to ${landing} before removing it. End your turn now, it will continue after the move.`,
		);
	}
	await runWt(rmArgs, sourcePath);
	return reply(`Removed worktree "${args.name}"${args.preserve_branch ? " (kept local branch)" : ""}.`);
}

/** swb_worktree_rebranch (agent tool): re-creates a worktree on a fresh baseline under a new branch. */
export async function worktreeRebranch(
	db: Db,
	from: string,
	args: ToolArgs<"swb_worktree_rebranch">,
): Promise<ToolResult<"swb_worktree_rebranch">> {
	const session = sessionState(db, from);
	const base = worktreeBase(session, args.repo);
	const prePath = await resolveWorktreePath(args.name, base);
	if (prePath) assertWorktreeSafeToModify(db, prePath, from);
	const inTarget = prePath !== null && pathContains(prePath, session.cwd);
	const wtArgs = ["rebranch", args.branch, "--move", ...(inTarget ? [] : ["-w", args.name]), ...(args.onto ? ["--onto", args.onto] : [])];
	const result = await execWt(wtArgs, inTarget ? session.cwd : base);
	const [target] = wtPaths(result);
	if (!target) throw new SwbError(result.stderr.trim() || `wt rebranch exited ${result.code}`);
	const newPath = realpathSync(target);
	const conflict = result.code !== 0 ? result.stderr.trim() || `wt rebranch exited ${result.code}` : null;
	const rebranched = `Rebranched "${args.name}" as "${args.branch}".${conflict ? ` Warning: ${conflict}` : ""}`;
	if (inTarget) {
		await scheduleAgentMove(db, session, newPath, {
			prompt: conflict ? `Session moved to ${newPath}. Note: ${conflict}` : `Session moved to ${newPath}.`,
		});
		return {
			output: { path: newPath, response: `${rebranched} Moving this session there. End your turn now, it will continue after the move.` },
		};
	}
	return { output: { path: newPath, response: rebranched } };
}

/** Human /mv slash command or CLI `swb move`: moves a session to `dir` with 0 LLM tokens. */
export async function humanMove(
	db: Db,
	id: string,
	dir: string,
	options: { defer?: boolean; stopHost?: boolean } = {},
): Promise<{ text: string; moved: boolean; cwd: string }> {
	const hasSession = db.get("SELECT 1 FROM sessions WHERE session_id = ?", id);
	if (!hasSession) throw new SwbError("nothing to move before the first prompt");
	const session = sessionState(db, id);
	if (session.operator) throw new SwbError("Operator sessions cannot be moved.");
	const dest = validateDestination(dir, session.cwd, session.cwd);
	const notice = `Switched session to ${dest}.`;
	if (options.defer) {
		await scheduleSlashMove(db, session, dest, { notice, stopHost: options.stopHost });
		return { text: `Moving session to ${shortenHome(dest)}…`, moved: true, cwd: dest };
	}
	await applyMoveNow(db, id, dest, { notice });
	return { text: `Moved session to ${shortenHome(dest)}.`, moved: true, cwd: dest };
}

/** Human /wt slash command: 1:1 mirror of `wt` CLI flags with session awareness and 0 LLM tokens. */
export async function humanWt(
	db: Db,
	id: string,
	rawInput: string,
	options: { defer?: boolean; stopHost?: boolean } = {},
): Promise<{ text: string; moved: boolean; cwd?: string }> {
	const tokens = tokenizeArgs(rawInput);
	const sub = tokens[0] as WtSlashSubcommand | undefined;
	if (!sub || !WT_SLASH_SUBCOMMANDS.includes(sub)) {
		const shown = sub ? ` ${sub}` : "";
		throw new SwbError(`Unsupported /wt command:${shown || " (missing)"}. Use: ${WT_SLASH_SUBCOMMANDS.join(", ")}`);
	}
	const args = tokens.slice(1);
	// Read-only `list`/`ls` works even before a session's first prompt.
	if (sub === "list" || sub === "ls") {
		const row = db.get("SELECT cwd FROM sessions WHERE session_id = ?", id) ?? db.get("SELECT cwd FROM runtimes WHERE session_id = ?", id);
		if (!row) throw new SwbError(`no session ${id}`);
		const cwd = row.cwd as string;
		if (!isWtInstalled(cwd)) throw new SwbError("wt is not installed or not on PATH.");
		const result = await runWt([sub, ...args], cwd);
		return { text: result.stdout.trim() || "No worktrees found.", moved: false };
	}

	const hasSession = db.get("SELECT 1 FROM sessions WHERE session_id = ?", id);
	if (!hasSession) throw new SwbError("nothing to move before the first prompt");
	const session = sessionState(db, id);
	assertWorktreeCapable(session);

	const moveTo = async (
		dest: string,
		moveOptions: { notice?: string; postOp?: { args: string[]; cwd: string } } = {},
	): Promise<{ text: string; moved: boolean; cwd: string }> => {
		const canonical = realpathSync(dest);
		if (options.defer) {
			await scheduleSlashMove(db, session, canonical, { ...moveOptions, stopHost: options.stopHost });
			return { text: `Moving session to ${shortenHome(canonical)}…`, moved: true, cwd: canonical };
		}
		await applyMoveNow(db, id, canonical, moveOptions);
		return { text: `Moved session to ${shortenHome(canonical)}.`, moved: true, cwd: canonical };
	};

	switch (sub) {
		case "fork":
		case "checkout":
		case "co": {
			const result = await runWt([sub, ...args], session.cwd);
			const [target] = wtPaths(result);
			if (!target) throw new SwbError(`wt ${sub} did not report a destination`);
			const canonical = realpathSync(target);
			return moveTo(canonical, { notice: `Switched session to ${canonical}.` });
		}
		case "merge": {
			const targetName = firstPositional(args, new Set(["--base", "-b"]));
			const prePath = targetName ? await resolveWorktreePath(targetName, session.cwd) : (linkedWorktree(session.cwd)?.path ?? null);
			if (prePath) assertWorktreeSafeToModify(db, prePath, id);
			const result = await runWt(["merge", ...injectFlag(args, "--defer-removal")], session.cwd);
			const [sourcePath, target] = wtPaths(result);
			if (!sourcePath) throw new SwbError("wt merge did not report the source worktree");
			assertWorktreeSafeToModify(db, sourcePath, id);
			if (pathContains(sourcePath, session.cwd)) {
				if (!target) throw new SwbError("wt merge did not report a landing worktree");
				const landing = realpathSync(target);
				return moveTo(landing, {
					notice: `Switched session to ${landing} (merged and removed ${shortenHome(sourcePath)}).`,
					postOp: { args: ["rm", "--force"], cwd: sourcePath },
				});
			}
			await runWt(["rm", "--force"], sourcePath);
			const msg = result.stderr.trim();
			return { text: msg || "Merged and removed worktree.", moved: false };
		}
		case "rm": {
			const validation = await runWt(["rm", ...injectFlag(args, "--validate-only")], session.cwd);
			const [sourcePath, target] = wtPaths(validation);
			if (!sourcePath) throw new SwbError("wt rm did not report the source worktree");
			assertWorktreeSafeToModify(db, sourcePath, id);
			if (pathContains(sourcePath, session.cwd)) {
				if (!target) throw new SwbError("wt rm did not report a landing worktree");
				const landing = realpathSync(target);
				return moveTo(landing, {
					notice: `Switched session to ${landing} (removed ${shortenHome(sourcePath)}).`,
					postOp: { args: ["rm", ...args], cwd: sourcePath },
				});
			}
			const removed = await runWt(["rm", ...args], sourcePath);
			return { text: removed.stderr.trim() || "Removed worktree.", moved: false };
		}
		case "rebranch": {
			const forWt = flagValue(args, "-w", "--for-worktree");
			const prePath = forWt ? await resolveWorktreePath(forWt, session.cwd) : (linkedWorktree(session.cwd)?.path ?? null);
			if (prePath) assertWorktreeSafeToModify(db, prePath, id);
			const result = await execWt(["rebranch", ...injectFlag(args, "--move")], session.cwd);
			const [target] = wtPaths(result);
			if (!target) throw new SwbError(result.stderr.trim() || `wt rebranch exited ${result.code}`);
			const dest = realpathSync(target);
			const warning = result.code !== 0 ? result.stderr.trim() || `wt rebranch exited ${result.code}` : undefined;
			const inTarget = prePath === null || pathContains(prePath, session.cwd);
			if (!inTarget) {
				return {
					text: warning ? `Rebranched at ${shortenHome(dest)}. Warning: ${warning}` : `Rebranched at ${shortenHome(dest)}.`,
					moved: false,
				};
			}
			const notice = warning ? `Switched session to ${dest}. Warning: ${warning}` : `Switched session to ${dest}.`;
			return moveTo(dest, { notice });
		}
	}
}

/** Deck worktree operations (work on both live idle and dormant sessions). */
export async function deckWorktreeFork(
	db: Db,
	id: string,
	options: { name: string; clean: boolean; moveSession: boolean },
): Promise<string> {
	const session = sessionState(db, id);
	assertWorktreeCapable(session);
	if (options.moveSession && session.live && session.activity !== "idle") throw new SwbError("turn running: wait for it to complete");
	const wtArgs = ["fork", options.name, options.clean ? "--clean" : "--no-clean"];
	const result = await runWt(wtArgs, session.cwd);
	const [target] = wtPaths(result);
	if (!target) throw new SwbError("wt fork did not report a destination");
	const dest = realpathSync(target);
	if (options.moveSession) {
		await applyMoveNow(db, id, dest, { notice: `Switched session to ${dest}.` });
		return `Forked & moved to ${options.name}`;
	}
	return `Forked ${options.name} at ${shortenHome(dest)}`;
}

export async function deckWorktreeCheckout(db: Db, id: string, options: { branch: string; moveSession: boolean }): Promise<string> {
	const session = sessionState(db, id);
	assertWorktreeCapable(session);
	if (options.moveSession && session.live && session.activity !== "idle") throw new SwbError("turn running: wait for it to complete");
	const result = await runWt(["checkout", options.branch], session.cwd);
	const [target] = wtPaths(result);
	if (!target) throw new SwbError("wt checkout did not report a destination");
	const dest = realpathSync(target);
	if (options.moveSession) {
		await applyMoveNow(db, id, dest, { notice: `Switched session to ${dest}.` });
		return `Checked out & moved to ${options.branch}`;
	}
	return `Checked out ${options.branch} at ${shortenHome(dest)}`;
}

export async function deckWorktreeMerge(
	db: Db,
	id: string,
	options: { mode: "rebase" | "squash" | "staged"; force?: boolean },
): Promise<string> {
	const session = sessionState(db, id);
	assertWorktreeCapable(session);
	if (session.live && session.activity !== "idle") throw new SwbError("turn running: wait for it to complete");
	const prePath = linkedWorktree(session.cwd)?.path;
	if (prePath) assertWorktreeSafeToModify(db, prePath, id);
	const result = await runWt(["merge", `--${options.mode}`, "--defer-removal", ...(options.force ? ["--force"] : [])], session.cwd);
	const [sourcePath, target] = wtPaths(result);
	if (!sourcePath) throw new SwbError("wt merge did not report the source worktree");
	assertWorktreeSafeToModify(db, sourcePath, id);
	if (!target) throw new SwbError("wt merge did not report a landing worktree");
	const landing = realpathSync(target);
	await applyMoveNow(db, id, landing, {
		notice: `Switched session to ${landing} (merged and removed ${shortenHome(sourcePath)}).`,
		postOp: { args: ["rm", "--force"], cwd: sourcePath },
	});
	return `Merged (${options.mode}) → ${basename(landing)}`;
}

export async function deckWorktreeRemove(db: Db, id: string, options: { preserveBranch?: boolean; force?: boolean } = {}): Promise<string> {
	const session = sessionState(db, id);
	assertWorktreeCapable(session);
	if (session.live && session.activity !== "idle") throw new SwbError("turn running: wait for it to complete");
	const rmArgs = ["rm", ...(options.preserveBranch ? ["--preserve-branch"] : []), ...(options.force ? ["--force"] : [])];
	const validation = await runWt(injectFlag(rmArgs, "--validate-only"), session.cwd);
	const [sourcePath, target] = wtPaths(validation);
	if (!sourcePath) throw new SwbError("wt rm did not report the source worktree");
	assertWorktreeSafeToModify(db, sourcePath, id);
	if (!target) throw new SwbError("wt rm did not report a landing worktree");
	const landing = realpathSync(target);
	await applyMoveNow(db, id, landing, {
		notice: `Switched session to ${landing} (removed ${shortenHome(sourcePath)}).`,
		postOp: { args: rmArgs, cwd: sourcePath },
	});
	return `Removed worktree → ${basename(landing)}`;
}

export async function deckWorktreeRebranch(db: Db, id: string, options: { branch: string; onto?: string }): Promise<string> {
	const session = sessionState(db, id);
	assertWorktreeCapable(session);
	if (session.live && session.activity !== "idle") throw new SwbError("turn running: wait for it to complete");
	assertWorktreeSafeToModify(db, session.cwd, id);
	const result = await execWt(["rebranch", options.branch, "--move", ...(options.onto ? ["--onto", options.onto] : [])], session.cwd);
	const [target] = wtPaths(result);
	if (!target) throw new SwbError(result.stderr.trim() || `wt rebranch exited ${result.code}`);
	const dest = realpathSync(target);
	const warning = result.code !== 0 ? result.stderr.trim() || `wt rebranch exited ${result.code}` : undefined;
	await applyMoveNow(db, id, dest, {
		notice: warning ? `Switched session to ${dest}. Warning: ${warning}` : `Switched session to ${dest}.`,
	});
	return warning ? `Rebranched → ${options.branch} (conflicts)` : `Rebranched → ${options.branch}`;
}
