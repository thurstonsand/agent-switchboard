# A session's link, in any harness's reply, is a click away from it: an open one on the Stage, an archived one in
# Archived. Codex draws the URL after the label, and that is a link too. The director clicks; the tape watches.
Source common.tape

Type "# session links: a click on one goes to that session, in Claude Code or Codex" Sleep 1s Enter
Hide
Type "swb drive start && tmux -L swb-drive-$SWB_INSTANCE attach" Enter
Show
Wait+Screen /Auth sweep/
Wait+Screen /tried this before/
Sleep 1.5s
Screenshot ../artifacts/phase6/videos/session-links-operator.png
Wait+Screen /refresh cookie is set/
Sleep 1.5s
Screenshot ../artifacts/phase6/videos/session-links-followed.png
Wait+Screen /▾ Archived/
Sleep 1.5s
Screenshot ../artifacts/phase6/videos/session-links-archived.png
Wait+Screen /The fix belongs in/
Sleep 1.5s
Screenshot ../artifacts/phase6/videos/session-links-codex.png
Wait+Screen /refresh cookie is set/
Sleep 3s
