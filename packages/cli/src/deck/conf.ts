import { SESSION_URL } from "@swb/shared";
import { hook, inOrder, notify } from "../tmux.ts";

/** The Deck's session. There is one, which every `swb` attaches its terminal to. */
export const DECK = "deck";

/** The session whose pane renders the Deck's cards. */
export const PLACEHOLDER = "placeholder";

/** A key's or click's command to the Deck, which the keys and clicks after it wait for. */
const deckCmd = (what: string) => inOrder(`__deck ${what}`);
/** Word to the Deck from a hook, or ahead of a key's own effect, which nothing waits for. */
const tellDeck = (what: string) => notify(`__deck ${what}`);
const roster = (what: string) => deckCmd(`roster ${what}`);
/** From the roster: the pane the keyboard last left, or the session's agent when that pane is gone. */
const backToStage = `if -F '#{P:#{?pane_last,1,}}' { last-pane } { ${deckCmd("stage")} }`;

/**
 * One pane toward h, j, k, or l, never wrapping, as ctrl-hjkl and an Editor at its own edge both move. Leftward off a
 * hidden roster's Stage shows it.
 */
export function nav(k: "h" | "j" | "k" | "l"): string {
	const narrow = k === "h" ? "select-pane -Z -t :.0" : k === "l" ? "select-pane -Z -t :.1" : "";
	const [edge, flag] = { h: ["left", "L"], j: ["bottom", "D"], k: ["top", "U"], l: ["right", "R"] }[k];
	// Past the left edge is always the roster: hidden, or still joining back after M-a z, the roster queues the move behind that.
	// From the roster itself there's nowhere to go.
	const off = k === "h" ? `if -F '${IN_ROSTER}' {} { ${roster("focus")} }` : "";
	return `if -F '#{@swb_narrow}' { ${narrow} } { if -F '#{pane_at_${edge}}' { ${off} } { select-pane -${flag} } }`;
}

/**
 * Overlays, the Peek among them, are floating panes the roster paints (see overlay.ts), and the roster keeps the
 * keyboard. tmux looks at every event first: the pointer leaving both the roster and every overlay, or a key typed
 * outside the roster, puts away the overlays that go with it, @swb_leave's kill-panes, before the event goes on, and
 * tells the roster. The Deck names the roster's pane in @swb_roster, and the roster sets @swb_watch while it wants to
 * hear of it. In a mouse binding the pane formats are the pane under the pointer.
 */
const OVER_OVERLAY = "#{pane_floating_flag}";
const POINTER_AWAY = `#{&&:#{@swb_watch},#{&&:#{!=:#{mouse_pane},#{@swb_roster}},#{!:${OVER_OVERLAY}}}}`;
const KEY_AWAY = "#{&&:#{@swb_watch},#{!=:#{pane_id},#{@swb_roster}}}";
const LEAVE = `set -u @swb_watch ; if -F '#{@swb_leave}' { run-shell -C '#{@swb_leave}' ; set -u @swb_leave } ; ${tellDeck("pointer-out")}`;

const IN_ROSTER = "#{==:#{pane_id},#{@swb_roster}}";

/** What a mouse event no binding of the Deck's takes does: the pane under the pointer has it. */
const MOUSE_ON = `if -F '${POINTER_AWAY}' { ${LEAVE} } ; send-keys -M`;

/**
 * A session that switched the Deck to another leaves word on the other's agent pane, the one pane that carries
 * @swb_host, in the Deck's @swb_arrival; one that showed me a file leaves it on its Editor's, whose @swb_role says so.
 * @swb_arrival_on names which. It holds for ARRIVAL_HOLD_MS, a key or press meanwhile marks it touched, and
 * the Deck ends the hold by taking it away if touched; after that, the first key or press takes it away. tmux keeps it
 * all, so no keystroke starts a process.
 */
export const ARRIVAL_HOLD_MS = 10_000;
const ARRIVAL_SEEN = "if -F '#{@swb_arrival}' { if -F '#{@swb_arrival_held}' { set @swb_arrival_touched 1 } { set -u @swb_arrival } }";
const ARRIVAL_LABEL =
	"#{?#{&&:#{@swb_arrival},#{==:#{?#{@swb_host},agent,#{@swb_role}},#{@swb_arrival_on}}}, #[fg=black bg=yellow bold] #{@swb_arrival} #[default],}";

/**
 * The pane each of prefix h, j, k, l reaches from the focused one, kept in window options for the border labels. tmux's
 * {left-of} and the rest wrap around, so an edge sets none; from the roster, l goes back to the pane it was left from.
 */
const KEY_TARGETS = [
	`if -F '#{pane_at_left}' { set -wu @swb_key_h } { set -wF -t '{left-of}' @swb_key_h '#{pane_id}' }`,
	`if -F '#{pane_at_bottom}' { set -wu @swb_key_j } { set -wF -t '{down-of}' @swb_key_j '#{pane_id}' }`,
	`if -F '#{pane_at_top}' { set -wu @swb_key_k } { set -wF -t '{up-of}' @swb_key_k '#{pane_id}' }`,
	`if -F '${IN_ROSTER}' { set -wF @swb_key_l '#{P:#{?pane_last,#{pane_id},}}' } { if -F '#{pane_at_right}' { set -wu @swb_key_l } { set -wF -t '{right-of}' @swb_key_l '#{pane_id}' } }`,
].join(" ; ");

const keyOf = (k: string, otherwise: string) => `#{?#{==:#{pane_id},#{@swb_key_${k}}},${k},${otherwise}}`;
/** The key that reaches this pane from the focused one; prefix Tab reaches the roster from anywhere. */
const PANE_KEY = keyOf("h", keyOf("j", keyOf("k", keyOf("l", `#{?${IN_ROSTER},Tab,}`))));
/**
 * Each pane names itself on its top edge, and the focused one's name is lit: a divider shared by two panes can't say
 * which of them has the keyboard. While the prefix is down, the others show the key that reaches them.
 */
const NAME_LABEL = [
	"#{?#{@swb_label},#{?pane_active,",
	"#[fg=black bg=cyan bold] #{@swb_label} #[default],",
	`#{?#{&&:#{client_prefix},${PANE_KEY}},#[fg=black bg=yellow bold] ${PANE_KEY} #[default],}`,
	"#[fg=brightblack] #{@swb_label} #[default]},}",
	ARRIVAL_LABEL,
].join("");

/**
 * While split's divider is dragged, a notch marks the column agent_width puts it at, in the Deck's top edge, over
 * whichever pane that column falls in, in place of its label: a release near it snaps back. The Stage keeps the column in @swb_notch
 * while it's split, and the drag binding names the slot whose border is dragged in @swb_dragging; the divider is the
 * Editor's, in the main slot. tmux has no format that repeats a character, so the rule after the notch is @swb_rule cut
 * to length, and that length is its own option because a comma in a trim's width ends it early.
 */
const NOTCH_AT = "#{e|-|:#{@swb_notch},#{pane_left}}";
const NOTCH_TRAIL = `#{e|-|:#{e|-|:#{pane_width},${NOTCH_AT}},1}`;
const DRAGGING_SPLIT = "#{&&:#{@swb_notch},#{==:#{@swb_dragging},main}}";
const NOTCH_HERE = `#{&&:#{&&:${DRAGGING_SPLIT},#{pane_at_top}},#{&&:#{e|>=|:${NOTCH_AT},0},#{e|<|:${NOTCH_AT},#{pane_width}}}}`;
const NOTCH = "#[align=right]#[fg=default]┰#[fg=brightblack]#{?#{e|>|:#{E:@swb_notch_trail},0},#{=/#{E:@swb_notch_trail}/:@swb_rule},}";
const ON_SPLIT_DIVIDER = "#{&&:#{@swb_notch},#{==:#{@swb_slot},main}}";
const DRAG_ENDED = `if -F '${DRAGGING_SPLIT}' { ${deckCmd("split-dragged")} } ; set -gu @swb_dragging`;

const PANE_LABEL = `#{?${NOTCH_HERE},${NOTCH},${NAME_LABEL}}`;

/**
 * A session's link under the pointer, as a harness draws one: an OSC 8 hyperlink, which tmux keeps for each cell. The
 * id's characters are the only ones it takes, so the link reaches the shell below as a plain word.
 */
const ON_SESSION_LINK = `#{m/r:^${SESSION_URL.replaceAll(".", "\\.")}[A-Za-z0-9._-]+$,#{mouse_hyperlink}}`;

/** A mouse binding that hands an overlay its event, never selecting it, and otherwise puts away what leaves first. */
function overlayAware(key: string, otherwise: string): string {
	return `bind -n ${key} { ${ARRIVAL_SEEN} ; if -F '${OVER_OVERLAY}' { send-keys -M } { if -F '${POINTER_AWAY}' { ${LEAVE} } ; ${otherwise} } }`;
}

/** A hook on a window that runs only for the Deck's: a session's own window changes too, as panes swap in and out of it. */
function deckHook(name: string, command: string): string {
	return `set-hook -g ${name} { if -F '#{==:#{session_name},${DECK}}' { ${command} } }`;
}

/**
 * What a window of the Deck's wears, which no session's own window does: its labels, dimming, and a pane whose process
 * exits kept where it is, for the roster to swap out, so the Deck's layout never moves under it. Dimming darkens
 * rendered colors, a harness's painted cursor included, without changing its own terminal or theme; pane styles have no
 * session context, so the roster is told by its pane-local label, not @swb_roster.
 */
export function deckWindow(target: string): string[] {
	const options: [string, string][] = [
		["window-style", `dim=#{?#{||:#{||:#{==:#{@swb_label},swb},${OVER_OVERLAY}},#{@swb_card}},0,#{?#{==:#{@swb_scheme},light},15,35}}`],
		["window-active-style", "dim=0"],
		["pane-border-status", "top"],
		["remain-on-exit", "on"],
	];
	return options.flatMap(([option, value]) => [";", "set", "-w", "-t", target, option, value]).slice(1);
}

/**
 * The Deck's part of the server's config. Prefix bindings and hooks report to the roster through its socket. The prefix
 * itself is the Deck's to set, from its config; see applyPrefix.
 */
export function deckConf(): string[] {
	return [
		// The roster turns the Deck's status line on while it's off-screen: the line is the mouse's way back to it.
		"set -g status-position top",
		"set -g status-style default",
		`set -g status-format[0] "#[range=user|roster] #[bold]◂ #{s/C-/Ctrl+/:#{s/M-/Alt+/:prefix}} z#[nobold] show list #[norange]"`,
		`bind -n MouseDown1Status { ${ARRIVAL_SEEN} ; if -F '#{==:#{mouse_status_range},roster}' { if -F '#{@swb_narrow}' { select-pane -Z -t :.0 } { ${roster("focus")} } } }`,
		// The mouse events left to Any are mostly the pointer's motion, which passes over an arrival without taking it away.
		`bind -n Any if -F '#{mouse_pane}' { ${MOUSE_ON} } { ${ARRIVAL_SEEN} ; if -F '${KEY_AWAY}' { ${LEAVE} } ; send-keys }`,
		// A card's own process hears Esc, but a harness starting on the Stage would take it as typeahead; its pane is tagged until it registers.
		`bind -n Escape { ${ARRIVAL_SEEN} ; if -F '${KEY_AWAY}' { ${LEAVE} } ; if -F '#{@swb_starting}' { ${deckCmd("esc")} } { send-keys Escape } }`,
		// tmux's own defaults, but for overlays; a right click on a pane that takes no mouse no longer opens tmux's menu.
		// A click on a session's link goes to that session; the harness drawing it never hears of the click.
		overlayAware(
			"MouseDown1Pane",
			`if -F '${ON_SESSION_LINK}' { ${deckCmd("link #{mouse_hyperlink}")} } { select-pane -t= ; send-keys -M }`,
		),
		overlayAware(
			"MouseDown2Pane",
			"select-pane -t= ; if -F '#{||:#{pane_in_mode},#{mouse_any_flag}}' { send-keys -M } { paste-buffer -p }",
		),
		overlayAware("MouseDown3Pane", "if -F '#{mouse_any_flag}' { select-pane -t= ; send-keys -M }"),
		overlayAware("WheelUpPane", "if -F '#{||:#{alternate_on},#{||:#{pane_in_mode},#{mouse_any_flag}}}' { send-keys -M } { copy-mode -e }"),
		overlayAware("DoubleClick1Pane", "select-pane -t= ; if -F '#{||:#{pane_in_mode},#{mouse_any_flag}}' { send-keys -M }"),
		overlayAware("TripleClick1Pane", "select-pane -t= ; if -F '#{||:#{pane_in_mode},#{mouse_any_flag}}' { send-keys -M }"),
		// tmux's floating panes are the roster's to make and place: ctrl-drag would make one, alt-drag move one.
		"unbind -n C-MouseDrag1Pane",
		"unbind -n C-MouseDrag1Empty",
		"unbind -n M-MouseDrag1Pane",
		"unbind -n M-MouseDrag1Border",
		"set -g pane-border-lines single",
		"set -g pane-border-style fg=brightblack",
		"set -g pane-active-border-style fg=brightblack",
		"set -g pane-border-indicators off",
		`set -g pane-border-format "${PANE_LABEL}"`,
		`set -g @swb_rule '${"─".repeat(400)}'`,
		`set -g @swb_notch_trail '${NOTCH_TRAIL}'`,
		// tmux's own drag, which carries on without these bindings once it starts; swb hears where split's divider was let go.
		`bind -n MouseDrag1Border { resize-pane -M ; set -gF @swb_dragging '#{@swb_slot}' }`,
		// A drag let go past where the divider could follow ends over a pane, not the border.
		`bind -n MouseDragEnd1Border { ${DRAG_ENDED} }`,
		`bind -n MouseDragEnd1Pane { ${DRAG_ENDED} ; ${MOUSE_ON} }`,
		`bind -n DoubleClick1Border { if -F '${ON_SPLIT_DIVIDER}' { ${deckCmd("split-reset")} } }`,
		// tmux 3.8 paints popups dark grey by default, whatever the terminal's theme; help wears the terminal's own.
		"set -g popup-border-style default",
		"set -g set-titles on",
		"set -g set-titles-string swb",
		// The roster is pane 0 while it shows; the Stage's panes follow, and overlays after them. A narrow Deck shows one pane
		// at a time and never splits, so its moves carry the zoom along. @swb_hidden mirrors whether the wide Deck's roster is hidden; only the roster sets it.
		`bind Tab if -F '#{@swb_narrow}' { if -F '#{pane_index}' { select-pane -Z -t :.0 } { select-pane -Z -t :.1 } } { if -F '#{@swb_hidden}' { ${roster("focus")} } { if -F '#{pane_index}' { select-pane -t :.0 } { ${backToStage} } } }`,
		`bind h ${nav("h")}`,
		// j and k move between panes on the Stage; the roster has none above or below, so there they move between sessions.
		`bind j if -F '${IN_ROSTER}' { ${deckCmd("key J")} } { ${nav("j")} }`,
		`bind k if -F '${IN_ROSTER}' { ${deckCmd("key K")} } { ${nav("k")} }`,
		`bind l if -F '#{||:#{@swb_narrow},#{||:#{pane_index},#{@swb_hidden}}}' { ${nav("l")} } { ${backToStage} }`,
		...(["h", "j", "k", "l"] as const).map(
			(k) => `bind -n C-${k} { ${ARRIVAL_SEEN} ; if -F '#{@swb_editor}' { send-keys C-${k} } { ${nav(k)} } }`,
		),
		// z says which it means as it's pressed, so it lands the same whichever order it and an h just after reach the roster.
		`bind z if -F '#{@swb_narrow}' { select-pane -Z -t :.0 } { if -F '#{@swb_hidden}' { ${roster("show")} } { ${roster("hide")} } }`,
		...[..."nNawxRyY/JKmgdSpu,[]f!"].map((k) => `bind ${k} ${deckCmd(`key ${k}`)}`),
		`bind e ${deckCmd("view-swap")}`,
		`bind v ${deckCmd("view-split")}`,
		`bind = ${deckCmd("split-reset")}`,
		`bind s ${deckCmd("shell")}`,
		"bind q detach-client",
		`bind ? ${deckCmd("help")}`,
		hook("client-focus-in", "__deck terminals"),
		hook("client-focus-out", "__deck terminals"),
		hook("client-attached", "__deck terminals"),
		hook("client-detached", "__deck terminals"),
		hook("client-light-theme", "__deck terminal-scheme light"),
		hook("client-dark-theme", "__deck terminal-scheme dark"),
		deckHook("window-pane-changed[0]", tellDeck("focus #{pane_id}")),
		deckHook("window-pane-changed[1]", KEY_TARGETS),
		deckHook("window-layout-changed[0]", KEY_TARGETS),
		deckHook("session-window-changed[0]", tellDeck("focus #{pane_id}")),
		deckHook("window-resized[0]", tellDeck("layout")),
	];
}

/**
 * The prefix, as the Deck's config names it, and pressing it twice to send it on. A reload of the server's config,
 * which unbinds the prefix table, takes the second with it until the next Deck sets it again.
 */
export function applyPrefix(prefix: string, previous: string | null): string[] {
	const unbind = previous && previous !== prefix ? ["unbind", "-q", previous, ";"] : [];
	return [...unbind, "set", "-g", "prefix", prefix, ";", "bind", prefix, "send-keys", prefix];
}
