import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, type Choice, choice, expect, host, test } from "@anomaly/tear/mbt";
import { CodexClient, type Notification } from "../../packages/cli/src/codex/client.ts";

// Model test driving real CodexClient + UnixWebSocket against a real local Unix socket server:
// fragmented UTF-8 WebSocket frames, interleaved pings inside fragments, 126/65536 length
// boundaries, out-of-order JSON-RPC responses, server requests, notifications, and abrupt disconnects.

type Act =
	| { op: "clientRequest"; method: string; replyMode: "ok" | "error" | "hold" }
	| { op: "replyHeld"; reverse: boolean }
	| { op: "serverNotify"; method: string; fragmented: boolean; interleavePing: boolean; large: boolean }
	| { op: "serverRequest"; method: string; handled: boolean }
	| { op: "serverDisconnect" };

interface HeldReq {
	id: number;
	method: string;
}

interface App {
	dir: string;
	sockPath: string;
	server: ReturnType<typeof Bun.listen>;
	serverSocket: Bun.Socket<unknown> | null;
	client: CodexClient;
	serverBuf: Buffer;
	notifications: string[];
	serverRequestsSeen: string[];
	serverRepliesReceived: number[];
	serverPongs: string[];
	held: HeldReq[];
	pendingPromises: { id: number; done: boolean; ok: boolean; error?: string }[];
	nextReqTag: number;
	closed: boolean;
	replyMode: "ok" | "error" | "hold";
}

interface Snap {
	notifications: string[];
	serverPongs: string[];
	serverRepliesCount: number;
	heldCount: number;
	pendingUnresolved: number;
	closed: boolean;
}

interface ModelState {
	expectedNotifications: string[];
	expectedPongs: string[];
	expectedServerReplies: number;
	disconnected: boolean;
}

function encodeServerFrame(fin: boolean, opcode: number, payload: Buffer): Buffer {
	const b0 = (fin ? 0x80 : 0) | (opcode & 0x0f);
	const len = payload.length;
	let head: Buffer;
	if (len < 126) head = Buffer.from([b0, len]);
	else if (len < 65536) head = Buffer.from([b0, 126, (len >> 8) & 0xff, len & 0xff]);
	else {
		head = Buffer.alloc(10);
		head[0] = b0;
		head[1] = 127;
		head.writeBigUInt64BE(BigInt(len), 2);
	}
	return Buffer.concat([head, payload]);
}

function sendJson(socket: Bun.Socket<unknown>, obj: unknown, opts?: { fragmented?: boolean; interleavePing?: boolean }): void {
	const raw = Buffer.from(JSON.stringify(obj), "utf8");
	if (!opts?.fragmented || raw.length < 6) {
		socket.write(encodeServerFrame(true, 0x1, raw));
		socket.flush();
		return;
	}
	const mid = Math.floor(raw.length / 2);
	const parts: Buffer[] = [encodeServerFrame(false, 0x1, raw.subarray(0, mid))];
	if (opts.interleavePing) parts.push(encodeServerFrame(true, 0x9, Buffer.from("mid-ping")));
	parts.push(encodeServerFrame(true, 0x0, raw.subarray(mid)));
	socket.write(Buffer.concat(parts));
	socket.flush();
}

function parseClientFrames(app: App, socket: Bun.Socket<unknown>): void {
	for (;;) {
		const b = app.serverBuf;
		if (b.length < 2) return;
		const opcode = (b[0] as number) & 0x0f;
		const masked = ((b[1] as number) & 0x80) !== 0;
		let len = (b[1] as number) & 0x7f;
		let off = 2;
		if (len === 126) {
			if (b.length < 4) return;
			len = b.readUInt16BE(2);
			off = 4;
		} else if (len === 127) {
			if (b.length < 10) return;
			len = Number(b.readBigUInt64BE(2));
			off = 10;
		}
		const maskLen = masked ? 4 : 0;
		if (b.length < off + maskLen + len) return;
		const payload = Buffer.alloc(len);
		if (masked) {
			const mask = b.subarray(off, off + 4);
			for (let i = 0; i < len; i++) payload[i] = (b[off + 4 + i] as number) ^ (mask[i % 4] as number);
		} else {
			b.subarray(off, off + len).copy(payload);
		}
		app.serverBuf = b.subarray(off + maskLen + len);
		if (opcode === 0xa) {
			app.serverPongs.push(payload.toString("utf8"));
			continue;
		}
		if (opcode !== 0x1) continue;
		const msg = JSON.parse(payload.toString("utf8")) as { id?: number; method?: string; result?: unknown };
		if (msg.method === "initialize" && msg.id !== undefined) {
			sendJson(socket, { jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/0.175.0 (linux)" } });
		} else if (msg.method && msg.id !== undefined) {
			if (app.replyMode === "hold") {
				app.held.push({ id: msg.id, method: msg.method });
			} else if (app.replyMode === "error") {
				sendJson(socket, { jsonrpc: "2.0", id: msg.id, error: { message: `err-${msg.method}` } });
			} else {
				sendJson(socket, { jsonrpc: "2.0", id: msg.id, result: { echo: msg.method } });
			}
		} else if (msg.id !== undefined && msg.result !== undefined) {
			app.serverRepliesReceived.push(msg.id);
		}
	}
}

async function waitUntil(pred: () => boolean, timeoutMs = 500): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!pred()) {
		if (Date.now() > deadline) return;
		await Bun.sleep(1);
	}
}

const codexHost = host<App, Act, Record<string, unknown>, Snap>({
	open: async () => {
		const dir = mkdtempSync(join(tmpdir(), "swb-tear-codex-"));
		const sockPath = join(dir, "codex.sock");
		const app: App = {
			dir,
			sockPath,
			server: null as unknown as ReturnType<typeof Bun.listen>,
			serverSocket: null,
			client: null as unknown as CodexClient,
			serverBuf: Buffer.alloc(0),
			notifications: [],
			serverRequestsSeen: [],
			serverRepliesReceived: [],
			serverPongs: [],
			held: [],
			pendingPromises: [],
			nextReqTag: 0,
			closed: false,
			replyMode: "ok",
		};
		let upgraded = false;
		app.server = Bun.listen({
			unix: sockPath,
			socket: {
				open(socket) {
					app.serverSocket = socket;
				},
				data(socket, chunk) {
					app.serverBuf = Buffer.concat([app.serverBuf, chunk]);
					if (!upgraded) {
						const end = app.serverBuf.indexOf("\r\n\r\n");
						if (end < 0) return;
						app.serverBuf = app.serverBuf.subarray(end + 4);
						upgraded = true;
						socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
					}
					parseClientFrames(app, socket);
				},
				close() {},
				error() {},
			},
		});
		app.client = await CodexClient.connect(sockPath, "swb-tear");
		app.client.onNotification((n: Notification) => app.notifications.push(n.method));
		app.client.onRequest((req: Notification) => {
			app.serverRequestsSeen.push(req.method);
			return req.params.handled ? { ok: true } : undefined;
		});
		app.client.onClose(() => {
			app.closed = true;
		});
		return app;
	},
	close: (app) => {
		try {
			app.client.close();
		} catch {}
		try {
			app.server.stop(true);
		} catch {}
		rmSync(app.dir, { recursive: true, force: true });
	},
	act: async (app, a) => {
		if (app.closed || !app.serverSocket) return { ok: false };
		switch (a.op) {
			case "clientRequest": {
				app.replyMode = a.replyMode;
				const rec: App["pendingPromises"][number] = { id: ++app.nextReqTag, done: false, ok: false };
				app.pendingPromises.push(rec);
				const prevHeld = app.held.length;
				const p = app.client.request<{ echo: string }>(a.method, { n: rec.id }).then(
					() => {
						rec.done = true;
						rec.ok = true;
					},
					(err: Error) => {
						rec.done = true;
						rec.ok = false;
						rec.error = err.message;
					},
				);
				if (a.replyMode !== "hold") await p;
				else await waitUntil(() => app.held.length > prevHeld);
				return { ok: true, done: rec.done, succeeded: rec.ok };
			}
			case "replyHeld": {
				const list = a.reverse ? [...app.held].reverse() : [...app.held];
				app.held = [];
				for (const h of list) {
					sendJson(app.serverSocket, { jsonrpc: "2.0", id: h.id, result: { echo: h.method } });
				}
				await waitUntil(() => app.pendingPromises.every((p) => p.done));
				return { ok: true, replied: list.length };
			}
			case "serverNotify": {
				const wantNotifs = app.notifications.length + 1;
				const wantPongs = app.serverPongs.length + (a.fragmented && a.interleavePing ? 1 : 0);
				const pad = a.large ? "🚀".repeat(20_000) : "héllo";
				sendJson(
					app.serverSocket,
					{ jsonrpc: "2.0", method: a.method, params: { text: pad } },
					{ fragmented: a.fragmented, interleavePing: a.interleavePing },
				);
				await waitUntil(() => app.notifications.length >= wantNotifs && app.serverPongs.length >= wantPongs);
				return { ok: true };
			}
			case "serverRequest": {
				const wantSeen = app.serverRequestsSeen.length + 1;
				const wantReplies = app.serverRepliesReceived.length + (a.handled ? 1 : 0);
				sendJson(app.serverSocket, { jsonrpc: "2.0", id: 900 + ++app.nextReqTag, method: a.method, params: { handled: a.handled } });
				await waitUntil(() => app.serverRequestsSeen.length >= wantSeen && app.serverRepliesReceived.length >= wantReplies);
				return { ok: true };
			}
			case "serverDisconnect": {
				app.serverSocket.end();
				await waitUntil(() => app.closed && app.pendingPromises.every((p) => p.done));
				return { ok: true };
			}
		}
	},
	observe: (app): Snap => ({
		notifications: [...app.notifications],
		serverPongs: [...app.serverPongs],
		serverRepliesCount: app.serverRepliesReceived.length,
		heldCount: app.held.length,
		pendingUnresolved: app.pendingPromises.filter((p) => !p.done).length,
		closed: app.closed,
	}),
});

export default test<Act, ModelState, { cx: typeof codexHost }>({
	id: "swb-codex-protocol",
	maxSteps: 12,
	hosts: { cx: codexHost },
	state: () => ({ expectedNotifications: [], expectedPongs: [], expectedServerReplies: 0, disconnected: false }),
	choices(w): Choice<Act>[] {
		const snap = w.snapshots.cx;
		if (w.state.disconnected || snap.closed) return [];
		const out: Choice<Act>[] = [
			choice({ op: "clientRequest", method: "turn/start", replyMode: "ok" }, 3),
			choice({ op: "clientRequest", method: "turn/start", replyMode: "error" }, 2),
			choice({ op: "clientRequest", method: "thread/list", replyMode: "hold" }, 3),
			choice({ op: "serverNotify", method: "thread/status/changed", fragmented: false, interleavePing: false, large: false }, 2),
			choice({ op: "serverNotify", method: "thread/name/updated", fragmented: true, interleavePing: true, large: false }, 3),
			choice({ op: "serverNotify", method: "thread/large", fragmented: true, interleavePing: false, large: true }, 2),
			choice({ op: "serverRequest", method: "approval/ask", handled: true }, 2),
			choice({ op: "serverRequest", method: "approval/ask", handled: false }, 2),
			choice({ op: "serverDisconnect" }, 1),
		];
		if (snap.heldCount > 0) {
			out.push(choice({ op: "replyHeld", reverse: true }, 3));
			out.push(choice({ op: "replyHeld", reverse: false }, 2));
		}
		return out;
	},
	act(w, a) {
		if (a.op === "serverNotify") {
			w.state.expectedNotifications.push(a.method);
			if (a.fragmented && a.interleavePing) w.state.expectedPongs.push("mid-ping");
		} else if (a.op === "serverRequest" && a.handled) {
			w.state.expectedServerReplies += 1;
		} else if (a.op === "serverDisconnect") {
			w.state.disconnected = true;
		}
		w.hosts.cx.send(a);
	},
	check(w) {
		const snap = w.snapshots.cx;
		expect(snap.notifications, "notifications-exact").toEqual([...w.state.expectedNotifications]);
		expect(snap.serverPongs, "interleaved-pongs-exact").toEqual([...w.state.expectedPongs]);
		expect(snap.serverRepliesCount, "server-request-replies-exact").toEqual(w.state.expectedServerReplies);
		if (snap.closed) {
			assert(snap.pendingUnresolved === 0, "disconnect-rejects-all-pending", `${snap.pendingUnresolved} requests hung after disconnect`);
		}
	},
});
