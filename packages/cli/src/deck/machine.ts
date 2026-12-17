import { mkdirSync, statSync, watch } from "node:fs";
import { join } from "node:path";
import {
	decodePrintableKey,
	Input,
	isKeyRelease,
	matchesKey,
	type RgbColor,
	stripTerminalSequences,
	type TerminalColors,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { configDir, type Harness, operatorDir, type SnoozePreset, sessionId, type View } from "@swb/shared";
import { harnessName } from "@swb/shared/mailbox";
import { mark, span } from "@swb/shared/trace";
import { ConfigError, configPath, type Loaded, readConfig } from "../config.ts";
import { type CutOff, displayName, filterText, openDescendants, projectName } from "../derive.ts";
import { completions, expandHome, type TargetTree, targetName } from "../dirs.ts";
import { SwbError } from "../errors.ts";
import { unnameable } from "../groups.ts";
import { type Choice, defaultLaunch, forDestination, fromDefault, type LaunchTarget, presetLabels, shortlist } from "../harnesses.ts";
import { ensureOperatorDir } from "../operator.ts";
import { loginShell } from "../sessions.ts";
import type { DeckLayout, Lens } from "../store.ts";
import { quote, SESSIONS, tmuxAsync } from "../tmux.ts";
import { type PresetsShape, writeConfig } from "../write-config.ts";
import type { CheckoutBranch, WorktreeContext } from "../wt.ts";
import { ARRIVAL_HOLD_MS, DECK, PLACEHOLDER } from "./conf.ts";
import { Control } from "./control.ts";
import { agentCols, type DeckIntent, HELP_POPUP, rosterCols, SPLIT_FROM } from "./deck.ts";
import { rosterPane, stagePane, stageShows, startIntent } from "./env.ts";
import { helpSize } from "./help.ts";
import {
	type Binding,
	bindingFor,
	type Choosing,
	type ClickTarget,
	type Command,
	type Drag,
	type Drop,
	type EditorAsk,
	type Frame,
	type Frozen,
	type HeaderRow,
	LAUNCH_COLS,
	type Launch,
	type LensMode,
	type Mode,
	type Model,
	type MoveMode,
	type NameMode,
	type Nest,
	PEEK_MIN_COLS,
	type PeekSpot,
	type PendingPeek,
	type PickRow,
	type Row,
	type RowAct,
	type SectionKey,
	type SessionRow,
	type SnoozeMode,
	type Toast,
} from "./model.ts";
import type {
	Card,
	Entry,
	FromSearcher,
	FromWorker,
	PeekInfo,
	ShellAt,
	Snapshot,
	State,
	StatSummary,
	ToSearcher,
	ToWorker,
	Transcript,
} from "./protocol.ts";
import { SettingsPane } from "./settings.ts";
import { type Applied, StagePanes } from "./stage.ts";
import { attention, bold, cyan, dimColors, gray, green, hex, keyName, mix, red, sgrBg, shortPath } from "./style.ts";

const VISIT_MS = 1000;

const HIGHLIGHT_MS = 500;
const DECK_OPTIONS = `=${DECK}:`;
const UNHOLD = ["set", "-u", "-t", DECK_OPTIONS, "@swb_arrival_held", ";", "set", "-u", "-t", DECK_OPTIONS, "@swb_arrival_touched"];

const TOAST_MS = 3500;

const LAYOUT_SETTLE_MS = 500;

// biome-ignore lint/plugin: before the roster's first frame, when nothing waits on its keys yet.
const firstLoaded = readConfig();

const m: Model = {
	loaded: firstLoaded,
	config: firstLoaded.config,
	configError: null,
	catalog: null,
	snapshot: null,
	entries: new Map<string, Entry>(),
	launches: [],
	focus: "roster",
	terminalFocused: true,
	focusedPane: rosterPane,
	ready: false,
	toasts: [],
	aim: null,
	transcripts: new Map<string, { transcript: Transcript | null; error: string | null }>(),
	transcriptsAsked: new Map<string, number>(),
	localViews: new Map<string, { view: View; req: number }>(),
	localGroups: new Map<string, { name: string | null; req: number }>(),
	localAgentCols: new Map<string, { cols: number | null; req: number }>(),
	stage: {
		staged: null,
		stagedAt: 0,
		ended: null,
		holdForNew: false,
		cardJson: JSON.stringify({ head: [], lines: ["Deck starting…"], turns: null, tail: [], ending: null, agent: "" } satisfies Card),
		cardChanged: Promise.withResolvers<void>(),
		watched: null,
		marked: null,
		visited: false,
		visitTimer: null,
		highlightTimer: null,
		arrival: null,
	},
	shellsShown: new Set<string>(),
	shellsAsked: new Map<string, number>(),
	editors: new Map<string, EditorAsk>(),
	history: { ids: [], at: -1 },
	returning: false,
	restoredKey: null,
	started: false,
	intent: startIntent?.kind === "new" ? null : startIntent,
	continueTo: null,
	cursorBg: null,
	colors: { background: null, scheme: null },
	dirTrees: null,
	peek: {
		settled: null,
		pending: null,
		expires: null,
		spot: null,
		dismissed: null,
		byKeys: false,
		watching: false,
		aim: null,
		aimRest: null,
		info: new Map(),
		asked: new Set(),
	},
	details: { expanded: false, top: 0, id: null },
	focusMoves: 0,
	profile: null,
	selectedKey: "",
	lastIndex: 0,
	pin: null,
	lingering: null,
	collapsed: new Set<string>(),
	expanded: new Set<SectionKey>(["operators"]),
	lens: null,
	filter: new Input({ prompt: "/ " }),
	found: { query: "", ids: [], total: 0, error: null },
	mode: { kind: "roster" },
	search: new Input({ prompt: "/ " }),
	completed: null,
	path: new Input({ prompt: "" }),
	gesture: { kind: "none" },
	hover: null,
	pointer: null,
};
/** The model for the view to read; only a change, inside dispatch, writes it, through m. */
export const model: Frozen<Model> = m;

// ── perf ────────────────────────────────────────────────────────────────

class Stat {
	n = 0;
	last = 0;
	sum = 0;
	max = 0;
	// The median is over the last 1000 samples; the other stats are lifetime.
	samples: number[] = [];
	add(ms: number): void {
		this.n++;
		this.last = ms;
		this.sum += ms;
		this.max = Math.max(this.max, ms);
		this.samples.push(ms);
		if (this.samples.length > 1000) this.samples.shift();
	}
	summary(): StatSummary {
		const r = (x: number) => Math.round(x * 100) / 100;
		const sorted = this.samples.toSorted((a, b) => a - b);
		return {
			n: this.n,
			lastMs: r(this.last),
			avgMs: r(this.n ? this.sum / this.n : 0),
			medianMs: r(sorted[Math.floor(sorted.length / 2)] ?? 0),
			maxMs: r(this.max),
		};
	}
}

export const perf = { render: new Stat(), switchClient: new Stat(), keyToSwitch: new Stat(), keyToFrame: new Stat() };

// ── tmux ────────────────────────────────────────────────────────────────

export const ctl = new Control();

/** The last request id handed out; see FromWorker. */
let lastReq = 0;

const nextReq = () => ++lastReq;

/**
 * The one piece of state an effect adds to directly, as a tmux command's failure does: a notice, which no change reads
 * but to put it away. A failure can land during a commit, where a change can't start.
 */
export function toast(text: string, level: Toast["level"]): void {
	m.toasts.push({ text, level, until: Date.now() + TOAST_MS });
	screen.requestRender();
}

/**
 * Reads a dormant session's transcript for its card when its activity moved since the last read, or always when staged:
 * the file can change with nothing in swb seeing it, as when the session is resumed outside swb.
 */
function readTranscript(e: Entry, staged: boolean): void {
	if (e.live || !e.transcript || (!staged && m.transcriptsAsked.get(e.id) === e.activityAt)) return;
	m.transcriptsAsked.set(e.id, e.activityAt);
	post({ type: "transcript", id: e.id, path: e.transcript, harness: e.harness });
}

function launchFor(id: string): Launch | undefined {
	return m.launches.find((launch) => launch.id === id);
}

/** A dormant session on its way back up: this Deck started it, a reload waits to, or something else already has. */
function comingBack(e: Entry): boolean {
	return !e.live && (launchFor(e.id) !== undefined || e.starting !== null || (e.reload !== null && e.failedToStart === null));
}

function isUnseen(e: Entry): boolean {
	return e.unseen && m.stage.watched !== e.id;
}

export function viewOf(e: Entry): View {
	return m.localViews.get(e.id)?.view ?? e.view;
}

/** The Group a session carries, as set here or in the db; Operators take none. */
export function groupOf(e: Entry): string | null {
	if (e.operator) return null;
	const local = m.localGroups.get(e.id);
	return local ? local.name : e.group;
}

/** The agent's side of split's divider as dragged for the session, here or in the db; null follows agent_width. */
function draggedCols(e: Entry): number | null {
	const local = m.localAgentCols.get(e.id);
	return local ? local.cols : e.agentCols;
}

function setAgentCols(e: Entry, cols: number | null): void {
	const req = nextReq();
	m.localAgentCols.set(e.id, { cols, req });
	post({ type: "agentCols", req, id: e.id, cols });
}

function setGroup(ids: string[], name: string | null): void {
	const req = nextReq();
	for (const id of ids) m.localGroups.set(id, { name, req });
	post({ type: "group", req, ids, name });
}

/** Where a session is listed: Archived, Operators, Inactive, or open beneath its Project. */
function sectionOf(e: Entry): "archived" | "snoozed" | "operators" | "inactive" | "open" {
	if (!e.open) return "archived";
	if (e.snoozed) return "snoozed";
	if (e.operator) return "operators";
	return e.inactive ? "inactive" : "open";
}

export function parentOf(e: Entry): Entry | undefined {
	return e.parentId === null ? undefined : m.entries.get(e.parentId);
}

/** Who started a session, as its row marks it wherever its parent's row isn't right above it. */
export function origin(e: Entry): "session" | "operator" | null {
	if (e.parentId === null) return null;
	return parentOf(e)?.operator ? "operator" : "session";
}

const foldKey = (id: string) => `fold:${id}`;

export function stateOf(e: Entry): State {
	if (comingBack(e)) return "loading";
	if (!e.open) return "archived";
	if (e.failedToStart) return "failed";
	if (e.cutOff) return "cut-off";
	if (e.activity === "blocked") return "blocked";
	if (e.activity === "working") return "working";
	if (e.errored) return "errored";
	if (e.asking) return "asking";
	if (!e.live) return isUnseen(e) ? "unseen" : "dormant";
	return isUnseen(e) ? "unseen" : "idle";
}

/** The one place a session's state is named; the row's glyph is where it's scanned, and its section says snoozed. */
export function status(e: Entry): string {
	return `${phaseStatus(e)}${e.reload && e.live ? gray(" · reloads when this turn ends") : ""}`;
}

function phaseStatus(e: Entry): string {
	if (m.stage.ended?.id === e.id && m.stage.ended.failed && e.open && !e.live && !launchFor(e.id)) return red("failed to start");
	const state = stateOf(e);
	switch (state) {
		case "loading":
			return stuck(e, Date.now()) ? attention("still opening") : cyan("starting");
		case "blocked":
			return attention("blocked");
		case "working":
			return cyan("working");
		case "unseen":
			return e.live ? green("unseen") : `${green("unseen")}${gray(" · dormant")}`;
		case "idle":
			return e.provisional ? `idle${gray(" · no prompt yet")}` : "idle";
		case "dormant":
			return m.transcripts.get(e.id)?.transcript?.ending?.kind === "stopped" ? "dormant · stopped" : "dormant";
		case "cut-off":
			return `${red("cut off")}${gray(` · ${CAUSES[e.cutOff as CutOff]}`)}`;
		case "failed":
			return red("failed to start");
		case "errored":
			return e.live ? red("errored") : `${red("errored")}${gray(" · dormant")}`;
		case "asking":
			return e.live ? attention("asking") : `${attention("asking")}${gray(" · dormant")}`;
		case "archived":
			return gray("archived");
	}
}

const CAUSES: Record<CutOff, string> = { shutdown: "shut down", killed: "killed", restart: "machine restarted" };

export const archivedKey = (e: Entry) => Math.max(e.activityAt, e.archivedAt ?? 0);

/** How long a session has been starting, while it is, and whether that's long enough to look at what its harness shows. */
export function launchElapsed(e: Entry, now: number): string {
	const since = startedAt(e);
	if (since === undefined) return "";
	if (!stuck(e, now)) return gray(` ${((now - since) / 1000).toFixed(1)} s`);
	return `${gray(` · ${Math.floor((now - since) / 1000)} s`)} · check the screen`;
}

function startedAt(e: Entry): number | undefined {
	return e.live ? undefined : (launchFor(e.id)?.since ?? e.starting?.since);
}

function stuck(e: Entry, now: number): boolean {
	const since = startedAt(e);
	return since !== undefined && now - since >= STUCK_MS;
}

/** Longer than any harness takes to come up on its own, so one still starting is likely waiting on me, or broken. */
const STUCK_MS = 15_000;

// ── stage ───────────────────────────────────────────────────────────────

const EMPTY: Card = { head: [], lines: ["Nothing selected."], turns: [], tail: [], ending: null, agent: "" };

function onCard(kind: Applied["kind"], id: string | null, card: Card): Applied {
	return { kind, id, host: null, card, view: "agent", target: PLACEHOLDER, side: null, split: null, shell: null };
}

/** An agent still starting, on view so whatever it asks before it registers (a missing cwd, project trust) can be answered. */
function starting(id: string | null, host: string): Applied {
	return { kind: "loading", id, host: null, card: null, view: "agent", target: host, side: null, split: null, shell: null };
}

function agentShown(a: Applied): boolean {
	return a.kind === "live" && a.view !== "editor" && a.shell?.at !== "replace";
}

/** The Stage's panes, and the roster's place beside them. */
export const panes = new StagePanes(
	{
		deck: `=${DECK}:`,
		rosterPane,
		ctl,
		focusedPane: () => m.focusedPane,
		configuredCols: (width) => rosterCols(m.config.rosterWidth, width),
		settingsOpen: () => settingsPane() !== null,
		scheme: () => m.profile?.scheme ?? null,
		closeOverlays: () => screen.closeOverlays(),
		toast,
		switched: (ms, keyAt) => {
			perf.switchClient.add(ms);
			if (keyAt > 0) perf.keyToSwitch.add(performance.now() - keyAt);
			if (!m.ready) dispatch(checkReady);
		},
		swapped: () => void withFocus(null).catch((error: Error) => toast(`focus: ${error.message}`, "error")),
		resized: () => commit(),
		rosterPlaced: () => commit(),
	},
	onCard("empty", null, EMPTY),
	{ pane: stagePane, shows: stageShows || null },
);

const rosterOffScreen = () => panes.narrow || panes.rosterHidden;

let statusShown = false;

let statusOps = Promise.resolve();

/** While the Stage fills the Deck, its status line carries the click that brings the roster back. */
function syncStatus(): void {
	const want = panes.rosterHidden || (panes.narrow && m.focus === "stage");
	if (want === statusShown) return;
	statusShown = want;
	statusOps = statusOps.then(() =>
		tmuxAsync(SESSIONS, "set", "-t", `=${DECK}:`, "status", want ? "on" : "off").then(
			() => {},
			(error: Error) => toast(`status: ${error.message}`, "error"),
		),
	);
}

let titleShown = "swb";

let titleOps = Promise.resolve();

/** The terminal's title counts what needs me, for the times the Deck isn't the tab I'm looking at. */
function syncTitle(): void {
	const states = [...m.entries.values()].filter((e) => !e.snoozed).map(stateOf);
	const count = (state: State, mark: string) => {
		const n = states.filter((s) => s === state).length;
		return n > 0 ? ` ${mark}${n}` : "";
	};
	const want = `swb${count("blocked", "◆")}${count("asking", "?")}${count("unseen", "●")}`;
	if (want === titleShown) return;
	titleShown = want;
	titleOps = titleOps.then(() =>
		tmuxAsync(SESSIONS, "set", "-t", `=${DECK}:`, "set-titles-string", want).then(
			() => {},
			(error: Error) => toast(`title: ${error.message}`, "error"),
		),
	);
}

/** Where a conversation stopped short of a reply, when no Peek already explains it. */
function ending(e: Entry, read: Transcript | null): string | null {
	const wake = e.open && m.mode.kind === "roster" ? ` · ${bold("⏎")} ${e.cutOff ? "Resume unfinished turn" : "Wake & focus"}` : "";
	if (e.failedToStart) return `${bold(red("! failed to start"))} · ${e.failedToStart}${wake}`;
	if (e.cutOff) return `${bold(red("↯ cut off"))} · ${CAUSES[e.cutOff]}${wake}`;
	if (read?.ending?.kind === "stopped") return `– dormant · stopped${wake}`;
	if (e.errored) return `${bold(red("errored"))}${wake}`;
	return null;
}

function card(e: Entry, lines: string[] = []): Card {
	if (pickerMode()) return { head: [], lines: [], turns: [], tail: [], ending: null, agent: "" };
	const transcript = m.transcripts.get(e.id);
	const extra = transcript?.error ? [red(transcript.error)] : [];
	const read = transcript?.transcript ?? null;
	const end = transcript ? ending(e, read) : null;
	return {
		head: rosterOffScreen() ? [bold(displayName(e)), status(e), gray(shortPath(e.cwd))] : [],
		lines: [...lines, ...extra],
		// A screen shows at most a turn per two rows, and the Stage is no taller than the roster.
		turns: transcript ? (read?.turns.slice(-process.stdout.rows) ?? []) : null,
		// An error's own words hang beneath the turn it ended, like the calls before it.
		tail: end ? [...(read?.tail ?? []), ...(read?.ending?.kind === "error" ? [read.ending.message] : [])].slice(-process.stdout.rows) : [],
		ending: m.peek.settled?.id === e.id ? null : end,
		agent: e.harness,
	};
}

const ESC_LINE = "esc goes back to the list.";

function newLaunch(): Launch | undefined {
	return m.launches.find((launch) => launch.id === null);
}

/** The Stage as the agent view would have it. */
function agentStage(): Applied {
	const pending = newLaunch();
	if (m.stage.staged === null && pending) {
		if (pending.host) return starting(null, pending.host);
		// A new session has no row yet, so its card is the only place that says it's starting.
		const lines = pending.keyboard && rosterOffScreen() ? [ESC_LINE] : [];
		return onCard("loading", null, { head: [cyan("starting a new session")], lines, turns: [], tail: [], ending: null, agent: "" });
	}
	const e = m.stage.staged === null ? undefined : m.entries.get(m.stage.staged);
	if (!e) return onCard("empty", null, EMPTY);
	if (m.stage.ended?.id === e.id && e.open) {
		const failed = m.stage.ended.failed;
		return onCard(
			failed ? "failed" : "exited",
			e.id,
			card(e, failed ? [`${harnessName(e.harness)} quit before it was ready:`, ...m.stage.ended.lines] : []),
		);
	}
	if (e.live && e.host)
		return { kind: "live", id: e.id, host: e.host, card: null, view: "agent", target: e.host, side: null, split: null, shell: null };
	const launch = launchFor(e.id);
	const host = launch?.host ?? e.starting?.host;
	if (host) return starting(e.id, host);
	if (comingBack(e)) return onCard("loading", e.id, card(e, launch?.keyboard && rosterOffScreen() ? [ESC_LINE] : []));
	return onCard("dormant", e.id, card(e));
}

/** The session's own view, as far as it can show, and its directory's shell when this Deck shows it, in the agent's pane when it can't split it. */
function desired(): Applied {
	const d = viewed();
	const e = d.id === null ? undefined : m.entries.get(d.id);
	const target = e?.open && m.shellsShown.has(e.cwd) ? m.snapshot?.shells[e.cwd] : undefined;
	if (!target) return d;
	const shell = { target, at: shellAt(d, target) };
	if (shell.at !== "replace") return { ...d, shell };
	return d.side ? { ...d, side: target, shell } : { ...d, target, shell };
}

/** Each half of the pane the shell splits keeps at least this much: an agent is cramped below 60 columns, and a shell below 10 rows. */
const SHELL_MIN_COLS = 60;

const SHELL_MIN_ROWS = 10;

/**
 * zellij's rule: a shell goes below a pane that's taller than it is wide, counting a cell's height in widths, and beside one
 * that isn't. Unlike zellij, one that doesn't fit its way takes the other, and one that fits neither takes the agent's pane. Under auto, a shell keeps its side through resizes
 * while it fits, so it doesn't jump; another directory's shell, or entering or leaving split, chooses again.
 */
function shellAt(d: Applied, target: string): ShellAt {
	const cols = d.split ? d.split.cols : panes.stageCols();
	const fits = { beside: cols >= 2 * SHELL_MIN_COLS + 1, below: panes.height >= 2 * SHELL_MIN_ROWS + 1 };
	// A narrow Deck zooms whichever pane has the keyboard, so a second one would never show beside the first.
	if (panes.narrow) return "replace";
	const prev = panes.applied.shell;
	const sameStage = prev?.target === target && (panes.applied.side === null) === (d.side === null);
	if (m.config.shellPosition === "auto" && sameStage && prev.at !== "replace" && fits[prev.at]) return prev.at;
	const want = m.config.shellPosition !== "auto" ? m.config.shellPosition : panes.height * panes.cellRatio > cols ? "below" : "beside";
	const other = want === "below" ? "beside" : "below";
	return fits[want] ? want : fits[other] ? other : "replace";
}

/** Split needs the agent live and a wide Deck, and both need the Editor. */
function viewed(): Applied {
	const d = agentStage();
	const e = d.id === null ? undefined : m.entries.get(d.id);
	const editor = e?.open ? m.snapshot?.editors[e.cwd] : undefined;
	if (!e || !editor) return d;
	const view = viewOf(e);
	if (view === "editor") return { ...d, view, target: editor };
	if (view === "split" && d.host && panes.width >= SPLIT_FROM) {
		const stage = panes.stageCols();
		const split = { cols: agentCols(m.config.agentWidth, draggedCols(e), stage), defaultCols: agentCols(m.config.agentWidth, null, stage) };
		return { ...d, view, target: editor, side: d.host, split };
	}
	return d;
}

/** Asks the worker for the directory's Editor, to show `shows` once it runs. */
function requestEditor(dir: string, shows: { id: string; view: View } | null): void {
	m.editors.set(dir, { kind: "asking", shows });
	post({ type: "editor", dir });
}

function onEditor(dir: string, name: string | null): void {
	const ask = m.editors.get(dir);
	if (ask?.kind !== "asking") return;
	m.editors.set(dir, { kind: "asked" });
	const e = ask.shows && m.entries.get(ask.shows.id);
	if (name !== null && e && ask.shows && panes.applied.id === e.id) setView(e, ask.shows.view);
}

/** A harness on the Stage's pane before it's up, which shows its terminal's echo, not its own screen. */
function harnessStarting(a: Applied): boolean {
	return a.kind === "loading" && a.target !== PLACEHOLDER;
}

function setStageCard(d: Applied): void {
	if (!d.card || d.target !== PLACEHOLDER) return;
	const json = JSON.stringify(d.card);
	if (json === m.stage.cardJson) return;
	m.stage.cardJson = json;
	m.stage.cardChanged.resolve();
	m.stage.cardChanged = Promise.withResolvers();
}

let dispatching = false;

/** tmux work the changes since the last commit started, which commit runs once the Stage is in line with them. */
let effects: (() => void)[] = [];

/** Runs a change to the Deck's state, one at a time: a change that starts another inside it is a bug. */
function transition<T>(change: () => T): T {
	if (dispatching) throw new Error("a Deck change started inside another");
	dispatching = true;
	const before = effects.length;
	try {
		return change();
	} catch (error) {
		// What a change that failed started goes with it.
		effects.length = before;
		throw error;
	} finally {
		dispatching = false;
	}
}

/**
 * Every change to the Deck's state comes in here: a key, a click, a prefix key, a worker's reply, a timer, a config
 * edit. A change only changes state, posts to the worker, and leaves tmux work for afterCommit.
 */
function dispatch<T>(change: () => T): T {
	const result = transition(change);
	commit();
	return result;
}

/**
 * Runs `effect` once the change in progress is committed, behind the Stage's placement for it: a pane the change
 * brings up is in place before the keyboard goes there.
 */
function afterCommit(effect: () => void): void {
	if (!dispatching) throw new Error("afterCommit outside a Deck change");
	effects.push(effect);
}

/**
 * Settles what the changes left: the roster's cursor and mode first, then the Stage, the status line, and the screen,
 * then the tmux work they started. Also runs on its own after a tmux command a key sent finishes.
 */
export function commit(): void {
	if (dispatching) throw new Error("a Deck commit inside a change");
	normalize();
	const detailId = cursorEntry()?.id ?? null;
	if (detailId !== m.details.id) {
		m.details.id = detailId;
		m.details.top = 0;
	}
	if (panes.narrow && m.details.expanded && detailId) askPeekInfo(detailId);
	apply();
	// A key's time goes only to the switch its own commit makes.
	panes.keyAt = 0;
	syncStatus();
	// Setting it repaints the whole Deck, best done in the change's own frame than a tick later.
	syncTitle();
	const run = effects;
	effects = [];
	for (const effect of run) effect();
}

function apply(): void {
	const d = desired();
	span("roster.card", () => setStageCard(d));
	const prev = panes.applied;
	panes.sync(d, stageLabel(d));
	syncVisit();
	syncArrival();
	const e = d.id === null ? undefined : m.entries.get(d.id);
	if (d.host && e?.open && viewOf(e) !== "agent" && m.snapshot && !m.snapshot.editors[e.cwd]) {
		const ask = m.editors.get(e.cwd);
		if (!ask) requestEditor(e.cwd, null);
		else if (ask.kind === "asked") {
			m.editors.set(e.cwd, { kind: "lost" });
			toast(`editor for ${e.cwd} exited; showing ${harnessName(e.harness)}`, "error");
		}
	}
	screen.requestRender();
	const shellMoved = d.shell?.target !== prev.shell?.target || d.shell?.at !== prev.shell?.at;
	if (shellMoved && d.shell && !panes.narrow && m.config.shellPosition !== "auto" && d.shell.at !== m.config.shellPosition) {
		const room = m.config.shellPosition === "beside" ? `${2 * SHELL_MIN_COLS + 1} columns` : `${2 * SHELL_MIN_ROWS + 1} rows`;
		const where = d.shell.at === "replace" ? `in ${e ? harnessName(e.harness) : "the agent"}'s place` : d.shell.at;
		toast(`a shell ${m.config.shellPosition} needs ${room}; showing it ${where}`, "info");
	}
}

/** What the Stage's agent pane is labelled: its session's harness, or what it waits on without one. */
function stageLabel(a: Applied): string {
	if (pickerMode() && a.card) return "new session";
	if (a.id === null) return newLaunch() ? "new" : "empty";
	const e = m.entries.get(a.id);
	if (!e) throw new Error(`the Stage applied ${a.id}, which has no entry`);
	return e.harness;
}

/** Whether the Stage's first pane shows the Editor, which a shell replacing it in editor view hides. */
export function editorShown(a: Applied): boolean {
	return a.view === "split" || (a.view === "editor" && a.shell?.at !== "replace");
}

/** The pane the shell is in: its own, or the agent's when it replaces the agent. */
export function shellShownIn(): string | null {
	const a = panes.applied;
	if (a.shell?.at === "replace") return a.side !== null ? (panes.side?.pane ?? null) : panes.main.pane;
	return panes.shellPane?.pane ?? null;
}

function watching(): string | null {
	const a = panes.applied;
	if (!m.terminalFocused || m.focus !== "stage" || !agentShown(a)) return null;
	if (a.view === "split" && m.focusedPane === panes.main.pane) return null;
	return a.id;
}

/** A Visit is the agent focused on a focused Deck's Stage for 1 s; passing over a session in the roster isn't one. */
function syncVisit(): void {
	if (m.stage.marked !== panes.applied.id) m.stage.marked = null;
	const watched = watching();
	const id = watched === m.stage.marked ? null : watched;
	if (id === m.stage.watched) return;
	if (m.stage.visitTimer) clearTimeout(m.stage.visitTimer);
	m.stage.visitTimer = null;
	// Turns that landed while I watched are seen.
	if (m.stage.watched && m.stage.visited) visit(m.stage.watched);
	m.stage.visited = false;
	m.stage.watched = id;
	if (id === null) return;
	m.stage.visitTimer = setTimeout(
		() =>
			dispatch(() => {
				m.stage.visitTimer = null;
				if (m.stage.watched !== id) return;
				m.stage.visited = true;
				visit(id);
				remember(id);
			}),
		VISIT_MS,
	);
}

/**
 * Says on the border of the pane `on` names, the agent's or the Editor's, what took the Deck to `id`, once the Stage
 * shows it. tmux takes the word away when a key or press says I've seen it: at the hold's end if one came during it, at
 * the first one after otherwise.
 */
function arrive(id: string, text: string, on: "agent" | "editor"): void {
	if (m.stage.arrival) clearTimeout(m.stage.arrival.held);
	const held = setTimeout(() => {
		if (m.stage.arrival?.id === id)
			arrivalTmux("if", "-F", "-t", DECK_OPTIONS, "#{@swb_arrival_touched}", `set -u -t ${DECK_OPTIONS} @swb_arrival`, ";", ...UNHOLD);
	}, ARRIVAL_HOLD_MS);
	m.stage.arrival = { id, held };
	afterCommit(() =>
		arrivalTmux(
			"set",
			"-t",
			DECK_OPTIONS,
			"@swb_arrival",
			text,
			";",
			"set",
			"-t",
			DECK_OPTIONS,
			"@swb_arrival_on",
			on,
			";",
			"set",
			"-t",
			DECK_OPTIONS,
			"@swb_arrival_held",
			"1",
			";",
			"set",
			"-u",
			"-t",
			DECK_OPTIONS,
			"@swb_arrival_touched",
		),
	);
}

/** The word goes with the session it was about; coming back to it isn't arriving again. */
function syncArrival(): void {
	if (!m.stage.arrival || m.stage.arrival.id === m.stage.staged) return;
	clearTimeout(m.stage.arrival.held);
	m.stage.arrival = null;
	arrivalTmux("set", "-u", "-t", DECK_OPTIONS, "@swb_arrival", ";", ...UNHOLD);
}

/** In line with the Stage's swaps, so the word lands on the pane it's about. */
function arrivalTmux(...args: string[]): void {
	panes.queue(() =>
		tmuxAsync(SESSIONS, ...args).then(
			() => {},
			(error: Error) => toast(`arrival: ${error.message}`, "error"),
		),
	);
}

function visit(id: string): void {
	post({ type: "visit", id, read: m.entries.get(id)?.unseen === true });
}

/** A Visit somewhere new drops what lay ahead, as a browser's history does; one where `[` or `]` landed changes nothing. */
function remember(id: string): void {
	if (m.history.ids[m.history.at] === id) return;
	m.history.ids = m.history.ids.slice(0, m.history.at + 1).filter((other) => other !== id);
	m.history.ids.push(id);
	m.history.at = m.history.ids.length - 1;
}

/**
 * Where `[` lands: the latest visited session at or behind my place that isn't on view, so one I've only moved off
 * comes first; `]`: the next one past my place. Archived sessions are passed over; snoozed ones aren't.
 */
export function historyStep(step: -1 | 1): number {
	for (let i = step < 0 ? m.history.at : m.history.at + 1; i >= 0 && i < m.history.ids.length; i += step) {
		const id = m.history.ids[i] as string;
		if (id !== m.stage.staged && m.entries.get(id)?.open) return i;
	}
	return -1;
}

/** Shows that session as swb_show_session does: from the roster the cursor goes to it, and from the Stage it's focused, waking it. */
function goHistory(step: -1 | 1): void {
	const i = historyStep(step);
	if (i === -1) {
		toast(step < 0 ? "no earlier visit" : "no later visit", "info");
		return;
	}
	m.history.at = i;
	const e = m.entries.get(m.history.ids[i] as string) as Entry;
	reveal(e.id);
	if (m.focus === "stage") focusEntry(e);
}

function stageSession(id: string): void {
	if (m.stage.staged === id) return;
	m.stage.staged = id;
	m.stage.stagedAt = Date.now();
	if (m.stage.ended?.id !== id) m.stage.ended = null;
	// An ask in flight stays, so its directory isn't asked twice; what it shows waits on its own session.
	for (const [dir, ask] of m.editors) if (ask.kind !== "asking") m.editors.delete(dir);
	const e = m.entries.get(id);
	if (e) readTranscript(e, true);
	scheduleHighlightWake();
}

function scheduleHighlightWake(): void {
	if (m.stage.highlightTimer) clearTimeout(m.stage.highlightTimer);
	m.stage.highlightTimer = null;
	const e = m.stage.staged === null ? undefined : m.entries.get(m.stage.staged);
	// A snoozed session is out of the way: looking at it doesn't start it.
	if (!m.config.wakeOnHighlight || !e?.open || e.snoozed || e.live || launchFor(e.id) || m.stage.ended?.id === e.id) return;
	const id = e.id;
	m.stage.highlightTimer = setTimeout(
		() =>
			dispatch(() => {
				m.stage.highlightTimer = null;
				if (m.stage.staged === id) wake(id, false);
			}),
		HIGHLIGHT_MS,
	);
}

function wake(id: string, keyboard: boolean): void {
	if (m.stage.ended?.id === id) m.stage.ended = null;
	const existing = launchFor(id);
	if (existing) {
		existing.keyboard ||= keyboard;
		return;
	}
	const e = m.entries.get(id);
	// A new session still starting has no Session to wake yet.
	if (e?.live || e?.provisional) return;
	const req = nextReq();
	m.launches.push({ req, id, host: null, since: Date.now(), keyboard });
	post({ type: "wake", req, id });
}

/** Restarts a session's harness, live or not, to carry on; the Stage shows it starting, as a wake does, until it's back. */
function reload(id: string): void {
	if (m.stage.ended?.id === id) m.stage.ended = null;
	if (launchFor(id)) return;
	const req = nextReq();
	m.launches.push({ req, id, host: null, since: Date.now(), keyboard: m.focus === "stage" });
	post({ type: "reload", req, id });
}

/** A new session on `target`; with none, the worker picks `harness`'s first preset, or the default, once it knows what can start. */
function newSession(cwd: string, group: string | null, target: LaunchTarget | null, harness: Harness | null = null): void {
	if (newLaunch()) {
		toast("a new session is already starting", "info");
		return;
	}
	const req = nextReq();
	m.launches.push({ req, id: null, host: null, since: Date.now(), keyboard: true });
	m.stage.holdForNew = true;
	m.stage.staged = null;
	m.stage.ended = null;
	post({ type: "new", req, cwd, group, target, harness });
	focusOnceShown(() => panes.side?.pane ?? panes.main.pane);
}

/** A new session still starting, whose row goes by its tmux session until it registers. */
function startingNew(e: Entry): boolean {
	return e.provisional && !e.live;
}

/** Launches whose host is now live resolve; one whose host vanished first failed to start. */
function settleLaunches(): void {
	if (!m.snapshot) return;
	const hosts = new Set(m.snapshot.hosts);
	for (const launch of [...m.launches]) {
		if (launch.host === null) continue;
		const live = [...m.entries.values()].find((e) => e.live && e.host === launch.host);
		if (live) {
			m.launches.splice(m.launches.indexOf(launch), 1);
			if ((launch.id === null && m.stage.staged === null) || (launch.id !== null && m.stage.staged === launch.id)) {
				m.selectedKey = live.id;
				stageSession(live.id);
			}
			continue;
		}
		if (hosts.has(launch.host)) continue;
		const lastWords = m.snapshot.died[launch.host] ?? [];
		launchEnded(launch, {
			lines: lastWords,
			text: lastWords.length > 0 ? `the session failed to start: ${lastWords.at(-1)}` : "the session failed to start",
		});
	}
}

/**
 * A launch that won't come up: its host died, it never got one, or x called it off (no failure). On view, a failed
 * session's card says why; a new session's Stage goes back to the cursor's. The keyboard comes back to the roster
 * either way, from a Stage with nothing on it to type into.
 */
function launchEnded(launch: Launch, failure: { lines: string[]; text: string } | null): void {
	m.launches.splice(m.launches.indexOf(launch), 1);
	if (failure && launch.id !== null && m.stage.staged === launch.id) m.stage.ended = { id: launch.id, failed: true, lines: failure.lines };
	else if (failure) toast(failure.text, "error");
	if (launch.id === null && m.stage.staged === null) {
		m.stage.holdForNew = false;
		const e = cursorEntry();
		if (e) stageSession(e.id);
	}
	if (launch.keyboard || m.focus === "stage") {
		// The keyboard may still be on its way to the launch: that move is called off, and if it already went, its arrival
		// isn't a move onto what's staged now.
		m.focusMoves++;
		m.returning = true;
		afterCommit(() => void panes.showRoster(true));
	}
}

/** Whatever the Stage's host now runs is what's selected: `/new` or `/resume` inside the harness moves the selection with it. */
function followHost(): void {
	// A session that quit while watched and is back, woken by a message or restarted by its reload, shows live again.
	if (m.stage.ended && !m.stage.ended.failed && m.entries.get(m.stage.ended.id)?.live) {
		m.stage.ended = null;
		return;
	}
	const { id, host } = panes.applied;
	if (id === null || host === null) return;
	const e = m.entries.get(id);
	if (e?.live && e.host === host) return;
	const moved = [...m.entries.values()].find((x) => x.live && x.host === host);
	if (moved) {
		m.selectedKey = moved.id;
		m.stage.staged = moved.id;
		m.stage.stagedAt = Date.now();
		return;
	}
	// A reload stops it on purpose; its new host takes over the Stage.
	if (e && comingBack(e)) return;
	m.stage.ended = { id, failed: false, lines: [] };
	if (m.focus === "stage") afterCommit(() => void panes.showRoster(true));
}

/**
 * Where the first snapshot puts the cursor: where the swb that started the Deck asked for, where the last Deck left it,
 * else the session I last visited.
 */
function startCursor(): void {
	m.started = true;
	// `[` reaches back past this roster, through the Visits every roster and tmux client before it made.
	m.history.ids = [...m.entries.values()]
		.filter((e) => e.open && e.visitedAt !== null)
		.sort((a, b) => (a.visitedAt ?? 0) - (b.visitedAt ?? 0))
		.map((e) => e.id);
	m.history.at = m.history.ids.length - 1;
	if (m.intent) {
		const intent = m.intent;
		m.intent = null;
		applyIntent(intent);
		return;
	}
	// A new session's, which the boot started.
	if (startIntent) return;
	// A snoozed session is out of the way until it wakes: the last visit doesn't land on one.
	const open = [...m.entries.values()].filter((e) => e.open && !e.provisional && !e.snoozed);
	// Nor does where the last Deck left off, if it has been snoozed since.
	const restored = m.restoredKey === null ? undefined : m.entries.get(m.restoredKey);
	if (restored?.open && !restored.snoozed) {
		reveal(restored.id);
		return;
	}
	if (m.restoredKey !== null && !restored?.snoozed && rosterRows().some((row) => row.key === m.restoredKey)) {
		m.selectedKey = m.restoredKey;
		return;
	}
	const visited = open.filter((e) => e.visitedAt !== null).sort((a, b) => (b.visitedAt ?? 0) - (a.visitedAt ?? 0))[0];
	if (visited) reveal(visited.id);
}

/** What a swb asked of the Deck. Only `-c` and a new session take the keyboard. */
function applyIntent(intent: DeckIntent): void {
	switch (intent.kind) {
		// A later swb's ask outweighs an earlier -c still waiting on the Stage.
		case "open":
			m.continueTo = null;
			reveal(intent.id);
			return;
		case "new":
			m.continueTo = null;
			newSession(intent.cwd, null, null, intent.harness);
			return;
		case "continue": {
			const recent = [...m.entries.values()]
				.filter((e) => e.open && !e.provisional && !e.snoozed && e.project === intent.root)
				.sort((a, b) => (b.visitedAt ?? 0) - (a.visitedAt ?? 0) || b.activityAt - a.activityAt)[0];
			if (!recent) {
				newSession(intent.cwd, null, null);
				return;
			}
			reveal(recent.id);
			if (m.ready) focusEntry(recent);
			else m.continueTo = recent;
		}
	}
}

let savedLayout = "";

let draftLayout = "";

let draftSince = 0;

/** Keeps the layout for the next Deck, once it has held still for a moment. */
function keepLayout(now: number): void {
	if (!m.started) return;
	const kept: DeckLayout = {
		selectedKey: m.selectedKey,
		rosterCols: panes.dragged,
		collapsed: [...m.collapsed],
		expanded: [...m.expanded],
		lens: m.lens,
	};
	const json = JSON.stringify(kept);
	if (json !== draftLayout) {
		draftLayout = json;
		draftSince = now;
		return;
	}
	if (json === savedLayout || now - draftSince < LAYOUT_SETTLE_MS) return;
	savedLayout = json;
	post({ type: "layout", layout: kept });
}

function onSnapshot(next: Snapshot): void {
	if (m.snapshot === null) mark("roster.first-snapshot");
	m.snapshot = next;
	m.entries = new Map(next.entries.map((e) => [e.id, e]));
	for (const [id, { view }] of m.localViews) if (m.entries.get(id)?.view === view) m.localViews.delete(id);
	for (const [id, { cols }] of m.localAgentCols) if (m.entries.get(id)?.agentCols === cols) m.localAgentCols.delete(id);
	for (const [id, { name }] of m.localGroups) {
		const e = m.entries.get(id);
		if (!e || e.group === name) m.localGroups.delete(id);
	}
	// Ctrl-D in a shell is the same as hiding it.
	for (const dir of m.shellsShown) if (!next.shells[dir]) m.shellsShown.delete(dir);
	settleLaunches();
	followHost();
	settlePin();
	if (!m.started) startCursor();
	const e = m.stage.staged === null ? undefined : m.entries.get(m.stage.staged);
	if (e) readTranscript(e, false);
	// A turn that lands while I'm already watching is seen as it lands; commit settles what I'm watching.
	afterCommit(() => {
		if (m.stage.watched && m.stage.visited && m.entries.get(m.stage.watched)?.unseen) visit(m.stage.watched);
	});
	checkReady();
}

// ── worker ──────────────────────────────────────────────────────────────

// The compiled binary embeds the worker relative to its entrypoints' common root, packages/cli/src, and only a plain
// string path finds it there.
const worker = new Worker("./deck/worker.ts");

function post(message: ToWorker): void {
	worker.postMessage(message);
}

// Nothing works without the worker; a Deck that can't reach the db says so instead of showing a stale list.
worker.onerror = (event: ErrorEvent) => {
	m.toasts.push({ text: `worker died: ${event.message}`, level: "error", until: Number.POSITIVE_INFINITY });
	screen.requestRender();
};

worker.onmessage = (event: MessageEvent<FromWorker>) => dispatch(() => onWorker(event.data));

const searcher = new Worker("./deck/searcher.ts");

searcher.onerror = (event: ErrorEvent) => {
	m.toasts.push({ text: `search died: ${event.message}`, level: "error", until: Number.POSITIVE_INFINITY });
	screen.requestRender();
};

searcher.onmessage = (event: MessageEvent<FromSearcher>) =>
	dispatch(() => {
		const found = event.data;
		if (found.query !== asked) return;
		const fresh = found.query !== m.found.query;
		m.found = found;
		// A new query's best match takes the cursor, so ⏎ opens it; the same one answered again leaves it be.
		if (fresh && filtering()) selectFirst();
	});

/** Syncs posted to the worker, by req, each settling once its reply is committed. */
const syncs = new Map<number, () => void>();

/**
 * Settles once the Deck has committed every snapshot the worker could take from the moment it was asked: the db and
 * tmux as they were then, and every request posted to the worker before it that the worker answers at once.
 */
export function caughtUp(): Promise<void> {
	const req = nextReq();
	const { promise, resolve } = Promise.withResolvers<void>();
	syncs.set(req, resolve);
	post({ type: "sync", req });
	return promise;
}

/**
 * Whether a press on `line`, as the frame it hit-tests against draws it, at column `x` goes ahead. With a driver's aim
 * waiting, it does only where that frame shows the aimed text under it: a frame that moved between the driver reading
 * the screen and the press landing drops the press instead of giving it to whatever moved there.
 */
export function aimed(line: string, x: number): boolean {
	const aim = m.aim;
	if (!aim || aim.outcome !== null) return true;
	const plain = stripTerminalSequences(line);
	const width = visibleWidth(aim.text);
	let hit = false;
	for (let at = plain.indexOf(aim.text); at !== -1 && !hit; at = plain.indexOf(aim.text, at + 1)) {
		const from = visibleWidth(plain.slice(0, at));
		hit = x >= from && x < from + width;
	}
	aim.outcome = hit ? "hit" : "missed";
	return hit;
}

function onWorker(message: FromWorker): void {
	switch (message.type) {
		case "restore":
			if (message.layout) {
				m.collapsed = new Set(message.layout.collapsed);
				m.expanded = new Set(message.layout.expanded.flatMap((saved) => SECTION_KEYS.filter((key) => key === saved)));
				if (message.layout.lens !== undefined) m.lens = message.layout.lens;
				panes.dragged = message.layout.rosterCols;
				m.restoredKey = message.layout.selectedKey;
				afterCommit(() => void panes.layout());
			}
			break;
		case "snapshot":
			onSnapshot(message.snapshot);
			break;
		case "synced":
			syncs.get(message.req)?.();
			syncs.delete(message.req);
			break;
		case "launched": {
			const launch = m.launches.find((l) => l.req === message.req);
			if (launch) launch.host = message.host;
			break;
		}
		case "transcript":
			m.transcripts.set(message.id, { transcript: message.transcript, error: message.error });
			break;
		case "peek":
			onPeekInfo(message.id, message.info);
			break;
		case "dirty":
			if (m.mode.kind === "archive" && m.mode.id === message.id) m.mode.dirty = message.dirty;
			break;
		case "worktreeContext":
			if (m.mode.kind === "move" && m.mode.id === message.id) {
				if (!message.ctx.inGit || !message.ctx.wtInstalled) {
					const e = m.entries.get(message.id);
					if (e) openMovePicker(e);
					else leave();
				} else {
					m.mode.ctx = message.ctx;
				}
			}
			break;
		case "checkoutBranches":
			if (m.mode.kind === "move" && m.mode.id === message.id && m.mode.step.kind === "checkout") {
				m.mode.step.branches = message.branches;
				const shown = checkoutBranchChoices();
				m.mode.step.choice = Math.max(0, Math.min(m.mode.step.choice, Math.max(0, shown.length - 1)));
			}
			break;
		case "done": {
			const { req, error } = message;
			if (m.pin?.req === req) {
				if (error === null) m.pin.answered = true;
				else {
					m.pin = null;
					m.lingering = null;
				}
			}
			if (error === null) {
				if (message.message) toast(message.message, "info");
				break;
			}
			for (const [id, local] of m.localViews) if (local.req === req) m.localViews.delete(id);
			for (const [id, local] of m.localGroups) if (local.req === req) m.localGroups.delete(id);
			for (const [id, local] of m.localAgentCols) if (local.req === req) m.localAgentCols.delete(id);
			toast(error, "error");
			break;
		}
		case "stopFailed":
			toast(message.text, "error");
			break;
		case "launchFailed": {
			const launch = m.launches.find((l) => l.req === message.req);
			if (launch) launchEnded(launch, { lines: [message.text], text: message.text });
			else toast(message.text, "error");
			break;
		}
		case "editor":
			onEditor(message.dir, message.name);
			if (message.text) toast(`editor: ${message.text}`, "error");
			break;
		case "shell":
			if (message.text) toast(`shell: ${message.text}`, "error");
			if (m.shellsAsked.get(message.dir) !== message.req) break;
			m.shellsAsked.delete(message.dir);
			if (message.name) showShell(message.dir);
			break;
		case "dirs": {
			// The highlight stays on its directory through a fresh list.
			const choosing = pickerMode();
			const before = choosing && pickRows()[choosing.choice];
			m.dirTrees = message.trees;
			if (choosing?.mode === "pick") {
				const rows = pickRows();
				// Before the first list landed there was nothing to highlight but the directory it opened on.
				const path = before?.kind === "target" ? before.target.path : choosing.pin;
				const at = rows.findIndex((r) => r.kind === "target" && r.target.path === path);
				choosing.choice = at === -1 ? Math.min(choosing.choice, rows.length - 1) : at;
			}
			break;
		}
		case "catalog":
			m.catalog = message.catalog;
			break;
		case "error":
			toast(message.text, "error");
			break;
	}
}

// ── roster ──────────────────────────────────────────────────────────────

async function clip(text: string): Promise<void> {
	const proc = Bun.spawn(["/bin/sh", "-c", m.config.clipboard], { stdin: new Blob([text]), stdout: "ignore", stderr: "pipe" });
	const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
	if (code !== 0) throw new Error(stderr.trim() || `${m.config.clipboard} exited ${code}`);
}

/** `swb open` and swb_show_session: select a session wherever it is, opening the section, project, and families that hide it. */
function reveal(id: string): void {
	const e = m.entries.get(id);
	if (!e) {
		toast(`no open or archived session ${id}`, "error");
		return;
	}
	if (!matches(e)) {
		m.filter.setValue("");
		searchFilter();
	}
	const section = sectionOf(e);
	if (section === "archived" || section === "operators" || section === "snoozed") m.expanded.add(section);
	else {
		if (section === "inactive") m.expanded.add("inactive");
		const group = groupOf(e);
		m.collapsed.delete(`${section}:${e.project}`);
		if (group) m.collapsed.delete(`${section}:${e.project}:${groupKey(group)}`);
	}
	for (let up = parentOf(e); up; up = parentOf(up)) m.collapsed.delete(foldKey(up.id));
	m.selectedKey = id;
}

const SECTION_KEYS: SectionKey[] = ["operators", "inactive", "snoozed", "archived"];

/** `s`'s menu: Amp's presets. */
export const SNOOZE_CHOICES: { label: string; snooze: SnoozePreset }[] = [
	{ label: "An hour", snooze: "one_hour" },
	{ label: "A day", snooze: "one_day" },
	{ label: "Monday", snooze: "monday" },
	{ label: "Until a message", snooze: "next_message" },
];

const isHeader = (row: Row) => row.kind !== "session";

export const levelOf = (nest: Nest | null) => (nest === null ? 0 : nest.continues.length + 1);

const flat = (e: Entry, depth: number, header: string): SessionRow => ({
	kind: "session",
	key: e.id,
	entry: e,
	depth,
	header,
	nest: null,
	family: [],
	folded: false,
});

const isCollapsed = (row: Row) => (row.kind === "header" ? row.collapsed : row.kind === "section" ? !row.expanded : false);

function groupByProject(list: Entry[]): [string, Entry[]][] {
	const groups = new Map<string, Entry[]>();
	for (const e of [...list].sort((a, b) => b.activityAt - a.activityAt)) {
		const group = groups.get(e.project) ?? [];
		group.push(e);
		groups.set(e.project, group);
	}
	return [...groups.entries()].sort(([a], [b]) => projectName(a).localeCompare(projectName(b)) || a.localeCompare(b));
}

function groupKey(group: string): string {
	return `g:${group}`;
}

export function cursorLine(line: string, focused: boolean): string {
	line = line.replaceAll("\x1b[2m", "");
	if (!m.cursorBg) return focused ? sgrBg("7", line) : sgrBg("4", line);
	return sgrBg(focused ? m.cursorBg.focused : m.cursorBg.unfocused, line);
}

export function hoverLine(line: string): string {
	return m.cursorBg ? sgrBg(m.cursorBg.hover, line.replaceAll("\x1b[2m", "")) : line;
}

export const frame: Frame = {
	scrollTop: 0,
	pickerTop: 0,
	pickerListY: 0,
	card: null,
	over: [],
	wanted: { floats: [], leaves: false, spot: null },
	frameQueued: false,
	listTop: 0,
	listHeight: 0,
	promptGap: null,
	details: null,
	targets: [],
	keyAt: 0,
};

export function filtering(): boolean {
	return m.mode.kind === "filter";
}

export function nameMode(): NameMode | null {
	return m.mode.kind === "name" ? m.mode : null;
}

export function snoozeMode(): SnoozeMode | null {
	return m.mode.kind === "snooze" ? m.mode : null;
}

export function moveMode(): MoveMode | null {
	return m.mode.kind === "move" ? m.mode : null;
}

/** The session whose archive prompt offers its family or linked worktree. */
export function archiving(): string | null {
	return m.mode.kind === "archive" ? m.mode.id : null;
}

/** The schedules archiving cancels, by session, the session first, then with `all` its family: each schedule once. */
export function archiveCancels(e: Entry, all: boolean): { entry: Entry; schedules: Entry["pending"] }[] {
	const seen = new Set<string>();
	return [e, ...(all ? openDescendants(m.entries.values(), e.id) : [])].flatMap((entry) => {
		const schedules = entry.pending.filter((p) => !seen.has(p.id));
		for (const p of schedules) seen.add(p.id);
		return schedules.length > 0 ? [{ entry, schedules }] : [];
	});
}

export function pickerMode(): Choosing | null {
	return m.mode.kind === "picker" ? m.mode.picker : null;
}

export function settingsPane(): SettingsPane | null {
	return m.mode.kind === "settings" ? m.mode.pane : null;
}

/** Leaves the mode it's in for `next`. */
/** A mode takes keys, so one opened while the Stage has the keyboard brings it to the roster. */
function enter(next: Mode): void {
	leave();
	m.mode = next;
	if (m.focus === "stage") afterCommit(() => void panes.showRoster(true));
}

/**
 * Back to the roster, abandoning what the mode was doing: the filter keeps its query, a prompt or picker closes
 * unanswered, and Settings saves what its editor holds.
 */
function leave(): void {
	const was = m.mode;
	m.mode = { kind: "roster" };
	if (was.kind === "settings") {
		was.pane.saveProse();
		afterCommit(() => panes.zoomRoster(false));
	}
}

export function dragging(): Drag | null {
	return m.gesture.kind === "drag" ? m.gesture : null;
}

export function query(): string {
	return m.filter.getValue().trim().toLowerCase();
}

/** The query the searcher was last asked to search for. */
let asked = "";

/** Has the searcher search for the filter's query, once it changes. */
function searchFilter(): void {
	const q = m.filter.getValue().trim();
	if (q === asked) return;
	asked = q;
	// What an earlier query found stays until this one's answer replaces it, so the rows don't flicker as keys go in.
	if (q === "") m.found = { query: "", ids: [], total: 0, error: null };
	searcher.postMessage({ query: q } satisfies ToSearcher);
}

/** Why the searcher couldn't search for the filter's query as it stands. */
export function filterError(): string | null {
	return m.found.query === asked ? m.found.error : null;
}

/** How many sessions match the query as it stands, once the searcher has answered it. */
export function filterTotal(): number | null {
	return m.found.query === asked && m.found.error === null ? m.found.total : null;
}

/**
 * A session the search shows: among the searcher's best for the last query it answered, which a key typed since leaves
 * up until its own answer lands; before any, one whose title, Project, branch, or Group holds what's typed.
 */
export function matches(e: Entry): boolean {
	const q = query();
	if (q === "") return true;
	return m.found.query === "" ? filterText(e, groupOf(e)).includes(q) : m.found.ids.includes(e.id);
}

/** A search's rows: the searcher's best first, or, before its first answer, what matches as typed, newest first. */
function searchRows(): Row[] {
	const entries =
		m.found.query === ""
			? [...m.entries.values()].filter(matches).sort((a, b) => b.activityAt - a.activityAt)
			: m.found.ids.flatMap((id) => m.entries.get(id) ?? []);
	return entries.map((e) => flat(e, 0, "search"));
}

function selectFirst(): void {
	const first = rosterRows()[0];
	if (first) m.selectedKey = first.key;
}

/** A blocked, cut-off, failed, errored, or asking session: one waiting on a decision or a rescue from me. A snooze puts a question off. */
export function needsMe(e: Entry): boolean {
	return ["blocked", "cut-off", "failed", "errored", "asking"].includes(stateOf(e)) && !e.snoozed;
}

export function lensOn(): boolean {
	return m.lens !== null;
}

/** A session `lens` is for: one that needs me, or one in its Group, matched by name across Projects. */
function lensFor(lens: Lens, e: Entry): boolean {
	if (lens === null) return true;
	return lens.kind === "needs" ? needsMe(e) : groupOf(e)?.toLowerCase() === lens.name.toLowerCase();
}

/** A session the lens is for. */
export function lensMatches(e: Entry): boolean {
	return lensFor(m.lens, e);
}

/** A session the lens shows: those it's for, and the cursor's own row while the cursor is on it, as an archived one lingers. */
function inLens(e: Entry): boolean {
	return e.id === m.selectedKey || lensMatches(e);
}

export function lensMode(): LensMode | null {
	return m.mode.kind === "lens" ? m.mode : null;
}

export type LensChoice = { label: string; lens: Lens; members: Entry[]; projects: number };

/**
 * What the lens picker offers: every session, the sessions that need me, then each Group, one per name across Projects,
 * with the open sessions each shows. What's typed narrows them by name.
 */
export function lensChoices(): LensChoice[] {
	const open = [...m.entries.values()].filter((e) => e.open);
	const of = (lens: Lens) => open.filter((e) => lensFor(lens, e));
	const groups = new Map<string, string>();
	for (const e of open) {
		const group = groupOf(e);
		if (group !== null && !groups.has(group.toLowerCase())) groups.set(group.toLowerCase(), group);
	}
	const choices: LensChoice[] = [
		{ label: "all sessions", lens: null, members: open, projects: 0 },
		{ label: "needs me", lens: { kind: "needs" }, members: of({ kind: "needs" }), projects: 0 },
		...[...groups.values()]
			.sort((a, b) => a.localeCompare(b))
			.map((name): LensChoice => {
				const members = of({ kind: "group", name });
				return { label: name, lens: { kind: "group", name }, members, projects: new Set(members.map((e) => e.project)).size };
			}),
	];
	const typed = lensMode()?.input.getValue().trim().toLowerCase() ?? "";
	return typed === "" ? choices : choices.filter((c) => c.label.toLowerCase().includes(typed));
}

const sameLens = (a: Lens, b: Lens) =>
	a === null || b === null
		? a === b
		: a.kind === "needs"
			? b.kind === "needs"
			: b.kind === "group" && a.name.toLowerCase() === b.name.toLowerCase();

/** f: the picker opens on the lens in effect, or, with none, on the cursor's Group, so f ⏎ shows it. */
function openLens(): void {
	const input = new Input({ prompt: "/ ", placeholder: "filter", placeholderStyle: gray });
	input.focused = m.filter.focused;
	const row = selected();
	const group = row?.kind === "header" ? row.group : row?.kind === "session" ? groupOf(row.entry) : null;
	const want: Lens = m.lens ?? (group === null ? null : { kind: "group", name: group });
	enter({ kind: "lens", choice: 0, input });
	(lensMode() as LensMode).choice = Math.max(
		0,
		lensChoices().findIndex((c) => sameLens(c.lens, want)),
	);
}

/** The roster narrows to `lens`; a cursor it leaves outside goes to its first session. */
function setLens(lens: Lens): void {
	m.lens = lens;
	const on = m.entries.get(m.selectedKey);
	if (on && lensOn() && !lensMatches(on)) {
		const first = rosterRows().find((row) => row.kind === "session" && row.key !== on.id);
		m.selectedKey = first?.key ?? "";
	}
}

export function rosterRows(): Row[] {
	if (query() !== "") return searchRows();
	const rows: Row[] = [];
	const all = [...m.entries.values()].filter(inLens);
	const lingers = (e: Entry) => !e.open && e.id === m.lingering && e.id === m.selectedKey;
	const open = all.filter((e) => e.open || lingers(e));
	const sectionHere = (e: Entry) => (lingers(e) ? (e.operator ? "operators" : "open") : sectionOf(e));
	// A session nests under its parent when they share a bucket. Siblings, and families, go by the newest activity
	// anywhere beneath them, so a busy grandchild brings its whole line up.
	const pushFamilies = (members: Entry[], depth: number, header: string) => {
		const here = new Set(members.map((e) => e.id));
		const kids = new Map<string, Entry[]>();
		const roots: Entry[] = [];
		for (const e of members) {
			if (e.parentId === null || !here.has(e.parentId)) {
				roots.push(e);
				continue;
			}
			const siblings = kids.get(e.parentId);
			if (siblings) siblings.push(e);
			else kids.set(e.parentId, [e]);
		}
		const latest = new Map<string, number>();
		const latestOf = (e: Entry): number => {
			let at = latest.get(e.id);
			if (at === undefined) {
				at = Math.max(e.activityAt, ...(kids.get(e.id) ?? []).map(latestOf));
				latest.set(e.id, at);
			}
			return at;
		};
		const newest = (a: Entry, b: Entry) => latestOf(b) - latestOf(a);
		const tree = (e: Entry, nest: Nest | null): { entry: Entry; nest: Nest | null }[] => {
			const children = (kids.get(e.id) ?? []).sort(newest);
			const continues = nest ? [...nest.continues, !nest.last] : [];
			return [{ entry: e, nest }, ...children.flatMap((c, i) => tree(c, { continues, last: i === children.length - 1 }))];
		};
		for (const root of roots.sort(newest)) {
			const placed = tree(root, null);
			for (let i = 0; i < placed.length; ) {
				const { entry, nest } = placed[i] as { entry: Entry; nest: Nest | null };
				const level = levelOf(nest);
				let end = i + 1;
				while (end < placed.length && levelOf((placed[end] as { nest: Nest | null }).nest) > level) end++;
				const family = placed.slice(i + 1, end).map((p) => {
					const at = p.nest as Nest;
					return { entry: p.entry, nest: { continues: at.continues.slice(level), last: at.last } };
				});
				const folded = family.length > 0 && m.collapsed.has(foldKey(entry.id));
				rows.push({ kind: "session", key: entry.id, entry, depth, header, nest, family, folded });
				i = folded ? end : i + 1;
			}
		}
	};
	const pushGroups = (list: Entry[], depth: number, parent: string) => {
		for (const [project, members] of groupByProject(list)) {
			const key = `${parent}:${project}`;
			const collapsed = m.collapsed.has(key);
			rows.push({ kind: "header", key, projectKey: key, project, group: null, cwd: project, count: members.length, depth, collapsed });
			if (collapsed) continue;
			// Groups sit beneath the Project, ahead of its sessions in none.
			const buckets = new Map<string, Entry[]>();
			const loose: Entry[] = [];
			for (const e of members) {
				const group = groupOf(e);
				if (group === null) loose.push(e);
				else buckets.set(group, [...(buckets.get(group) ?? []), e]);
			}
			const sorted = [...buckets.entries()].sort(([a], [b]) => a.localeCompare(b));
			for (const [group, inside] of sorted) {
				const subKey = `${key}:${groupKey(group)}`;
				const subCollapsed = m.collapsed.has(subKey);
				const cwd = (inside[0] as Entry).cwd;
				rows.push({
					kind: "header",
					key: subKey,
					projectKey: key,
					project,
					group,
					cwd,
					count: inside.length,
					depth: depth + 1,
					collapsed: subCollapsed,
				});
				if (!subCollapsed) pushFamilies(inside, depth + 1, subKey);
			}
			pushFamilies(loose, depth, key);
		}
	};
	const narrowed = lensOn();
	const section = (key: SectionKey, label: string, count: number) => {
		// A lens leaves out the sections it empties.
		if (narrowed && count === 0) return false;
		const expanded = m.expanded.has(key);
		rows.push({ kind: "section", key, label, count, expanded });
		return expanded;
	};
	const operators = open.filter((e) => e.operator && !e.snoozed).sort((a, b) => b.activityAt - a.activityAt);
	if (section("operators", "Operators", operators.length)) {
		for (const e of operators) rows.push(flat(e, 0, "operators"));
	}
	pushGroups(
		open.filter((e) => sectionHere(e) === "open"),
		0,
		"open",
	);
	const idle = open.filter((e) => sectionHere(e) === "inactive");
	if (idle.length > 0 && section("inactive", "Inactive", idle.length)) pushGroups(idle, 1, "inactive");
	// Soonest to wake first; one waiting on a message has no time, so it comes last.
	const resting = open
		.filter((e) => e.snoozed)
		.sort(
			(a, b) => (a.snoozedUntil ?? Number.POSITIVE_INFINITY) - (b.snoozedUntil ?? Number.POSITIVE_INFINITY) || b.activityAt - a.activityAt,
		);
	if (resting.length > 0 && section("snoozed", "Snoozed", resting.length)) {
		for (const e of resting) rows.push(flat(e, 0, "snoozed"));
	}
	const archived = all.filter((e) => !e.open && !lingers(e)).sort((a, b) => archivedKey(b) - archivedKey(a));
	if (section("archived", "Archived", archived.length)) {
		for (const e of archived) rows.push(flat(e, 0, "archived"));
	}
	return rows;
}

/** The cursor follows the selected key through reorders; if that row vanished, it stays at the same index. */
/** The cursor's index in rows, without moving anything: what a frame and `deck state` show. */
export function cursorIndex(rows: Row[]): number {
	if (rows.length === 0) return -1;
	let index = rows.findIndex((r) => r.key === m.selectedKey);
	if (index === -1 && m.selectedKey === "") {
		// Nothing chosen yet: land on the first session past the Operators, and don't settle on a section before the first
		// snapshot fills in.
		index = rows.findIndex((r) => r.kind === "session" && !r.entry.operator);
		if (index === -1) index = rows.findIndex((r) => r.kind === "session");
		if (index === -1)
			return Math.max(
				0,
				rows.findIndex((r) => r.kind !== "section" || r.key !== "operators"),
			);
	}
	if (index === -1) index = Math.min(m.lastIndex, rows.length - 1);
	return index;
}

/** Settles the cursor on a row of rows, once there are sessions to settle on, and returns its index. */
function resolveCursor(rows: Row[]): number {
	const index = cursorIndex(rows);
	if (index < 0 || (!rows.some((r) => r.kind === "session") && m.selectedKey === "")) return index;
	m.selectedKey = (rows[index] as Row).key;
	m.lastIndex = index;
	// Left by any means, a lingering row is in Archived for good, even when the cursor comes back to it there.
	if (m.lingering !== m.selectedKey) m.lingering = null;
	return index;
}

/**
 * What a change leaves to settle: the cursor on a row, a prompt whose row is gone put away, a typed path's completions
 * read, and the Stage on the cursor's session; it stays put while the cursor is on a header, and while a new session
 * starts, until the cursor moves.
 */
function normalize(): void {
	const rows = rosterRows();
	const row = rows[resolveCursor(rows)];
	if (archiving() !== null && !rows.some((r) => r.key === archiving())) leave();
	if (pickerMode()?.mode === "add") addRows();
	if (row?.kind !== "session" || row.entry.id === m.stage.staged || (m.stage.staged === null && newLaunch() && m.stage.holdForNew)) return;
	stageSession(row.entry.id);
}

function selected(): Row | undefined {
	const rows = rosterRows();
	return rows[cursorIndex(rows)];
}

export function cursorEntry(): Entry | null {
	const row = selected();
	return row?.kind === "session" ? row.entry : null;
}

function input(data: string): void {
	if (isKeyRelease(data)) return;
	// A key reaches the roster only while its pane has the keyboard, ahead of the focus hook saying so.
	focusOn(rosterPane);
	const peek = m.mode.kind === "roster" ? m.peek.settled : null;
	const binding = bindingFor(keymap(), data);
	let command = binding?.command;
	if (peek && command?.kind === "row") command = { ...command, row: peek.id };
	if (peek && command?.kind === "activate" && command.enter) command = { kind: "row", act: "focus", row: peek.id };
	m.hover = null;
	m.pointer = null;
	m.peek.byKeys = false;
	syncPeek(null);
	panes.keyAt = performance.now();
	frame.keyAt = panes.keyAt;
	// A key puts the toasts away, all but a stopped worker's: the Deck can't go on without it.
	m.toasts = m.toasts.filter((t) => t.until === Number.POSITIVE_INFINITY);
	const settings = settingsPane();
	if (settings) {
		settings.handleInput(data);
		return;
	}
	if (command) run(command);
	else if (!binding && typing()) run({ kind: "type", data });
}

/** Whether the mode has a field that takes the keys its keymap doesn't. */
function typing(): boolean {
	const choosing = pickerMode();
	const moving = moveMode();
	const movingTyping =
		moving !== null &&
		((moving.step.kind === "fork" && moving.step.field === "name") || moving.step.kind === "checkout" || moving.step.kind === "rebranch");
	return filtering() || nameMode() !== null || lensMode() !== null || movingTyping || (choosing !== null && !choosing.confirm);
}

/** Every key, click, prefix key, and button ends here. */
function run(c: Command): void {
	switch (c.kind) {
		case "step":
			stepMode(c.by);
			break;
		case "choose":
			choose(c.index);
			break;
		case "cancel":
			cancel();
			break;
		case "type":
			typeInto(c.data);
			break;
		case "activate":
			activate(c.enter);
			break;
		case "unfold":
			if (c.open) right();
			else left();
			break;
		case "select":
			select(c.key, c.index);
			break;
		case "fold": {
			const row = rosterRows().find((r): r is SessionRow => r.kind === "session" && r.key === c.id);
			if (row) setFolded(row, !row.folded);
			break;
		}
		case "moveSession":
			moveSession(c.by);
			break;
		case "row":
			act(c.act, c.row === null ? selected() : rosterRows().find((r) => r.key === c.row));
			break;
		case "archiveAnswer":
			finishArchiving(c.all, c.deleteWorktree);
			break;
		case "moveAction":
			runMoveAction(c.action);
			break;
		case "moveToggle":
			toggleMoveField(c.field);
			break;
		case "moveField":
			cycleMoveField(c.by);
			break;
		case "moveSubmit":
			submitMove();
			break;
		case "history":
			goHistory(c.step);
			break;
		case "reveal":
			reveal(c.id);
			break;
		case "filter":
			enter({ kind: "filter" });
			break;
		case "clearFilter":
			if (filtering()) leave();
			m.filter.setValue("");
			searchFilter();
			break;
		case "openLens":
			openLens();
			break;
		case "needsLens":
			setLens(m.lens?.kind === "needs" ? null : { kind: "needs" });
			break;
		case "clearLens":
			setLens(null);
			break;
		case "addDir":
			openPicker("add", null, null);
			break;
		case "menu":
			toggleMenu();
			break;
		case "complete":
			complete();
			break;
		case "remove":
			askRemove();
			break;
		case "view": {
			const e = m.stage.staged === null ? undefined : m.entries.get(m.stage.staged);
			if (e) showView(e, c.view);
			break;
		}
		case "shell":
			toggleShell();
			break;
		case "details":
			m.details.expanded = !m.details.expanded;
			m.details.top = 0;
			break;
		case "detailScroll":
			if (frame.details) m.details.top = Math.max(0, Math.min(frame.details.total - frame.details.height, m.details.top + c.by));
			break;
		case "dismissPeek":
			m.peek.dismissed = m.peek.settled?.id ?? null;
			m.peek.byKeys = false;
			syncPeek(null);
			break;
		case "roster":
			if (c.to === "hide") {
				if (!settingsPane()) afterCommit(() => void panes.hideRoster());
			} else afterCommit(() => void panes.showRoster(c.to === "focus"));
			break;
		case "settings":
			openSettings();
			break;
		case "config":
			afterCommit(() => openConfig(c.line));
			break;
		case "help":
			afterCommit(() => void showHelp());
			break;
		case "quit":
			afterCommit(quit);
			break;
	}
}

/** A row's own command, from its key on the cursor's row, its Peek's buttons, or a prefix key. */
function act(act: RowAct, row: Row | undefined): void {
	switch (act) {
		case "focus":
			if (row?.kind === "session") {
				reveal(row.entry.id);
				focusEntry(row.entry);
			}
			break;
		case "wake":
			wakeRow(row);
			break;
		case "stop":
			stopRow(row);
			break;
		case "reload":
			reloadRow(row);
			break;
		case "archive":
			toggleArchived(row);
			break;
		case "snooze":
			toggleSnooze(row);
			break;
		case "unseen":
			toggleUnseen(row);
			break;
		case "parent":
			toParent(row);
			break;
		case "copyOpen":
			copy(true, row);
			break;
		case "copyMention":
			copy(false, row);
			break;
		case "new":
			newAt(row);
			break;
		case "group":
			startNaming(row);
			break;
		case "move":
			startMove(row);
			break;
	}
}

/** The mode's highlight moves by `by`: the cursor, or a prompt's, picker's, or menu's choice. */
function stepMode(by: number): void {
	const mode = m.mode;
	if (mode.kind === "roster" || mode.kind === "filter") move(by);
	else if (mode.kind === "snooze") mode.choice = Math.max(0, Math.min(SNOOZE_CHOICES.length - 1, mode.choice + by));
	else if (mode.kind === "name") mode.choice = Math.max(0, Math.min(nameChoices().length - 1, mode.choice + by));
	else if (mode.kind === "lens") mode.choice = Math.max(0, Math.min(lensChoices().length - 1, mode.choice + by));
	else if (mode.kind === "move") {
		const step = mode.step;
		if (step.kind === "menu" && mode.ctx) {
			const count = moveMenuItems(mode.ctx).length;
			step.choice = Math.max(0, Math.min(count - 1, step.choice + by));
		} else if (step.kind === "fork") {
			cycleMoveField(by >= 0 ? 1 : -1);
		} else if (step.kind === "checkout") {
			const count = checkoutBranchChoices().length;
			step.choice = Math.max(0, Math.min(Math.max(0, count - 1), step.choice + by));
		} else if (step.kind === "merge" && mode.ctx) {
			const options = mergeOptions(mode.ctx);
			const enabled = options.flatMap((o, i) => (o.disabled ? [] : [i]));
			const pos = enabled.indexOf(step.choice);
			if (pos >= 0) step.choice = enabled[Math.max(0, Math.min(enabled.length - 1, pos + by))] ?? step.choice;
		}
	} else if (mode.kind === "picker") {
		const choosing = mode.picker;
		if (choosing.confirm) return;
		if (choosing.menu) {
			choosing.menu.cursor = Math.max(0, Math.min(menuPresets(choosing.menu.query).length - 1, choosing.menu.cursor + by));
			return;
		}
		const first = choosing.mode === "pick" ? 0 : -1;
		const count = choosing.mode === "pick" ? pickRows().length : addRows().length;
		choosing.choice = Math.max(first, Math.min(count - 1, choosing.choice + by));
	}
}

/** ⏎, or a click on a choice: what the mode's choice does. */
function choose(index: number | null): void {
	const mode = m.mode;
	if (mode.kind === "filter") leave();
	else if (mode.kind === "snooze") {
		const choice = SNOOZE_CHOICES[index ?? mode.choice];
		if (choice) finishSnooze(choice.snooze);
	} else if (mode.kind === "name") {
		const choice = nameChoices()[index ?? mode.choice];
		if (choice) finishNaming(choice.name);
	} else if (mode.kind === "lens") {
		const choice = lensChoices()[index ?? mode.choice];
		if (!choice) return;
		leave();
		setLens(choice.lens);
	} else if (mode.kind === "move") {
		const step = mode.step;
		if (step.kind === "menu" && mode.ctx) {
			const item = moveMenuItems(mode.ctx)[index ?? step.choice];
			if (item) runMoveAction(item.action);
		} else if (step.kind === "checkout") {
			if (index !== null) step.choice = index;
			submitMove();
		} else if (step.kind === "merge" && mode.ctx) {
			const opt = mergeOptions(mode.ctx)[index ?? step.choice];
			if (opt && !opt.disabled) {
				step.choice = index ?? step.choice;
				submitMove();
			}
		} else {
			submitMove();
		}
	} else if (mode.kind === "picker") {
		const choosing = mode.picker;
		if (choosing.confirm) finishRemove(true);
		else if (choosing.menu) {
			const preset = menuPresets(choosing.menu.query)[index ?? choosing.menu.cursor];
			if (preset !== undefined) choosePreset(preset);
		} else {
			if (index !== null) choosing.choice = index;
			pickerEnter();
		}
	}
}

/** esc, or a ✕: the mode backs out a step. */
function cancel(): void {
	const mode = m.mode;
	if (mode.kind === "filter") {
		m.filter.setValue("");
		searchFilter();
		leave();
	} else if (mode.kind === "name" || mode.kind === "snooze" || mode.kind === "lens") leave();
	else if (mode.kind === "archive") finishArchiving(null);
	else if (mode.kind === "move") {
		if (mode.step.kind === "menu") leave();
		else mode.step = { kind: "menu", choice: 0 };
	} else if (mode.kind === "picker") {
		const choosing = mode.picker;
		if (choosing.confirm) finishRemove(false);
		else if (choosing.menu) choosing.menu = null;
		else if (choosing.mode === "add" && choosing.opened === "pick") {
			choosing.mode = "pick";
			choosing.choice = pickRows().length - 1;
		} else closePicker();
	}
}

/** A key into the mode's field. */
function typeInto(data: string): void {
	const naming = nameMode();
	const choosing = pickerMode();
	const picking = lensMode();
	const moving = moveMode();
	if (moving) {
		if (moving.step.kind === "fork" && moving.step.field === "name") {
			moving.step.input.handleInput(data);
		} else if (moving.step.kind === "checkout") {
			moving.step.input.handleInput(data);
			moving.step.choice = 0;
		} else if (moving.step.kind === "rebranch") {
			moving.step.input.handleInput(data);
		}
		return;
	}
	if (picking) {
		picking.input.handleInput(data);
		picking.choice = 0;
	} else if (filtering()) {
		m.filter.handleInput(data);
		searchFilter();
		selectFirst();
	} else if (naming) {
		const before = naming.input.getValue();
		naming.input.handleInput(data);
		const refused = unnameable(naming.input.getValue());
		if (refused.length > 0) {
			naming.input.setValue(before);
			toast(`a Group's name can't hold ${refused.map((char) => JSON.stringify(char)).join(" ")}`, "info");
		}
		naming.choice = 0;
	} else if (choosing?.menu) {
		const menu = choosing.menu;
		const k = decodePrintableKey(data) ?? data;
		if (matchesKey(data, "backspace")) menu.query = menu.query.slice(0, -1);
		else if (k.length === 1 && k >= " ") menu.query += k;
		else return;
		menu.cursor = 0;
	} else if (choosing?.mode === "pick") {
		m.search.handleInput(data);
		const typed = m.search.getValue();
		// A path typed into the search is an add.
		if (typed.startsWith("/") || typed.startsWith("~")) {
			choosing.mode = "add";
			m.path.setValue(typed);
			m.search.setValue("");
			choosing.choice = typedChoice(typed);
			return;
		}
		choosing.choice = bestMatch();
	} else if (choosing) {
		m.path.handleInput(data);
		choosing.choice = typedChoice(m.path.getValue());
	}
}

/** A click on a row: the cursor goes there, and it acts as ⏎ does. Picking a session clears any search. */
function select(key: string, index: number): void {
	if (filtering()) leave();
	const row = rosterRows().find((r) => r.key === key);
	if (!row) return;
	m.selectedKey = key;
	m.lastIndex = index;
	m.stage.holdForNew = false;
	if (isHeader(row)) toggle(row);
	else focusEntry(row.entry);
}

/** The click target under a point, as of the last render. */
function targetAt(p: { x: number; y: number } | null): ClickTarget | undefined {
	return p ? frame.targets.find((t) => t.y === p.y && p.x >= t.from && p.x < t.to) : undefined;
}

function press(p: { x: number; y: number }): ClickTarget | undefined {
	const target = targetAt(p);
	m.gesture = target ? { kind: "press", target } : { kind: "none" };
	return target;
}

/** The button a click lands on: the one under its press. */
function clicked(): ClickTarget | null {
	const target = m.gesture.kind === "press" ? m.gesture.target : null;
	m.gesture = { kind: "none" };
	return target;
}

function mouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
	const last = m.pointer;
	// A control under the pointer lights up, wherever it is.
	let relit = false;
	// tmux selects the pane before it hands over a press, ahead of the focus hook saying so.
	if (event.type === "press" && event.button === "left") focusOn(rosterPane);
	const settings = settingsPane();
	if (settings) return settings.handleMouse(event);
	if (event.type === "move") {
		screen.pointerAway();
		const before = targetAt(m.pointer);
		m.pointer = { x: event.x, y: event.y };
		m.peek.dismissed = null;
		if (m.peek.settled) expirePeek();
		relit = targetAt(m.pointer) !== before;
	}
	// Anything but motion, a press among them, is on the row under the pointer, whatever it was on its way to.
	else if (m.peek.aimRest) endAim();
	// A prompt answers to its own buttons, never the rows underneath it.
	if (archiving() !== null || nameMode() || snoozeMode() || lensMode() || moveMode()) {
		if (event.type === "move") return { handled: true, render: relit };
		if (event.type === "wheel" && archiving() === null) run({ kind: "step", by: Math.sign(event.wheelDelta ?? 0) });
		else if (event.button === "left" && event.type === "press") press(event);
		else if (event.button === "left" && event.type === "click") {
			const target = clicked();
			if (target?.command) run(target.command);
		}
		return { handled: true, render: true };
	}
	const choosing = pickerMode();
	if (choosing) {
		const listRow = frame.pickerTop + event.y - frame.pickerListY;
		if (event.type === "move") {
			if (choosing.confirm || choosing.menu || event.y < frame.pickerListY || event.y >= frame.pickerListY + frame.listHeight)
				return { handled: true, render: relit };
			const count = choosing.mode === "pick" ? pickRows().length : addRows().length;
			if (listRow < count && listRow !== choosing.choice) {
				choosing.choice = listRow;
				return { handled: true, render: true };
			}
			return { handled: true, render: relit };
		}
		if (event.type === "wheel") run({ kind: "step", by: Math.sign(event.wheelDelta ?? 0) });
		else if (event.button === "left" && event.type === "press") press(event);
		else if (event.button === "left" && event.type === "click") {
			const target = clicked();
			if (target?.command) run(target.command);
			else if (!target && choosing.menu) choosing.menu = null;
		}
		return { handled: true, render: true };
	}
	if (event.type === "move") {
		const on = frame.over.find((o) => event.x >= o.x && event.x < o.x + o.width && event.y >= o.y && event.y < o.y + o.view.lines.length);
		if (on) {
			if (on.hovers === null || on.hovers === m.hover) return { handled: true, render: relit };
			cancelPendingPeek();
			m.hover = on.hovers;
			return { handled: true, render: true };
		}
		const row = rowAt(event.y);
		const hover = row?.kind === "session" ? row.key : null;
		aimFrom(last);
		if (hover === m.hover) return { handled: true, render: relit };
		if (aimingAtPeek(event)) {
			m.peek.aimRest = setTimeout(() => dispatch(endAim), PEEK_AIM_REST_MS);
			return { handled: true, render: relit };
		}
		m.hover = hover;
		m.peek.aim = null;
		return { handled: true, render: true };
	}
	if (event.type === "wheel") {
		run({ kind: frame.details && event.y >= frame.details.y ? "detailScroll" : "step", by: Math.sign(event.wheelDelta ?? 0) });
		return { handled: true };
	}
	if (event.button !== "left") return undefined;
	// Clicking the roster focuses it, and its focus hook can re-render the legend before the release: the target is the
	// one under the press.
	if (event.type === "press") {
		const target = press(event);
		const row = rowAt(event.y);
		if (target || row?.kind !== "session" || !row.entry.open || row.entry.operator) return undefined;
		m.gesture = { kind: "drag", id: row.entry.id, moved: false, drop: null };
		return { capture: true };
	}
	const drag = dragging();
	if (event.type === "drag" && drag) {
		const e = m.entries.get(drag.id);
		drag.moved = true;
		drag.drop = e ? dropAt(event.y, e) : null;
		return { handled: true };
	}
	if (event.type === "release" && drag) {
		finishDrag(event.y);
		return { handled: true, render: true };
	}
	if (event.type !== "click") return undefined;
	const target = clicked();
	if (target) {
		if (target.command) run(target.command);
		return { handled: true };
	}
	const row = rowAt(event.y);
	if (!row) return undefined;
	run({ kind: "select", key: row.key, index: rosterRows().findIndex((r) => r.key === row.key) });
	return { handled: true };
}

/**
 * Where a Peek belongs: beside the row under the pointer, else, after a navigation key, beside the cursor's while the
 * roster has the keyboard. Only a session's row on screen has one.
 */
export function peekSpot(rows: Row[], index: number): PeekSpot | null {
	if (
		panes.rosterHidden ||
		panes.narrow ||
		pickerMode() ||
		nameMode() ||
		snoozeMode() ||
		lensMode() ||
		dragging() ||
		archiving() !== null ||
		settingsPane()
	)
		return null;
	const spot = (i: number, source: "pointer" | "cursor"): PeekSpot | null => {
		const row = rows[i];
		if (row?.kind !== "session" || i < frame.scrollTop || i >= frame.scrollTop + frame.listHeight) return null;
		if (source === "cursor" && row.entry.activity === "blocked") return null;
		return { id: row.key, source, y: frame.listTop + i - frame.scrollTop };
	};
	if (m.hover !== null)
		return spot(
			rows.findIndex((r) => r.key === m.hover),
			"pointer",
		);
	return m.peek.byKeys && m.focus === "roster" ? spot(index, "cursor") : null;
}

/** Notes where the pointer last was on the Peek's row, and ends a rest on its way into the Peek: it's moving again. */
function aimFrom(last: { x: number; y: number } | null): void {
	cancelAimRest();
	const spot = m.peek.settled;
	if (!spot || m.hover !== spot.id || last?.y !== spot.y) return;
	const before = m.peek.aim;
	m.peek.aim = { id: spot.id, ...last, across: before?.id === spot.id && last.x > before.x };
}

/**
 * Whether the pointer is on its way from the Peek's row into the Peek, as a submenu's safe triangle sees it: inside the
 * triangle from where it left the row to the Peek's far corner at the divider, on the side of the row the Peek hangs
 * on. Off the row it crosses other rows, headers, and empty roster, none of which take the hover while it's in there.
 * A cell counts when the triangle's edge passes through it. Straight down from the row is on the way only for a pointer
 * that was moving across it: one whose last cell on the row and first off it share a column.
 */
function aimingAtPeek(p: { x: number; y: number }): boolean {
	const spot = m.peek.settled;
	const aim = m.peek.aim;
	const peek = frame.wanted.floats.find((o) => o.id === "peek" && o.about === spot?.id);
	if (!spot || !peek || aim?.id !== spot.id || m.hover !== spot.id || p.x < aim.x || p.x >= peek.x) return false;
	const bottom = peek.y + peek.view.lines.length - 1;
	// Rows from the row to the Peek's far corner: down for one that opens below its row, up for one above it.
	const depth = bottom - aim.y > aim.y - peek.y ? bottom - aim.y : peek.y - aim.y;
	const off = (p.y - aim.y) * Math.sign(depth);
	if (off <= 0) return false;
	if (p.x === aim.x) return off === 1 && aim.across;
	return off <= (Math.abs(depth) * (p.x - aim.x)) / (peek.x - aim.x) + 0.5;
}

/** The pointer rested on its way into the Peek, or clicked: the row under it, if any, takes the hover. */
function endAim(): void {
	cancelAimRest();
	m.peek.aim = null;
	const row = m.pointer && rowAt(m.pointer.y);
	m.hover = row?.kind === "session" ? row.key : null;
}

function rowAt(y: number): Row | undefined {
	if (frame.promptGap && y >= frame.promptGap.at) {
		if (y < frame.promptGap.at + frame.promptGap.rows) return undefined;
		y -= frame.promptGap.rows;
	}
	if (y < frame.listTop || y >= frame.listTop + frame.listHeight) return undefined;
	return rosterRows()[frame.scrollTop + (y - frame.listTop)];
}

function move(delta: number): void {
	m.peek.byKeys = true;
	const from = stepFrom(delta);
	const rows = rosterRows();
	if (rows.length === 0) return;
	const next = Math.max(0, Math.min(rows.length - 1, from));
	m.selectedKey = (rows[next] as Row).key;
	m.lastIndex = next;
	m.stage.holdForNew = false;
}

/**
 * Where a step of delta from the cursor lands. Off a lingering row, which goes to Archived as the cursor leaves, it
 * counts as if that row were gone already: the row below has taken its place.
 */
function stepFrom(delta: number): number {
	const rows = rosterRows();
	const index = resolveCursor(rows);
	const row = rows[index];
	if (row?.kind !== "session" || row.entry.open || row.entry.id !== m.lingering) return index + delta;
	m.lingering = null;
	return delta > 0 ? index + delta - 1 : index + delta;
}

/** Moves to the next session row in that direction, if there is one. */
function moveSession(delta: number): void {
	const from = stepFrom(delta);
	const rows = rosterRows();
	for (let i = from; i >= 0 && i < rows.length; i += delta) {
		const row = rows[i] as Row;
		if (row.kind !== "session") continue;
		m.selectedKey = row.key;
		m.lastIndex = i;
		m.stage.holdForNew = false;
		return;
	}
}

function activate(enter: boolean): void {
	const row = selected();
	if (!row) return;
	if (row.kind !== "session") toggle(row);
	else if (enter) focusEntry(row.entry);
	else setFolded(row, !row.folded);
}

/** ⏎: wake it if needed and focus it at once, clearing any search; a session still starting holds the keyboard on its loading card. */
function focusEntry(e: Entry): void {
	if (m.filter.getValue() !== "") {
		if (filtering()) leave();
		m.filter.setValue("");
		searchFilter();
		reveal(e.id);
	}
	stageSession(e.id);
	if (!e.live) wake(e.id, true);
	afterCommit(() => void panes.focusStage());
}

function right(): void {
	const row = selected();
	if (!row) return;
	if (row.kind === "session" && row.folded) setFolded(row, false);
	else if (row.kind === "session") focusEntry(row.entry);
	else setExpanded(row, true);
}

function left(): void {
	const row = selected();
	if (row?.kind === "session") setFolded(row, true);
	else if (row) setExpanded(row, false);
}

/** The actions below act on the cursor's row unless given one: a Peek's buttons act on its row, wherever the cursor is. */
function wakeRow(row = selected()): void {
	const e = row?.kind === "session" ? row.entry : null;
	if (!e) return;
	if (e.live) toast("already running", "info");
	else if (e.provisional) toast("already starting", "info");
	else wake(e.id, false);
}

/** R: restarts its harness on the same conversation, so it reads its configuration afresh, and has it carry on. */
function reloadRow(row = selected()): void {
	const e = row?.kind === "session" ? row.entry : null;
	if (!e) return;
	if (!e.open) toast("archived: unarchive it first", "info");
	else if (e.provisional) toast("nothing to reload before the first prompt", "info");
	else reload(e.id);
}

/**
 * x: the counterpart to w. Frees the process and keeps the session open; any unsent prompt is saved as a draft. One
 * still starting is called off, its harness closed, so one that never registers doesn't hold it as starting.
 */
function stopRow(row = selected()): void {
	const e = row?.kind === "session" ? row.entry : null;
	if (!e) return;
	if (!stoppable(e)) {
		toast("dormant", "info");
		return;
	}
	const host = e.starting?.host;
	if (e.provisional && host !== undefined) {
		const own = newLaunch();
		if (own?.host === host) launchEnded(own, null);
		post({ type: "callOff", req: nextReq(), host });
		return;
	}
	const launch = launchFor(e.id);
	if (launch) launchEnded(launch, null);
	post({ type: "stop", req: nextReq(), id: e.id });
}

function stoppable(e: Entry): boolean {
	return e.live || launchFor(e.id) !== undefined || e.starting !== null;
}

function promptAnchor(row: Row): { x: number; y: number; row: string } {
	return {
		...(m.pointer ?? { x: 0, y: frame.listTop + rosterRows().findIndex((r) => r.key === row.key) - frame.scrollTop + 1 }),
		row: row.key,
	};
}

/**
 * a: archives or unarchives the session. One that started others still open asks first whether they go too, and one
 * in a linked worktree whether that goes too; then, if any going has schedules, it names them and asks again.
 */
function toggleArchived(row = selected()): void {
	if (row?.kind !== "session" || m.pin) return;
	const e = row.entry;
	if (e.provisional) {
		toast("nothing to archive before the first prompt", "error");
		return;
	}
	const asks = e.worktree !== null || openDescendants(m.entries.values(), e.id).length > 0;
	if (e.open && (asks || e.pending.length > 0)) {
		m.selectedKey = e.id;
		m.hover = null;
		enter({ kind: "archive", at: promptAnchor(row), id: e.id, chosen: asks ? null : { all: false, deleteWorktree: false }, dirty: null });
		if (e.worktree) post({ type: "dirty", id: e.id, worktree: e.worktree });
		return;
	}
	// Only the cursor's own row moving takes the cursor along; archived, it lingers where it is.
	const req = nextReq();
	if (row.key === selected()?.key) {
		m.pin = { index: resolveCursor(rosterRows()), req, answered: false };
		// The cursor's session lingers once archived, and the keyboard comes to the roster to look it over or move on.
		if (e.open) m.lingering = e.id;
		if (e.open && m.focus === "stage") afterCommit(() => void panes.showRoster(true));
	}
	post(e.open ? { type: "archive", req, ids: [e.id] } : { type: "unarchive", req, id: e.id });
}

/** The archive prompt's answer: the session alone, all it started besides, or (null) neither. */
function finishArchiving(all: boolean | null, deleteWorktree = false): void {
	const mode = m.mode;
	const e = mode.kind === "archive" ? m.entries.get(mode.id) : undefined;
	if (mode.kind === "archive" && e && all !== null && mode.chosen === null && archiveCancels(e, all).length > 0) {
		mode.chosen = { all, deleteWorktree };
		return;
	}
	leave();
	if (!e || all === null) return;
	const family = all ? openDescendants(m.entries.values(), e.id) : [];
	// Checked before anything is archived: a session still starting has nothing to archive yet.
	if (family.some(startingNew)) {
		toast("a session it started is still starting: wait for it, or x it", "error");
		return;
	}
	const req = nextReq();
	m.pin = { index: resolveCursor(rosterRows()), req, answered: false };
	m.lingering = e.id;
	post({
		type: "archive",
		req,
		ids: [e.id, ...family.map((d) => d.id)],
		...(deleteWorktree ? { deleteWorktreeFor: e.id } : {}),
	});
}

/** h folds the family under a session; l and space open it again. */
function setFolded(row: SessionRow, folded: boolean): void {
	if (row.family.length === 0) return;
	if (folded) m.collapsed.add(foldKey(row.key));
	else m.collapsed.delete(foldKey(row.key));
}

/** p: to the session that started this one, wherever it is. */
function toParent(row = selected()): void {
	if (row?.kind !== "session") return;
	const parent = parentOf(row.entry);
	if (parent) reveal(parent.id);
	else toast(row.entry.parentId === null ? "you started this one" : "its parent is gone", "info");
}

/** u: marks a session Unseen until I come back to it from another, or takes that mark off. */
function toggleUnseen(row = selected()): void {
	if (row?.kind !== "session") return;
	const e = row.entry;
	if (!e.open) toast("archived; unarchive it first", "info");
	else if (e.provisional) toast("nothing to mark before the first prompt", "error");
	else if (e.snoozed) toast("snoozed; unsnooze it first", "info");
	else {
		if (e.markedUnseen) {
			if (m.stage.marked === e.id) m.stage.marked = null;
		} else if (panes.applied.id === e.id) {
			// Looking at it until now isn't the Visit that clears the mark.
			m.stage.visited = false;
			m.stage.marked = e.id;
		}
		post({ type: "markUnseen", id: e.id, marked: !e.markedUnseen });
		syncVisit();
	}
}

/** s: unsnoozes a snoozed session, or asks how long to snooze an open one. */
function toggleSnooze(row = selected()): void {
	if (row?.kind !== "session" || m.pin) return;
	const e = row.entry;
	if (!e.open) toast("archived; unarchive it first", "info");
	else if (e.provisional) toast("nothing to snooze before the first prompt", "error");
	else if (e.snooze) {
		const req = nextReq();
		if (row.key === selected()?.key) m.pin = { index: resolveCursor(rosterRows()), req, answered: false };
		post({ type: "snooze", req, id: e.id, snooze: "off" });
	} else enter({ kind: "snooze", at: promptAnchor(row), id: e.id, title: displayName(e), choice: 0 });
}

function finishSnooze(snooze: SnoozePreset): void {
	const snoozing = snoozeMode();
	leave();
	if (!snoozing) return;
	// As with archive, the cursor keeps its place rather than following the row into Snoozed.
	const req = nextReq();
	if (selected()?.key === snoozing.id) m.pin = { index: resolveCursor(rosterRows()), req, answered: false };
	post({ type: "snooze", req, id: snoozing.id, snooze });
}

/** Runs on every snapshot; the one that answers `a` puts the cursor back on its row's index. */
function settlePin(): void {
	if (!m.pin?.answered) return;
	const rows = rosterRows();
	const index = Math.min(m.pin.index, rows.length - 1);
	const row = rows[index];
	m.pin = null;
	if (!row) return;
	m.selectedKey = row.key;
	m.lastIndex = index;
}

function copy(command: boolean, row = selected()): void {
	const e = row?.kind === "session" ? row.entry : null;
	if (!e) return;
	if (startingNew(e)) {
		toast("no session to copy before it starts", "info");
		return;
	}
	const text = command ? `swb open ${e.id}` : `@session:${e.id}`;
	afterCommit(
		() =>
			void clip(text).then(
				() => toast(`copied ${text}`, "info"),
				(error: Error) => toast(`copy failed: ${error.message}`, "error"),
			),
	);
}

/**
 * n: the directory picker, on the cursor's directory: a Group header's newest session's, there being no other.
 * Starting there joins its Group.
 */
function newAt(row = selected()): void {
	// On the Operator folder, so Tab picks its harness as anywhere else.
	if ((row?.kind === "section" && row.key === "operators") || (row?.kind === "session" && row.entry.operator)) {
		openPicker("pick", operatorDir(), null);
		return;
	}
	if (!row || row.kind === "section") {
		openPicker("pick", null, null);
		return;
	}
	const group = row.kind === "session" ? groupOf(row.entry) : row.group;
	openPicker("pick", row.kind === "session" ? row.entry.cwd : row.cwd, group);
}

/**
 * m: picks the Group for the session under the cursor, or for every session under the Group header it's on, which
 * merges into an existing Group or renames to a new one.
 */
function startNaming(row = selected()): void {
	const input = new Input({ prompt: "/ ", placeholder: "filter or new Group", placeholderStyle: gray });
	input.focused = m.filter.focused;
	if (row?.kind === "session" && row.entry.operator) toast("Operators don't take Groups", "info");
	else if (row?.kind === "session" && startingNew(row.entry)) toast("nothing to group before it starts", "info");
	else if (row?.kind === "session") {
		const group = groupOf(row.entry);
		const project = row.entry.project;
		enter({
			kind: "name",
			at: promptAnchor(row),
			ids: [row.entry.id],
			renaming: null,
			project,
			title: displayName(row.entry),
			choice: 0,
			input,
		});
		const naming = nameMode() as NameMode;
		naming.choice = Math.max(
			0,
			nameChoices().findIndex((c) => c.name === group),
		);
	} else if (row?.kind === "header" && row.group !== null) {
		const name = row.group;
		const ids = [...m.entries.values()].filter((e) => e.project === row.project && groupOf(e) === name && !startingNew(e)).map((e) => e.id);
		enter({
			kind: "name",
			at: promptAnchor(row),
			ids,
			renaming: { projectKey: row.projectKey },
			project: row.project,
			title: name,
			choice: 0,
			input,
		});
		const naming = nameMode() as NameMode;
		naming.choice = Math.max(
			0,
			nameChoices().findIndex((c) => c.name === name),
		);
	} else toast("g picks a session's Group, or renames a Group", "info");
}

// ── move & worktree menu ────────────────────────────────────────────────

export type MoveMenuItem = {
	action: "dir" | "fork" | "checkout" | "merge" | "rebranch" | "remove";
	label: string;
	dividerBefore?: boolean;
};

export function moveMenuItems(ctx: WorktreeContext): MoveMenuItem[] {
	const parent = ctx.parentBranch ?? "main";
	const items: MoveMenuItem[] = [
		{ action: "dir", label: "Move to directory…" },
		{ action: "fork", label: "Fork to new worktree…" },
		{ action: "checkout", label: "Checkout branch…" },
	];
	if (ctx.isLinked) {
		items.push(
			{ action: "merge", label: `Merge → ${parent}…`, dividerBefore: true },
			{ action: "rebranch", label: "Rebranch…" },
			{ action: "remove", label: `Remove worktree → ${parent}` },
		);
	}
	return items;
}

export type MergeOption = {
	mode: "staged" | "rebase" | "squash";
	key: string;
	label: string;
	note: string;
	disabled: boolean;
};

export function mergeOptions(ctx: WorktreeContext): MergeOption[] {
	const parent = ctx.parentBranch ?? "main";
	return [
		{ mode: "staged", key: "t", label: "Staged", note: "apply without committing", disabled: false },
		{
			mode: "rebase",
			key: "r",
			label: "Rebase",
			note: ctx.dirty ? "requires clean tree" : "fast-forward rebased commits",
			disabled: ctx.dirty,
		},
		{
			mode: "squash",
			key: "q",
			label: "Squash",
			note: ctx.dirty ? "requires clean tree" : `one commit on ${parent}`,
			disabled: ctx.dirty,
		},
	];
}

export function checkoutBranchChoices(): CheckoutBranch[] {
	const moving = moveMode();
	if (moving?.step.kind !== "checkout" || !moving.step.branches) return [];
	const q = moving.step.input.getValue().trim().toLowerCase();
	return q === "" ? moving.step.branches : moving.step.branches.filter((b) => b.name.toLowerCase().includes(q));
}

function startMove(row = selected()): void {
	if (row?.kind !== "session") {
		toast("m moves a session or runs git worktree actions", "info");
		return;
	}
	const e = row.entry;
	if (e.operator) {
		toast("Operator sessions cannot be moved.", "info");
		return;
	}
	if (e.provisional) {
		toast("nothing to move before the first prompt", "error");
		return;
	}
	if (e.live && e.activity !== "idle") {
		toast("turn running: wait for it to complete", "error");
		return;
	}
	enter({ kind: "move", at: promptAnchor(row), id: e.id, ctx: null, step: { kind: "menu", choice: 0 } });
	post({ type: "worktreeContext", id: e.id, cwd: e.cwd });
}

function openMovePicker(e: Entry): void {
	openPicker("pick", e.cwd, null, { id: e.id, cwd: e.cwd });
}

function runMoveAction(action: MoveMenuItem["action"]): void {
	const moving = moveMode();
	if (!moving) return;
	const e = m.entries.get(moving.id);
	if (!e) {
		leave();
		return;
	}
	switch (action) {
		case "dir":
			openMovePicker(e);
			return;
		case "fork": {
			const input = new Input({ prompt: "", placeholder: "new branch name", placeholderStyle: gray });
			input.focused = true;
			moving.step = { kind: "fork", input, clean: false, moveSession: true, field: "name" };
			return;
		}
		case "checkout": {
			const input = new Input({ prompt: "/ ", placeholder: "filter branches", placeholderStyle: gray });
			input.focused = true;
			moving.step = { kind: "checkout", input, choice: 0, moveSession: true, branches: null };
			post({ type: "checkoutBranches", id: e.id, cwd: e.cwd });
			return;
		}
		case "merge":
			moving.step = { kind: "merge", choice: 0 };
			return;
		case "rebranch": {
			const input = new Input({ prompt: "", placeholder: "new branch name", placeholderStyle: gray });
			input.focused = true;
			moving.step = { kind: "rebranch", input };
			return;
		}
		case "remove":
			moving.step = { kind: "remove", preserveBranch: false, force: false };
			return;
	}
}

function cycleMoveField(by: 1 | -1): void {
	const moving = moveMode();
	if (moving?.step.kind !== "fork") return;
	const fields = ["name", "clean", "session"] as const;
	const next = fields[(fields.indexOf(moving.step.field) + by + fields.length) % fields.length] as "name" | "clean" | "session";
	moving.step.field = next;
	moving.step.input.focused = next === "name";
}

function toggleMoveField(field: "clean" | "session" | "preserveBranch" | "force"): void {
	const moving = moveMode();
	if (!moving) return;
	if (moving.step.kind === "fork") {
		if (field === "clean") moving.step.clean = !moving.step.clean;
		else if (field === "session") moving.step.moveSession = !moving.step.moveSession;
	} else if (moving.step.kind === "checkout" && field === "session") {
		moving.step.moveSession = !moving.step.moveSession;
	} else if (moving.step.kind === "remove") {
		if (field === "preserveBranch") moving.step.preserveBranch = !moving.step.preserveBranch;
		else if (field === "force") moving.step.force = !moving.step.force;
	}
}

function submitMove(): void {
	const moving = moveMode();
	if (!moving) return;
	const { id, step, ctx } = moving;
	if (step.kind === "fork") {
		const name = step.input.getValue().trim();
		if (!name) {
			toast("Enter a branch name.", "info");
			return;
		}
		leave();
		post({ type: "wtFork", req: nextReq(), id, name, clean: step.clean, moveSession: step.moveSession });
		return;
	}
	if (step.kind === "checkout") {
		const branch = checkoutBranchChoices()[step.choice];
		if (!branch) {
			toast("No branch selected.", "info");
			return;
		}
		leave();
		post({ type: "wtCheckout", req: nextReq(), id, branch: branch.name, moveSession: step.moveSession });
		return;
	}
	if (step.kind === "merge" && ctx) {
		const opt = mergeOptions(ctx)[step.choice];
		if (!opt || opt.disabled) return;
		leave();
		post({ type: "wtMerge", req: nextReq(), id, mode: opt.mode });
		return;
	}
	if (step.kind === "rebranch") {
		const branch = step.input.getValue().trim();
		if (!branch) {
			toast("Enter a new branch name.", "info");
			return;
		}
		leave();
		post({ type: "wtRebranch", req: nextReq(), id, branch });
		return;
	}
	if (step.kind === "remove") {
		if (ctx?.dirty && !step.force) {
			toast("Uncommitted changes: toggle force (f) to remove.", "info");
			return;
		}
		leave();
		post({ type: "wtRemove", req: nextReq(), id, preserveBranch: step.preserveBranch, force: step.force });
	}
}

/** No Group when nothing is typed, then the Project's Groups matching what is, then a new one unless one matches exactly. */
export function nameChoices(): { label: string; name: string | null }[] {
	const naming = nameMode();
	if (!naming) return [];
	const typed = naming.input.getValue().trim();
	const groups = new Set<string>();
	for (const e of m.entries.values()) {
		const group = groupOf(e);
		if (e.open && e.project === naming.project && group !== null) groups.add(group);
	}
	const out: { label: string; name: string | null }[] = typed === "" ? [{ label: "(no Group)", name: null }] : [];
	for (const name of [...groups].sort((a, b) => a.localeCompare(b)))
		if (name.toLowerCase().includes(typed.toLowerCase())) out.push({ label: name, name });
	if (typed !== "" && !groups.has(typed)) out.push({ label: `+ new "${typed}"`, name: typed });
	return out;
}

function finishNaming(name: string | null): void {
	const naming = nameMode();
	leave();
	if (!naming) return;
	setGroup(naming.ids, name);
	// A renamed Group's header moves to its new key, and the cursor goes with it.
	if (naming.renaming) m.selectedKey = name === null ? naming.renaming.projectKey : `${naming.renaming.projectKey}:g:${name}`;
}

function dropAt(y: number, e: Entry): Drop {
	if (y < frame.listTop || y >= frame.listTop + frame.listHeight) return null;
	const rows = rosterRows();
	const row = rows[frame.scrollTop + (y - frame.listTop)];
	if (!row || row.kind === "section") return null;
	const header = row.kind === "header" ? row : rows.find((r): r is HeaderRow => r.kind === "header" && r.key === row.header);
	if (!header || header.project !== e.project) return null;
	return { header, name: header.group };
}

/** Lands a drag: into the Group under the pointer, out of any on its Project, or nowhere. */
function finishDrag(y: number): void {
	const drag = dragging();
	m.gesture = { kind: "none" };
	const e = drag && m.entries.get(drag.id);
	if (!e || !drag.moved) return;
	if (startingNew(e)) {
		toast("nothing to group before it starts", "info");
		return;
	}
	const drop = dropAt(y, e);
	if (!drop) toast("not a place for it; nothing moved", "info");
	else if (drop.name !== groupOf(e)) setGroup([e.id], drop.name);
}

function toggle(row: Row): void {
	setExpanded(row, isCollapsed(row));
}

function setExpanded(row: Row, expanded: boolean): void {
	if (row.kind === "header") {
		if (expanded) m.collapsed.delete(row.key);
		else m.collapsed.add(row.key);
	} else if (row.kind === "section") {
		if (expanded) m.expanded.add(row.key);
		else m.expanded.delete(row.key);
	}
}

/** Opens the directory picker: on the directory `from`, straight into adding one, or to move an existing session. */
function openPicker(
	mode: "pick" | "add",
	from: string | null,
	group: string | null,
	moveTarget: { id: string; cwd: string } | null = null,
): void {
	m.search.setValue("");
	m.path.setValue("");
	frame.pickerTop = 0;
	m.completed = null;
	enter({
		kind: "picker",
		picker: {
			mode,
			opened: mode,
			choice: mode === "add" ? typedChoice("") : 0,
			from,
			group,
			pin: from,
			confirm: null,
			preset: null,
			menu: null,
			moveTarget,
		},
	});
	// The last list shows at once; the worker's fresh one replaces it when its scan lands.
	post({ type: "dirs" });
	if (mode === "pick")
		(pickerMode() as Choosing).choice = Math.max(
			0,
			pickRows().findIndex((r) => r.kind === "target" && r.target.path === from),
		);
}

/**
 * Each tree's main checkout, then its worktrees. A query keeps only matches, best match first, the way fzf and
 * VS Code's quick open rank them: a tree whose worktree matches keeps its root, dimmed, for context, and a
 * matching root brings all its worktrees.
 */
export function pickRows(): PickRow[] {
	const choosing = pickerMode();
	if (!choosing) return [];
	const q = m.search.getValue().trim().toLowerCase();
	const ranked: { score: number; rows: PickRow[] }[] = [];
	// The directory it opened on is always offered, even before a first prompt or under an exclude.
	const pin = choosing.pin;
	const pinned: TargetTree[] =
		pin !== null && !listedDirs().has(pin) ? [{ root: { path: pin, repo: null, branch: null }, worktrees: [] }] : [];
	for (const tree of [...pinned, ...(m.dirTrees ?? [])]) {
		const root = match(targetName(tree.root), q);
		const worktrees = tree.worktrees
			.map((target) => ({ target, m: match(targetName(target), q) }))
			.filter((w) => root || w.m)
			.sort((x, y) => (x.m?.score ?? 9) - (y.m?.score ?? 9));
		if (!root && worktrees.length === 0) continue;
		const rows: PickRow[] = [{ kind: "target", target: tree.root, tree, context: !root, score: root?.score ?? 9, at: root?.at ?? [] }];
		for (const w of worktrees)
			rows.push({ kind: "target", target: w.target, tree: null, context: false, score: w.m?.score ?? 9, at: w.m?.at ?? [] });
		ranked.push({ score: Math.min(root?.score ?? 9, ...worktrees.map((w) => w.m?.score ?? 9)), rows });
	}
	// Stable, so equal matches keep dirs.sort's order.
	ranked.sort((x, y) => x.score - y.score);
	return [...ranked.flatMap((r) => r.rows), { kind: "add" }];
}

/** The best-ranked row a query matched; trees keep their order, so it can sit below a dimmed repository. */
function bestMatch(): number {
	let best = 0;
	let score = 10;
	pickRows().forEach((row, i) => {
		if (row.kind === "target" && !row.context && row.score < score) {
			best = i;
			score = row.score;
		}
	});
	return best;
}

/** The completions of the path typed, which render and `deck state` read as the last change left them. */
export function completedRows(): string[] {
	return m.completed?.rows ?? [];
}

function addRows(): string[] {
	const typed = m.path.getValue();
	// The disk is read once per path typed.
	// biome-ignore lint/plugin: the directory typed is the one read, as each key types it.
	if (m.completed?.typed !== typed) m.completed = { typed, rows: completions(typed, scanBase()) };
	return m.completed.rows;
}

/** Where Enter in add mode starts: the highlighted completion, as the last change read them, or the directory typed. */
export function addTarget(): string {
	const choosing = pickerMode() as Choosing;
	const typed = m.path.getValue();
	const row = completedRows()[choosing.choice];
	if (row) return row;
	const full = typed.startsWith("/") || typed.startsWith("~") ? expandHome(typed) : join(scanBase(), typed);
	return full.length > 1 ? full.replace(/\/$/, "") : full;
}

export function listedDirs(): Set<string> {
	return new Set((m.dirTrees ?? []).flatMap((t) => [t.root.path, ...t.worktrees.map((w) => w.path)]));
}

function start(path: string): void {
	const choosing = pickerMode() as Choosing;
	if (choosing.moveTarget) {
		if (path === choosing.moveTarget.cwd) {
			toast(`Already in ${shortPath(path)}.`, "info");
			return;
		}
		const id = choosing.moveTarget.id;
		closePicker();
		post({ type: "move", req: nextReq(), id, cwd: path });
		return;
	}
	const target = pickerTarget(choosing);
	closePicker();
	newSession(path, path === choosing.from ? choosing.group : null, typeof target === "string" ? null : target);
}

/** M-a d or the row's ✕: asks before taking a directory, or a repository and all its worktrees, off the list. */
function askRemove(): void {
	const choosing = pickerMode();
	if (choosing?.mode !== "pick") return;
	const row = pickRows()[choosing.choice];
	if (row?.kind !== "target" || row.context) return;
	const worktrees = row.tree?.worktrees.map((w) => w.path) ?? [];
	choosing.confirm = {
		name: targetName(row.target),
		worktrees: worktrees.length,
		path: row.target.path,
		covers: [row.target.path, ...worktrees],
	};
}

function finishRemove(yes: boolean): void {
	const choosing = pickerMode();
	if (!choosing?.confirm) return;
	if (yes) {
		const path = choosing.confirm.path;
		post({ type: "removeDir", path });
		if (choosing.pin !== null && choosing.confirm.covers.includes(choosing.pin)) choosing.pin = null;
		// Gone at once; the worker's list, which follows, agrees.
		m.dirTrees = (m.dirTrees ?? [])
			.filter((t) => t.root.path !== path)
			.map((t) => ({ root: t.root, worktrees: t.worktrees.filter((w) => w.path !== path) }));
		choosing.choice = Math.min(choosing.choice, pickRows().length - 1);
	}
	choosing.confirm = null;
}

function closePicker(): void {
	leave();
}

/** Opens the launch card's menu on the chosen preset, or closes it keeping that one. */
function toggleMenu(): void {
	const choosing = pickerMode() as Choosing;
	if (choosing.menu) choosing.menu = null;
	else if (pickerPresets().length > 0) choosing.menu = { query: "", cursor: Math.max(0, menuPresets("").indexOf(chosenPreset(choosing))) };
}

function choosePreset(index: number): void {
	const choosing = pickerMode() as Choosing;
	choosing.preset = presetLabels(pickerPresets().map((c) => c.preset))[index] ?? null;
	choosing.menu = null;
}

/** Tab in add mode: the highlighted completion, typed out. */
function complete(): void {
	const choosing = pickerMode();
	if (choosing?.mode !== "add") return;
	const match = addRows()[Math.max(0, choosing.choice)];
	if (!match) return;
	m.path.setValue(`${shortPath(match)}/`);
	choosing.choice = -1;
}

/** ⏎ in the picker: starts in the highlighted directory, or the one typed, or goes on to add one. */
function pickerEnter(): void {
	const choosing = pickerMode() as Choosing;
	if (choosing.mode === "pick") {
		const row = pickRows()[choosing.choice];
		if (row?.kind === "add") {
			choosing.mode = "add";
			m.path.setValue("");
			choosing.choice = typedChoice("");
		} else if (row) start(row.target.path);
		return;
	}
	const path = addTarget();
	// biome-ignore lint/plugin: Enter waits on the directory it starts in.
	if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
		toast(`no directory ${shortPath(path)}`, "error");
		return;
	}
	if (!listedDirs().has(path)) post({ type: "addDir", path });
	start(path);
}

/** Every preset that can start, from the default. */
export function pickerPresets(): Choice[] {
	const choosing = pickerMode();
	let cwd: string | null = null;
	if (choosing?.mode === "add") cwd = addTarget();
	else if (choosing?.pin === operatorDir()) {
		const row = pickRows()[choosing.choice];
		if (row?.kind === "target") cwd = row.target.path;
	}
	const choices = forDestination(shortlist(m.config, m.catalog) ?? [], cwd);
	return fromDefault(choices).filter((c) => c.reason === null);
}

/** The chosen preset's index into pickerPresets, as long as there are any. */
export function chosenPreset(choosing: Choosing): number {
	if (choosing.preset === null) return 0;
	return Math.max(0, presetLabels(pickerPresets().map((c) => c.preset)).indexOf(choosing.preset));
}

/** What the menu shows, in shortlist order, narrowed by `query`. */
export function menuPresets(query: string): number[] {
	const presets = pickerPresets();
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	const matches = (c: Choice) => {
		const p = c.preset;
		const text = `${p.harness} ${harnessName(p.harness)} ${p.provider ?? ""} ${p.model ?? ""} ${p.effort ?? ""} ${p.agent ?? ""} ${c.note}`;
		return words.every((w) => text.toLowerCase().includes(w));
	};
	return presets.flatMap((c, i) => (matches(c) ? [i] : []));
}

/**
 * What a session from the picker starts on: its preset, or with none that can, the default's harness on its own
 * defaults. Null until the harnesses are found, when the worker decides; a string says why nothing can start.
 */
export function pickerTarget(choosing: Choosing): LaunchTarget | string | null {
	const chosen = pickerPresets()[chosenPreset(choosing)];
	if (chosen) return chosen.launch;
	if (m.catalog === null && m.config.presets === null) return null;
	return defaultLaunch(m.config, m.catalog, shortlist(m.config, m.catalog) ?? []);
}

/**
 * How well a name matches the query, lower is better, and which characters matched: the whole name's start, then a
 * word's start, then anywhere. Scattered letters don't count; across a list of directory names they match too much.
 */
function match(name: string, q: string): { score: number; at: number[] } | null {
	if (q === "") return { score: 0, at: [] };
	const lower = name.toLowerCase();
	const run = (from: number) => Array.from({ length: q.length }, (_, i) => from + i);
	if (lower.startsWith(q)) return { score: 0, at: run(0) };
	const word = [...lower.matchAll(/[-_./ ]/g)].map((hit) => (hit.index as number) + 1).find((i) => lower.startsWith(q, i));
	if (word !== undefined) return { score: 1, at: run(word) };
	const inside = lower.indexOf(q);
	return inside === -1 ? null : { score: 2, at: run(inside) };
}

export function marked(name: string, at: number[]): string {
	return [...name].map((c, i) => (at.includes(i) ? cyan(c) : c)).join("");
}

/** A typed directory, ending in `/` or empty, is itself what Enter adds until a completion is highlighted. */
function typedChoice(typed: string): number {
	return typed === "" || typed.endsWith("/") ? -1 : 0;
}

export function scanBase(): string {
	return expandHome(m.config.dirs.scan[0] ?? "~");
}

/** The pointer rests this long on a row before its Peek opens. */
const PEEK_OPEN_MS = 80;

/** How long the pointer can rest on its way into a Peek, over another row or none, before the Peek follows it there. */
const PEEK_AIM_REST_MS = 150;

/** How long a Peek waits for its last turn and diff before opening without them. */
const PEEK_INFO_WAIT_MS = 200;

/** How long a session's last turn and diff stand before a Peek asks again. */
const PEEK_INFO_MS = 2000;

const spotKey = (spot: PeekSpot | null | undefined) => (spot ? `${spot.id}@${spot.y}` : null);

function cancelAimRest(): void {
	if (m.peek.aimRest) clearTimeout(m.peek.aimRest);
	m.peek.aimRest = null;
}

function cancelPendingPeek(): void {
	if (m.peek.pending) clearTimeout(m.peek.pending.timer);
	m.peek.pending = null;
}

/** Where render wants a Peek, unless it was put away; asks for what it shows. */
function wantPeek(want: PeekSpot | null): PeekSpot | null {
	let spot = want;
	if (spot?.id !== m.peek.dismissed) m.peek.dismissed = null;
	else spot = null;
	m.peek.spot = spot;
	if (spot) askPeekInfo(spot.id);
	return spot;
}

/** Settles the Peek on `spot`: at once to close, after the pointer rests, and what it shows comes in, to open or move. */
function syncPeek(spot: PeekSpot | null): void {
	if (m.peek.expires && spot === null) {
		clearTimeout(m.peek.expires);
		m.peek.expires = null;
	}
	if (spotKey(m.peek.settled) === spotKey(spot)) {
		m.peek.settled = spot;
		cancelPendingPeek();
		return;
	}
	if (m.peek.pending && spotKey(m.peek.pending.spot) === spotKey(spot)) return;
	cancelPendingPeek();
	if (!spot) {
		m.peek.settled = null;
		return;
	}
	// A visible Peek owns its session's keys, so once the cursor leaves that session its Peek goes at once; the
	// pointer's stays until the next one opens, so it doesn't blink between rows.
	if (spot.source === "cursor" && m.peek.settled && m.peek.settled.id !== spot.id) m.peek.settled = null;
	m.peek.pending = { spot, waiting: false, timer: setTimeout(() => dispatch(peekRested), PEEK_OPEN_MS) };
}

/** The pointer rested: the Peek opens once what it shows comes in, or once it's waited long enough for it. */
function peekRested(): void {
	const pending = m.peek.pending as PendingPeek;
	if (m.peek.info.has(pending.spot.id)) settlePeek();
	else {
		pending.waiting = true;
		pending.timer = setTimeout(() => dispatch(settlePeek), PEEK_INFO_WAIT_MS);
	}
}

function settlePeek(): void {
	const pending = m.peek.pending as PendingPeek;
	clearTimeout(pending.timer);
	m.peek.pending = null;
	m.peek.settled = pending.spot;
	expirePeek();
}

function expirePeek(): void {
	if (m.peek.expires) clearTimeout(m.peek.expires);
	m.peek.expires = setTimeout(
		() =>
			dispatch(() => {
				m.peek.dismissed = m.peek.settled?.id ?? null;
				m.peek.byKeys = false;
				syncPeek(null);
			}),
		30_000,
	);
}

/** Whether tmux reports the pointer leaving: while something under it is lit, or something leaves with it. */
function syncWatch(want: boolean): void {
	if (want === m.peek.watching) return;
	m.peek.watching = want;
	void tmuxAsync(SESSIONS, "set", "-t", `=${DECK}:`, ...(want ? ["@swb_watch", "1"] : ["-u", "@swb_watch"])).catch((error: Error) =>
		toast(`peek: ${error.message}`, "error"),
	);
}

function askPeekInfo(id: string): void {
	const e = m.entries.get(id);
	const have = m.peek.info.get(id);
	if (!e || m.peek.asked.has(id) || (have && Date.now() - have.at < PEEK_INFO_MS)) return;
	readTranscript(e, false);
	m.peek.asked.add(id);
	post({ type: "peek", id, cwd: e.cwd, transcript: e.transcript, harness: e.harness });
}

function onPeekInfo(id: string, info: PeekInfo): void {
	m.peek.asked.delete(id);
	m.peek.info.set(id, { info, at: Date.now() });
	if (m.peek.pending?.waiting && m.peek.pending.spot.id === id) settlePeek();
}

/** The pointer or the keyboard went elsewhere, as tmux saw it, and took the Peek with it. */
function pointerOut(): void {
	m.hover = null;
	m.pointer = null;
	m.peek.byKeys = false;
	// LEAVE unset both options as it ran.
	m.peek.watching = false;
	screen.disarmed();
}

/** Whether the launch card goes on the Stage, which a narrow Deck doesn't have beside the roster. */
export function launchOnStage(width: number): boolean {
	return !panes.narrow && Math.min(LAUNCH_COLS, panes.width - width - 1) >= PEEK_MIN_COLS;
}

// ── keys ────────────────────────────────────────────────────────────────

const bind = (keys: string[], name: string, label: string | null, command: Command | null): Binding<Command> => ({
	keys,
	name,
	label,
	command,
});

const step = (by: number): Command => ({ kind: "step", by });

const CHOOSE: Command = { kind: "choose", index: null };

const CANCEL: Command = { kind: "cancel" };

const ARROWS = [bind(["up"], "↑", null, step(-1)), bind(["down"], "↓", null, step(1))];

/** The keys the roster pane takes in its mode, in the order its legend shows the ones it labels. */
export function keymap(): Binding<Command>[] {
	const mode = m.mode;
	switch (mode.kind) {
		case "settings":
			return [];
		// Their legend line is the field being typed into.
		case "filter":
			return [...ARROWS, bind(["enter"], "⏎", null, CHOOSE), bind(["escape"], "esc", null, CANCEL)];
		case "name":
			return [
				...ARROWS,
				...(mode.input.getValue() === ""
					? nameChoices()
							.slice(0, 9)
							.map((_, i) => bind([String(i + 1)], String(i + 1), null, { kind: "choose", index: i }))
					: []),
				bind(["enter"], "⏎", "choose", CHOOSE),
				bind(["escape"], "esc", "cancel", CANCEL),
			];
		case "lens":
			return [
				...ARROWS,
				...(mode.input.getValue() === ""
					? lensChoices()
							.slice(0, 9)
							.map((_, i) => bind([String(i + 1)], String(i + 1), null, { kind: "choose", index: i }))
					: []),
				bind(["enter"], "⏎", "choose", CHOOSE),
				bind(["escape"], "esc", "cancel", CANCEL),
			];
		case "snooze":
			return [
				bind(["up", "k"], "↑", null, step(-1)),
				bind(["down", "j"], "↓", null, step(1)),
				...SNOOZE_CHOICES.map((_, i) => bind([String(i + 1)], String(i + 1), null, { kind: "choose", index: i })),
				bind(["enter"], "⏎", "choose", CHOOSE),
				bind(["escape", "q", "s"], "esc", "cancel", CANCEL),
			];
		case "archive": {
			const e = m.entries.get(mode.id);
			const family = e ? openDescendants(m.entries.values(), e.id).length : 0;
			if (mode.chosen) {
				const { all, deleteWorktree } = mode.chosen;
				return [
					bind(["a"], "a", `Archive ${all ? family + 1 : 1}; cancel schedules`, { kind: "archiveAnswer", all, deleteWorktree }),
					bind(["escape"], "esc", "cancel", CANCEL),
				];
			}
			const answer = (all: boolean, deleteWorktree: boolean): Command => ({ kind: "archiveAnswer", all, deleteWorktree });
			const out = [bind(["a"], "a", e?.worktree ? "Archive; keep worktree" : "Archive this session", answer(false, false))];
			if (family > 0) out.push(bind(["A"], "A", `Archive family (${family + 1})`, answer(true, false)));
			// Deleting a dirty worktree is refused, so it isn't offered; the prompt says why.
			if (e?.worktree && !mode.dirty) {
				out.push(bind(["d"], "d", "Archive; delete worktree", answer(false, true)));
				if (family > 0) out.push(bind(["D"], "D", `Family (${family + 1}); delete worktree`, answer(true, true)));
			}
			out.push(bind(["escape"], "esc", "cancel", CANCEL));
			return out;
		}
		case "picker":
			return pickerKeys(mode.picker);
		case "move":
			return moveKeys(mode);
		case "roster":
			return rosterKeys(m.peek.settled ? rosterRows().find((row) => row.key === m.peek.settled?.id) : selected());
	}
}

function moveKeys(mode: MoveMode): Binding<Command>[] {
	const step = mode.step;
	if (step.kind === "menu") {
		const items = mode.ctx ? moveMenuItems(mode.ctx) : [];
		return [
			bind(["up", "k"], "↑", null, { kind: "step", by: -1 }),
			bind(["down", "j"], "↓", null, { kind: "step", by: 1 }),
			...items.map((item, i) => bind([String(i + 1)], String(i + 1), null, { kind: "moveAction", action: item.action })),
			bind(["enter"], "⏎", "choose", CHOOSE),
			bind(["escape", "q", "m"], "esc", "cancel", CANCEL),
		];
	}
	if (step.kind === "fork") {
		const toggle =
			step.field === "clean"
				? [bind([" ", "left", "right"], "space", "toggle", { kind: "moveToggle", field: "clean" })]
				: step.field === "session"
					? [bind([" ", "left", "right"], "space", "toggle", { kind: "moveToggle", field: "session" })]
					: [];
		return [
			bind(["tab", "down"], "⇥", "field", { kind: "moveField", by: 1 }),
			bind(["shift+tab", "up"], "⇧⇥", null, { kind: "moveField", by: -1 }),
			...toggle,
			bind(["enter"], "⏎", step.moveSession ? "fork & move" : "fork", { kind: "moveSubmit" }),
			bind(["escape"], "esc", "back", CANCEL),
		];
	}
	if (step.kind === "checkout") {
		return [
			...ARROWS,
			bind(["tab"], "⇥", step.moveSession ? "stay" : "move", { kind: "moveToggle", field: "session" }),
			bind(["enter"], "⏎", step.moveSession ? "checkout & move" : "checkout", CHOOSE),
			bind(["escape"], "esc", "back", CANCEL),
		];
	}
	if (step.kind === "merge") {
		const options = mode.ctx ? mergeOptions(mode.ctx) : [];
		return [
			bind(["up", "k"], "↑", null, { kind: "step", by: -1 }),
			bind(["down", "j"], "↓", null, { kind: "step", by: 1 }),
			...options.flatMap((opt, i) => (opt.disabled ? [] : [bind([opt.key], opt.key, null, { kind: "choose", index: i })])),
			bind(["enter"], "⏎", "merge", CHOOSE),
			bind(["escape"], "esc", "back", CANCEL),
		];
	}
	if (step.kind === "rebranch") {
		return [bind(["enter"], "⏎", "rebranch", { kind: "moveSubmit" }), bind(["escape"], "esc", "back", CANCEL)];
	}
	// remove
	const dirty = Boolean(mode.ctx?.dirty);
	const canSubmit = !dirty || step.force;
	return [
		bind(["p"], "p", "keep branch", { kind: "moveToggle", field: "preserveBranch" }),
		...(dirty ? [bind(["f"], "f", "force", { kind: "moveToggle", field: "force" })] : []),
		...(canSubmit ? [bind(["d", "enter"], "d", "remove", { kind: "moveSubmit" })] : []),
		bind(["escape"], "esc", "back", CANCEL),
	];
}

function pickerKeys(choosing: Choosing): Binding<Command>[] {
	const moving = Boolean(choosing.moveTarget);
	if (choosing.confirm) return [bind(["y", "enter"], "y", "remove", CHOOSE), bind(["n", "escape"], "n", "keep", CANCEL)];
	if (choosing.menu) {
		// A number picks what the menu shows by its place, until something's typed: model names have numbers in them.
		const shown = menuPresets(choosing.menu.query);
		const numbers =
			choosing.menu.query === "" && shown.length > 0
				? [
						bind([], `1–${Math.min(9, shown.length)}`, "pick", null),
						...shown.slice(0, 9).map((_, i) => bind([String(i + 1)], String(i + 1), null, { kind: "choose", index: i })),
					]
				: [];
		return [...numbers, bind(["enter"], "⏎", "choose", CHOOSE), bind(["escape", "tab", "shift+tab"], "esc", "cancel", CANCEL), ...ARROWS];
	}
	if (choosing.mode === "add")
		return [
			bind(["tab"], "⇥", "complete", { kind: "complete" }),
			bind(["enter"], "⏎", moving ? "move" : "start", CHOOSE),
			bind(["escape"], "esc", choosing.opened === "pick" ? "back" : "cancel", CANCEL),
			...ARROWS,
		];
	return [
		bind(["enter"], "⏎", moving ? "move" : "start", CHOOSE),
		...(!moving && pickerPresets().length > 0 ? [bind(["tab", "shift+tab"], "⇥", null, { kind: "menu" })] : []),
		// The launch card's corner says it.
		bind(["escape"], "esc", moving ? "cancel" : null, CANCEL),
		// The prefix key, which reaches the roster through tmux.
		bind([], `${keyName(m.config.prefix)} d`, "remove", { kind: "remove" }),
		...ARROWS,
	];
}

/** The roster's own keys, on its cursor's row; the legend shows what that row's are. */
function rosterKeys(row: Row | undefined): Binding<Command>[] {
	const session = row?.kind === "session" ? row.entry : null;
	const onRow = (act: RowAct): Command => ({ kind: "row", act, row: row?.key ?? null });
	let enter: string | null = null;
	if (row?.kind === "header") enter = row.collapsed ? "expand" : "collapse";
	else if (row?.kind === "section") enter = row.expanded ? "collapse" : "expand";
	else if (session)
		enter = !session.open
			? "open"
			: session.cutOff
				? "resume"
				: session.asking
					? "answer"
					: !session.live
						? "wake"
						: session.errored
							? "inspect error"
							: session.activity === "blocked"
								? "respond"
								: "focus";
	if (
		!panes.narrow &&
		session?.open &&
		panes.applied.target === PLACEHOLDER &&
		panes.applied.id === session.id &&
		panes.applied.card?.ending
	)
		enter = null;
	// Help and Settings are the roster's own, so its top bar offers them, not the cursor's legend. Group and Archive are
	// the row's, said here only while no Peek or expanded details already say them.
	const elsewhere = m.peek.settled !== null || (panes.narrow && m.details.expanded);
	const groups = !elsewhere && ((session?.open && !session.operator) || (row?.kind === "header" && row.group !== null));
	return [
		bind(["enter"], "⏎", enter, { kind: "activate", enter: true }),
		bind(["g"], "g", groups ? "group" : null, onRow("group")),
		bind(["m"], "m", null, onRow("move")),
		bind(["s"], "s", null, onRow("snooze")),
		bind(["a"], "a", session && !elsewhere ? (session.open ? "archive" : "unarchive") : null, onRow("archive")),
		bind(["n"], "n", "new", onRow("new")),
		bind(["?"], "?", null, { kind: "help" }),
		bind([","], ",", null, { kind: "settings" }),
		...(panes.narrow && session
			? [
					bind(["i"], "i", m.details.expanded ? "▾ details" : "▸ details", { kind: "details" }),
					...(m.details.expanded
						? [
								bind(["pageDown"], "PgDn", null, { kind: "detailScroll", by: frame.details?.height ?? 1 }),
								bind(["pageUp"], "PgUp", null, { kind: "detailScroll", by: -(frame.details?.height ?? 1) }),
							]
						: []),
				]
			: []),
		bind(["down", "j"], "j", null, step(1)),
		bind(["up", "k"], "k", null, step(-1)),
		bind(["home"], "Home", null, step(Number.NEGATIVE_INFINITY)),
		bind(["end"], "End", null, step(Number.POSITIVE_INFINITY)),
		bind([" "], "space", null, { kind: "activate", enter: false }),
		bind(["right", "l"], "l", null, { kind: "unfold", open: true }),
		bind(["left", "h"], "h", null, { kind: "unfold", open: false }),
		// A Peek on view goes first, as its esc says; then the filter, then the lens.
		bind(
			["escape"],
			"esc",
			null,
			m.peek.settled ? { kind: "dismissPeek" } : query() !== "" ? { kind: "clearFilter" } : lensOn() ? { kind: "clearLens" } : null,
		),
		bind(["w"], "w", null, onRow("wake")),
		bind(["x"], "x", null, onRow("stop")),
		bind(["R"], "R", null, onRow("reload")),
		bind(["u"], "u", null, onRow("unseen")),
		bind(["p"], "p", null, onRow("parent")),
		bind(["["], "[", null, { kind: "history", step: -1 }),
		bind(["]"], "]", null, { kind: "history", step: 1 }),
		bind(["y"], "y", null, onRow("copyOpen")),
		bind(["Y"], "Y", null, onRow("copyMention")),
		bind(["N"], "N", null, { kind: "addDir" }),
		bind(["/"], "/", null, { kind: "filter" }),
		bind(["f"], "f", null, { kind: "openLens" }),
		bind(["!"], "!", null, { kind: "needsLens" }),
		...(m.configError ? [bind(["O"], "O", null, { kind: "config", line: m.configError.line })] : []),
		bind(["q", "ctrl+c"], "q", null, { kind: "quit" }),
	];
}

/**
 * While the Stage has the keyboard, the legend shows the prefix keys that bring the roster back, which tmux
 * binds; a click runs what they do.
 */
export function stageKeys(): Binding<Command>[] {
	const prefix = keyName(m.config.prefix);
	const help = bind([], `${prefix} ?`, "keys", { kind: "help" });
	if (panes.applied.target === PLACEHOLDER || harnessStarting(panes.applied))
		return [bind([], "esc", "roster", { kind: "roster", to: "focus" }), help];
	return [
		bind([], "tab", "roster", { kind: "roster", to: "focus" }),
		bind([], "z", "hide", { kind: "roster", to: "hide" }),
		bind([], "?", "keys", { kind: "help" }),
	];
}

/**
 * The roster's keys from anywhere, after the prefix: `swb __deck key`. j and k step over headers, and the keyboard stays
 * put. Given a row, as a Peek's buttons are, a key acts on that row instead of the cursor's.
 */
function prefixKeymap(row: string | null): Binding<Command>[] {
	const onRow = (act: RowAct): Command => ({ kind: "row", act, row });
	return [
		bind([","], ",", null, { kind: "settings" }),
		bind(["/"], "/", null, { kind: "filter" }),
		bind(["f"], "f", null, { kind: "openLens" }),
		bind(["!"], "!", null, { kind: "needsLens" }),
		bind(["g"], "g", null, onRow("group")),
		bind(["m"], "m", null, onRow("move")),
		bind(["J"], "J", null, { kind: "moveSession", by: 1 }),
		bind(["K"], "K", null, { kind: "moveSession", by: -1 }),
		bind(["n"], "n", null, onRow("new")),
		bind(["N"], "N", null, { kind: "addDir" }),
		bind(["w"], "w", null, onRow("wake")),
		bind(["x"], "x", null, onRow("stop")),
		bind(["R"], "R", null, onRow("reload")),
		bind(["a"], "a", null, onRow("archive")),
		bind(["p"], "p", null, onRow("parent")),
		bind(["u"], "u", null, onRow("unseen")),
		bind(["["], "[", null, { kind: "history", step: -1 }),
		bind(["]"], "]", null, { kind: "history", step: 1 }),
		bind(["s", "S"], "s", null, onRow("snooze")),
		bind(["y"], "y", null, onRow("copyOpen")),
		bind(["Y"], "Y", null, onRow("copyMention")),
		bind(["d"], "d", null, { kind: "remove" }),
	];
}

/**
 * A prefix key. Settings holds every key while it's open; any other mode is abandoned first, since a prompt or picker
 * left open would take the keys the command brings back, except for the picker's own `d`.
 */
function prefixKey(k: string, row: string | undefined): void {
	if (row !== undefined && !rosterRows().some((r) => r.key === row)) throw new Error(`no session ${row} in the roster`);
	const command = bindingFor(prefixKeymap(row ?? m.peek.settled?.id ?? null), k)?.command;
	if (!command) throw new Error(`unknown deck key ${k}`);
	if (settingsPane()) return;
	m.hover = null;
	m.pointer = null;
	m.peek.byKeys = false;
	syncPeek(null);
	if (command.kind !== "remove") leave();
	run(command);
}

// ── Deck actions ────────────────────────────────────────────────────────

/** The terminal on the Deck I used last, which tmux picks to the microsecond: its name, width, and height. */
async function deckClient(): Promise<[name: string, cols: string, rows: string] | undefined> {
	const [name, cols, rows] = (
		await tmuxAsync(SESSIONS, "display", "-p", "-t", `=${DECK}:`, "#{client_name}\t#{client_width}\t#{client_height}")
	).split("\t");
	return name && cols && rows ? [name, cols, rows] : undefined;
}

/**
 * Whether any terminal on the Deck is focused, as tmux tracks it: one that never reports focus counts as focused, and
 * none is once the last one leaves, so no Visit lands while I'm away.
 */
async function countTerminals(): Promise<void> {
	const focused = (await tmuxAsync(SESSIONS, "list-clients", "-t", `=${DECK}`, "-F", "#{client_flags}"))
		.split("\n")
		.some((flags) => flags.split(",").includes("focused"));
	if (focused !== m.terminalFocused)
		dispatch(() => {
			m.terminalFocused = focused;
		});
}

/** `?`: every key in a popup sized to show them all, short of its terminal's size; tmux refuses a popup bigger than that. */
async function showHelp(): Promise<void> {
	const found = await deckClient();
	if (!found) return;
	const [client, cols, rows] = found;
	const size = helpSize(m.config.prefix);
	const left = !panes.narrow && Number(cols) - panes.rosterWidth() - 1 >= size.width ? panes.rosterWidth() + 1 : 0;
	const fit = ["-x", String(left), "-y", "0", "-w", String(Number(cols) - left), "-h", rows];
	await tmuxAsync(SESSIONS, "display-popup", "-c", client, "-E", "-B", ...fit, ...HELP_POPUP);
}

/** A Peek's buttons: each one's label, the roster key that does the same, and what it does. */
export function peekButtons(row: Row): [label: string, key: string, act: RowAct][] {
	if (row.kind === "section") return row.key === "operators" ? [["New Operator", "n", "new"]] : [];
	if (row.kind === "header") {
		const items: [string, string, RowAct][] = [["New session here", "n", "new"]];
		if (row.group !== null) items.push(["Rename Group…", "g", "group"]);
		return items;
	}
	const e = row.entry;
	const items: [string, string, RowAct][] = [];
	if (!e.open) items.push(["Unarchive", "a", "archive"]);
	else {
		items.push(stoppable(e) ? ["Shut down", "x", "stop"] : ["Wake in background", "w", "wake"]);
		if (!e.provisional && !e.operator) items.push(["Move…", "m", "move"]);
		if (!e.provisional && !e.snoozed)
			items.push([e.markedUnseen ? "Unmark Unseen" : isUnseen(e) ? "Keep Unseen" : "Mark Unseen", "u", "unseen"]);
		if (!e.provisional) items.push(e.snooze ? ["Unsnooze", "s", "snooze"] : ["Snooze…", "s", "snooze"], ["Archive", "a", "archive"]);
		if (!e.operator && !startingNew(e)) items.push(["Group…", "g", "group"]);
	}
	if (parentOf(e)) items.push(["Parent", "p", "parent"]);
	return items;
}

process.stdout.on("resize", () => void panes.noteDrag());

/** Takes the terminal I used last off the Deck, which keeps running for the next swb. */
function quit(): void {
	void deckClient().then((client) => {
		if (client) return tmuxAsync(SESSIONS, "detach-client", "-t", client[0]);
	});
}

let focusReads = Promise.resolve();

/**
 * Reads the keyboard's pane afresh, then runs `then` in the same change, with the Deck's focus up to date. The hook
 * that reports a move and a prefix key pressed just after it each run in the background, and the chain keeps them in
 * the order they came.
 */
function withFocus(then: (() => void) | null): Promise<void> {
	const read = focusReads.then(async () => {
		const pane = await tmuxAsync(SESSIONS, "display", "-p", "-t", `=${DECK}:`, "#{pane_id}");
		dispatch(() => {
			focusOn(pane);
			then?.();
		});
	});
	focusReads = read.catch(() => {});
	return read;
}

function focusOn(pane: string): void {
	if (pane !== m.focusedPane) m.focusMoves++;
	m.focusedPane = pane;
	const was = m.focus;
	m.focus = m.focusedPane === rosterPane ? "roster" : "stage";
	// Moving to another pane, by ctrl-hjkl or the prefix, leaves Settings.
	if (m.focus === "stage" && settingsPane()) closeSettings();
	if (m.focus === "roster") for (const launch of m.launches) launch.keyboard = false;
	// A drag released over another pane never reports its release here.
	else if (dragging()) m.gesture = { kind: "none" };
	// Moving onto a dormant session, by click or key, means to use it.
	const onView = m.stage.staged === null ? undefined : m.entries.get(m.stage.staged);
	if (m.focus === "roster") m.returning = false;
	if (was === "roster" && m.focus === "stage" && !m.returning && onView?.open && !onView.live) wake(onView.id, true);
	// Going to the Stage, by click or key, puts the Peek away: the pointer may still rest on the row it came from.
	if (was === "roster" && m.focus === "stage") {
		m.peek.dismissed = m.peek.spot?.id ?? null;
		m.peek.byKeys = false;
		const choosing = pickerMode();
		if (choosing) choosing.menu = null;
	}
}

/**
 * A command tmux sent, from a key or a hook. What it asks of the Deck's state goes through dispatch; what it asks of the Stage's
 * panes goes straight to them, and the server's commit settles the rest once it's done.
 */
export async function handleCommand(cmd: string, argv: string[]): Promise<void> {
	switch (cmd) {
		case "focus":
			await withFocus(null);
			break;
		case "terminals":
			await countTerminals();
			break;
		case "terminal-scheme":
			if (argv[0] !== "light" && argv[0] !== "dark") throw new Error(`terminal-scheme: expected light or dark, got ${argv[0]}`);
			screen.recheckColors(argv[0]);
			break;
		case "layout":
			await panes.layout();
			break;
		case "view-swap":
		case "view-split":
			await withFocus(() => {
				if (!settingsPane()) changeView(cmd === "view-swap");
			});
			break;
		case "split-dragged": {
			const cols = await panes.splitCols();
			dispatch(() => splitDragged(cols));
			break;
		}
		case "split-reset":
			dispatch(resetSplit);
			break;
		case "roster":
			// Settings holds the roster beside the Stage; showing it, and with it the keyboard, still goes.
			if (argv[0] === "focus") await panes.showRoster(true);
			else if (argv[0] === "show") await panes.showRoster(false);
			else if (argv[0] === "hide") {
				if (!settingsPane()) await panes.hideRoster();
			} else throw new Error(`roster: ${argv[0]}?`);
			break;
		case "stage":
			await panes.focusStage();
			break;
		case "shell":
			await withFocus(() => {
				if (!settingsPane()) toggleShell();
			});
			break;
		case "key":
			await withFocus(() => prefixKey(argv[0] ?? "", argv[1]));
			break;
		case "help":
			await showHelp();
			break;
		// tmux saw the pointer leave both the roster and its overlays, or a key typed elsewhere; it put away
		// what leaves with them, and stopped watching, on its way here.
		case "pointer-out":
			dispatch(pointerOut);
			break;
		// `swb drive click --on`: the press it's about to send must land on this text.
		case "aim": {
			const [text] = argv;
			if (!text) throw new Error("aim takes the text to click");
			m.aim = { text, outcome: null };
			break;
		}
		case "esc":
			dispatch(() => {
				for (const launch of m.launches) launch.keyboard = false;
				afterCommit(() => void panes.showRoster(true));
			});
			break;
		// The session on view taking me to another, as the db has it now: one it launched a moment ago, in the section it
		// sits in now.
		case "show": {
			const [id = "", from, view] = argv;
			await caughtUp();
			dispatch(() => {
				const e = m.entries.get(id);
				if (!e) throw new Error(`no session ${id} on this Deck`);
				if (m.stage.staged !== from) throw new Error("the user has moved off this session; nothing switched");
				reveal(id);
				// Asking to be taken there means as much as clicking its row: a dormant one starts.
				focusEntry(e);
				arrive(id, `↪ ${displayName(m.entries.get(from) as Entry)} switched you here`, "agent");
				if (view !== undefined && view !== viewOf(e)) showView(e, view as View);
			});
			break;
		}
		// A click on a session's link on the Stage: there, as clicking its row would take me; an archived one, to its row in Archived.
		case "link": {
			const id = sessionId(argv[0] ?? "");
			await caughtUp();
			dispatch(() => {
				if (filtering()) leave();
				m.filter.setValue("");
				searchFilter();
				reveal(id);
				const e = m.entries.get(id);
				if (e?.open) focusEntry(e);
				else afterCommit(() => void panes.showRoster(true));
			});
			break;
		}
		// The session on view showing me a file in its Editor, which swb_show_file has opened there already: split where
		// it fits, and the keyboard on the Editor either way.
		case "show-file": {
			const [from = "", where = ""] = argv;
			await caughtUp();
			dispatch(() => {
				const e = m.entries.get(from);
				if (!e) throw new Error(`no session ${from} on this Deck`);
				if (m.stage.staged !== from) throw new Error("the user has moved off this session; nothing switched");
				if (panes.applied.view === "agent") showView(e, panes.width >= SPLIT_FROM ? "split" : "editor");
				else focusOnceShown(() => panes.main.pane);
				arrive(from, `↪ ${harnessName(e.harness)} opened ${where}`, "editor");
			});
			break;
		}
		// What a swb attaching to the Deck asks of it, against the db as that swb left it: a session it just adopted is
		// there, and one that went Inactive meanwhile opens its section.
		case "intent": {
			const intent = JSON.parse(argv[0] ?? "") as DeckIntent;
			await caughtUp();
			dispatch(() => {
				if (!m.started && intent.kind !== "new") m.intent = intent;
				else applyIntent(intent);
			});
			break;
		}
		// A key typed on a session's card, which only the keyboard on the Stage can type, means to use it.
		case "wake":
			dispatch(() => {
				const { kind, id } = panes.applied;
				if (id !== null && (kind === "dormant" || kind === "exited" || kind === "failed")) wake(id, true);
			});
			break;
		default:
			throw new Error(`unknown deck command ${cmd}`);
	}
}

/** Shows or hides the shell beside, below, or in place of the agent for the staged session's directory, and the keyboard follows it in and back out. */
function toggleShell(): void {
	const e = panes.applied.id === null ? undefined : m.entries.get(panes.applied.id);
	if (!e?.open) {
		toast("no open session on view", "info");
		return;
	}
	if (m.shellsAsked.delete(e.cwd)) return;
	if (m.shellsShown.delete(e.cwd)) {
		if (m.focus === "stage" && m.focusedPane === shellShownIn()) afterCommit(() => void panes.focusStage());
		return;
	}
	if (m.snapshot?.shells[e.cwd]) showShell(e.cwd);
	else {
		const req = nextReq();
		m.shellsAsked.set(e.cwd, req);
		post({ type: "shell", req, dir: e.cwd });
	}
}

/** Shows a directory's shell, once it runs, with the keyboard in it. */
function showShell(dir: string): void {
	m.shellsShown.add(dir);
	focusOnceShown(() => shellShownIn());
}

/**
 * Puts the keyboard on a pane once the Stage's pending changes have placed it, unless the keyboard moved meanwhile: a
 * key that went elsewhere after asking for this wins, whether the Deck has heard of the move yet or only tmux has. Off a
 * pane those changes closed, sent home, or moved to another slot, tmux moved it, not a key.
 */
function focusOnceShown(pane: () => string | null): void {
	const asked = m.focusMoves;
	const from = m.focusedPane;
	const slot = from === panes.main.pane ? "main" : from === panes.side?.pane ? "side" : from === panes.shellPane?.pane ? "shell" : "";
	afterCommit(() =>
		panes.queue(async () => {
			const target = pane();
			if (!target) return;
			try {
				// tmux answers a pane id that's gone with an empty line, not an error. A pane the Stage sent home, or moved to
				// another of its slots, is gone from where it was too.
				const there = `#{?#{&&:#{==:#{session_name},${DECK}},#{==:#{@swb_slot},${slot}}},#{pane_id},}`;
				const [now, still] = (
					await tmuxAsync(SESSIONS, "display", "-p", "-t", `=${DECK}:`, "#{pane_id}", ";", "display", "-p", "-t", from, there)
				).split("\n");
				if ((asked !== m.focusMoves || now !== from) && still === from) return;
				// A key can still move it between that read and this move, so tmux checks again as it moves.
				const select = `select-pane ${panes.narrow ? "-Z " : ""}-t ${target}`;
				await tmuxAsync(SESSIONS, "if", "-F", "-t", `=${DECK}:`, `#{==:#{pane_id},${now}}`, select);
			} catch (error) {
				toast(`focus: ${(error as Error).message}`, "error");
			}
		}),
	);
}

/**
 * `e` swaps the agent and the Editor by what's showing, so an Editor that died comes back, and does nothing in split. `v` enters split with the keyboard on the Editor, and
 * leaves it for whichever pane had the keyboard.
 */
function changeView(swap: boolean): void {
	const e = panes.applied.id === null ? undefined : m.entries.get(panes.applied.id);
	if (!e?.open) {
		toast("no open session on view", "info");
		return;
	}
	if (startingNew(e)) {
		toast("nothing to show beside it before it starts", "info");
		return;
	}
	const saved = viewOf(e);
	if (swap && saved === "split") return;
	const showing = panes.applied.view;
	let next: View;
	if (swap) next = showing === "editor" ? "agent" : "editor";
	else if (saved !== "split") next = "split";
	else next = showing === "split" && m.focus === "stage" && m.focusedPane === panes.main.pane ? "editor" : "agent";
	showView(e, next);
}

/** A drag on split's divider let go this near agent_width's column snaps back to it. */
const SNAP_COLS = 2;

/** Split's divider let go with `cols` right of it: near agent_width's column it snaps back, and elsewhere the session keeps it. */
function splitDragged(cols: number): void {
	const e = panes.applied.id === null ? undefined : m.entries.get(panes.applied.id);
	const split = panes.applied.split;
	if (!e || !split) return;
	const kept = Math.abs(cols - split.defaultCols) <= SNAP_COLS ? null : cols;
	if (kept !== draggedCols(e)) setAgentCols(e, kept);
	// What's applied may not change, with nothing dragged before, but the divider still has to go back.
	afterCommit(() => panes.sizeSplit());
}

/** Split's divider back where agent_width puts it, for this session from now on. */
function resetSplit(): void {
	const e = panes.applied.id === null ? undefined : m.entries.get(panes.applied.id);
	if (!e || !panes.applied.split) return;
	if (draggedCols(e) !== null) setAgentCols(e, null);
	afterCommit(() => panes.sizeSplit());
}

/** A view with the Editor in it waits for the Editor to run; asking for one that died brings it back. */
function showView(e: Entry, next: View): void {
	const ask = next === "agent" ? undefined : m.editors.get(e.cwd);
	if (ask?.kind === "asking") ask.shows = { id: e.id, view: next };
	else if (next !== "agent" && !m.snapshot?.editors[e.cwd]) requestEditor(e.cwd, { id: e.id, view: next });
	else {
		if (next !== "agent") m.editors.set(e.cwd, { kind: "asked" });
		setView(e, next);
	}
}

/** The keyboard goes to the pane the view brought up, or stays in the shell; entering split, to the Editor, since that's what I split to look at. */
function setView(e: Entry, next: View): void {
	if (next !== "editor" && !e.live) wake(e.id, m.focus === "stage");
	if (next === "split" && panes.width < SPLIT_FROM) toast(`split needs ${SPLIT_FROM} columns; showing ${harnessName(e.harness)}`, "info");
	// Leaving split from a shell replacing the agent keeps the keyboard in the shell, wherever it lands.
	const inShell = next !== "split" && m.focus === "stage" && m.focusedPane === shellShownIn();
	const req = nextReq();
	m.localViews.set(e.id, { view: next, req });
	post({ type: "view", req, id: e.id, view: next });
	focusOnceShown(() => (inShell && shellShownIn()) || panes.main.pane);
}

// ── settings ────────────────────────────────────────────────────────────

/** Takes in a config read whole and valid: everything that reads config sees it at once, and the worker gets its copy. */
function applyLoaded(next: Loaded): void {
	const before = m.config;
	m.loaded = next;
	m.config = next.config;
	m.configError = null;
	post({ type: "config", config: m.config });
	if (JSON.stringify(before.rosterWidth) !== JSON.stringify(m.config.rosterWidth)) {
		// A new width is meant to show, over one dragged before it.
		panes.dragged = null;
		afterCommit(() => void panes.layout());
	}
	if (JSON.stringify(before.dirs) !== JSON.stringify(m.config.dirs)) post({ type: "dirs" });
	if (before.wakeOnHighlight !== m.config.wakeOnHighlight) scheduleHighlightWake();
	// biome-ignore lint/plugin: a Settings save, or a config.toml edit, writes it, once per change.
	if (before.operatorInstructions !== m.config.operatorInstructions) ensureOperatorDir(m.config.operatorInstructions);
}

/** config.toml again, after a change on disk: a valid one applies, an invalid one is reported and leaves the Deck as it was. */
function reloadConfig(): void {
	try {
		// biome-ignore lint/plugin: synchronous, so a Settings save can't land between this read and loaded.
		const next = readConfig();
		if (next.text === m.loaded.text && m.configError === null) return;
		applyLoaded(next);
	} catch (error) {
		if (!(error instanceof ConfigError)) throw error;
		m.configError = error;
	}
}

// The directory, not the file: an editor that saves by renaming a new file into place replaces the file watched.
// biome-ignore lint/plugin: before the roster's first frame, when nothing waits on its keys yet.
mkdirSync(configDir(), { recursive: true });

let reloadTimer: Timer | null = null;

watch(configDir(), (_event, file) => {
	if (file !== null && file !== "config.toml") return;
	if (reloadTimer) clearTimeout(reloadTimer);
	reloadTimer = setTimeout(() => {
		reloadTimer = null;
		dispatch(reloadConfig);
	}, 100);
});

/** config.toml in the Editor command, in a popup over the Deck, at a line. */
function openConfig(line: number | null): void {
	void deckClient().then(async (client) => {
		if (!client) return;
		const command = `exec ${m.config.editor} ${line === null ? "" : `+${line} `}${quote(configPath())}`;
		// biome-ignore lint/plugin: a getent, on opening config.toml.
		const shell = loginShell();
		await tmuxAsync(
			SESSIONS,
			"display-popup",
			"-c",
			client[0],
			"-E",
			"-w",
			"90%",
			"-h",
			"90%",
			"-T",
			" config.toml ",
			`${shell} -lic ${quote(command)}`,
		).catch((error: Error) => toast(`editor: ${error.message}`, "error"));
	});
}

const settingsHost = {
	loaded: () => m.loaded,
	error: () => m.configError,
	save: (updated: Record<string, unknown>, shape?: PresetsShape): string | null => {
		try {
			// biome-ignore lint/plugin: Settings shows what it saved on the frame after the key that saved it.
			applyLoaded(writeConfig(m.loaded, updated, shape));
			return null;
		} catch (error) {
			if (error instanceof SwbError) return error.message;
			throw error;
		}
	},
	catalog: () => m.catalog,
	refresh: (models: boolean) => post({ type: "refresh", models }),
	open: (line: number | null) => afterCommit(() => openConfig(line)),
	close: () => closeSettings(),
	help: () => afterCommit(() => void showHelp()),
	paint: { cursor: cursorLine, hover: hoverLine },
	message: (now: number, withConfigError: boolean) => screen.message(now, withConfigError),
	requestRender: () => screen.requestRender(),
	dispatch: (change: () => void) => dispatch(change),
};

/** Settings fills the Deck: the roster zooms its own pane over the Stage, which keeps running underneath. */
function openSettings(): void {
	if (settingsPane()) return;
	m.gesture = { kind: "none" };
	if (m.stage.highlightTimer) clearTimeout(m.stage.highlightTimer);
	m.stage.highlightTimer = null;
	enter({ kind: "settings", pane: new SettingsPane(settingsHost) });
	post({ type: "refresh", models: false });
	afterCommit(() => panes.zoomRoster(true));
}

function closeSettings(): void {
	if (!settingsPane()) return;
	leave();
}

// ── main ────────────────────────────────────────────────────────────────

function takeColors({ foreground, background, palette }: TerminalColors, scheme: "light" | "dark" | null): void {
	const light =
		(scheme ?? m.profile?.scheme ?? (background && background.r + background.g + background.b > 382 ? "light" : "dark")) === "light";
	if (background && foreground) dimColors(background, foreground, light);
	m.cursorBg =
		background && foreground
			? {
					focused: mix(48, background, foreground, 0.2),
					unfocused: mix(48, background, foreground, 0.12),
					hover: mix(48, background, foreground, light ? 0.12 : 0.06),
				}
			: null;
	m.colors = { background: background ? hex(background as RgbColor) : null, scheme: scheme ?? m.colors.scheme };
	if (background && foreground) {
		// Before the terminal's first report, its scheme is guessed from the background, as tmux does.
		const guess = background.r + background.g + background.b > 382 ? "light" : "dark";
		m.profile = {
			foreground: hex(foreground),
			background: hex(background),
			palette: palette?.map(hex) ?? null,
			scheme: scheme ?? m.profile?.scheme ?? guess,
		};
		post({ type: "colors", colors: m.profile });
	}
}

/** Ready once the first snapshot is in and the Stage's first slot shows a session's pane. */
function checkReady(): void {
	if (m.ready || m.snapshot === null || panes.main.shows === null) return;
	m.ready = true;
	mark("roster.ready");
	if (m.continueTo) focusEntry(m.continueTo);
}

/** What the Deck's state machine asks of the screen it drives, which the roster's view hands it at boot. */
type Screen = {
	requestRender(): void;
	closeOverlays(): Promise<void>;
	/** The pointer moved over the roster, off any overlay. */
	pointerAway(): void;
	/** tmux stopped watching the pointer leave, as it does once it reports it. */
	disarmed(): void;
	message(now: number, withConfigError: boolean): string;
	/** The terminal reported its scheme to tmux, which asked it for its colors again. */
	recheckColors(scheme: "light" | "dark"): void;
};

let screen: Screen;

/** Starts the Deck once its screen is up: the worker's first asks, the Stage's clients, and the clock that ticks it. */
export function boot(on: Screen): void {
	screen = on;
	post({ type: "init", config: m.config });
	post({ type: "dirs" });
	if (startIntent?.kind === "new") {
		const intent = startIntent;
		dispatch(() => applyIntent(intent));
	}
	void panes.layout();
	void countTerminals().catch((error: Error) => toast(`terminals: ${error.message}`, "error"));
	setInterval(() => {
		const now = Date.now();
		keepLayout(now);
		syncTitle();
		if (m.toasts.some((t) => t.until <= now))
			dispatch(() => {
				m.toasts = m.toasts.filter((t) => t.until > now);
			});
		else if (m.launches.length > 0 || [...m.entries.values()].some((e) => e.activity === "blocked" || e.activity === "working"))
			screen.requestRender();
	}, 100);
}

/** A key the roster's pane took. */
export function onKey(data: string): void {
	dispatch(() => input(data));
}

/** The pointer on the roster's pane. Motion that lights nothing new changes nothing, and skips the commit as it skips the render. */
export function onMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
	const result = transition(() => mouse(event));
	if (result?.render !== false || effects.length > 0) commit();
	return result;
}

/**
 * A frame is out: the Peek settles where the frame wanted it, and tmux watches for the pointer leaving while
 * something leaves with it. Returns whether the Peek moved, which the next frame shows. It doesn't commit, since that
 * draws another frame.
 */
export function onFrame(spot: PeekSpot | null, leaves: boolean): boolean {
	return transition(() => {
		const settled = spotKey(m.peek.settled);
		syncPeek(wantPeek(spot));
		syncWatch(m.pointer !== null || m.peek.spot !== null || leaves);
		if (spotKey(m.peek.settled) !== settled) setStageCard(desired());
		return spotKey(m.peek.settled) !== settled;
	});
}

/** tmux saw the pointer leave the roster and its overlays, or a key typed elsewhere. */
export function onPointerOut(): void {
	dispatch(pointerOut);
}

/** A button on an overlay. A Peek's are its row's prefix keys, and leave a mode left open as those do. */
export function onOverlayPress(command: Command, at: { x: number; y: number }): void {
	dispatch(() => {
		m.pointer = at;
		if (command.kind === "row") leave();
		run(command);
	});
}

/** The pointer on an overlay that belongs to a row, as a Peek does: the row stays hovered. */
export function onOverlayHover(row: string): void {
	cancelAimRest();
	m.peek.aim = null;
	if (m.peek.settled) expirePeek();
	if (m.hover === row && !m.peek.pending) return;
	dispatch(() => {
		cancelPendingPeek();
		m.hover = row;
	});
}

/** The terminal reported its colors. */
export function onColors(reported: TerminalColors, scheme: "light" | "dark" | null): void {
	dispatch(() => takeColors(reported, scheme));
}
