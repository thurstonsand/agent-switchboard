import { join } from "node:path";
import { operatorDir } from "@swb/shared";
import { adoptClaude, claudeTranscripts } from "../commands/adopt.ts";
import { claudeModels, curated } from "../harnesses.ts";
import { writeClaudeLine } from "../lines.ts";
import { claudeOperatorSettings, keep } from "../operator.ts";
import { quote, SWB } from "../tmux.ts";
import { readClaude } from "../transcripts/claude.ts";
import type { HarnessModule } from "./index.ts";

export function claude(): HarnessModule {
	return {
		binary: "claude",
		minVersion: "2.1.333",
		efforts: ["low", "medium", "high", "xhigh", "max"],
		effortFlag: "--effort",
		provider: false,
		startsUnlisted: true,
		shortlist: 4,
		models: claudeModels,
		curated,
		command(spec, { model, effort, prompt }) {
			const id = spec.resume ? ["--resume", spec.resume.id] : spec.sessionId ? ["--session-id", spec.sessionId] : [];
			const operator = spec.cwd === operatorDir() ? ["--settings", claudeOperatorSettings()] : [];
			const name = spec.title ? ["--name", spec.title] : [];
			// /loop's self-pacing wakeup outlives CLAUDE_CODE_DISABLE_CRON. Its flag takes a list, so another option follows.
			const scheduler = ["--disallowed-tools", "ScheduleWakeup"];
			// swb's tools run without asking, as in every harness. This flag takes a list too.
			const swbTools = ["--allowed-tools", "mcp__plugin_swb_swb"];
			const agent = spec.agent ? ["--agent", spec.agent] : [];
			return [
				// The clock's address and token, once it answers, from a pane's process rather than a command line.
				"/bin/sh",
				"-c",
				`eval "$(${quote(SWB)} __mcp_env)" && exec "$@"`,
				"sh",
				"claude",
				...id,
				...scheduler,
				...swbTools,
				"--plugin-dir",
				writeClaudeLine(SWB),
				...operator,
				...name,
				...agent,
				...model,
				...effort,
				...prompt,
			];
		},
		// Claude Code's own scheduler dies with its process; swb's schedules are the ones that last.
		env: ["CLAUDE_CODE_DISABLE_CRON=1"],
		read: (path, subagent) => readClaude(path, subagent),
		locate: (path) => path,
		// Its transcript has no effort, so its line records both from its last request.
		inUse: ({ model, effort }) => ({ model, effort }),
		move: (transcript) => transcript,
		beforeResume: () => {},
		briefedByMessage: false,
		// Its launch names it.
		title: async () => {},
		// Claude Code reads a CLAUDE.md here or above in place of AGENTS.md; this one makes sure it's the Operator's.
		operator: (dir) => keep(join(dir, "CLAUDE.md"), "@AGENTS.md\n"),
		adopt: { transcripts: claudeTranscripts, header: null, reader: () => adoptClaude },
	};
}
