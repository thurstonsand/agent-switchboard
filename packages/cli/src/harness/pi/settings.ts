import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Matches proper-lockfile's default stale window, which pi's FileSettingsStorage uses. */
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 2_000;

export function piAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

export function piSettings(): Record<string, unknown> {
	return readPiSettings(join(piAgentDir(), "settings.json")) ?? {};
}

function isMissing(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR";
}

function lockHeld(lockPath: string): boolean {
	try {
		return Date.now() - statSync(lockPath).mtimeMs < LOCK_STALE_MS;
	} catch (error) {
		if (isMissing(error)) return false;
		throw error;
	}
}

function waitForLock(lockPath: string, deadline: number): boolean {
	if (!lockHeld(lockPath)) return false;
	while (lockHeld(lockPath) && Date.now() < deadline) Bun.sleepSync(5);
	return true;
}

/**
 * Reads a pi settings.json without racing a live pi's save.
 *
 * pi's FileSettingsStorage holds a proper-lockfile directory at `${path}.lock` around a non-atomic
 * writeFileSync, which truncates the file before writing. On a parse failure we wait for that lock
 * if held, or re-read once in case the save finished between readFileSync and the lock check.
 */
export function readPiSettings(path: string): Record<string, unknown> | null {
	const resolved = resolve(path);
	if (!existsSync(resolved)) return null;
	const lockPath = `${resolved}.lock`;
	const deadline = Date.now() + LOCK_WAIT_MS;
	let retriedUnlocked = false;
	for (;;) {
		let text: string;
		try {
			text = readFileSync(resolved, "utf8");
		} catch (error) {
			if (isMissing(error)) return null;
			throw error;
		}
		try {
			return JSON.parse(text) as Record<string, unknown>;
		} catch (error) {
			if (Date.now() < deadline) {
				if (waitForLock(lockPath, deadline)) {
					retriedUnlocked = false;
					continue;
				}
				if (!retriedUnlocked) {
					retriedUnlocked = true;
					continue;
				}
			}
			throw new Error(`${path}: ${(error as Error).message}`);
		}
	}
}
