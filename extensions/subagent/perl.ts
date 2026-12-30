/**
 * Everything Perl-specific in the TDD gate: `prove` (Test::Harness) and Test::More.
 *
 * It switches on by itself when a test command uses `prove`. The rest of the gate
 * only calls what is exported here.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import type { TestCase } from "./test-results.ts";

/** `.t` files, and everything under t/ or xt/ except files in the gate's main languages. */
export const PERL_TEST_FILE = /\.t$|(?:^|\/)x?t\/(?!.*\.(?:[cm]?[jt]sx?|py|php)$)/;
export const PERL_RUNNABLE_TEST = /\.t$/;
export const PERL_TEST_CONFIG = /(?:^|\/)\.proverc$/;

/** For judging printed output, when there are no per-test results. */
export const PERL_ASSERTION = /^\s*#\s+Failed test\b/m;
export const PERL_NOT_A_TEST_FAILURE = /Parse errors: /;

/** Added to the tester's task when its test command uses prove. */
export const PERL_TESTER_NOTE =
	"Perl tests: put each behavior in its own named `subtest`, since every top-level assertion counts as a test that must fail. Load modules with `use`, and end each file with `done_testing`.";

/** Makes prove save the raw results of each test file. */
export const proveEnvironment = (dir: string): Record<string, string> => ({ PERL_TEST_HARNESS_DUMP_TAP: path.join(dir, "tap") });

export function readProveResults(dir: string): TestCase[] {
	const root = path.join(dir, "tap");
	return fs
		.readdirSync(root, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.flatMap((entry) => {
			const file = path.join(entry.parentPath, entry.name);
			return parseTap(path.relative(root, file), fs.readFileSync(file, "utf8"));
		});
}

/** Top-level results only: a subtest counts as one test. */
export function parseTap(file: string, tap: string): TestCase[] {
	const tests: TestCase[] = [];
	let planned: number | undefined;
	let skipAll = false;
	let problem: string | undefined;
	for (const line of tap.split(/\r?\n/)) {
		const plan = line.match(/^1\.\.(\d+)\s*(?:#\s*skip)?/i);
		if (plan) {
			planned = Number(plan[1]);
			skipAll = planned === 0;
			continue;
		}
		if (/^Bail out!/i.test(line)) problem = line;
		const result = line.match(/^(not )?ok\b(?:\s+(\d+))?\s*(?:-\s*)?(.*)$/);
		if (!result) continue;
		const [, notOk, number, rest] = result;
		const directive = rest.match(/(?:^|[^\\])#\s*(todo|skip)\b/i);
		const description = (directive ? rest.slice(0, directive.index) : rest).replace(/\\(.)/g, "$1").trim();
		const name = description || `#${number ?? tests.length + 1}`;
		if (directive) tests.push({ file, name, status: "skipped" });
		else if (!notOk) tests.push({ file, name, status: "passed" });
		else {
			const empty = /^No tests run for subtest/.test(description);
			tests.push({ file, name, status: "failed", assertion: !empty, detail: empty ? "the subtest ran no tests" : "not ok" });
		}
	}
	if (skipAll) return [{ file, name: "(whole file)", status: "skipped" }];
	if (planned === undefined) problem ??= "it stopped before done_testing or its plan";
	else if (planned !== tests.length) problem ??= `it planned ${planned} tests but ran ${tests.length}`;
	if (problem) tests.push({ file, name: "(whole file)", status: "error", detail: problem });
	// Loading a module is setup, not behavior: these names come from use_ok and require_ok.
	return tests.filter((test) => !(test.status === "passed" && /^(?:use|require) [\w:']+;$/.test(test.name)));
}
