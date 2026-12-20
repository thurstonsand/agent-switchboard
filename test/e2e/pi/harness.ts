import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Harness, type HarnessSetup, harnessBin, repo, type Scenario, scenario, which } from "../harness/index.ts";

export type PiPackage = "pi-sessions" | "@thurstonsand/pi-wt";
const overrides: Record<PiPackage, string> = { "pi-sessions": "SWB_E2E_PI_SESSIONS", "@thurstonsand/pi-wt": "SWB_E2E_PI_WT" };

/** A pi package at the version bun.lock pins, or the checkout its override names. */
function piPackage(name: PiPackage): string {
	return process.env[overrides[name]] || join(repo, "node_modules", name);
}

// Resolved once, before any scenario swaps HOME: the mise shims stop working under a disposable HOME.
const node = which("node");
const cli = process.env.SWB_E2E_PI_CLI ?? join(repo, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");

/**
 * pi on the scenario's PATH, its turns scripted offline by pi-ai's faux provider through extension.ts. `packages`
 * installs those pi packages, at the versions bun.lock pins.
 */
function piSetup(packages: PiPackage[]): HarnessSetup {
	return ({ home, bin, env }) => {
		const agentDir = join(home, ".pi/agent");
		mkdirSync(agentDir, { recursive: true });
		harnessBin(bin, "pi", `PI_OFFLINE=1 exec "${node}" "${cli}" "$@"`);
		// pi 1.0.4 marks a freshly registered native provider usable at startup only if it has a stored
		// credential; otherwise initial model selection races an async auth check and intermittently finds no model.
		writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "faux" } }));
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				packages: packages.map(piPackage),
				...(packages.includes("pi-sessions")
					? // Only what subagents and handoffs need: the rest would spend faux turns on titles and indexing.
						{ sessions: { autoTitle: { enable: false }, ask: { enable: false }, search: { enable: false } } }
					: {}),
				extensions: [join(import.meta.dir, "extension.ts")],
				defaultProvider: "faux",
				defaultModel: "faux-1",
				quietStartup: true,
				tuiMode: "regular",
				theme: "system",
			}),
		);
		env.PI_CODING_AGENT_DIR = agentDir;
	};
}

/** The setup a scenario gives pi when it names pi among its harnesses and asks nothing more of it. */
export const setup = piSetup([]);

/**
 * A scenario with pi on PATH, the default harness unless `harnesses` adds another the automatic shortlist puts first.
 */
export function piScenario(
	phase: string,
	name: string,
	options: { packages?: PiPackage[]; harnesses?: Harness[]; dist?: string } = {},
): Scenario {
	return scenario(phase, name, {
		harnesses: ["pi", ...(options.harnesses ?? [])],
		setups: { pi: piSetup(options.packages ?? []) },
		...(options.dist ? { dist: options.dist } : {}),
	});
}
