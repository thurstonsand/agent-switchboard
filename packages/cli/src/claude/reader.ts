import { mkdirSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { type Db, stateDir } from "@swb/shared";
import { reply, type ToolResult } from "@swb/shared/tools";
import { SwbError, UsageError } from "../errors.ts";
import { recallBegin } from "../recall/read.ts";

// session_recall from a Claude Code session: a reader that is a Claude subagent in the caller's own Claude Code, which
// only swb's line there can start. The call waits on it as Codex's waits on a thread of the caller's app-server. The
// session's `swb __inbox`, which the line already reads, listens on a socket: a call asks there and holds its
// connection until the answer, the inbox hands the line the ask, the line answers with `swb __reader_answer`, and a
// connection that closes first cancels the reader.

type Ask = { session: string; question: string; text: string };
type Answer = { answer: string } | { error: string };
type Request = { ask: Ask } | { answered: { id: string } & Answer };

// Hashed, as an Editor's is: a tmux session's name can outrun a unix socket's path.
const readerSocket = (host: string) => join(stateDir(), "claude", `${Bun.hash(host).toString(36)}.sock`);

/** Calls `each` with every newline-ended line `socket` reads, decoded whole. */
function lines(socket: Socket, each: (line: string) => void): void {
	let buffer = "";
	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		buffer += chunk;
		for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
			const line = buffer.slice(0, nl);
			buffer = buffer.slice(nl + 1);
			each(line);
		}
	});
}

/** Sends one line to the inbox at `path` and resolves with its one-line reply; aborting `signal` hangs up. */
async function exchange(path: string, request: Request, signal?: AbortSignal): Promise<Answer | Record<string, never>> {
	signal?.throwIfAborted();
	const { promise, resolve, reject } = Promise.withResolvers<Answer | Record<string, never>>();
	const socket = connect(path);
	const hangUp = () => reject(new SwbError("cancelled"));
	signal?.addEventListener("abort", hangUp, { once: true });
	socket.on("error", (error) => reject(new SwbError(`Claude Code's swb line isn't answering at ${path}: ${error.message}`)));
	socket.on("close", () => reject(new SwbError("Claude Code's swb line went away")));
	lines(socket, (line) => resolve(JSON.parse(line)));
	socket.write(`${JSON.stringify(request)}\n`);
	try {
		return await promise;
	} finally {
		signal?.removeEventListener("abort", hangUp);
		socket.destroy();
	}
}

/** Asks the caller's Claude Code for a reader, and waits for its answer. */
export async function askClaude(
	db: Db,
	from: string,
	session: string,
	question: string,
	signal: AbortSignal,
): Promise<ToolResult<"session_recall">> {
	const host = db.get("SELECT tmux_session FROM runtimes WHERE session_id = ?", from)?.tmux_session as string | undefined;
	if (!host) throw new SwbError("session_recall: the caller has no running Claude Code");
	const { text } = recallBegin(db, session, question);
	const answer = await exchange(readerSocket(host), { ask: { session, question, text } }, signal);
	if ("error" in answer) throw new SwbError(`session_recall: ${answer.error}`);
	if (!("answer" in answer)) throw new SwbError("session_recall: the line answered nothing");
	return reply(answer.answer);
}

/**
 * The inbox's side: takes asks for `host`'s readers, hands each to the line through `emit` as a `recall`, and its
 * answer back to the call waiting on it; a call that hangs up first is a `recall_cancel`.
 */
export function serveReaders(host: string, emit: (line: object) => void): Server {
	const path = readerSocket(host);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	rmSync(path, { force: true });
	const waiting = new Map<string, Socket>();
	const server = createServer((socket) => {
		let asked: string | undefined;
		socket.on("error", () => socket.destroy());
		socket.on("close", () => {
			if (asked && waiting.delete(asked)) emit({ kind: "recall_cancel", id: asked });
		});
		lines(socket, (line) => {
			const request = JSON.parse(line) as Request;
			if ("ask" in request) {
				asked = crypto.randomUUID();
				waiting.set(asked, socket);
				emit({ kind: "recall", id: asked, ...request.ask });
				return;
			}
			const { id, ...answer } = request.answered;
			const caller = waiting.get(id);
			if (!caller) {
				socket.end(`${JSON.stringify({ error: `no call waits on reader ${id}` })}\n`);
				return;
			}
			waiting.delete(id);
			caller.end(`${JSON.stringify(answer)}\n`);
			socket.end("{}\n");
		});
	});
	server.listen(path);
	return server;
}

/** `swb __reader_answer --host NAME ID`, `{answer}` or `{error}` on stdin: the line's answer to a reader's ask. */
export async function readerAnswer(args: string[]): Promise<void> {
	const { values, positionals } = parseArgs({ args, options: { host: { type: "string" } }, allowPositionals: true });
	const [id] = positionals;
	if (!values.host || !id) throw new UsageError("__reader_answer: --host NAME and ID are required");
	const answer = JSON.parse(await Bun.stdin.text()) as Answer;
	const ack = await exchange(readerSocket(values.host), { answered: { id, ...answer } });
	if ("error" in ack) throw new SwbError(ack.error);
}
