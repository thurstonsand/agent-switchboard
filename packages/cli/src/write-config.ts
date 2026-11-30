import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { stringify } from "smol-toml";
import { type AST, ParseError, parseTOML } from "toml-eslint-parser";
import { ConfigProblem, checkConfig, configPath, fromRaw, type Loaded, type Setting } from "./config.ts";
import { SwbError } from "./errors.ts";
import { randomHex } from "./sessions.ts";

// Settings writes config.toml by splicing each changed value into the text at the span the parser gives it, so every
// other line and comment stays as it was. Each write is one change, made from the file as Settings last read it.

type Raw = Record<string, unknown>;

/** How a change reshapes [[presets]]: an entry added at the end, one removed, or one moved. Edits within entries need none. */
export type PresetsShape = { kind: "add" } | { kind: "remove"; index: number } | { kind: "move"; from: number; to: number };

/** `list` as `shape` leaves it, `added` at the end for an add. */
export function reshape<T>(list: T[], shape: PresetsShape | undefined, added: T): T[] {
	const next = [...list];
	if (shape?.kind === "add") next.push(added);
	else if (shape?.kind === "remove") next.splice(shape.index, 1);
	else if (shape?.kind === "move") next.splice(shape.to, 0, ...next.splice(shape.from, 1));
	return next;
}

/** The parsed file with one key set, or removed when `value` is undefined; a table left empty goes too. */
export function withValue(raw: Raw, key: string[], value: unknown): Raw {
	const next = structuredClone(raw);
	const [first, second] = key as [string, string | undefined];
	if (second === undefined) {
		if (value === undefined) delete next[first];
		else next[first] = value;
		return next;
	}
	const table = { ...((next[first] as Raw | undefined) ?? {}) };
	if (value === undefined) delete table[second];
	else table[second] = value;
	if (Object.keys(table).length === 0) delete next[first];
	else next[first] = table;
	return next;
}

/** A value equal to the setting's default is no value at all: the key comes out of the file. */
export function setOrReset(raw: Raw, s: Setting, value: unknown): Raw {
	return withValue(raw, s.key, value === undefined || Bun.deepEquals(value, s.fallback().value) ? undefined : value);
}

/**
 * Writes `updated` over the file Settings read as `from`. A file changed since then is left alone, so a hand edit is never
 * lost; the new file is validated whole and checked to parse back to exactly `updated` before it replaces the old one.
 */
export function writeConfig(from: Loaded, updated: Raw, shape?: PresetsShape): Loaded {
	const path = configPath();
	let current = "";
	try {
		current = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	if (current !== from.text) throw new SwbError("config.toml changed since Settings read it; nothing saved");
	try {
		fromRaw(updated);
	} catch (error) {
		if (error instanceof ConfigProblem) throw new SwbError(error.message);
		throw error;
	}
	let text = edited(current, from.raw, updated, shape);
	if (text !== "" && !text.endsWith("\n")) text += "\n";
	const written = checkConfig(text);
	if (!Bun.deepEquals(written.raw, updated))
		throw new SwbError("the edit came out different from the change; nothing saved. Edit config.toml by hand instead");
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.${process.pid}.${randomHex(4)}.tmp`;
	writeFileSync(temp, text);
	const mode = statSync(path, { throwIfNoEntry: false })?.mode;
	if (mode !== undefined) chmodSync(temp, mode & 0o777);
	renameSync(temp, path);
	return written;
}

function edited(text: string, before: Raw, after: Raw, shape: PresetsShape | undefined): string {
	for (const key of keysOf(before, after)) {
		const [was, now] = [before[key], after[key]];
		if (key === "presets" || Bun.deepEquals(was, now)) continue;
		if (!isTable(was) && !isTable(now)) {
			text = setPair(text, { table: null }, key, now, Object.keys(after));
			continue;
		}
		const [a, b] = [isTable(was) ? was : {}, isTable(now) ? now : {}];
		for (const sub of keysOf(a, b)) if (!Bun.deepEquals(a[sub], b[sub])) text = setPair(text, { table: key }, sub, b[sub], Object.keys(b));
		if (now === undefined) text = dropEmptyTable(text, key);
	}
	return editPresets(text, before.presets as Raw[] | undefined, after.presets as Raw[] | undefined, shape);
}

function editPresets(text: string, before: Raw[] | undefined, after: Raw[] | undefined, shape: PresetsShape | undefined): string {
	if (Bun.deepEquals(before, after)) return text;
	if (before === undefined) return appendPresets(text, after as Raw[]);
	if (presets(parse(text).root).length !== before.length) throw unwritable("presets");
	if (after === undefined) {
		for (let i = before.length - 1; i >= 0; i--) text = cut(text, ...presetSpan(text, parse(text).root, i));
		return text;
	}
	const entries = reshape(before, shape, after[before.length] as Raw);
	if (shape?.kind === "add") text = appendPresets(text, [entries.at(-1) as Raw]);
	else if (shape?.kind === "remove") text = cut(text, ...presetSpan(text, parse(text).root, shape.index));
	else if (shape?.kind === "move") text = movePreset(text, shape);
	if (entries.length !== after.length)
		throw new Error(`[[presets]] went from ${entries.length} entries to ${after.length} with no shape to say how`);
	after.forEach((entry, i) => {
		const was = entries[i] as Raw;
		for (const key of keysOf(was, entry))
			if (!Bun.deepEquals(was[key], entry[key])) text = setPair(text, { preset: i }, key, entry[key], Object.keys(entry));
	});
	return text;
}

// ── the text ──────────────────────────────────────────────────────────

type Where = { table: string | null } | { preset: number };
type Section = { header: AST.TOMLTable | null; pairs: AST.TOMLKeyValue[] };

/**
 * Sets one pair in a section of the file, or removes it when `value` is undefined. A new pair goes after the nearest key
 * `order` puts before it, or before the section's first pair when there is none.
 */
function setPair(text: string, where: Where, key: string, value: unknown, order: string[]): string {
	const { root, comments } = parse(text);
	const section = sectionOf(root, where);
	const pair = section?.pairs.find((p) => named(p, key));
	if (pair) {
		if (value === undefined) return cut(text, lineStart(text, pair.range[0]), nextLine(text, pair.range[1]));
		const [start, end] = pair.value.range;
		// Writing the value whole would drop comments between its lines, which the file keeps for every key not removed.
		if (comments.some((c) => c.range[0] > start && c.range[1] < end)) throw unwritable(key);
		return text.slice(0, start) + valueText(value) + text.slice(end);
	}
	if (value === undefined) return text;
	if (!section) return insertTable(text, root, stringify({ [(where as { table: string }).table]: { [key]: value } }));
	const line = `${stringify({ [key]: value }).trim()}\n`;
	const before = order.slice(0, order.indexOf(key)).reverse();
	const anchor = before.map((k) => section.pairs.find((p) => named(p, k))).find((p) => p !== undefined);
	if (anchor) return insertAt(text, nextLine(text, anchor.range[1]), line);
	const first = section.pairs[0];
	if (first) return insertAt(text, lineStart(text, first.range[0]), line);
	if (section.header) return insertAt(text, nextLine(text, section.header.key.range[1]), line);
	const table = root.body.find((n) => n.type === "TOMLTable");
	return table ? insertAt(text, leadStart(text, table.range[0]), `${line}\n`) : insertAt(text, text.length, line);
}

/** The pairs a section holds; null for a table the file doesn't have. A form Settings doesn't write stops the edit. */
function sectionOf(root: AST.TOMLTopLevelTable, where: Where): Section | null {
	const pairs = root.body.filter((n) => n.type === "TOMLKeyValue");
	if ("preset" in where) {
		const header = presets(root)[where.preset];
		if (!header || pairs.some((p) => keyOf(p)[0] === "presets")) throw unwritable("presets");
		return { header, pairs: header.body };
	}
	if (where.table === null) return { header: null, pairs };
	const name = where.table;
	if (pairs.some((p) => keyOf(p)[0] === name)) throw unwritable(name);
	const header = tables(root).find((t) => t.kind === "standard" && t.resolvedKey.length === 1 && t.resolvedKey[0] === name);
	return header ? { header, pairs: header.body } : null;
}

/** A new [table] goes before the first [[presets]], which reads best at the end, or else at the end. */
function insertTable(text: string, root: AST.TOMLTopLevelTable, block: string): string {
	const first = presets(root)[0];
	if (first) return insertAt(text, leadStart(text, first.range[0]), `${block.trim()}\n\n`);
	return appendBlock(text, block);
}

function appendPresets(text: string, list: Raw[]): string {
	return appendBlock(text, stringify({ presets: list }));
}

function appendBlock(text: string, block: string): string {
	const body = text.replace(/\n+$/, "");
	return `${body}${body.trim() === "" ? "" : "\n\n"}${block.trim()}\n`;
}

function dropEmptyTable(text: string, name: string): string {
	const header = sectionOf(parse(text).root, { table: name })?.header;
	if (!header || header.body.length > 0) return text;
	return cut(text, lineStart(text, header.range[0]), nextLine(text, header.key.range[1]));
}

/**
 * A [[presets]] entry's lines: the comments directly above its header, through its last pair and the comments directly
 * below it. A comment after a blank line belongs to no entry, and stays.
 */
function presetSpan(text: string, root: AST.TOMLTopLevelTable, index: number): [number, number] {
	const header = presets(root)[index] as AST.TOMLTable;
	const next = tables(root).find((t) => t.range[0] > header.range[0]);
	const limit = next ? leadStart(text, next.range[0]) : text.length;
	let end = nextLine(text, header.range[1]);
	while (end < limit && text.slice(end, nextLine(text, end)).trimStart().startsWith("#")) end = nextLine(text, end);
	return [leadStart(text, header.range[0]), end];
}

/** Where the run of comment lines directly above a header starts; the header's own line when there is none. */
function leadStart(text: string, at: number): number {
	let start = lineStart(text, at);
	while (start > 0) {
		const above = lineStart(text, start - 1);
		if (!text.slice(above, start).trimStart().startsWith("#")) break;
		start = above;
	}
	return start;
}

/** Moves one entry's lines, leaving the blank lines, comments, and other tables between entries where they were. */
function movePreset(text: string, shape: PresetsShape): string {
	const root = parse(text).root;
	const spans = presets(root).map((_, i) => presetSpan(text, root, i));
	const entries = spans.map(([start, end]) => text.slice(start, end).replace(/\n?$/, "\n"));
	const gaps = spans.map(([, end], i) => text.slice(end, spans[i + 1]?.[0] ?? text.length));
	const moved = reshape(entries, shape, "");
	return text.slice(0, (spans[0] as [number, number])[0]) + moved.map((entry, i) => entry + gaps[i]).join("");
}

/** smol-toml reads the file for its values and this parser for where they sit; one that only smol-toml takes isn't edited. */
function parse(text: string): { root: AST.TOMLTopLevelTable; comments: AST.Comment[] } {
	try {
		const program = parseTOML(text);
		return { root: program.body[0], comments: program.comments };
	} catch (error) {
		if (!(error instanceof ParseError)) throw error;
		throw new SwbError(
			`Settings can't edit config.toml as it's written (${(error as Error).message}); nothing saved. Edit it by hand instead`,
		);
	}
}

function tables(root: AST.TOMLTopLevelTable): AST.TOMLTable[] {
	return root.body.filter((n) => n.type === "TOMLTable");
}

function presets(root: AST.TOMLTopLevelTable): AST.TOMLTable[] {
	return tables(root).filter((t) => t.kind === "array" && t.resolvedKey[0] === "presets");
}

function keyOf(pair: AST.TOMLKeyValue): string[] {
	return pair.key.keys.map((k) => (k.type === "TOMLBare" ? k.name : k.value));
}

function named(pair: AST.TOMLKeyValue, key: string): boolean {
	const k = keyOf(pair);
	return k.length === 1 && k[0] === key;
}

function valueText(value: unknown): string {
	const line = stringify({ v: value }).trim();
	return line.slice(line.indexOf("=") + 1).trim();
}

function lineStart(text: string, at: number): number {
	return text.lastIndexOf("\n", at - 1) + 1;
}

function nextLine(text: string, at: number): number {
	const end = text.indexOf("\n", at);
	return end === -1 ? text.length : end + 1;
}

function insertAt(text: string, at: number, line: string): string {
	const head = text.slice(0, at);
	return `${head}${head !== "" && !head.endsWith("\n") ? "\n" : ""}${line}${text.slice(at)}`;
}

/** Removes a run of whole lines; where that leaves two blank lines meeting, or one at either end, one goes. */
function cut(text: string, start: number, end: number): string {
	const head = text.slice(0, start);
	let tail = text.slice(end);
	if ((head === "" || head.endsWith("\n\n")) && tail.startsWith("\n")) tail = tail.slice(1);
	if (head.endsWith("\n\n") && tail === "") return head.slice(0, -1);
	return head + tail;
}

function keysOf(a: Raw, b: Raw): string[] {
	return [...new Set([...Object.keys(a), ...Object.keys(b)])];
}

function isTable(value: unknown): value is Raw {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwritable(name: string): SwbError {
	return new SwbError(`Settings can't edit ${name} as config.toml writes it; nothing saved. Edit config.toml by hand instead`);
}
