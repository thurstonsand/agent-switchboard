# A Claude session woken past the user's own /wt registers anyway, and says swb's /wt is off. A harness that never
# registers reads as starting until x calls it off.
Source common.tape

Type "# the user's /wt no longer strands Claude; x calls off a start that never registers" Sleep 1s Enter
Type "swb" Sleep 400ms Enter
Wait+Screen /Fix the login redirect/
Sleep 1.5s
Type "w"
Wait+Screen /swb's \/wt is off/
Sleep 1.5s
Screenshot ../artifacts/phase6/videos/stuck-start-user-wt.png
Sleep 2s
Type "j"
Sleep 800ms
Type "w"
Sleep 5s
Screenshot ../artifacts/phase6/videos/stuck-start-starting.png
Type "x"
Sleep 2.5s
Screenshot ../artifacts/phase6/videos/stuck-start-called-off.png
Sleep 2s
