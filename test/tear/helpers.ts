import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let stubBinDir: string | null = null;

/**
 * Installs a process-wide stub `tmux` binary on PATH so `tmux.ts`'s cached `tmuxBin()` stays valid
 * across every Tear trial without ever spawning or touching a real tmux server.
 */
export function ensureStubTmux(): void {
	if (stubBinDir) return;
	const root = mkdtempSync(join(tmpdir(), "swb-tear-tmux-"));
	stubBinDir = root;
	const tmuxPath = join(root, "tmux");
	writeFileSync(
		tmuxPath,
		`#!/bin/sh
case "$*" in
  *"-V"*) echo "tmux 3.9" ;;
  *"@swb_version"*) echo "99.99.99" ;;
  *"list-panes"*) echo "0 %0" ;;
  *"display-message"*) echo "0" ;;
esac
exit 0
`,
	);
	chmodSync(tmuxPath, 0o755);
	process.env.PATH = `${root}:${process.env.PATH ?? ""}`;
	process.on("exit", () => {
		rmSync(root, { recursive: true, force: true });
	});
}
