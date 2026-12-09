import { BUSY_EXIT, HARNESSES, isBusy, projectRoot, wordList } from "@swb/shared";
import { harnessName } from "@swb/shared/mailbox";
import { booted, span } from "@swb/shared/trace";
import { SwbError, UsageError } from "./errors.ts";
import { VERSION } from "./version.ts";

const NAMES = HARNESSES.map(harnessName);

const USAGE = `swb: Agent Switchboard

  swb                          open the Deck as it was left
  swb -c, --continue           move the Deck to this Project's most recent session, or a new one
  swb new [--cwd DIR] [--harness H]  move the Deck to a new session
  swb open ID                  move the Deck to a session
  swb adopt ID|TRANSCRIPT      track a ${wordList(NAMES, "or")} session run outside swb, then open it; quit it first
  swb adopt --all              track every session ${wordList(NAMES, "and")} ran outside swb, archived, and index them
  swb ls [--json]              list sessions with derived state
  swb dirs [--json]            list the directories the Deck's picker offers
  swb models [--harness H] [--json] [QUERY]
                               list every model the harnesses offer, with its default effort and note
  swb archive ID [--yes]       archive a session; one with schedules, which archiving cancels, asks first, or needs --yes
                               without a terminal
  swb unarchive ID             reopen an archived session
  swb snooze ID one_hour|one_day|monday|next_message|off|TIME
                               hide a session in Snoozed until then, or its next message; TIME is ISO 8601, local unless it has an offset
  swb quit [--force]           stop every session, the Deck, and the clock; sessions stay open, dormant
  swb wake ID                  start a dormant session in the background
  swb move ID DIR              move a session to another directory
  swb reload ID [--idle]       restart a session's agent on fresh config and have it carry on; --idle waits for its turn to end
                               and leaves it waiting for a prompt
  swb launch [--harness H] [--model M] [--effort E] [--agent A] [--cwd DIR] [--from ID] [--title T]
             [--group NAME | --no-group] [--report-back] [(--at WHEN | --cron EXPR) --schedule-label TEXT [--request-id KEY]]
                               start a new session in the background on the shortlist's preset matching those; naming none, the
                               preset nearest what --from runs now, else the default; its briefing on stdin. It starts in --from's
                               Group when both are in one Project, unless --group or --no-group says otherwise. With --at or
                               --cron, as swb schedule takes them, it launches then instead, or anew each time the cron fires
  swb send --from ID --to ID [--report-back] [--request-id KEY] [--cancel]
                               message a session; the body on stdin
  swb recall begin|map|search|read ID
                               session_recall's reader, bound to a session: its first message from {"question"}, then its tools,
                               each taking its arguments as JSON on stdin
  swb recall sync              bring the search index up to date with every session's transcripts
  swb schedule --from ID [--to ID] (--at WHEN | --cron EXPR) --schedule-label TEXT [--report-back] [--snooze] [--request-id KEY]
                               message a session later; the body on stdin. WHEN is ISO 8601: a time, local unless it has an
                               offset, or a duration (PT2H); EXPR is 5-field cron in local time
  swb wt --from ID             /wt slash command; raw arguments on stdin
  swb drive start [--size COLSxROWS] [--theme THEME] [-- swb-args]
  swb drive keys [--delay MS] [-l TEXT]… [KEY…] | capture [--ansi] | theme THEME | focus in|out
            | click X Y | click --on TEXT | wheel up|down X Y | move X Y | drag X1 Y1 X2 Y2 [--hold] | release X Y (0-based cells) | resize COLSxROWS | clipboard | stop
  swb drive state | wait PATH=VALUE [--timeout MS]   (these, capture, keys, click, and wheel wait for the Deck to catch up and come to rest; SWB_DRIVE_NOW=1 skips that)
  swb deck state [--json]
  swb migrate                  create or upgrade the db
  swb --version`;

const CHECKS_CONFIG = new Set([
	undefined,
	"-c",
	"--continue",
	"new",
	"open",
	"adopt",
	"ls",
	"dirs",
	"models",
	"archive",
	"unarchive",
	"launch",
	"send",
	"list",
	"wake",
	"reload",
	"show-file",
]);

// Each command imports only what it runs: swb starts for every hook, key, and tool call, and the rest would cost each start
// milliseconds.
async function main(args: string[]): Promise<void> {
	const [command, ...rest] = args;
	if (rest.includes("--help")) {
		console.log(command === "ls" ? (await import("./commands/ls.ts")).LS_HELP : USAGE);
		return;
	}
	// A config.toml swb can't read stops every command a person or agent runs, before it does anything.
	if (CHECKS_CONFIG.has(command)) (await import("./config.ts")).readConfig();
	switch (command) {
		case undefined:
			return (await import("./deck/deck.ts")).openDeck(null);
		case "-c":
		case "--continue":
			return (await import("./deck/deck.ts")).openDeck({ kind: "continue", root: projectRoot(process.cwd()), cwd: process.cwd() });
		case "--version":
			console.log(VERSION);
			return;
		case "--help":
		case "help":
			console.log(USAGE);
			return;
		case "new":
			return (await import("./commands/new.ts")).newSession(rest);
		case "open":
			return (await import("./commands/open.ts")).open(rest);
		case "adopt":
			return (await import("./commands/adopt.ts")).adopt(rest);
		case "ls":
			return (await import("./commands/ls.ts")).ls(rest);
		case "dirs":
			return (await import("./commands/dirs.ts")).dirs(rest);
		case "models":
			return (await import("./commands/models.ts")).models(rest);
		case "archive":
			return (await import("./commands/archive.ts")).archive(rest);
		case "unarchive":
			return (await import("./commands/unarchive.ts")).unarchive(rest);
		case "snooze":
			return (await import("./commands/snooze.ts")).snooze(rest);
		case "quit":
			return (await import("./commands/quit.ts")).quit(rest);
		case "schedule":
			return (await import("./commands/coordinate.ts")).schedule(rest);
		case "move":
			return (await import("./commands/coordinate.ts")).move(rest);
		case "wt":
			return (await import("./commands/coordinate.ts")).wtSlash(rest);
		case "launch":
			return (await import("./commands/coordinate.ts")).launch(rest);
		case "send":
			return (await import("./commands/coordinate.ts")).send(rest);
		case "recall":
			return (await import("./commands/coordinate.ts")).recall(rest);
		case "wake":
			return (await import("./commands/wake.ts")).wake(rest);
		case "reload":
			return (await import("./commands/reload.ts")).reload(rest);
		case "deck":
			return (await import("./commands/deck.ts")).deckCommand(rest);
		case "migrate":
			return (await import("./commands/migrate.ts")).migrate();
		case "drive":
			return (await import("./commands/drive.ts")).drive(rest);
		case "gc":
			return (await import("./commands/gc.ts")).gc();
		case "__deck":
			return (await import("./commands/deck.ts")).deckNotify(rest);
		case "__roster":
			await import("./deck/roster.ts");
			return;
		case "__placeholder":
			await import("./deck/placeholder.ts");
			return;
		case "__clock":
			return (await import("./commands/clock.ts")).clock();
		case "__codex":
			return (await import("./codex/host.ts")).codexHost(rest);
		case "__mcp_env":
			return (await import("./endpoint.ts")).mcpEnv();
		case "__call":
			return (await import("./call.ts")).callCommand(rest);
		case "__record": {
			const { record } = await import("./commands/line.ts");
			return span(`record.${rest[0]}`, () => record(rest));
		}
		case "__inbox":
			return (await import("./commands/line.ts")).inbox(rest);
		case "__ack":
			return (await import("./commands/line.ts")).ack(rest);
		case "__unack":
			return (await import("./commands/line.ts")).unack(rest);
		case "__claude_hook":
			return (await import("./commands/line.ts")).claudeHook(rest);
		case "__help":
			return (await import("./deck/help.ts")).help();
		case "__nav":
			return (await import("./deck/deck.ts")).editorNav(rest[0] ?? "", process.env.SWB_EDITOR ?? "");
		default:
			throw new UsageError(`unknown command ${command}\n\n${USAGE}`);
	}
}

booted(`boot ${process.argv[2] ?? "deck"}`);
try {
	await main(process.argv.slice(2));
} catch (error) {
	if (error instanceof UsageError) {
		console.error(`swb: ${error.message}`);
		process.exit(2);
	}
	if (error instanceof SwbError) {
		console.error(`swb: ${error.message}`);
		process.exit(1);
	}
	if (isBusy(error)) {
		console.error(`swb: ${(error as Error).message}`);
		process.exit(BUSY_EXIT);
	}
	throw error;
}
