import { execFileSync } from "node:child_process";

export function bundlePi(): string {
	const source = execFileSync(
		process.execPath,
		[
			"build",
			`${import.meta.dir}/../../../../lines/pi/src/index.ts`,
			"--target=node",
			"--format=esm",
			"--external",
			"@earendil-works/*",
			"--external",
			"typebox",
		],
		{ encoding: "utf8" },
	);
	if (source.includes("Bun.")) throw new Error("pi bundle references Bun.");
	return source;
}
