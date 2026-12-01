import { operatorDir } from "@swb/shared";
import { CodexClient } from "../codex/client.ts";
import { codexSocket } from "../codex/host.ts";
import { codexReader, codexTranscripts } from "../commands/adopt.ts";
import { codexModels, curated, retried } from "../harnesses.ts";
import { SWB } from "../tmux.ts";
import { codexInUse, locateRollout, readCodex } from "../transcripts/codex.ts";
import type { HarnessModule } from "./index.ts";

export function codex(): HarnessModule {
	return {
		binary: "codex",
		minVersion: "0.149.0",
		efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
		effortFlag: "--effort",
		provider: false,
		// A managed Codex catalog can lag the models its provider serves.
		startsUnlisted: true,
		shortlist: 4,
		models: () => retried(codexModels),
		curated,
		command: (spec, { host, model, effort }) => [
			SWB,
			"__codex",
			"--host",
			host,
			...(spec.resume ? ["--resume", spec.resume.id] : []),
			...(spec.resume?.notice ? ["--recovery-notice", spec.resume.notice] : []),
			...(spec.resume?.moved ? ["--moved"] : []),
			// Codex picks a cut-off turn back up from its own history, with no prompt from swb.
			...(spec.resume?.continueTurn ? ["--continue"] : []),
			...(spec.trust ? ["--trust"] : []),
			...(spec.cwd === operatorDir() ? ["--operator"] : []),
			...model,
			...effort,
			...(spec.prompt ? ["--prompt", spec.prompt] : []),
		],
		env: [],
		read: (path, subagent) => readCodex(path, subagent),
		locate: locateRollout,
		inUse: ({ transcript }) => codexInUse(transcript),
		move: (transcript) => transcript,
		beforeResume: () => {},
		briefedByMessage: false,
		// Codex keeps the name itself, where its resume picker shows it too; the session's host records it from there.
		async title(_db, host, id, title) {
			const client = await CodexClient.connect(codexSocket(host), "swb");
			try {
				await client.request("thread/name/set", { threadId: id, name: title });
			} finally {
				client.close();
			}
		},
		// Its Operator's settings are flags at launch.
		operator: () => {},
		adopt: { transcripts: codexTranscripts, header: "session_meta", reader: codexReader },
	};
}
