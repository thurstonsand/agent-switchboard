import type { Harness } from "@swb/shared";
import { HARNESS } from "../harness/index.ts";
import type { Conversation } from "./conversation.ts";

/** Where a session's transcript is now. */
export function locateTranscript(path: string, harness: Harness): string {
	return HARNESS[harness].locate(path);
}

/** A session's conversation, or one of its subagents', read from its harness's own transcript. */
export function readConversation(path: string, harness: Harness, subagent = false): Conversation {
	return HARNESS[harness].read(path, subagent);
}
