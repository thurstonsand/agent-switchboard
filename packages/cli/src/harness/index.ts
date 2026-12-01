import { type Db, HARNESSES, type Harness } from "@swb/shared";
import type { Adoptable, AdoptEntry, Skip } from "../commands/adopt.ts";
import type { Effort } from "../config.ts";
import type { Model } from "../harnesses.ts";
import type { LaunchSpec } from "../sessions.ts";
import type { Conversation } from "../transcripts/conversation.ts";
import { claude } from "./claude.ts";
import { codex } from "./codex.ts";
import { pi } from "./pi/index.ts"; // swb:pi

/** The model and effort a session runs on now; null where nothing records one. */
export type InUse = { model: string | null; effort: string | null };

/** What every launch computes the same way, in the flags its harness takes. */
export type CommandParts = { host: string; model: string[]; effort: string[]; prompt: string[] };

/** Reads the transcripts of one adoption run, loading anything they share once. */
export type AdoptReader = (transcript: string, entries: AdoptEntry[]) => Adoptable | Skip;

/** Everything swb does differently for one harness. */
export type HarnessModule = {
	/** What the login shell runs to start it. */
	binary: string;
	/** The oldest release whose line swb carries. */
	minVersion: string;
	/** The levels it takes at launch; a model may support fewer. */
	efforts: Effort[];
	/** The flag that sets a launch's effort. */
	effortFlag: string;
	/** Whether its presets name the provider serving their model, written provider/model. */
	provider: boolean;
	/** Whether it starts on a model it doesn't list; a preset of one it doesn't is missing otherwise. */
	startsUnlisted: boolean;
	/** How many of its own short list the automatic shortlist takes. */
	shortlist: number;
	/** Every model and agent it offers, asked of the harness itself. */
	models(): Promise<Model[]>;
	/** Its own short list, in its order, as its catalog of models describes each. */
	curated(models: Model[]): Model[];
	/** Its command line for a launch, run by the user's login shell. */
	command(spec: LaunchSpec, parts: CommandParts): string[];
	/** NAME=value pairs its pane starts with. */
	env: string[];
	/** A session's conversation, or one of its subagents', from its own transcript; failing loudly on a format it doesn't know. */
	read(path: string, subagent: boolean): Conversation;
	/** Where a session's transcript is now, for a harness that moves it. */
	locate(path: string): string;
	/** What a session runs on now, from its row and transcript. */
	inUse(row: { transcript: string; model: string | null; effort: string | null }): InUse;
	/** Where a dormant session's transcript is once it moves to cwd. */
	move(transcript: string, cwd: string): string;
	/** Readies a dormant session's transcript to resume in cwd. */
	beforeResume(transcript: string, cwd: string): void;
	/** Whether a session another starts takes its briefing as a Message rather than as its first prompt. */
	briefedByMessage: boolean;
	/** Names a session once it registers, for a harness its launch can't name. */
	title(db: Db, host: string, id: string, title: string): Promise<void>;
	/** Writes what it needs into the Operator folder. */
	operator(dir: string): void;
	adopt: {
		/** Its transcripts on disk, by the session id each is named for. */
		transcripts(): { id: string; path: string }[];
		/** The type of its transcripts' first line; null for the harness that takes every transcript no other claims. */
		header: string | null;
		reader(): AdoptReader;
	};
};

/**
 * Every harness's module, in the order the automatic shortlist takes turns and Settings lists them. Each is made by a
 * function, hoisted, so the registry builds whichever module an import cycle through it enters first.
 */
export const HARNESS: Record<Harness, HarnessModule> = {
	claude: claude(),
	codex: codex(),
	pi: pi(), // swb:pi
};

export const TURNS = Object.keys(HARNESS) as Harness[];

/** A value for each harness. */
export function perHarness<T>(value: (harness: Harness) => T): Record<Harness, T> {
	return Object.fromEntries(HARNESSES.map((h) => [h, value(h)])) as Record<Harness, T>;
}
