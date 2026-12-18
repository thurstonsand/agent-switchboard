# Agent Switchboard

`swb` keeps track of every coding-agent session I start, in pi, Claude Code, or Codex, from its first turn until I archive it, across quits, crashes, and reboots, and gets me back into any of them in one keystroke. The sessions can message each other, across harnesses and projects.

Sessions run headless in a dedicated tmux server. `swb` opens a Deck: a roster of those sessions, showing which ones need me, beside the selected session's real, interactive pi, Claude Code, or Codex.

## Install

`swb` needs tmux 3.8 or newer. Its pi line requires Pi 1.8.0 or newer.

1. Install `swb` on Linux x64 or Apple Silicon with Homebrew (includes tmux):

   ```sh
   brew install thurstonsand/tap/swb
   ```

   Or download the binary from the [latest release](https://github.com/thurstonsand/agent-switchboard/releases/latest) or use mise:

   ```sh
   mise use -g github:thurstonsand/agent-switchboard
   ```

2. The pi line, swb's pi extension, from npm, or from this repo's generated `pi` branch where an npm mirror lags. With pi-sessions, it needs pi-sessions 0.22.0 or later:

   ```sh
   pi install npm:@thurstonsand/pi-agent-switchboard
   pi install git:github.com/thurstonsand/agent-switchboard@pi
   ```

## Use

```text
swb                          open the Deck as it was left
swb -c, --continue           move the Deck to this Project's most recent session, or a new one
swb new [--cwd DIR] [--harness pi|claude|codex]   move the Deck to a new session
swb open ID                  move the Deck to a session
swb adopt ID|TRANSCRIPT      track a pi, Claude Code, or Codex session run outside swb, then open it; quit it first
swb adopt --all              track every session pi, Claude Code, and Codex ran outside swb, archived, and index them
swb ls [--json]              list sessions with derived state
swb dirs [--json]            list the directories n offers for a new session
swb archive ID [--yes]       archive a session; one with schedules, which archiving cancels, asks first, or needs --yes
                             without a terminal
swb unarchive ID             reopen an archived session
swb snooze ID one_hour|one_day|monday|next_message|off|TIME   snooze a session; TIME is ISO 8601, local unless it has an offset
swb quit [--force]           stop every session, the Deck, and swb's clock; sessions stay open
swb wake ID                  start a dormant session in the background
swb move ID DIR              move a session to another directory
swb reload ID [--idle]       restart a session's agent on fresh config and have it carry on; --idle waits for its turn to end and leaves it waiting
swb models [--harness H] [QUERY]   list every model and agent the harnesses offer
swb launch [--harness H] [--model M] [--effort E] [--agent A] [--cwd DIR] [--from ID] [--title T]   start a new session in the background on a preset; naming none, the one nearest what --from runs, else the default; its briefing on stdin
swb send --from ID --to ID [--report-back] [--cancel]   message a session; the body on stdin
```

### Harnesses

swb runs Claude Code (2.1.333 or later) and Codex CLI (0.149 or later) the way it runs pi: the real TUI, in swb's tmux server, on the roster. Each plugs in through a **line** that swb ships and loads itself, so there is nothing else to install: Claude Code gets a plugin with a mod, and Codex runs on a private app-server that swb starts with it. For Codex, swb adds switched-off `[mcp_servers.swb]`, `[mcp_servers.swb_read]`, and `[mcp_servers.swb_workspace]` to `~/.codex/config.toml` when they're missing, which only swb's own Codex sessions switch on, pointed at one local HTTP server that swb runs for all of them; a plain `codex` never offers swb's tools. `n`'s picker shows the preset a new session starts on, harness and model, on a card on the Stage; it opens on the default, and `Tab` drops the rest of the shortlist in Settings' order, with the same numbers for one key to pick (see Settings).

Every managed session's agent gets the same tools, whatever its harness. Each answers as an MCP tool with an output schema does, the same in every harness: structured content, where a tool that only acts answers `{ "response": … }`, what it did and what to do next, a message adds whether its session took it, one that creates something adds its `id` or `path`, and one that lists answers the list; and the same in text. Each harness picks what its model reads: pi's reads the text, Claude Code's and Codex's the JSON. In code mode, a pi or Codex script gets the object; on Codex's code-mode-only models, `session_list`, `session_search`, `session_recall`, and `session_list_schedules` live only inside `exec`, and the rest stay in the model's tool list, since a script might never pass on what a result says to do with the turn.

- `session_list`: every other open session, in any harness or project, with its state and Group
- `session_search`: every other session's conversation, open or archived, its subagents' included, searched by words, "phrases", and filters (`harness:`, `project:`, `group:`, `file:`, `after:`, `before:`, `archived:`), best match first with the passages that matched
- `session_recall`: a question about another session's conversation, answered by a reader with its own context, run in the asker's own harness, so the transcript never fills the asker's
- `session_send_message`: a message to one of them, arriving mid-turn when it's working, or starting a turn when it's idle
- `session_launch`: starts a new session in any harness, whose first turn is the briefing it's given, in the launcher's Group when both are in one Project; `group` names another, or `null` none. With `at` or `cron` and a `schedule_label`, as `session_schedule` takes them, it launches one later, or a new one each time the cron fires
- `session_schedule`: a message for later, once (`at`: an ISO 8601 time or duration) or on a 5-field cron, to this session or another; `snooze` snoozes the recipient until then
- `session_list_schedules`: the schedules a session set or receives
- `session_unschedule`: cancels one of them
- `swb_update_session`: archives, unarchives, snoozes, or unsnoozes a session, moves it into a Group, retitles it, reloads it, or cancels its turn, any of them in one call. `family` archives everything it started too; a member mid-turn, blocked, cut off, or errored refuses the whole call by name, changing nothing, until `cancel_turns` archives it anyway and cancels the turn. A new title becomes the harness's own name: pi and Codex take it at once, and Claude Code with its next prompt. Renaming the session in its harness later wins
- `swb_ask_user`: marks the turn as ending on a question for you. The session's row shows a yellow `?` and its Peek the reply's opening sentence, the question, until its next turn starts, whether you or another session start it. An Asking session never folds into Inactive; snooze it to put it off
- `swb_show_session`: takes you to another session, moving the Deck you're watching this one in onto it as clicking its row would; `view` (`agent`, `editor`, or `split`) opens it in a given view instead of the one it was last left in
- `swb_show_file`: opens a file at a line in the session's nvim Editor. An agent may open a document it wrote or substantially revised for you, or the passage it's explaining, without waiting for you to ask. While the Deck shows that session, it puts the keyboard on it: split where the Deck is wide enough, the Editor alone where it isn't, with a yellow word on its border saying which agent opened what. While it doesn't, the session's view changes the same way, so the file is waiting there when you come back to it. An Editor that isn't running yet starts and shows first, so anything your nvim config stops on at startup is yours to answer before the file opens. The file opens in a window already showing it, else a new tab, leaving every layout you had, Diffview's included. Agents get the tool only when `editor` is nvim, as of their session's start; an Editor already running as another program, or started by an swb from before this, can't open files until you quit it, and the agent is told so
- `swb_move_session`: deferred tool (discovered via `tool_search` / `ToolSearch`) that moves the calling session to another directory (unavailable to Operators), restarting its harness there with its conversation intact and clearing its Group when crossing Projects
- `swb_worktree_list`, `swb_worktree_fork`, `swb_worktree_checkout`, `swb_worktree_merge`, `swb_worktree_remove`, `swb_worktree_rebranch`: deferred git worktree tools (discovered via `tool_search` / `ToolSearch`), offered when `wt` is installed to sessions inside git repositories, and to Operators, which name the repository with `repo` (any session may) and never move. Fork and checkout let the agent choose whether to move the session; merge, remove, and rebranch refuse to touch a worktree still used by another open session

When `swb` offers worktree tools, it hides the standalone `wt` skill from the agent's skill list and tells the agent to prefer those tools over shell commands. You can leave the skill installed for sessions outside `swb`.

In pi and Claude Code, `/mv <dir>` and `/wt <subcommand>` run session-aware directory moves and `wt` worktree commands directly with zero LLM tokens (mirroring the `wt` CLI). In pi, if `@thurstonsand/pi-wt` is also installed, `swb` yields `/mv` and `/wt` to it so the two never conflict. For Codex, sessions switch on `[mcp_servers.swb_workspace]` for the deferred move and worktree tools.

Messages wait in swb's db until their session takes them, so one sent to a session that's starting, or whose sender has quit, still arrives. Claude Code takes a message at its next tool call, or as a new turn when idle; pi and Codex steer the running turn. Codex's own `/archive` archives the session in swb too.

In a linked worktree, `swb_update_session` also offers `delete_worktree: true` with `archived: true`, for the calling session only. Add `family: true` to archive its descendants too, deleting only this worktree. The Deck's archive prompt offers clickable `d Archive; delete worktree` and `D Family (N); delete worktree` choices; `a` and `A` still archive without deleting. A dirty worktree shows `Uncommitted changes` instead of the delete choices. Neither offers deletion in the main checkout or outside Git. Deletion keeps the branch and conversations, but removes ignored files too. It refuses modified or untracked files, locked worktrees, scheduled launches into the directory that sessions outside the selection set, and other open or live sessions using it outside the selected family. Forced family deletion waits for cancelled turns to stop before removing anything.

Unarchiving does not recreate a deleted worktree. A conversation whose directory is gone resumes in its recorded Project root, with the same id and history and a notice that the files and branch may differ. This includes previously archived sessions that shared the worktree, in all three harnesses. If the Project root is gone too—or a non-Git session's only directory is gone—waking fails explicitly until a directory is restored; it never starts in `$HOME` instead.

swb's clock runs in its tmux server, which stays up after the Deck's terminals close, so schedules fire with no Deck open. After a reboot it starts with the first `swb`; anything due meanwhile, or while the machine slept, fires then, and the message says when it was scheduled for and when it arrived. A recurring schedule that missed several runs fires once. If a saved recurrence is no longer valid when due, swb cancels it and messages the session that set it with the reason. Claude Code's own scheduler (`CronCreate`, `/loop`) is switched off in sessions swb runs, since it dies with its process. `swb quit` stops everything; sessions stay open and schedules wait for the next `swb`.

A snoozed session waits in the roster's Snoozed section, folded like Archived, each row saying when it wakes, `↘` for its next message. A timed snooze holds through any conversation; `next_message` ends with the next message or prompt. Blocked, cut off, failed to start, or errored, it shows in its usual place anyway, and when its time runs out it comes back Unseen, so it can't fold into Inactive before you've looked.

An idle session nobody is viewing stops after `reap_after`; the one on the Deck's Stage counts as viewed, whether or not a terminal is on the Deck, and an upgrade stops idle sessions; pi and Claude Code get their unsent prompt back on the next wake. Codex has no way for swb to read its prompt box, so a Codex session loses an unsent prompt when it stops.

### With pi-sessions

Inside a managed pi, swb owns coordination between sessions and recall of them, `session_search` and `session_ask` among them, so pi-sessions keeps only its subagent tools (`subagent_launch`, `subagent_send`, and the rest). Subagents still run in their parent's tmux and never become sessions. A pi launched by another session records its parent where pi-sessions sees it, so the lineage survives the session leaving swb. The roster nests a session under the one that started it, and marks one whose parent sits elsewhere `↳`, blue when an Operator started it. Its Peek names the parent.

In the roster, `j`/`k` move, `Enter` focuses the session (waking it if it's dormant), `w` wakes it in the background (either one continues a turn its process died in), `x` stops its agent and keeps it open, or calls off one still starting, `R` restarts its agent on the same conversation, so it reads its instructions, settings, extensions, plugins, and MCP servers afresh, and has it carry on (a running turn picks back up), `n` picks a directory for a new session, starting from the highlighted one, `N` adds a directory and starts one there, `a` archives or unarchives, cancelling every schedule the session set or receives (on a session that started others still open, it asks first whether they go too, and when any session going has schedules, it then names them and asks again; `swb archive` asks too, or needs `--yes` without a terminal; an archived session stays where it was, its card on the Stage, until the cursor leaves it, and `M-a a` brings the keyboard to it), `s` snoozes for an hour, a day, a week, or until its next message, or unsnoozes, `u` marks it Unseen, its `●` showing at once and holding while it stays on the Stage, until you leave it and come back (or `u` again takes the mark off), `p` goes to the session that started this one, `[`/`]` step back and forward through the sessions you visited, as a browser's back and forward do, passing over archived ones (from the agent, `M-a [`/`M-a ]` focus it there, waking it), `h`/`l` fold and open the family under a session, `g` picks the session's Group from a list or names a new one (or renames one from its header), `m` moves the session (opening a `Move · ⎇ <branch>` worktree menu for Fork, Checkout, Merge, Rebranch, Remove, or Move to directory when inside a git repo with `wt`, or jumping straight to the directory picker outside git; hidden for Operators; `M-a m` from the Stage and `m Move…` in Peek), `Home`/`End` jump to the first and last row, `/` searches every session, open or archived, by conversation, title, Project, branch, and Group, ranked as `session_search` ranks them, whatever the lens, clearing once you focus a session, `f` picks a lens that narrows the roster, keeping its Projects and Groups: every session, the sessions that need you (blocked, cut off, failed to start, errored, or asking), or one Group in every Project, opening on the cursor's Group and filtering as you type; `!` is the needs-me lens, and again shows every session; the lens's name takes `f lens`'s place in the roster's top bar (click it to pick again), its `✕` or `esc` shows every session, and a new Deck opens on the lens the last was left with, and `q` leaves the Deck, as it is, for the next `swb`. Every pane names itself on its top edge, the one with the keyboard lit. `M-a` is the Deck's prefix from anywhere, and while it's down, the other panes show the key that reaches them: `M-a h`/`j`/`k`/`l` move to the pane that way, `Tab` returns to the pane you left, `M-a J`/`M-a K` stage the next or previous session from anywhere, as `M-a j`/`k` do in the roster, `M-a e` swaps the agent and the editor and focuses it, `M-a v` splits them, `M-a s` opens the directory's shell beside a wide agent or below a tall one, or in its place when neither leaves room (`ctrl-d` closes it), `M-a z` hides the roster, `M-a S` snoozes or unsnoozes, `M-a u` marks the session on view Unseen, `M-a n`/`M-a N` and the other roster keys work after it too, `M-a q` leaves it from anywhere, `M-a ?` lists the rest. `ctrl-h`/`j`/`k`/`l` move between panes; with nvim as the editor they walk its windows first and step off its edge into the Deck, and its line highlight shows only while it has the keyboard. Dragging a session onto a Group, or anywhere beneath one, moves it there. Hovering a session, or moving onto an unblocked one with `j`/`k`, opens its Peek beside it: the title continues across the divider along the Peek's edge, with its age pinned at the right and `…` if the title still cannot fit. Its body shows state, directory and branch, its last turn unless already shown on the Stage, and its main actions as buttons. A hover Peek underlines its row's title, and the row's tint continues across the Peek. Its title is its row, so clicking it focuses or opens that session, as the footer's `⏎` does; `? keys` lists the rest. On its way into the Peek, the pointer can cross other rows, headers, and the empty roster without the Peek following it, unless it rests there. While a Peek is visible, its action keys target its session, including after the prefix. A key dismisses it; navigation returns to the roster's cursor, and the hover Peek returns only when the pointer moves again. Escape closes the Peek before clearing a filter, then clears the lens, and its border's `esc` is clickable too. A Peek also closes after 30 idle seconds, when the Stage takes focus, or when the pointer leaves both it and the roster. A narrow Deck has no floating Peek: `i` or a click on `details` expands the selected session's information and actions below the roster; `PgUp`/`PgDn` or the wheel scroll them on a short terminal, with paging hints in the border only when more content is hidden. Archive, Snooze, and Group forms insert rows beneath their session without covering later sessions or section headers, wrapping its title above the form and closing with the border's clickable `esc`. If the roster is too thin for a form, it opens beside it instead. Group's filter comes first; with it empty, number keys pick the listed Groups. A search lists the best 15 sessions flat, best first, each marked with who started it; overflow rules count hidden rows and their attention marks. Clicking a session focuses it, and the tabs under the roster (`shell` among them) and its legend, with labeled back and forward controls when available, are clickable. While the Stage fills the Deck, `◂` at the top brings the roster back.

Inactive agent, editor, and shell panes dim by 35% on dark terminal themes and 15% on light ones, following live theme changes. The roster and its overlays stay bright; focusing the roster dims both sides of a split.

`n`'s picker lists each repository with its worktrees beneath it, alongside plain directories: those under `[dirs]`, every directory a session is in, and ones added with `N`. Typing filters it, best match first. `M-a d`, or the `✕` on the highlighted row, removes a directory from the list, and a repository's worktrees go with it; adding it again with `N` brings it back. A directory that no longer exists drops off on its own.

### Operators

The Operators section sits atop the roster: sessions that coordinate the others rather than work in a Project. `n` on it opens the picker on `~/.config/agent-switchboard/operator`, where `Tab` picks its preset; that folder's AGENTS.md, which swb keeps current, makes it the dispatcher. An Operator reads only that AGENTS.md, not the user-level one or any above it, and reaches the other sessions through swb's tools. Codex is the exception: it always reads `~/.codex/AGENTS.md`. Its new sessions are always `session_launch`es, in whichever harness suits the work, and its subagents are off, since the Deck can't see them. It can't start another Operator. Settings' Operators section holds your own instructions, which swb adds after its own in that AGENTS.md. To promote an existing pi session, `/mv` it into that folder.

## Settings

`,` in the roster, or `M-a ,` from anywhere, opens Settings across the whole Deck: every setting by section, with search (`/`) over names, descriptions, and the words you'd look for. Inherited values name their source; changed settings carry a `•` beside their label and offer `r reset` when selected. Setting a value back to the default takes it out of the file. Its explanation sits below its list, including while editing, above the Shortlist for a harness toggle. Toggles and choices save at once; the rest edit in place and save on `⏎`. Every key works by mouse too. Changes apply to the Deck as soon as they're saved, whether from Settings or by hand.

Behind it is `${XDG_CONFIG_HOME:-~/.config}/agent-switchboard/config.toml`, which Settings edits in place, so your comments stay, except the ones on a key it removes; a comment just above a `[[presets]]` entry moves and goes with it. A key written in a form Settings doesn't write, such as a dotted key, an inline table, or a list with comments between its entries, it leaves alone and says to edit by hand. A file swb can't read stops every new swb command with the line at fault; an open Deck keeps what it had, says so in red, and `O` opens the file at that line.

The Harnesses section holds the shortlist: the presets, each a harness, a model and effort or a Claude Code agent, and a note, that `n`'s picker offers (it opens on the ★ default, and `Tab` drops the rest) and that agents choose from in `session_launch`. Until you edit it, swb makes one from each harness's own list, up to four each from Claude Code and Codex and two from pi; your first edit writes that list into the file, and `r` on it brings the automatic one back. `swb models` lists everything the harnesses offer.

Press `o` on a preset to make it the ◆ Operator default (`operator_default = true` in its `[[presets]]` table). Press `o` on it again to clear it. The Operator picker opens on ◆ when it can start, otherwise it follows ★. `*` still sets ★ independently. A launch that names a preset or carries one from its caller still takes precedence over either default.

<!-- settings:start (generated by scripts/settings-readme.ts) -->
```toml
wake_on_highlight = false # true starts a dormant session after the cursor rests 500 ms on its row
roster_width = 42         # columns, or a share of the Deck like "25%"; never more than half
agent_width = 100         # columns, or a share of the split like "35%"; never more than half
shell_position = "auto"   # "below" or "beside" fixes it, except where only the other fits; with room for neither, it replaces the agent
inactive_after = "72h"    # open sessions idle this long, with all they started, move to Inactive
reap_after = "1h"         # an idle live session nobody is viewing is stopped after this long
harnesses = ["pi", "claude", "codex"] # which harnesses new sessions may start in; all of them by default
warn_long_shortlist = true # Settings warns once the shortlist passes 10 entries
editor = "nvim"           # defaults to $EDITOR
clipboard = "wl-copy"     # defaults to wl-copy, else xclip, else pbcopy

[operator]
instructions = "Prefer Codex for anything in Rust." # after swb's own, in every Operator's AGENTS.md; up to 16,000 characters

[dirs]
scan = ["~/code"]         # git checkouts and their worktrees beneath these; none by default
depth = 2                 # how far beneath each to look, 1 to 10; a checkout is never entered
include = ["~/notes"]     # always offered, git or not
exclude = ["dotfiles"]    # like .gitignore: a bare name anywhere, a pattern with a slash under each scan root, or one ~/ path
sort = "name"             # "recent" puts directories with the latest session activity first

[keys]
prefix = "M-a"            # as tmux spells it

[[presets]]                 # the shortlist; without any, swb makes one from each harness's own
harness = "claude"          # "pi", "claude", or "codex"
model = "opus"
effort = "high"             # off, minimal, low, medium, high, xhigh, max, ultra, as the harness takes them; none for its default
use = "Hard design and review" # a line for agents choosing among them
default = true              # what n opens on, and a launch's fallback; else the first

[[presets]]
harness = "pi"
provider = "openrouter"     # pi's presets name their provider
model = "moonshotai/kimi-k3"
effort = "low"

[[presets]]
harness = "claude"
agent = "Explore"           # Claude Code only: the whole session runs as this agent, on its model and effort
```
<!-- settings:end -->

## Development

See [DEV.md](DEV.md). The design lives in [docs/designs/01-agent-switchboard.md](docs/designs/01-agent-switchboard.md).

## License

MIT
