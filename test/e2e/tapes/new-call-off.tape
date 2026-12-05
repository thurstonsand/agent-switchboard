# A new session whose agent never registers has a starting row, which says so after 15 s, and x calls it off.
Source common.tape

Type "# a new session that never registers gets a row; x calls it off" Sleep 1s Enter
Type "swb" Sleep 400ms Enter
Wait+Screen /Plan the v3 migration/
Sleep 1.5s
Type "n"
Sleep 1.5s
Enter
Sleep 3s
Alt+a
Type "h"
Sleep 800ms
Type "k"
Wait+Screen /new session/
Wait+Screen /still opening/
Sleep 1s
Screenshot ../artifacts/phase6/videos/new-call-off-starting.png
Type "x"
Sleep 2.5s
Screenshot ../artifacts/phase6/videos/new-call-off-called-off.png
Sleep 2s
