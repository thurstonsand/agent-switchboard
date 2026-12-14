Source common.tape

Type "swb" Sleep 400ms Enter
Wait+Screen /Bash confirmation/
Sleep 1s
Enter
Wait+Screen /auto mode on/
Sleep 1s
Type "run echo approved > approval.txt" Sleep 400ms Enter
Wait+Screen /Do you want to proceed/
Wait+Screen /◆/
Sleep 1s
Screenshot ../artifacts/phase6/videos/claude-hook.png
Enter
Wait+Screen /tool done/
Sleep 2s
Screenshot ../artifacts/phase6/videos/claude-hook-approved.png
