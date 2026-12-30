import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { TddGate, baselineCommand, extractTestBrief, isTestFile, judgeRedRun, runTestCommand, testConfig, validateTasks, withSpec } from "./tdd-gate.ts";

const RED = "echo 'AssertionError: expected 1 to be 2'; exit 1";

let dir: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const write = (file: string, content: string) => {
	fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
	fs.writeFileSync(path.join(dir, file), content);
};

beforeEach(() => {
	dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tdd-gate-")));
	git("init", "-q");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "Test");
	write("src/a.ts", "export {};\n");
	write("src/a.test.ts", "old test\n");
	git("add", ".");
	git("commit", "-qm", "base");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("judgeRedRun", () => {
	const judge = (output: string, exitCode: number | null = 1) => judgeRedRun({ exitCode, output }).red;

	it.each([
		["vitest", " FAIL  a.test.ts > adds\nAssertionError: expected 1 to be 2 // Object.is equality"],
		["colored vitest", "\u001b[31m\u001b[1mAssertionError\u001b[22m: expected 1 to be 2\u001b[39m"],
		["jest", "  ● adds\n\n    expect(received).toBe(expected) // Object.is equality\n\n    Expected: 2\n    Received: 1"],
		["playwright", "    Error: expect(locator).toBeVisible() failed"],
		["pytest", ">       assert add(1, 1) == 2\nE       assert 0 == 2\nFAILED test_a.py::test_add"],
		["pytest.raises", "E   Failed: DID NOT RAISE <class 'ValueError'>"],
		["go", "--- FAIL: TestAdd (0.00s)\n    a_test.go:8: got 0, want 2\nFAIL"],
		["PHPUnit", "1) ATest::testAdd\nFailed asserting that 0 is identical to 2."],
		["node:test", "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:"],
	])("accepts an assertion failure from %s", (_name, output) => {
		expect(judge(output)).toBe(true);
	});

	it.each([
		["a missing import", "Error: Failed to resolve import \"./b\" from \"a.test.ts\""],
		["a syntax error", "SyntaxError: Unexpected token"],
		["a missing function", "TypeError: add is not a function"],
		["one error among assertion failures", "AssertionError: expected 1 to be 2\nTypeError: x is not a function"],
		["a test timeout", "Error: Test timed out in 5000ms."],
		["a pytest NameError", "E       NameError: name 'add' is not defined"],
		["a Go build failure", "FAIL\texample.com/a [build failed]"],
		["a PHP error", "1) ATest::testAdd\nError: Call to undefined function add()"],
		["no collected tests", "No test files found, exiting with code 1"],
		["an unexplained failure", "something went wrong"],
	])("rejects %s", (_name, output) => {
		expect(judge(output)).toBe(false);
	});

	it("rejects passing tests, whatever they print", () => {
		expect(judge("AssertionError: logged by the code", 0)).toBe(false);
	});

	it("rejects a command that can't run", () => {
		expect(judge("", 127)).toBe(false);
		expect(judge("AssertionError: x", null)).toBe(false);
	});
});

describe("runTestCommand", () => {
	it("reports a cancelled run as cancelled, before or during it", async () => {
		const controller = new AbortController();
		const running = runTestCommand("sleep 30", dir, controller.signal);
		controller.abort();
		expect(judgeRedRun(await running)).toEqual({ red: false, reason: "the run was cancelled" });
		expect(judgeRedRun(await runTestCommand(RED, dir, controller.signal)).red).toBe(false);
	});

	it("stops a command that hangs, including its children", async () => {
		const run = await runTestCommand("sleep 30 & sleep 30", dir, undefined, 100);
		expect(judgeRedRun(run)).toEqual({ red: false, reason: "the test command timed out" });
	});
});

describe("prompt context", () => {
	it("puts the spec before the task", () => {
		expect(withSpec("Write tests", "Add two numbers")).toMatch(/Add two numbers[\s\S]*Write tests/);
		expect(withSpec("Write tests", undefined)).toBe("Write tests");
	});

	it("extracts only the test brief from a plan", () => {
		const plan = "## Goal\nG\n\n## Test Brief\n### Behaviors\n- adds\n```sh\n## not a heading\n```\n\n## Plan\nuse a loop";
		expect(extractTestBrief(plan)).toBe("### Behaviors\n- adds\n```sh\n## not a heading\n```");
		expect(extractTestBrief("## Plan\nuse a loop")).toBeUndefined();
	});
});

describe("isTestFile", () => {
	it.each(["a.test.ts", "src/a.spec.tsx", "tests/helpers.ts", "pkg/__snapshots__/a.snap", "a_test.go", "test_a.py", "x/conftest.py", "ATest.java", "a_spec.rb", "ATest.php", "tests/Pest.php"])(
		"recognizes %s",
		(file) => expect(isTestFile(file)).toBe(true),
	);
	it.each(["src/a.ts", "src/latest.ts", "contest/a.ts", "vitest.config.ts", "src/testing.ts", "src/Contest.php"])("ignores %s", (file) =>
		expect(isTestFile(file)).toBe(false),
	);
});

describe("validateTasks", () => {
	const tester = { agent: "tester", cwd: "/x", testCommand: "npx vitest run a.test.ts" };
	it("requires a spec for a tester or builder only", () => {
		expect(validateTasks([tester], undefined)).toContain("spec");
		expect(validateTasks([{ agent: "builder", cwd: "/x" }], " ")).toContain("spec");
		expect(validateTasks([{ agent: "scout", cwd: "/x" }], undefined)).toBeUndefined();
	});
	it("requires a safe test command for a tester", () => {
		expect(validateTasks([{ agent: "tester", cwd: "/x" }], "s")).toContain("testCommand");
		expect(validateTasks([{ ...tester, testCommand: "rm -rf dist && vitest" }], "s")).toContain("Refusing");
		expect(validateTasks([{ ...tester, testCommand: "npm test" }], "s")).toContain("runner directly");
		expect(validateTasks([tester], "s")).toBeUndefined();
	});
});

describe("TddGate after a tester", () => {
	const tester = (testCommand = RED) => ({ agent: "tester", cwd: dir, testCommand });

	it("commits only the red tests and names the base to review from", async () => {
		const gate = new TddGate();
		write("src/a.ts", "user edit\n");
		git("add", "src/a.ts");
		const base = git("rev-parse", "--short", "HEAD");
		const ticket = await gate.before([tester()]);
		write("src/b.test.ts", "new test\n");
		const outcome = await gate.after(ticket);
		expect(outcome.ok).toBe(true);
		expect(outcome.report).toContain(`git diff ${base}`);
		expect(git("show", "--name-only", "--format=", "HEAD")).toBe("src/b.test.ts");
		expect(git("diff", "--cached", "--name-only")).toBe("src/a.ts");
	});

	it("stops without committing when the tests don't fail on assertions, then commits them after a retry", async () => {
		const gate = new TddGate();
		const first = await gate.before([tester("true")]);
		write("src/b.test.ts", "new test\n");
		const rejected = await gate.after(first);
		expect(rejected.ok).toBe(false);
		expect(rejected.report).toContain("Do not start the builder");
		expect(git("log", "--format=%s")).toBe("base");

		const accepted = await gate.after(await gate.before([tester()]));
		expect(accepted.ok).toBe(true);
		expect(git("show", "--name-only", "--format=", "HEAD")).toBe("src/b.test.ts");
	});

	it("respects a commit hook, and still shows the new tests in git diff", async () => {
		write(".git/hooks/pre-commit", "#!/bin/sh\necho 'suite is red' >&2\nexit 1\n");
		fs.chmodSync(path.join(dir, ".git/hooks/pre-commit"), 0o755);
		const gate = new TddGate();
		const ticket = await gate.before([tester()]);
		write("src/b.test.ts", "new test\n");
		const outcome = await gate.after(ticket);
		expect(outcome.report).toContain("NOT committed (suite is red)");
		expect(git("log", "--format=%s")).toBe("base");
		expect(git("diff", "--name-only")).toBe("src/b.test.ts");
	});

	it("leaves a test file with earlier uncommitted edits out of the commit", async () => {
		write("src/a.test.ts", "user edit\n");
		const gate = new TddGate();
		const ticket = await gate.before([tester()]);
		write("src/a.test.ts", "user edit\ntester edit\n");
		const outcome = await gate.after(ticket);
		expect(outcome.report).toContain("already had uncommitted edits: src/a.test.ts");
		expect(git("log", "--format=%s")).toBe("base");
	});
});

describe("TddGate after a builder", () => {
	const run = async (tasks: { agent: string; testCommand?: string }[], edit: () => void) => {
		const gate = new TddGate();
		const ticket = await gate.before(tasks.map((task) => ({ ...task, cwd: dir })));
		edit();
		return gate.after(ticket);
	};

	it("passes when only code changed", async () => {
		expect((await run([{ agent: "builder" }], () => write("src/a.ts", "code\n"))).ok).toBe(true);
	});

	it("stops when a test was edited, even if the builder committed it", async () => {
		const outcome = await run([{ agent: "builder" }], () => {
			write("src/a.test.ts", "weaker\n");
			git("commit", "-qam", "sneaky");
		});
		expect(outcome.ok).toBe(false);
		expect(outcome.report).toContain("src/a.test.ts");
	});

	it("stops when a test was deleted", async () => {
		const outcome = await run([{ agent: "builder" }], () => fs.rmSync(path.join(dir, "src/a.test.ts")));
		expect(outcome.report).toContain("src/a.test.ts (deleted)");
		expect(outcome.ok).toBe(false);
	});

	it("only warns when another writing agent ran in the same wave", async () => {
		const outcome = await run([{ agent: "builder" }, { agent: "refiner" }], () => write("src/a.test.ts", "x\n"));
		expect(outcome.ok).toBe(true);
		expect(outcome.report).toContain("WARNING");
	});
});

// Stands in for Vitest: each line of a *.test.ts file is "name | status | failure message".
const FAKE_VITEST = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const out = args.find((arg) => arg.startsWith("--outputFile.json=")).split("=")[1];
const files = args.filter((arg) => arg.endsWith(".test.ts") && fs.existsSync(arg));
console.log("Error: logged by the code under test");
if (files.length === 0) process.exit(1);
fs.writeFileSync(out, JSON.stringify({ testResults: files.map((file) => ({
	name: fs.realpathSync(file), status: "failed", assertionResults: fs.readFileSync(file, "utf8").trim().split("\\n").map((line) => {
		const [fullName, status, message] = line.split(" | ");
		return { fullName, status, failureMessages: message ? [message] : [] };
	}) })) }));
process.exit(1);
`;

describe("baselineCommand", () => {
	const baseline = (testCommand: string) => baselineCommand({ agent: "tester", cwd: dir, testCommand });
	it("leaves out test files that don't exist yet", () => {
		expect(baseline("npx vitest run src/a.test.ts 'src/new one.test.ts' -t 'adds x'")).toBe("npx vitest run src/a.test.ts -t 'adds x'");
		expect(baseline("cd src && npx jest a.test.ts new.test.ts")).toBe("cd src && npx jest a.test.ts");
	});
	it("runs nothing rather than the whole suite when every file is new", () => {
		expect(baseline("npx vitest run src/new.test.ts")).toBeUndefined();
		expect(baseline("cd . && pytest tests/test_new.py::test_a")).toBeUndefined();
	});
	it("keeps a command that names no new file", () => {
		expect(baseline("vendor/bin/phpunit tests")).toBe("vendor/bin/phpunit tests");
	});
});

describe("TddGate with per-test results", () => {
	const red = (name: string) => `${name} | failed | AssertionError: expected 1 to be 2\n`;
	const green = (name: string) => `${name} | passed\n`;
	const RUN_B = "./vitest run src/b.test.ts";
	let gate: TddGate;

	beforeEach(() => {
		gate = new TddGate();
		write("vitest", FAKE_VITEST);
		fs.chmodSync(path.join(dir, "vitest"), 0o755);
		write("src/old.test.ts", green("old"));
		git("add", ".");
		git("commit", "-qm", "runner");
	});

	const step = async (testCommand: string, edit: () => void) => {
		const ticket = await gate.before([{ agent: "tester", cwd: dir, testCommand }]);
		edit();
		return gate.after(ticket);
	};

	it("accepts new failing tests, whatever the code under test logs", async () => {
		const outcome = await step(RUN_B, () => write("src/b.test.ts", red("one") + red("two")));
		expect(outcome.report).toContain("2 new tests ran");
		expect(outcome.report).toContain("Red tests committed");
		expect(outcome.ok).toBe(true);
	});

	it.each([
		["already passes", green("two")],
		["is skipped", "two | skipped\n"],
		["TypeError: add is not a function", "two | failed | TypeError: add is not a function\n"],
	])("stops when one of two new tests %s", async (why, line) => {
		const outcome = await step(RUN_B, () => write("src/b.test.ts", red("one") + line));
		expect(outcome.ok).toBe(false);
		expect(outcome.report).toContain("src/b.test.ts > two: ");
		expect(outcome.report).toContain(why);
		expect(outcome.report).not.toContain("> one: ");
		expect(git("log", "-1", "--format=%s")).toBe("runner");
	});

	it("lets older tests in the same file pass", async () => {
		const outcome = await step("./vitest run src/old.test.ts", () => write("src/old.test.ts", green("old") + red("new")));
		expect(outcome.report).toContain("1 new test ran");
		expect(outcome.ok).toBe(true);
	});

	it("accepts an older test that was changed and now fails", async () => {
		expect((await step("./vitest run src/old.test.ts", () => write("src/old.test.ts", red("old")))).ok).toBe(true);
	});

	it("stops when nothing new fails", async () => {
		const outcome = await step("./vitest run src/old.test.ts", () => write("src/old.test.ts", `${green("old")}\n`));
		expect(outcome.report).toContain("no new failing test");
	});

	it("stops when the command leaves out a new test file", async () => {
		const outcome = await step(RUN_B, () => {
			write("src/b.test.ts", red("one"));
			write("src/c.test.ts", red("two"));
			write("src/__snapshots__/b.test.ts.snap", "");
		});
		expect(outcome.ok).toBe(false);
		expect(outcome.report).toContain("did not run these new or changed test files:\n- src/c.test.ts\n");
	});

	it("accepts files split between parallel testers", async () => {
		const tasks = ["b", "c"].map((name) => ({ agent: "tester", cwd: dir, testCommand: `./vitest run src/${name}.test.ts` }));
		const ticket = await gate.before(tasks);
		write("src/b.test.ts", red("one"));
		write("src/c.test.ts", red("two"));
		expect((await gate.after(ticket)).ok).toBe(true);
	});

	it("still treats tests from a rejected attempt as new", async () => {
		await step("./vitest run src/old.test.ts", () => write("src/old.test.ts", green("old") + red("one") + green("two")));
		const again = await step("./vitest run src/old.test.ts", () => {});
		expect(again.report).toContain("> two: it already passes");
		const fixed = await step("./vitest run src/old.test.ts", () => write("src/old.test.ts", green("old") + red("one") + red("two")));
		expect(fixed.report).toContain("2 new tests ran");
		expect(git("show", "--name-only", "--format=", "HEAD")).toBe("src/old.test.ts");
	});

	it("accepts red tests left uncommitted by an earlier session", async () => {
		write("src/b.test.ts", red("one"));
		expect((await step(RUN_B, () => {})).ok).toBe(true);
	});

	it("stops when the runner writes no results", async () => {
		const outcome = await step("./vitest run src/none.test.ts", () => write("src/b.test.ts", red("one")));
		expect(outcome.ok).toBe(false);
		expect(outcome.report).toContain("no per-test results");
	});

	it("finds files from a command that changes directory", async () => {
		const outcome = await step("cd src && ../vitest run b.test.ts", () => write("src/b.test.ts", red("one")));
		expect(outcome.ok).toBe(true);
	});

	it("commits nothing when the check is cancelled, then accepts a retry", async () => {
		const controller = new AbortController();
		const ticket = await gate.before([{ agent: "tester", cwd: dir, testCommand: RUN_B }]);
		write("src/b.test.ts", red("one"));
		controller.abort();
		const outcome = await gate.after(ticket, new Set(), controller.signal);
		expect(outcome.ok).toBe(false);
		expect(outcome.report).toContain("cancelled");
		expect(git("log", "-1", "--format=%s")).toBe("runner");
		expect((await step(RUN_B, () => {})).report).toContain("Red tests committed");
	});

	it("warns when each test can't be checked", async () => {
		const outcome = await step(RED, () => write("src/b.test.ts", red("one")));
		expect(outcome.ok).toBe(true);
		expect(outcome.report).toContain("WARNING: only the command's output");
	});

	it("checks tests and protects them outside git", async () => {
		fs.rmSync(path.join(dir, ".git"), { recursive: true });
		const outcome = await step(RUN_B, () => write("src/b.test.ts", red("one")));
		expect(outcome.ok).toBe(true);
		expect(outcome.report).toContain("Not a git repository");
		const ticket = await gate.before([{ agent: "builder", cwd: dir }]);
		write("src/b.test.ts", green("one"));
		expect((await gate.after(ticket)).report).toContain("the builder changed existing test files: src/b.test.ts");
	});
});

describe("builder changes besides existing tests", () => {
	const build = async (edit: () => void) => {
		const gate = new TddGate();
		const ticket = await gate.before([{ agent: "builder", cwd: dir }]);
		edit();
		return gate.after(ticket);
	};

	it("reports tests the builder added, without stopping", async () => {
		const outcome = await build(() => write("src/new.test.ts", "x\n"));
		expect(outcome.ok).toBe(true);
		expect(outcome.report).toContain("had no red check: src/new.test.ts");
	});

	it.each(["vitest.config.ts", "jest.config.js", "phpunit.xml", "phpunit.xml.dist", "web/jest.config.ts", "pytest.ini"])(
		"warns when %s changes, without stopping",
		async (file) => {
			const outcome = await build(() => write(file, "x\n"));
			expect(outcome.ok).toBe(true);
			expect(outcome.report).toContain(`WARNING: test configuration changed while the builder ran: ${file}`);
		},
	);

	it("ignores changes to shared config files that don't affect tests", async () => {
		write("package.json", '{"scripts":{"test":"vitest"}}');
		write("pyproject.toml", "[project]\nname='a'\n[tool.pytest.ini_options]\naddopts='-q'\n");
		const outcome = await build(() => {
			write("package.json", '{"scripts":{"test":"vitest"},"dependencies":{"a":"1"}}');
			write("pyproject.toml", "[project]\nname='b'\n[tool.pytest.ini_options]\naddopts='-q'\n");
		});
		expect(outcome.report).not.toContain("WARNING");
	});

	it("reads the test sections of shared config files", () => {
		expect(testConfig("package.json", '{"dependencies":{}}')).toBe("");
		expect(testConfig("package.json", '{"jest":{"testMatch":["a"]}}')).toContain("testMatch");
		expect(testConfig("setup.cfg", "[flake8]\na=1\n[tool:pytest]\nb=2\n")).toBe("[tool:pytest]\nb=2");
	});
});
