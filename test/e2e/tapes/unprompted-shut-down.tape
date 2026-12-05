# A new session that hasn't had its first prompt yet shuts down on x, and its row goes.
Source common.tape

Type "# x shuts down a new session before its first prompt" Sleep 1s Enter
Type "swb" Sleep 400ms Enter
Wait+Screen /Plan the v3 migration/
Sleep 1.5s
Type "n"
Sleep 1.5s
Enter
Sleep 4s
Alt+a
Type "h"
Sleep 800ms
Type "j"
Sleep 600ms
Type "k"
Wait+Screen /no prompt yet/
Sleep 1s
Screenshot ../artifacts/phase6/videos/unprompted-shut-down-before.png
Type "x"
Sleep 2.5s
Screenshot ../artifacts/phase6/videos/unprompted-shut-down-after.png
Sleep 2s
