/**
 * Per-test results from Vitest, Jest, pytest and PHPUnit/Pest. Perl's prove is in perl.ts.
 *
 * `instrument` makes a test command also write a machine-readable report, and
 * `readResults` turns that report into one entry per test.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { proveEnvironment, readProveResults } from "./perl.ts";

export type Runner = "vitest" | "jest" | "pytest" | "phpunit" | "prove";

export interface TestCase {
	/** Path as the runner reports it: absolute, or relative to where it ran. */
	file: string;
	name: string;
	status: "passed" | "failed" | "skipped" | "error";
	/** Only for "failed": whether an assertion failed, as opposed to a crash or a timeout. */
	assertion?: boolean;
	detail?: string;
}

const withoutQuotes = (command: string) => command.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''");
const RUNNER = /(?:^|[\s/])(vitest|jest|pytest|py\.test|phpunit|pest|prove)(?:\.phar)?(?=\s|$)/;
const REMOTE = /(?:^|\s)(?:docker|docker-compose|podman|kubectl|ssh|vagrant|ddev|lando|sail)(?=\s|$)|\/sail\s/;

const PACKAGE_SCRIPT =
	/^\s*(?:\w+=\S*\s+)*(?:corepack\s+)?(?:npm|pnpm|yarn|composer|make|bun\s+run)\b(?!.*\s(?:exec|dlx)\s).*\stest[\w:-]*(?=\s|$)/;

/** The runner named by the last command, since that is where report options are added. */
export function detectRunner(command: string): Runner | undefined {
	const last = withoutQuotes(command).split(/&&|;|\n/).at(-1) ?? "";
	const name = last.match(RUNNER)?.[1];
	if (name === "py.test") return "pytest";
	if (name === "pest") return "phpunit";
	return name as Runner | undefined;
}

/** A report written in a container or on another machine can't be read back here. */
export const runsElsewhere = (command: string): boolean => REMOTE.test(withoutQuotes(command));

/** Why per-test results can't be collected from this command, or undefined when it is fine. */
export function commandProblem(command: string): string | undefined {
	const plain = withoutQuotes(command);
	if (/[|<>]|(?<!&)&(?!&)/.test(plain.replace(/\d?>&\d/g, "")))
		return "it must not contain pipes, redirects, || or &, which hide the test results. The output is already shortened for you";
	if (!detectRunner(command) && PACKAGE_SCRIPT.test(plain.split(/&&|;|\n/).at(-1) ?? ""))
		return 'it runs a package script. Name the test runner directly, such as "npx vitest run src/a.test.ts" or "vendor/bin/phpunit tests/ATest.php"';
	return undefined;
}

export function instrument(command: string, runner: Runner, dir: string): { command: string; env: Record<string, string> } {
	const bare = command.trim().replace(/\s*\d?>&\d\s*$/, "");
	switch (runner) {
		case "vitest":
			return { command: `${bare} --reporter=default --reporter=json --outputFile.json=${dir}/report.json`, env: {} };
		case "jest":
			return { command: `${bare} --json --outputFile=${dir}/report.json`, env: {} };
		case "phpunit":
			return { command: `${bare} --log-junit ${dir}/report.xml`, env: {} };
		case "pytest": {
			const options = `--junitxml=${dir}/report.xml -o junit_family=xunit1`;
			return { command: bare, env: { PYTEST_ADDOPTS: `${process.env.PYTEST_ADDOPTS ?? ""} ${options}`.trim() } };
		}
		case "prove":
			return { command: bare, env: proveEnvironment(dir) };
	}
}

/** One entry per test, or undefined when the runner wrote no usable report. */
export function readResults(runner: Runner, dir: string): TestCase[] | undefined {
	try {
		if (runner === "prove") return readProveResults(dir);
		if (runner === "vitest" || runner === "jest") return parseJestJson(fs.readFileSync(path.join(dir, "report.json"), "utf8"));
		return parseJunit(fs.readFileSync(path.join(dir, "report.xml"), "utf8"), runner);
	} catch {
		return undefined;
	}
}

// ---- Vitest and Jest ---------------------------------------------------------

// biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI colors
export const stripAnsi = (text: string) => text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
const firstLine = (text: string) => stripAnsi(text).trim().split("\n")[0].slice(0, 160);

const JS_ASSERTION =
	/^(?:\w*Assert\w*|TestingLibraryElementError)\b|^assert[.(]|^Error: (?:expect\b|Snapshot `|expected (?:number of|any number of) assertion|promise (?:resolved|rejected) )/;

export function parseJestJson(json: string): TestCase[] {
	const report = JSON.parse(json) as {
		testResults: {
			name: string;
			status: string;
			message?: string;
			assertionResults: { fullName: string; status: string; failureMessages?: string[] | null }[];
		}[];
	};
	return report.testResults.flatMap(({ name: file, status, message, assertionResults }): TestCase[] => {
		if (assertionResults.length === 0 && status === "failed")
			return [{ file, name: "(whole file)", status: "error", detail: firstLine((message ?? "").replace(/^.*Test suite failed to run\s*/s, "")) }];
		return assertionResults.map((test) => {
			const name = test.fullName.trim();
			if (test.status === "passed") return { file, name, status: "passed" };
			if (test.status !== "failed") return { file, name, status: "skipped" };
			const messages = (test.failureMessages ?? []).map(firstLine);
			const crash = messages.find((line) => !JS_ASSERTION.test(line));
			return { file, name, status: "failed", assertion: messages.length > 0 && crash === undefined, detail: crash ?? messages[0] };
		});
	});
}

// ---- pytest and PHPUnit ------------------------------------------------------

const unescapeXml = (text: string) =>
	text
		.replace(/&#x([0-9a-f]+);/gi, (_match, code) => String.fromCodePoint(Number.parseInt(code, 16)))
		.replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code)))
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");

function attributes(text: string): Record<string, string> {
	return Object.fromEntries([...text.matchAll(/([\w:.-]+)="([^"]*)"/g)].map(([, key, value]) => [key, unescapeXml(value)]));
}

const ATTRS = String.raw`((?:\s+[\w:.-]+="[^"]*")*)\s*`;

export function parseJunit(xml: string, runner: "pytest" | "phpunit"): TestCase[] {
	const text = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, "");
	if (!/<testsuites?\b/.test(text)) throw new Error("not a JUnit report");
	return [...text.matchAll(new RegExp(`<testcase${ATTRS}(?:/>|>([\\s\\S]*?)</testcase>)`, "g"))].map(([, attrs, body = ""]): TestCase => {
		const test = attributes(attrs);
		const file = (test.file ?? "").replace(/::.*$/s, "");
		const name = [test.classname, test.name].filter(Boolean).join(" ");
		const problem = body.match(new RegExp(`<(failure|error|skipped)${ATTRS}/?>([^<]*)`));
		if (!problem) return { file, name, status: "passed" };
		const [, kind, problemAttrs, content] = problem;
		if (kind === "skipped") return { file, name, status: "skipped" };
		const { message, type } = attributes(problemAttrs);
		// PHPUnit puts the test's name on the first line, and the message after it.
		const detail = firstLine(message ?? `${type ?? ""}: ${unescapeXml(content).trim().split("\n").slice(1).join(" ")}`);
		if (kind === "error") return { file, name, status: "error", detail };
		// PHPUnit separates errors from failures. pytest reports every exception in a test as a failure.
		const assertion = runner === "phpunit" || /^(?:AssertionError|assert\b|Failed: )/.test(detail);
		return { file, name, status: "failed", assertion, detail };
	});
}
