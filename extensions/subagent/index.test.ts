import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import extension from "./index.ts";

// A stand-in for the `pi` process: logs its task, runs AGENT_ACTIONS[agent], and replies with AGENT_REPLIES[agent].
const FAKE_PI = `
const fs = require("node:fs");
const { execSync } = require("node:child_process");
const args = process.argv.slice(2);
const agent = fs.readFileSync(args[args.indexOf("--append-system-prompt") + 1], "utf8").trim();
fs.appendFileSync(process.env.TASK_LOG, JSON.stringify({ agent, task: args.at(-1) }) + "\\n");
const action = JSON.parse(process.env.AGENT_ACTIONS)[agent];
if (action) execSync(action);
const text = JSON.parse(process.env.AGENT_REPLIES)[agent] ?? agent + " done";
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } }));
`;
const RED = "echo 'AssertionError: expected 1 to be 2'; exit 1";
const PLAN = "## Test Brief\n- adds numbers, costs $& and $$\n\n## Plan\nSECRET-IMPLEMENTATION";

let dir: string;
let repo: string;
const argv1 = process.argv[1];

beforeEach(() => {
	dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "subagent-")));
	repo = path.join(dir, "repo");
	fs.mkdirSync(repo);
	fs.mkdirSync(path.join(dir, "agent/agents"), { recursive: true });
	for (const name of ["planner", "tester", "builder", "reviewer"])
		fs.writeFileSync(path.join(dir, `agent/agents/${name}.md`), `---\nname: ${name}\ndescription: d\n---\n${name}`);
	fs.writeFileSync(path.join(dir, "pi.cjs"), FAKE_PI);
	process.argv[1] = path.join(dir, "pi.cjs");
	vi.stubEnv("PI_CODING_AGENT_DIR", path.join(dir, "agent"));
	vi.stubEnv("TASK_LOG", path.join(dir, "log"));
	vi.stubEnv("AGENT_REPLIES", JSON.stringify({ planner: PLAN }));
	vi.stubEnv("AGENT_ACTIONS", JSON.stringify({ tester: "echo t > a.test.ts", builder: "echo c > a.ts" }));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
	git("init", "-q");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "Test");
	git("commit", "-q", "--allow-empty", "-m", "base");
});
afterEach(() => {
	process.argv[1] = argv1;
	vi.unstubAllEnvs();
	fs.rmSync(dir, { recursive: true, force: true });
});

async function dispatch(params: object): Promise<{ text: string; isError?: boolean; tasks: { agent: string; task: string }[] }> {
	let tool: any;
	extension({ on() {}, registerTool: (definition: unknown) => (tool = definition) } as any);
	const result = await tool.execute("id", params, undefined, undefined, { cwd: repo, hasUI: false });
	const log = path.join(dir, "log");
	const tasks = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
	return { text: result.content[0].text, isError: result.isError, tasks };
}

const chain = (testCommand = RED) => [
	{ agent: "planner", task: "Plan it" },
	{ agent: "tester", task: "Test this: {previous}", testCommand },
	{ agent: "builder", task: "Build: {previous}" },
	{ agent: "reviewer", task: "Review: {previous}" },
];

it("gives every step the spec, and the tester only the brief", async () => {
	const { tasks, isError } = await dispatch({ spec: "THE-SPEC", chain: chain() });
	expect(isError).toBeUndefined();
	expect(tasks.map((entry) => entry.agent)).toEqual(["planner", "tester", "builder", "reviewer"]);
	for (const entry of tasks) expect(entry.task).toContain("THE-SPEC");
	expect(tasks[1].task).toContain("adds numbers, costs $& and $$");
	expect(tasks[1].task).not.toContain("SECRET-IMPLEMENTATION");
	expect(tasks[3].task).toContain("Red tests committed as");
});

it("never starts the builder when the red check fails", async () => {
	const { tasks, isError, text } = await dispatch({ spec: "s", chain: chain("true") });
	expect(isError).toBe(true);
	expect(text).toContain("red check failed");
	expect(tasks.map((entry) => entry.agent)).toEqual(["planner", "tester"]);
});

it("stops before the reviewer when the builder edits a test", async () => {
	vi.stubEnv("AGENT_ACTIONS", JSON.stringify({ tester: "echo t > a.test.ts", builder: "echo weaker > a.test.ts" }));
	const { tasks, text } = await dispatch({ spec: "s", chain: chain() });
	expect(text).toContain("the builder changed existing test files: a.test.ts");
	expect(tasks.at(-1)?.agent).toBe("builder");
});

it("stops before the tester when the plan has no test brief", async () => {
	vi.stubEnv("AGENT_REPLIES", JSON.stringify({ planner: "## Plan\nx" }));
	const { tasks, isError } = await dispatch({ spec: "s", chain: chain() });
	expect(isError).toBe(true);
	expect(tasks).toHaveLength(1);
});

it("runs nothing without a spec", async () => {
	const { tasks, text } = await dispatch({ agent: "tester", task: "t", testCommand: RED });
	expect(text).toContain("Nothing was run");
	expect(tasks).toHaveLength(0);
});

it("checks a single tester", async () => {
	const { isError, text } = await dispatch({ spec: "s", agent: "tester", task: "t", testCommand: "true" });
	expect(isError).toBe(true);
	expect(text).toContain("red check failed");
});

it("checks a parallel wave of testers", async () => {
	const { isError, text } = await dispatch({ spec: "s", tasks: [{ agent: "tester", task: "t", testCommand: RED }] });
	expect(isError).toBeUndefined();
	expect(text).toContain("Red tests committed as");
});
