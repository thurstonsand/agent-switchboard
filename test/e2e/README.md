# End-to-end tests

`mise run e2e test/e2e/archive.test.ts` runs one file. Without a file, `mise run e2e` parallelizes test files and runs latency tests separately. Use `SWB_E2E_JOBS` to override how many files run at once. CI runs three at once in each of its shards, and the latency tests, `mise run e2e:latency`, in jobs of their own; reproduce a shard with `SWB_E2E_SHARD=2/6 mise run e2e`.

Both cut the suite by `timings.json`, each file's duration: local workers start the slowest first, and CI's shards split it by time. CI keeps its own measurements fresh, caching what each green run measured for the next; the committed file only fills in files CI hasn't timed yet and orders local runs. Refresh it after a large change to the suite with `bun test --timeout 180000 --parallel=6 --no-isolate --timings=test/e2e/timings.json --update-timings --path-ignore-patterns='**/deck-latency.test.ts' test/e2e`, which rewrites every entry but deck-latency's, then `mise run fix` to format it; drop the entries of files that are gone.

Every scenario runs its harnesses from `node_modules`, at the exact versions package.json pins, never the host's own installs, so every machine and CI test the same harnesses. A scenario starts its sessions on Codex unless it names its harnesses. Claude Code and Codex run against fake model servers in `test/e2e/fakes`, which log every request they answer; `fakes/agent.ts` holds the script every harness's fake shares.

A machine whose managed settings send Claude Code or Codex to a model provider of their own, as a company Mac's may, can't run them against the fakes: the scenario fails at once, naming the file. Run the suite on a machine without them.

<!-- swb:pi -->

Everything pi needs lives in `test/e2e/pi`, and nothing outside it imports from there, so `scripts/drop-pi.ts` can delete it whole:

- `harness.ts` sets pi up in a scenario that names it among its harnesses, and `piScenario` makes one with pi's packages: pi-sessions and pi-wt from `node_modules`, at the versions bun.lock pins, or the checkouts `SWB_E2E_PI_SESSIONS` and `SWB_E2E_PI_WT` name. `SWB_E2E_PI_CLI` points pi at a checkout.
- `extension.ts` registers pi-ai's faux provider, which scripts pi's turns offline at zero token cost.
- The tests and tapes that are about pi, or need it beside Claude Code and Codex. A test that needs pi only as a sender or launcher keeps a Claude Code and Codex copy outside it.

<!-- /swb:pi -->

A scenario that names a harness besides Claude Code and Codex gets that harness's setup from `test/e2e/<harness>/harness.ts`, and the tape scripts take its `directors.ts` and `tapes/` for every harness swb has.
