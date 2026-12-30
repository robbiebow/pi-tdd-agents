/**
 * TDD checks that run in code around the `tester` and `builder` agents:
 *
 * - After a tester: run its test command and require every new test to run and fail
 *   on an assertion (not an import, syntax or runner error), then commit the red
 *   tests. A run from before the tester tells its new tests from older ones.
 * - After a builder: compare every test file with its content from before the run,
 *   and warn about changed test configuration.
 *
 * It also holds the helpers that give each step the spec, and that keep the
 * planner's implementation notes away from the tester.
 */
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { classifyToolCall } from "../config-guard/index.ts";
import {
	PERL_ASSERTION,
	PERL_NOT_A_TEST_FAILURE,
	PERL_RUNNABLE_TEST,
	PERL_TESTER_NOTE,
	PERL_TEST_CONFIG,
	PERL_TEST_FILE,
} from "./perl.ts";
import {
	type TestCase,
	commandProblem,
	detectRunner,
	instrument,
	readResults,
	runsElsewhere,
	stripAnsi,
} from "./test-results.ts";

export const TEST_TIMEOUT_MS = 5 * 60 * 1000;
export const TEST_BRIEF_HEADING = "Test Brief";
const OUTPUT_TAIL_LINES = 40;
const OUTPUT_LIMIT = 1024 * 1024;
const MAX_LISTED = 10;

/** Agents that can't edit files by role, so they never explain a changed test file. */
const NON_WRITERS = new Set(["scout", "planner", "reviewer", "milestone-gate"]);

// ---- prompt context ----------------------------------------------------------

/** An agent's full task: the spec first, then the task and any notes for the test runner it uses. */
export function withSpec(task: string, spec: string | undefined, testCommand = ""): string {
	const full = detectRunner(testCommand) === "prove" ? `${task}\n\n${PERL_TESTER_NOTE}` : task;
	return spec?.trim() ? `## Spec (the original request)\n\n${spec.trim()}\n\n## Your task\n\n${full}` : full;
}

/** The "## Test Brief" section of a plan, or undefined when it is missing or empty. */
export function extractTestBrief(plan: string): string | undefined {
	const lines = plan.split("\n");
	const start = lines.findIndex((line) => new RegExp(`^##\\s+${TEST_BRIEF_HEADING}\\s*$`, "i").test(line));
	if (start === -1) return undefined;
	let fenced = false;
	let end = start + 1;
	for (; end < lines.length; end++) {
		if (/^\s*(```|~~~)/.test(lines[end])) fenced = !fenced;
		else if (!fenced && /^##?\s/.test(lines[end])) break;
	}
	return lines.slice(start + 1, end).join("\n").trim() || undefined;
}

// ---- judging a red run -------------------------------------------------------

export interface TestRun {
	exitCode: number | null;
	output: string;
	timedOut?: boolean;
	cancelled?: boolean;
}

export interface RedVerdict {
	red: boolean;
	reason: string;
}

const NOT_A_TEST_FAILURE =
	/Failed to resolve import|Transform failed|Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND|No test files found|No tests found|no tests ran|no tests to run|Test suite failed to run|ERROR collecting|\[(?:build|setup) failed\]|could not compile|error TS\d+|Missing script|command not found/i;
const ASSERTION =
	/AssertionError|AssertionFailed|TestingLibraryElementError|\bexpect\(.*\)\.|^E\s+assert\b|DID NOT RAISE|assertion .*failed|Failed asserting that|Assert\.\w+\(\) Failure|^\s*--- FAIL:|^\s*expected:?.*\n\s*(?:got|received|actual)\b/im;
const ERROR_LINE = /^\s*(?:E\s+)?((?:[A-Za-z_$][\w$.]*)?(?:Error|Exception))(?:\s*\[[^\]]*\])?:\s*(.*)$/gm;

/**
 * Judge a run from its printed output alone. Used only when per-test results can't be
 * had: an unsupported runner, or one inside a container.
 */
export function judgeRedRun(run: TestRun): RedVerdict {
	const output = stripAnsi(run.output);
	const stopped = stoppedReason(run);
	if (stopped) return { red: false, reason: stopped };
	if (run.exitCode === 0) return { red: false, reason: "the tests pass, so they don't specify missing behavior" };

	const setup = output.match(NOT_A_TEST_FAILURE) ?? output.match(PERL_NOT_A_TEST_FAILURE);
	if (setup) return { red: false, reason: `the run failed before the assertions ("${setup[0]}")` };
	if (/^panic:/m.test(output)) return { red: false, reason: "a test panicked instead of failing an assertion" };
	for (const [, name, message] of output.matchAll(ERROR_LINE)) {
		const isAssertion = /Assert|TestingLibraryElementError/.test(name) || /^expect\b/.test(message);
		if (!isAssertion) return { red: false, reason: `a test failed on ${name}, not on an assertion ("${message.slice(0, 120)}")` };
	}
	if (!ASSERTION.test(output) && !PERL_ASSERTION.test(output)) return { red: false, reason: "the command failed, but no assertion failure was found in its output" };
	return { red: true, reason: "failed on assertions" };
}

function stoppedReason(run: TestRun): string | undefined {
	if (run.cancelled) return "the run was cancelled";
	if (run.timedOut) return "the test command timed out";
	if (run.exitCode === null || run.exitCode === 126 || run.exitCode === 127) return "the test command could not run";
	return undefined;
}

// ---- judging each test -------------------------------------------------------

/** A test case with its file relative to the repository root, and an id that is stable between runs. */
export interface KnownTest extends TestCase {
	id: string;
}

export function identify(cases: readonly TestCase[], toRelative: (file: string) => string): KnownTest[] {
	const seen = new Map<string, number>();
	return cases.map((test) => {
		const file = toRelative(test.file);
		const key = `${file} > ${test.name}`;
		const count = (seen.get(key) ?? 0) + 1;
		seen.set(key, count);
		return { ...test, file, id: count > 1 ? `${key} (${count})` : key };
	});
}

export interface TestHistory {
	/** Results from before the tester ran. */
	baseline: ReadonlyMap<string, KnownTest>;
	/** Files the tester created: every test in them is new. */
	added: ReadonlySet<string>;
	/** Existing files the tester changed. */
	changed: ReadonlySet<string>;
	/** Tests written in an earlier attempt that was rejected. They still count as new. */
	unproven: ReadonlySet<string>;
	/** Files not committed yet. A test that was already red in one may be this step's work. */
	uncommitted: ReadonlySet<string>;
}

export interface TestsVerdict extends RedVerdict {
	/** Ids of the tests that count as this step's work. */
	fresh: string[];
}

const list = (items: readonly string[]) =>
	[...items.slice(0, MAX_LISTED), ...(items.length > MAX_LISTED ? [`and ${items.length - MAX_LISTED} more`] : [])]
		.map((item) => `- ${item}`)
		.join("\n");

function whyNotRed(test: KnownTest): string | undefined {
	if (test.status === "passed") return "it already passes";
	if (test.status === "skipped") return "it is skipped, so it checks nothing";
	if (test.status === "failed" && test.assertion) return undefined;
	return `it did not fail on an assertion (${test.detail ?? "no details"})`;
}

/** Every new test must fail on an assertion. Older tests may pass. */
export function judgeTests(tests: readonly KnownTest[], history: TestHistory): TestsVerdict {
	const fresh: KnownTest[] = [];
	const problems: string[] = [];
	let alreadyRed = 0;
	for (const test of tests) {
		const before = history.baseline.get(test.id);
		const isNew = !before || history.added.has(test.file) || history.unproven.has(test.id);
		const turnedRed = before?.status === "passed" && (test.status === "failed" || test.status === "error");
		if (isNew || (turnedRed && history.changed.has(test.file))) {
			fresh.push(test);
			const why = whyNotRed(test);
			if (why) problems.push(`${test.id}: ${why}`);
		} else if (turnedRed) {
			problems.push(`${test.id}: this older test passed before, and its file was not changed`);
		} else if (history.uncommitted.has(test.file) && !whyNotRed(test)) {
			alreadyRed++;
		}
	}
	const ids = fresh.map((test) => test.id);
	if (problems.length > 0) return { red: false, reason: `these tests are not a valid red step:\n${list(problems)}`, fresh: ids };
	if (tests.length === 0) return { red: false, reason: "no tests ran", fresh: ids };
	if (fresh.length + alreadyRed === 0) return { red: false, reason: "it ran no new failing test", fresh: ids };
	const count = fresh.length || alreadyRed;
	return { red: true, reason: `${count} new ${count === 1 ? "test ran, and it" : "tests ran, and each"} failed on an assertion`, fresh: ids };
}

export function runTestCommand(
	command: string,
	cwd: string,
	signal?: AbortSignal,
	timeoutMs = TEST_TIMEOUT_MS,
	env: Record<string, string> = {},
): Promise<TestRun> {
	return new Promise((resolve) => {
		let output = "";
		let timedOut = false;
		const proc = spawn("bash", ["-c", command], {
			cwd,
			detached: true, // own process group, so a timeout also stops the runner's children
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, CI: "1", NO_COLOR: "1", FORCE_COLOR: "0", ...env },
		});
		const collect = (data: Buffer) => {
			output = (output + data.toString()).slice(-OUTPUT_LIMIT);
		};
		const kill = () => {
			try {
				if (proc.pid) process.kill(-proc.pid, "SIGKILL");
			} catch {
				/* already gone */
			}
		};
		const timer = setTimeout(() => {
			timedOut = true;
			kill();
		}, timeoutMs);
		const finish = (exitCode: number | null) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", kill);
			resolve({ exitCode, output, timedOut, cancelled: signal?.aborted ?? false });
		};
		proc.stdout.on("data", collect);
		proc.stderr.on("data", collect);
		proc.on("error", (error) => {
			output += String(error);
			finish(null);
		});
		proc.on("close", finish);
		if (signal?.aborted) kill();
		else signal?.addEventListener("abort", kill, { once: true });
	});
}

interface CheckedRun {
	run: TestRun;
	/** Undefined when the runner wrote no per-test report. */
	tests?: TestCase[];
}

const hasTestReport = (command: string) => detectRunner(command) !== undefined && !runsElsewhere(command);

async function runForResults(command: string, cwd: string, signal?: AbortSignal): Promise<CheckedRun> {
	const runner = detectRunner(command);
	if (!runner || runsElsewhere(command)) return { run: await runTestCommand(command, cwd, signal) };
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tdd-gate-"));
	try {
		const instrumented = instrument(command, runner, dir);
		const run = await runTestCommand(instrumented.command, cwd, signal, TEST_TIMEOUT_MS, instrumented.env);
		return { run, tests: readResults(runner, dir) };
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

// ---- test files --------------------------------------------------------------

const TEST_FILE =
	/(?:^|\/)(?:tests?|__tests__|specs?|e2e|__snapshots__)\/|[._-](?:test|spec)s?\.[^/]+$|(?:^|\/)test_[^/]+\.py$|(?:^|\/)conftest\.py$|Tests?\.(?:java|kt|cs|php|swift|scala)$/;
/** Files that hold tests themselves, unlike helpers, fixtures and snapshots. */
const RUNNABLE_TEST = /[._-](?:test|spec)s?\.[^/.]+$|(?:^|\/)test_[^/]+\.py$|(?:^|\/)(?!Abstract|Base)\w*Tests?\.php$/;
const isRunnable = (file: string) => RUNNABLE_TEST.test(file) || PERL_RUNNABLE_TEST.test(file);

export function isTestFile(file: string): boolean {
	return TEST_FILE.test(file) || PERL_TEST_FILE.test(file);
}

const TEST_CONFIG =
	/(?:^|\/)(?:(?:vitest|vite|jest)\.(?:config|workspace|projects|setup)\.\w+|(?:vitest|jest)[.-]?setup\.\w+|phpunit(?:\.dist)?\.xml(?:\.dist)?|\.?pytest\.(?:ini|toml)|tox\.ini|setup\.cfg|pyproject\.toml|package\.json|composer\.json)$/;
const isTestConfig = (file: string) => TEST_CONFIG.test(file) || PERL_TEST_CONFIG.test(file);

/** The part of a config file that affects tests. Empty when it has none, such as a package.json with only dependencies. */
export function testConfig(file: string, content: string): string {
	if (!isTestConfig(file)) return "";
	if (/(?:package|composer)\.json$/.test(file)) {
		try {
			const { scripts, jest, vitest } = JSON.parse(content);
			return scripts || jest || vitest ? JSON.stringify({ scripts, jest, vitest }) : "";
		} catch {
			return content;
		}
	}
	if (/(?:pyproject\.toml|tox\.ini|setup\.cfg)$/.test(file))
		return content
			.split(/^(?=\[)/m)
			.filter((section) => /^\[[^\]\n]*pytest/.test(section))
			.map((section) => section.trim())
			.join("\n");
	return content;
}

function git(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		execFile("git", args, { cwd, maxBuffer: 256 * 1024 * 1024 }, (error, stdout, stderr) =>
			resolve({ ok: !error, stdout, stderr }),
		);
	});
}

function walk(root: string, dir = ""): string[] {
	return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
		if (["node_modules", "vendor", ".git"].includes(entry.name)) return [];
		const file = path.posix.join(dir, entry.name);
		return entry.isDirectory() ? walk(root, file) : [file];
	});
}

export interface TestSnapshot {
	root: string;
	isGit: boolean;
	/** Path relative to root, mapped to a content hash. */
	files: Map<string, string>;
	/** Test configuration: path mapped to the part that affects tests. */
	config: Map<string, string>;
}

async function findRoot(cwd: string): Promise<{ root: string; isGit: boolean }> {
	const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
	return top.ok ? { root: top.stdout.trim(), isGit: true } : { root: path.resolve(cwd), isGit: false };
}

/** Hash every test file that git doesn't ignore (or every test file, outside git). */
export async function snapshotTests(cwd: string): Promise<TestSnapshot> {
	const { root, isGit } = await findRoot(cwd);
	const names = isGit
		? (await git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])).stdout.split("\0")
		: walk(root);
	const files = new Map<string, string>();
	const config = new Map<string, string>();
	for (const name of new Set(names)) {
		if (!name || !(isTestFile(name) || isTestConfig(name))) continue;
		try {
			const content = fs.readFileSync(path.join(root, name));
			if (isTestFile(name)) files.set(name, createHash("sha256").update(content).digest("hex"));
			else {
				const relevant = testConfig(name, content.toString());
				if (relevant) config.set(name, relevant);
			}
		} catch {
			/* deleted, or not a regular file */
		}
	}
	return { root, isGit, files, config };
}

export interface TestChanges {
	added: string[];
	changed: string[];
	deleted: string[];
	config: string[];
}

export function compareTests(before: TestSnapshot, after: TestSnapshot): TestChanges {
	const added = [...after.files.keys()].filter((file) => !before.files.has(file));
	const changed = [...after.files].filter(([f, hash]) => before.files.has(f) && before.files.get(f) !== hash).map(([f]) => f);
	const deleted = [...before.files.keys()].filter((file) => !after.files.has(file));
	const config = [...new Set([...before.config.keys(), ...after.config.keys()])].filter(
		(file) => before.config.get(file) !== after.config.get(file),
	);
	return { added, changed, deleted, config };
}

/** Where a test command's paths start: after a leading `cd dir &&`, or in the task's directory. */
function commandDir({ cwd, testCommand }: GateTask): string {
	const cd = testCommand?.match(/^\s*cd\s+(['"]?)(\S+)\1\s*&&/)?.[2];
	return cd ? path.resolve(cwd, cd) : cwd;
}

/**
 * The test command without the test files that don't exist yet: pytest and
 * PHPUnit run nothing at all when one is missing. Undefined when no file is left to run.
 */
export function baselineCommand(task: GateTask): string | undefined {
	const start = commandDir(task);
	let dropped = false;
	let left = false;
	const command = (task.testCommand ?? "").replace(/(^|\s)('[^']*'|"[^"]*"|[^\s'"]+)(?=\s|$)/g, (whole, space, token) => {
		const file = token.replace(/^['"]|['"]$/g, "").replace(/::.*$/, "");
		const exists = fs.existsSync(path.resolve(start, file));
		if (isRunnable(file) && !file.startsWith("-") && !exists) {
			dropped = true;
			return "";
		}
		if (exists && !detectRunner(file) && path.resolve(start, file) !== start) left = true;
		return whole;
	});
	return dropped && !left ? undefined : command;
}

/** Turn a path from a test report into one relative to the repository root. */
function relativeTo(root: string, task: GateTask, known: Iterable<string>): (file: string) => string {
	const start = commandDir(task);
	const names = [...known];
	return (file) => {
		for (const base of [start, root]) {
			const full = path.resolve(base, file);
			if (!file || !fs.existsSync(full)) continue;
			const relative = path.relative(root, fs.realpathSync(full));
			if (!relative.startsWith("..")) return relative.split(path.sep).join("/");
		}
		const matches = names.filter((name) => file && name.endsWith(`/${file}`));
		return matches.length === 1 ? matches[0] : file;
	};
}

async function uncommittedFiles(root: string): Promise<Set<string>> {
	const tracked = await git(root, ["diff", "--name-only", "-z", "HEAD"]);
	const untracked = await git(root, ["ls-files", "-z", "--others", "--exclude-standard"]);
	return new Set(`${tracked.stdout}\0${untracked.stdout}`.split("\0").filter(Boolean));
}

// ---- committing the red tests ------------------------------------------------

/**
 * Commit only the given test files. Git hooks still run: when a hook (or anything
 * else) refuses the commit, new files are marked intent-to-add, so that a plain
 * `git diff` shows them to the reviewer anyway.
 */
export async function commitRedTests(root: string, files: string[]): Promise<string> {
	const base = (await git(root, ["rev-parse", "--short", "HEAD"])).stdout.trim();
	const untracked = (await git(root, ["ls-files", "-z", "--others", "--exclude-standard", "--", ...files])).stdout
		.split("\0")
		.filter(Boolean);
	if (untracked.length > 0) await git(root, ["add", "-N", "--", ...untracked]);
	const names = files.map((file) => path.posix.basename(file));
	const title = `test: red step for ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}`;
	const commit = await git(root, ["commit", "--only", "-m", title, "--", ...files]);
	if (!commit.ok) {
		const why = (commit.stderr || commit.stdout).trim().split("\n").slice(-3).join(" ");
		return `Red tests NOT committed (${why}). New test files are marked with \`git add -N\`, so \`git diff\` shows them.`;
	}
	const head = (await git(root, ["rev-parse", "--short", "HEAD"])).stdout.trim();
	const review = base ? ` Review the whole change with \`git diff ${base}\`, plus \`git status --short\` for untracked files.` : "";
	return `Red tests committed as ${head}: ${files.join(", ")}.${review}`;
}

// ---- the gate ----------------------------------------------------------------

export interface GateTask {
	agent: string;
	cwd: string;
	testCommand?: string;
}

interface RootState {
	before: TestSnapshot;
	dirty: Set<string>;
	tasks: GateTask[];
	/** Results of the testers' commands from before they ran. */
	baseline: Map<string, KnownTest>;
}

/** What a rejected tester left behind, so that a retry is judged and committed as a whole. */
interface Pending {
	files: Set<string>;
	added: Set<string>;
	unproven: Set<string>;
}

export interface GateTicket {
	roots: RootState[];
}

export interface GateOutcome {
	ok: boolean;
	/** Empty when no tester or builder ran. */
	report: string;
}

/** Problems that must be fixed before any agent starts. */
export function validateTasks(tasks: readonly GateTask[], spec: string | undefined): string | undefined {
	const gated = tasks.filter((task) => task.agent === "tester" || task.agent === "builder");
	if (gated.length > 0 && !spec?.trim())
		return 'Missing "spec": pass the original request and acceptance criteria. Every step receives it.';
	for (const task of tasks) {
		if (task.agent !== "tester") continue;
		if (!task.testCommand?.trim())
			return 'Missing "testCommand" on a tester task: the exact command that runs only its new tests. It is run in code to confirm they fail.';
		const unusable = commandProblem(task.testCommand);
		if (unusable) return `Can't use testCommand "${task.testCommand}": ${unusable}.`;
		const guard = classifyToolCall("bash", { command: task.testCommand }, { agentDir: "", cwd: task.cwd });
		if (guard) return `Refusing testCommand "${task.testCommand}": ${guard.reason}.`;
	}
	return undefined;
}

export class TddGate {
	private pending = new Map<string, Pending>();

	async before(tasks: readonly GateTask[], signal?: AbortSignal): Promise<GateTicket> {
		const roots = new Map<string, RootState>();
		if (!tasks.some((task) => task.agent === "tester" || task.agent === "builder")) return { roots: [] };
		const byRoot = new Map<string, GateTask[]>();
		for (const task of tasks) {
			const { root } = await findRoot(task.cwd);
			byRoot.set(root, [...(byRoot.get(root) ?? []), task]);
		}
		for (const [root, rootTasks] of byRoot) {
			// Before the snapshot, so that files written by this run are not taken for the tester's.
			const baseline = new Map<string, KnownTest>();
			const names = [...(await snapshotTests(root)).files.keys()];
			for (const task of rootTasks) {
				if (task.agent !== "tester" || !task.testCommand || !hasTestReport(task.testCommand)) continue;
				const command = baselineCommand(task);
				if (!command) continue;
				const { tests } = await runForResults(command, task.cwd, signal);
				for (const test of identify(tests ?? [], relativeTo(root, task, names))) baseline.set(test.id, test);
			}
			const before = await snapshotTests(root);
			const dirty = before.isGit ? await uncommittedFiles(root) : new Set<string>();
			roots.set(root, { before, dirty, tasks: rootTasks, baseline });
		}
		return { roots: [...roots.values()] };
	}

	/** `failed` holds the tasks whose agent process failed; their tests are not run. */
	async after(ticket: GateTicket, failed: ReadonlySet<GateTask> = new Set(), signal?: AbortSignal): Promise<GateOutcome> {
		const lines: string[] = [];
		let ok = true;
		for (const state of ticket.roots) {
			const changes = compareTests(state.before, await snapshotTests(state.before.root));
			if (state.tasks.some((task) => task.agent === "builder")) ok = checkBuilder(state, changes, lines) && ok;
			if (state.tasks.some((task) => task.agent === "tester"))
				ok = (await this.checkTesters(state, changes, failed, lines, signal)) && ok;
		}
		return { ok, report: lines.length > 0 ? `## TDD gate\n\n${lines.join("\n")}` : "" };
	}

	clear(): void {
		this.pending.clear();
	}

	private async checkTesters(
		state: RootState,
		changes: TestChanges,
		failed: ReadonlySet<GateTask>,
		lines: string[],
		signal?: AbortSignal,
	): Promise<boolean> {
		const { before, dirty } = state;
		const root = before.root;
		const testers = state.tasks.filter((task) => task.agent === "tester");
		const waiting = this.pending.get(root);
		const touched = new Set([...(waiting?.files ?? []), ...changes.added, ...changes.changed, ...changes.deleted]);
		const added = new Set([...(waiting?.added ?? []), ...changes.added]);
		const unproven = new Set(waiting?.unproven);
		const current = await snapshotTests(root);
		const history: TestHistory = {
			baseline: state.baseline,
			added,
			changed: new Set([...(waiting?.files ?? []), ...changes.changed]),
			unproven: new Set(unproven),
			uncommitted: before.isGit ? dirty : new Set(current.files.keys()),
		};

		const ran = new Set<string>();
		let ok = true;
		let allReported = true;
		const stop = (command: string, reason: string, output = "") => {
			ok = false;
			const tail = output.trim().split("\n").slice(-OUTPUT_TAIL_LINES).join("\n");
			lines.push(
				`STOP: red check failed for \`${command}\`: ${reason}\nDo not start the builder; fix the tests with the tester first.${tail ? `\n\n${tail}` : ""}`,
			);
		};
		for (const task of testers) {
			if (failed.has(task)) continue;
			const command = task.testCommand ?? "";
			const { run, tests } = await runForResults(command, task.cwd, signal);
			if (!hasTestReport(command)) {
				allReported = false;
				const verdict = judgeRedRun(run);
				if (!verdict.red) stop(command, verdict.reason, run.output);
				else
					lines.push(
						`Red check passed: \`${command}\` ${verdict.reason}.`,
						"WARNING: only the command's output could be checked, not each test, because this runner is unsupported or runs in a container. Confirm that every new test ran and failed.",
					);
				continue;
			}
			const known = tests && identify(tests, relativeTo(root, task, current.files.keys()));
			for (const test of known ?? []) ran.add(test.file);
			const stopped = stoppedReason(run);
			if (stopped || !known) {
				allReported = false;
				stop(command, stopped ?? "the runner wrote no per-test results", run.output);
				continue;
			}
			const verdict = judgeTests(known, history);
			for (const id of verdict.fresh) unproven.add(id);
			if (verdict.red) lines.push(`Red check passed: \`${command}\`: ${verdict.reason}.`);
			else stop(command, verdict.reason, run.output);
		}

		const anyFailed = testers.some((task) => failed.has(task));
		if (allReported && !anyFailed) {
			const missed = [...touched].filter((file) => isRunnable(file) && current.files.has(file) && !ran.has(file));
			if (missed.length > 0)
				stop(
					testers.map((task) => task.testCommand).join("`, `"),
					`it did not run these new or changed test files:\n${list(missed)}\nEither the command leaves them out, or the runner's config does.`,
				);
		}
		if (!ok || anyFailed) {
			this.pending.set(root, { files: touched, added, unproven });
			return ok;
		}
		this.pending.delete(root);

		if (touched.size === 0) {
			const loose = [...dirty].filter(isTestFile);
			lines.push(
				`No recognized test file changed, so nothing was committed.${loose.length > 0 ? ` Uncommitted test files the reviewer must read: ${loose.join(", ")}` : ""}`,
			);
		} else if (!before.isGit) {
			lines.push("Not a git repository, so the red tests were not committed.");
		} else {
			// A file with earlier uncommitted edits may hold the user's own work: leave it alone.
			const mixed = [...touched].filter((file) => dirty.has(file) && !waiting?.files.has(file));
			const files = [...touched].filter((file) => !mixed.includes(file));
			if (files.length > 0) lines.push(await commitRedTests(root, files));
			if (mixed.length > 0)
				lines.push(`Not committed, because they already had uncommitted edits: ${mixed.join(", ")}. The reviewer must read them.`);
		}
		return ok;
	}
}

function checkBuilder({ tasks }: RootState, changes: TestChanges, lines: string[]): boolean {
	const touched = [...changes.changed, ...changes.deleted.map((file) => `${file} (deleted)`)];
	const others = tasks.some((task) => task.agent !== "builder" && !NON_WRITERS.has(task.agent));
	if (changes.config.length > 0)
		lines.push(
			`WARNING: test configuration changed while the builder ran: ${changes.config.join(", ")}. Check that every test still runs, and that none was excluded or loosened.`,
		);
	if (!others && changes.added.length > 0)
		lines.push(`The builder added test files that had no red check: ${changes.added.join(", ")}`);
	if (touched.length === 0) {
		lines.push("Existing test files are unchanged.");
		return true;
	}
	if (others) {
		lines.push(
			`WARNING: test files changed while a builder ran beside other writing agents, so check who changed them: ${touched.join(", ")}`,
		);
		return true;
	}
	lines.push(
		`STOP: the builder changed existing test files: ${touched.join(", ")}. Nothing was reverted. Inspect the diff; if a test was wrong, have the tester fix it.`,
	);
	return false;
}
