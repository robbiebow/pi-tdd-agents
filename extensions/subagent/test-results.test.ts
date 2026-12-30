import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { commandProblem, detectRunner, instrument, parseJestJson, parseJunit, readResults, runsElsewhere } from "./test-results.ts";

describe("detectRunner", () => {
	it.each([
		["npx vitest run src/a.test.ts", "vitest"],
		["corepack pnpm --filter @x/web exec vitest run a.test.ts", "vitest"],
		["cd web && npx jest a.test.ts", "jest"],
		["python3 -m pytest tests/test_a.py", "pytest"],
		["vendor/bin/phpunit tests/ATest.php", "phpunit"],
		["php phpunit.phar tests/ATest.php", "phpunit"],
		["./vendor/bin/pest tests/ATest.php", "phpunit"],
		["npx vitest run && echo done", undefined],
		["npx playwright test a.spec.ts", undefined],
		["cat vitest.config.ts", undefined],
	])("%s: %s", (command, runner) => expect(detectRunner(command)).toBe(runner));
});

describe("commandProblem", () => {
	it.each([
		"npx vitest run a.test.ts | tail -20",
		"python3 -m pytest test_a.py > out.txt",
		"npx jest a.test.ts || true",
		"npx jest a.test.ts &",
		"npm test -- a.test.ts",
		"corepack pnpm test:unit a.test.ts",
		"pnpm --filter web test a.test.ts",
		"composer test",
		"make test",
	])("refuses %s", (command) => expect(commandProblem(command)).toBeDefined());
	it.each([
		"npx vitest run a.test.ts -t 'a | b > c'",
		"cd web && npx vitest run a.test.ts 2>&1",
		"python3 -m pytest tests/test_a.py::test_x",
		"npx playwright test a.spec.ts",
		"bun test a.test.ts",
		"docker compose exec app vendor/bin/phpunit tests/ATest.php",
	])("accepts %s", (command) => expect(commandProblem(command)).toBeUndefined());
	it("knows that a container keeps its report to itself", () => {
		expect(runsElsewhere("docker compose exec app vendor/bin/phpunit tests/ATest.php")).toBe(true);
		expect(runsElsewhere("npx vitest run docker.test.ts")).toBe(false);
	});
});

it("adds report options after the command, without a trailing 2>&1", () => {
	expect(instrument("npx jest a.test.ts 2>&1", "jest", "/r").command).toBe("npx jest a.test.ts --json --outputFile=/r/report.json");
});

it("reports a missing or broken report as no results", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "results-"));
	expect(readResults("vitest", dir)).toBeUndefined();
	fs.writeFileSync(path.join(dir, "report.xml"), "");
	expect(readResults("pytest", dir)).toBeUndefined();
	fs.rmSync(dir, { recursive: true });
});

const summary = (tests: { name: string; status: string; assertion?: boolean }[]) =>
	tests.map((test) => `${test.name}: ${test.status}${test.assertion === undefined ? "" : test.assertion ? " assertion" : " crash"}`);

describe("parseJestJson", () => {
	const parse = (failureMessage: string) =>
		parseJestJson(
			JSON.stringify({
				testResults: [
					{ name: "/a.test.ts", status: "failed", assertionResults: [{ fullName: "t", status: "failed", failureMessages: [failureMessage] }] },
				],
			}),
		)[0].assertion;

	it.each([
		"AssertionError: expected 1 to be 2 // Object.is equality",
		"AssertionError [ERR_ASSERTION]: 1 == 2",
		"assert.equal(received, expected)",
		"Error: \u001b[2mexpect(\u001b[22mreceived).toBe(expected)",
		"Error: expect(jest.fn()).toHaveBeenCalled()",
		"Error: Snapshot `a 1` mismatched",
		'Error: promise resolved "1" instead of rejecting',
		"TestingLibraryElementError: Unable to find an element",
	])("counts as an assertion: %s", (message) => expect(parse(message)).toBe(true));
	it.each(["TypeError: add is not a function", "Error: Test timed out in 50ms.", "Error: boom"])("counts as a crash: %s", (message) =>
		expect(parse(message)).toBe(false),
	);

	it("reports skipped tests, and files that failed to load", () => {
		const tests = parseJestJson(
			JSON.stringify({
				testResults: [
					{ name: "/a", status: "passed", assertionResults: [{ fullName: "p", status: "passed" }, { fullName: "s", status: "pending" }, { fullName: "d", status: "todo" }] },
					{ name: "/b", status: "failed", message: "  ● Test suite failed to run\n\n    Cannot find module './nope'", assertionResults: [] },
				],
			}),
		);
		expect(summary(tests)).toEqual(["p: passed", "s: skipped", "d: skipped", "(whole file): error"]);
		expect(tests[3].detail).toBe("Cannot find module './nope'");
	});
});

describe("parseJunit", () => {
	it("reads pytest reports", () => {
		const xml = `<?xml version="1.0"?><testsuites><testsuite name="pytest">
<testcase classname="test_a" name="test_f" file="tests/test_a.py" line="1"><failure message="assert 0 == 2">E</failure></testcase>
<testcase classname="test_a" name="test_m" file="tests/test_a.py"><failure message="AssertionError: a &gt; b&#10;assert 0">E</failure></testcase>
<testcase classname="test_a" name="test_r" file="tests/test_a.py"><failure message="Failed: DID NOT RAISE &lt;class 'ValueError'&gt;">E</failure></testcase>
<testcase classname="test_a" name="test_n" file="tests/test_a.py"><failure message="NameError: name 'nope' is not defined">E</failure></testcase>
<testcase classname="test_a" name="test_x" file="tests/test_a.py"><error message="failed on setup">E</error></testcase>
<testcase classname="test_a" name="test_s" file="tests/test_a.py"><skipped message="why" /></testcase>
<testcase classname="test_a" name="test_ok" file="tests/test_a.py" /></testsuite></testsuites>`;
		const tests = parseJunit(xml, "pytest");
		expect(summary(tests)).toEqual([
			"test_a test_f: failed assertion",
			"test_a test_m: failed assertion",
			"test_a test_r: failed assertion",
			"test_a test_n: failed crash",
			"test_a test_x: error",
			"test_a test_s: skipped",
			"test_a test_ok: passed",
		]);
		expect(tests[1].detail).toBe("AssertionError: a > b");
	});

	it("reads PHPUnit and Pest reports", () => {
		const xml = `<testsuites><testsuite name="ATest"><testsuite name="ATest::testP">
<testcase name="testF" file="/p/tests/ATest.php" line="3" class="ATest" classname="ATest"><failure type="PHPUnit\\Framework\\ExpectationFailedException">ATest::testF
Failed asserting that 0 is identical to 2.</failure></testcase>
<testcase name="testE" file="/p/tests/ATest.php" classname="ATest"><error type="Error">ATest::testE
Error: Call to undefined function nope()</error></testcase>
<testcase name="testS" file="/p/tests/ATest.php" classname="ATest"><skipped/></testcase></testsuite>
<testcase name="it ok" file="tests/PTest.php::it ok" classname="Tests.PTest"/></testsuite></testsuites>`;
		const tests = parseJunit(xml, "phpunit");
		expect(summary(tests)).toEqual(["ATest testF: failed assertion", "ATest testE: error", "ATest testS: skipped", "Tests.PTest it ok: passed"]);
		expect(tests[1].detail).toContain("Call to undefined function nope()");
		expect(tests[3].file).toBe("tests/PTest.php");
	});
});
