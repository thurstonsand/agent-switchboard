# What session_recall's reader works from: a map of the session, search within it, and reading by ref, subagents included.
Source common.tape

Type "# session_recall's reader: a map of the session, then search and read by ref" Sleep 1s Enter
Type `P=$(swb ls --json | jq -r '.[] | select(.title == "Parent ready").id')` Enter
Type `echo '{"question":"What did the beacon search find?"}' | swb recall begin $P | jq -r .text` Sleep 400ms Enter
Wait+Screen /Active anchors/
Sleep 1.5s
Type `echo '{"section":"subagents"}' | swb recall map $P | jq -r .text` Sleep 400ms Enter
Wait+Screen /Subagents 0\.\./
Sleep 1.5s
Type `echo '{"query":"beacon"}' | swb recall search $P | jq -r .text` Sleep 400ms Enter
Wait+Screen /Hits, best first/
Sleep 1.5s
Type `echo '{"pattern":"^The beacon at"}' | swb recall grep $P | jq -r .text | tee hit` Sleep 400ms Enter
Wait+Screen /: The beacon at/
Type `R=$(cut -d: -f1-2 hit); N=$(cut -d: -f3 hit)` Enter
Type `echo "{\"ref\":\"$R\",\"before\":1}" | swb recall skim $P | jq -r .text` Sleep 400ms Enter
Type `echo "{\"ref\":\"$R\",\"offset\":$N}" | swb recall read $P | jq -r '"Read: " + .text'` Sleep 400ms Enter
Wait+Screen /Read: The beacon at/
Sleep 2s
Screenshot ../artifacts/phase6/videos/reader-map.png
Sleep 1s
