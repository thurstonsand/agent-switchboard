import { parseArgs } from "node:util";
import { UsageError } from "../errors.ts";
import { snooze as snoozeSession, snoozeValue } from "../schedules.ts";
import { openStore } from "../store.ts";

/** What it did; --from names the session asking, which it calls this session. */
export function snooze(args: string[]): void {
	const { values, positionals } = parseArgs({ args, options: { from: { type: "string" } }, allowPositionals: true });
	const [id, value] = positionals;
	if (!id || !value) throw new UsageError("snooze: a session id and one_hour, one_day, monday, next_message, off, or a time");
	console.log(snoozeSession(openStore(), values.from ?? null, id, snoozeValue(value)));
}
