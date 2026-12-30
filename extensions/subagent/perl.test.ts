import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { parseTap } from "./perl.ts";
import { baselineCommand, isTestFile, judgeRedRun, testConfig, withSpec } from "./tdd-gate.ts";
import { type TestCase, commandProblem, detectRunner, instrument, readResults, runsElsewhere } from "./test-results.ts";

const summary = (tests: TestCase[]) =>
	tests.map((test) => `${test.name}: ${test.status}${test.assertion === undefined ? "" : test.assertion ? " assertion" : " crash"}`);

describe("parseTap", () => {
	const parse = (tap: string) => summary(parseTap("t/a.t", tap));

	it("reads failures, subtests, TODO and SKIP, and ignores use_ok", () => {
		const tap = `ok 1 - use A;
not ok 2 - adds
not ok 3
# Subtest: negative
    ok 1 - in
    not ok 2 - inner
    1..2
not ok 4 - negative \\# x
not ok 5 - later # TODO not yet
ok 6 # skip why
ok 7 - works
1..7`;
		expect(parse(tap)).toEqual([
			"adds: failed assertion",
			"#3: failed assertion",
			"negative # x: failed assertion",
			"later: skipped",
			"#6: skipped",
			"works: passed",
		]);
	});
	it("reports a script that died, even after a real failure", () => {
		expect(parse("not ok 1 - adds")).toEqual(["adds: failed assertion", "(whole file): error"]);
		expect(parse("1..3\nnot ok 1 - adds")).toContain("(whole file): error");
		expect(parse("")).toEqual(["(whole file): error"]);
		expect(parse("1..1\nnot ok 1 - adds\nBail out!  no database")).toContain("(whole file): error");
	});
	it("does not accept an empty subtest as a failure", () => {
		expect(parse('not ok 1 - No tests run for subtest "x"\n1..1')).toEqual(['No tests run for subtest "x": failed crash']);
	});
	it("reports a file that skips everything", () => {
		expect(parse("1..0 # SKIP no database")).toEqual(["(whole file): skipped"]);
	});
});

describe("prove in the gate", () => {
	it("is recognized as a runner", () => {
		expect(detectRunner("prove -l t/add.t")).toBe("prove");
		expect(commandProblem("prove -l t/add.t")).toBeUndefined();
		expect(runsElsewhere("prove t/docker.t")).toBe(false);
	});

	it("has its results read from the folder it saves them to", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prove-"));
		expect(readResults("prove", dir)).toBeUndefined();
		const saved = instrument("prove t/a.t", "prove", dir).env.PERL_TEST_HARNESS_DUMP_TAP;
		fs.mkdirSync(path.join(saved, "t"), { recursive: true });
		fs.writeFileSync(path.join(saved, "t/a.t"), "not ok 1 - adds\n1..1\n");
		expect(readResults("prove", dir)).toMatchObject([{ file: "t/a.t", name: "adds", status: "failed", assertion: true }]);
		fs.rmSync(dir, { recursive: true });
	});

	it.each(["t/add.t", "xt/a.t", "t/lib/H.pm", "t/data/in.json"])("protects %s", (file) => expect(isTestFile(file)).toBe(true));
	it.each(["lib/A.pm", "src/t/index.ts"])("ignores %s", (file) => expect(isTestFile(file)).toBe(false));

	it("treats .proverc as test configuration", () => {
		expect(testConfig("web/.proverc", "-l")).toBe("-l");
	});

	it("leaves out .t files that don't exist yet from the first run", () => {
		expect(baselineCommand({ agent: "tester", cwd: os.tmpdir(), testCommand: "prove t/not-there.t" })).toBeUndefined();
	});

	it("gives the tester Perl advice only when prove is used", () => {
		expect(withSpec("Write tests", "s", "prove -l t/a.t")).toContain("subtest");
		expect(withSpec("Write tests", "s", "npx vitest run a.test.ts")).not.toContain("subtest");
	});

	it("can be judged from its printed output", () => {
		const judge = (output: string) => judgeRedRun({ exitCode: 1, output }).red;
		expect(judge("#   Failed test 'adds'\n#          got: '0'\n#     expected: '2'\nDubious, test returned 1")).toBe(true);
		expect(judge("#   Failed test at t/add.t line 3.\n# Looks like you failed 1 test of 1.")).toBe(true);
		expect(judge("#   Failed test 'adds'\n  Parse errors: No plan found in TAP output")).toBe(false);
	});
});
