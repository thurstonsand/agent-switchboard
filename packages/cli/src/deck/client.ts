import { join } from "node:path";
import { stateDir } from "@swb/shared";
import { SwbError } from "../errors.ts";
import type { DeckState } from "./protocol.ts";

// What a command needs to talk to a running Deck, and nothing else: `swb __deck` runs on every tmux hook it binds.

/** The Deck's socket, the one file it keeps: everything else it shares lives in its processes and in tmux. */
export function deckSocket(): string {
	return join(stateDir(), "deck.sock");
}

/**
 * The Deck as a driver sees it. `settled` waits for it to catch up with the db and tmux as they are now, and come to
 * rest, so the state holds everything that happened before asking.
 */
export async function fetchState(settled: boolean): Promise<DeckState> {
	const response = await fetch(`http://deck/state${settled ? "?settled" : ""}`, { unix: deckSocket() });
	if (!response.ok) throw new SwbError(`deck: GET /state: ${response.status} ${await response.text()}`);
	return (await response.json()) as DeckState;
}

export async function postCommand(cmd: string, args: string[]): Promise<void> {
	const response = await fetch("http://deck/cmd", { unix: deckSocket(), method: "POST", body: JSON.stringify({ cmd, args }) });
	if (!response.ok) throw new SwbError(`deck: ${cmd}: ${await response.text()}`);
}
