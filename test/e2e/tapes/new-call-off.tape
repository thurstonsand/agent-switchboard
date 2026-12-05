# A new session whose agent never registers has a starting row, and x calls it off.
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
Sleep 2s
Screenshot ../artifacts/phase6/videos/new-call-off-starting.png
Type "x"
Sleep 2.5s
Screenshot ../artifacts/phase6/videos/new-call-off-called-off.png
Sleep 2s
