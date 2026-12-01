import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { HARNESSES } from "../../../packages/shared/src/index.ts";
import { type Director, directors as here } from "./directors.ts";

// Every tape: this directory's, and those of each harness besides Claude Code and Codex that swb has, in
// test/e2e/<harness>/tapes with their directors beside them.
const elsewhere = HARNESSES.filter((h) => h !== "claude" && h !== "codex").map((h) => join(import.meta.dir, "..", h));

export const directors: Record<string, Director> = Object.assign(
	{},
	here,
	...(await Promise.all(
		elsewhere.map(async (dir) => ((await import(join(dir, "directors.ts"))) as { directors: Record<string, Director> }).directors),
	)),
);

/** Each tape's file, by name. */
export const tapes: Record<string, string> = Object.fromEntries(
	[import.meta.dir, ...elsewhere.map((dir) => join(dir, "tapes"))]
		.filter((dir) => existsSync(dir))
		.flatMap((dir) =>
			readdirSync(dir)
				.filter((file) => file.endsWith(".tape") && file !== "common.tape")
				.map((file) => [file.replace(/\.tape$/, ""), join(dir, file)]),
		),
);
