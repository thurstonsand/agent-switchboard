# An agent shows me a file while I'm on another session: the file waits in its Editor, beside it, for when I come back.
Source common.tape

Type "# an agent shows me a file while I'm elsewhere; it's there when I come back" Sleep 1s Enter
Hide
Type "swb drive start --size 196x46 && tmux -L swb-drive-$SWB_INSTANCE attach" Enter
Show
Wait+Screen /notes drafted for v3/
Sleep 2s
Screenshot ../artifacts/phase6/videos/show-file-away.png
Wait+Screen /token_120 = 120/
Sleep 3s
Screenshot ../artifacts/phase6/videos/show-file-back.png
Sleep 2s
