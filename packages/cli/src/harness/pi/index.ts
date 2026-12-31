import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "@swb/shared";
import { ring } from "@swb/shared/mailbox";
import { recordTx } from "@swb/shared/record";
import { SwbError } from "../../errors.ts";
import { write } from "../../lines.ts";
import { rename } from "../../store.ts";
import type { HarnessModule } from "../index.ts";
import { adoptPi, piTranscripts } from "./adopt.ts";
import { piListed, piModels } from "./models.ts";
import { piOperator } from "./operator.ts";
import { piSettings } from "./settings.ts";
import { movePiTranscript, piInUse, readPi, relocatePi } from "./transcript.ts";

// Precomputed in scripts/compile.ts via `define` until Bun AOT supports `with { type: "macro" }` (TS100053).
declare const SWB_PI_LINE_JS: string;

function writePiLine(): string {
	const { packages } = piSettings();
	if (Array.isArray(packages)) {
		for (const pkg of packages) {
			const source = typeof pkg === "string" ? pkg : pkg?.source;
			if (typeof source !== "string") continue;
			if (/^npm:@thurstonsand\/pi-agent-switchboard(?:@|$)/.test(source) || source === "git:github.com/thurstonsand/agent-switchboard@pi") {
				throw new SwbError(`pi extension now bundled. Remove the old copy: pi remove ${source}`);
			}
		}
	}
	const source = SWB_PI_LINE_JS;
	const dir = join(stateDir(), "lines", "pi");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	// A live pi reopens this path on /reload, even after swb upgrades.
	const path = join(dir, `${Bun.hash(source)}.js`);
	write(path, source);
	return path;
}

export function pi(): HarnessModule {
	return {
		binary: "pi",
		minVersion: "1.5.0",
		efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
		effortFlag: "--thinking",
		provider: true,
		startsUnlisted: false,
		shortlist: 2,
		models: piModels,
		curated: piListed,
		command(spec, { model, effort, prompt }) {
			// --session-id only searches the starting directory's sessions, and a moved-away one would mint a fresh
			// session under this id. Always resume the recorded transcript.
			const id = spec.resume ? ["--session", spec.resume.transcript] : spec.sessionId ? ["--session-id", spec.sessionId] : [];
			const approve = spec.trust ? ["--approve"] : [];
			const provider = spec.provider ? ["--provider", spec.provider] : [];
			return ["pi", "--extension", writePiLine(), ...id, ...approve, ...provider, ...model, ...effort, ...prompt];
		},
		env: [
			"PI_IMAGE_PROTOCOL=none",
			// pi asks tmux whether its client forwards hyperlinks, but it starts with no client; the server always forwards them.
			"PI_HYPERLINKS=1",
			// The terminal attached to the Deck may be on another machine, which pi can't see through tmux; OSC 52 reaches it.
			"PI_CLIPBOARD_OSC52=1",
		],
		read: (path) => readPi(path),
		locate: (path) => path,
		inUse: ({ transcript }) => piInUse(transcript),
		move: movePiTranscript,
		// Not only when swb moves it: a session continued from pi's own prompt in another directory keeps its gone one.
		beforeResume: relocatePi,
		// Its first agent-to-agent turn uses the same durable delivery and renderer as every later Message.
		briefedByMessage: true,
		// Once the first turn has made the session's row, and only while pi hasn't named it.
		async title(db, _host, id, title) {
			const deadline = Date.now() + 15_000;
			while (Date.now() < deadline) {
				const row = db.get("SELECT title FROM sessions WHERE session_id = ?", id);
				if (row) {
					if (row.title === null) {
						recordTx(db, () => rename(db, id, title));
						ring(db, id);
					}
					return;
				}
				await Bun.sleep(100);
			}
			throw new SwbError(`launched ${id}, but its first turn didn't start within 15 s, so it isn't titled "${title}"`);
		},
		operator: piOperator,
		adopt: { transcripts: piTranscripts, header: "session", reader: () => adoptPi },
	};
}
