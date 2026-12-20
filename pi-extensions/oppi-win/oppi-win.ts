/**
 * oppi-win: the oppi extension (https://github.com/huggingface/oppi) adapted for Windows.
 *
 * Load with `pi -e E:\alma-workspace\oppi-win.ts` (not installed globally). It registers Pi's four
 * default tools (bash, read, edit, write) with oppi's behavior and appends oppi's tool rules to
 * Pi's own system prompt:
 *
 *   bash   default timeout, stated in the tool description and in the result; output goes to a
 *          file, so a chatty job can neither block the call nor die of SIGPIPE; long output keeps
 *          1/3 head + 2/3 tail, cut on line boundaries, with the full output saved and a `sed -n`
 *          hint; carriage-return progress bars are collapsed. The tool also declares the same
 *          outputSchema as Pi's bash and returns structuredContent for codemode scripts.
 *          POSIX: on timeout only the foreground command is stopped, background jobs (`cmd &`,
 *          nohup, setsid, daemons) keep running.
 *          Windows: bash is Git Bash (OPPI_BASH -> ~/.pi/agent/settings.json shellPath -> Git for
 *          Windows defaults -> "bash"; never System32\bash.exe / WSL), and a timeout or abort ends
 *          the whole process tree with `taskkill /PID <pid> /T /F`, background jobs included.
 *   read   Pi's read, but an image result names its file.
 *   edit   Pi's multi-edit, but the result shows the changed lines (no bare "success").
 *   write  Pi's write, but the result says what was written.
 *   all    common argument aliases (file_path, cmd, old_string, ...) are accepted; anything else
 *          fails with Pi's validation error, which names the expected parameter.
 *
 * Settings (environment): OPPI_BASH_TIMEOUT (seconds, default 300), OPPI_MAX_OUTPUT_CHARS
 * (default: 12000, or 200000 when context-mode's ctx_* tools are active), OPPI_OUTPUT_DIR
 * (default /tmp/oppi-output; on Windows %TEMP%\oppi-output), OPPI_BASH (Windows only: bash
 * executable to use).
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const num = (name: string, fallback: number) => {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value > 0 ? value : fallback;
};
const IS_WIN = process.platform === "win32";
const DEFAULT_TIMEOUT_S = num("OPPI_BASH_TIMEOUT", 300);
const MAX_TIMEOUT_S = 24 * 3600;
const MAX_OUTPUT_CHARS_FALLBACK = 12_000;
/**
 * When context-mode is loaded its ctx_* tools compress and index what bash returns, so truncating
 * first would leave that index missing the middle of the output and ctx_search unable to find it.
 * Hand it the whole output instead, and keep truncation as the fallback for when it is not loaded.
 * OPPI_MAX_OUTPUT_CHARS still overrides both.
 */
const MAX_OUTPUT_CHARS_WITH_CTX_MODE = 200_000;
const OUTPUT_DIR = process.env.OPPI_OUTPUT_DIR || (IS_WIN ? join(tmpdir(), "oppi-output") : "/tmp/oppi-output");
const KILL_GRACE_MS = 2_000;
const EDIT_SNIPPET_CHARS = 3_000;

/** The output limit for this session: an explicit env value, else whether context-mode is loaded. */
function outputLimit(pi?: { getActiveTools?: () => string[] }): number {
	const fromEnv = Number(process.env.OPPI_MAX_OUTPUT_CHARS);
	if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
	try {
		const active = pi?.getActiveTools?.() ?? [];
		return active.some((name) => name.startsWith("ctx_")) ? MAX_OUTPUT_CHARS_WITH_CTX_MODE : MAX_OUTPUT_CHARS_FALLBACK;
	} catch {
		return MAX_OUTPUT_CHARS_FALLBACK;
	}
}

// ---------------------------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------------------------

/** The oppi tool rules (without cwd/contextFiles, which Pi's own prompt already carries). */
export function oppiRules(cwd: string, maxOutputChars: number = MAX_OUTPUT_CHARS_FALLBACK): string {
	const bashLines = IS_WIN
		? `- bash: each call runs in a fresh shell in ${cwd} (cd does not carry over). A command is stopped after ${DEFAULT_TIMEOUT_S}s unless you pass a larger timeout (seconds); when a command times out or is interrupted, its child process tree may be ended together with it. Output over ${maxOutputChars} chars keeps its start and end; the full output is saved to a file.
- Long jobs: start them in the background and check the log, e.g. nohup CMD > /tmp/NAME.log 2>&1 & (in Git Bash /tmp is %TEMP%). On Windows a command that times out or is interrupted may have its child process tree, including background jobs it started, ended together, so watch long-running tasks yourself.`
		: `- bash: each call runs in a fresh shell in ${cwd} (cd does not carry over). A command is stopped after ${DEFAULT_TIMEOUT_S}s unless you pass a larger timeout (seconds). Output over ${maxOutputChars} chars keeps its start and end; the full output is saved to a file.
- Start servers and long jobs in the background: nohup CMD > /tmp/NAME.log 2>&1 & . They keep running after the call returns and after you finish.`;
	return `You are oppi, an autonomous coding agent working in a terminal. No one will answer questions: work until the task is fully done, verify the result, then reply with a short summary.

Tools: the ones this session actually provides. The rules below cover bash, read, edit and write, which this extension replaces.
${bashLines}
- read: view a file (offset/limit for long ones) or an image.
- edit: exact-text replacements in one file; put several changes to a file in one call.
- write: create or overwrite a file.

Use the facts the task and its files give you (dates, versions, paths, data) over your own assumptions.`;
}

export function systemPrompt(cwd: string, contextFiles: { path: string; content: string }[] = [], maxOutputChars?: number): string {
	const parts = [oppiRules(cwd, maxOutputChars)];
	for (const file of contextFiles) parts.push(`Instructions from ${file.path}:\n${file.content}`);
	parts.push(`Working directory: ${cwd}`);
	return parts.join("\n\n");
}

// ---------------------------------------------------------------------------------------------
// Windows: locate a real bash (Git Bash), never the WSL stub in System32
// ---------------------------------------------------------------------------------------------

function readSettingsShellPath(): string | undefined {
	const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	try {
		const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
		if (typeof settings?.shellPath === "string" && settings.shellPath.trim() !== "") return settings.shellPath;
	} catch {}
	return undefined;
}

function isWslStub(candidate: string): boolean {
	const lower = candidate.toLowerCase().replace(/\//g, "\\");
	return lower.includes("\\windows\\system32\\") || lower.includes("\\windowsapps\\");
}

/**
 * The bash executable to spawn. Non-Windows: "bash". Windows: OPPI_BASH ->
 * ~/.pi/agent/settings.json `shellPath` -> Git for Windows defaults -> "bash". Paths under
 * System32 (WSL) or WindowsApps are always rejected.
 */
export function resolveBash(): string {
	if (!IS_WIN) return "bash";
	const candidates: string[] = [];
	if (process.env.OPPI_BASH && process.env.OPPI_BASH.trim() !== "") candidates.push(process.env.OPPI_BASH);
	const shellPath = readSettingsShellPath();
	if (shellPath) candidates.push(shellPath);
	candidates.push("C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files\\Git\\usr\\bin\\bash.exe");
	for (const candidate of candidates) {
		if (isWslStub(candidate)) continue;
		const absolute = isAbsolute(candidate) || /^[a-zA-Z]:[\\/]/.test(candidate);
		if (absolute ? existsSync(candidate) : true) return candidate;
	}
	return "bash";
}

const BASH = resolveBash();

// ---------------------------------------------------------------------------------------------
// Argument aliases: what models from other harnesses send. Unknown keys are left for Pi's validator.
// ---------------------------------------------------------------------------------------------

function alias(args: unknown, map: Record<string, string>): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
	for (const [from, to] of Object.entries(map)) {
		if (from in out && !(to in out)) out[to] = out[from];
		if (from in out) delete out[from];
	}
	return out;
}

/**
 * After aliasing: a missing required argument fails here with a message that lists every parameter,
 * instead of reaching the tool (or Pi's validator, which names only the missing one).
 */
function requireArgs(tool: string, args: unknown, params: Record<string, string>, required: string[]): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const given = args as Record<string, unknown>;
	const missing = required.filter((name) => given[name] === undefined);
	if (missing.length === 0) return args;
	const unknown = Object.keys(given).filter((k) => !(k in params));
	const expected = Object.entries(params)
		.map(([name, type]) => `${name} (${type}${required.includes(name) ? ", required" : ", optional"})`)
		.join(", ");
	throw new Error(
		`${tool}: missing required argument ${missing.map((m) => `"${m}"`).join(", ")}.` +
			(unknown.length ? ` Unknown argument ${unknown.map((u) => `"${u}"`).join(", ")}.` : "") +
			` ${tool} takes: ${expected}.`,
	);
}

const PATH_ALIASES = { file_path: "path", filePath: "path", filename: "path", file: "path", absolute_path: "path" };

// ---------------------------------------------------------------------------------------------
// Output shaping
// ---------------------------------------------------------------------------------------------

/** Keep what a terminal would show: text after the last carriage return on each line (progress bars). */
export function collapseCarriageReturns(text: string): string {
	if (!text.includes("\r")) return text;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			const parts = line.split("\r");
			for (let i = parts.length - 1; i >= 0; i--) if (parts[i] !== "") return parts[i];
			return "";
		})
		.join("\n");
}

const countLines = (text: string) => (text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));

/**
 * Cut `text` to about `limit` chars, keeping 1/3 head and 2/3 tail on line boundaries, with a marker
 * in the middle. `fullPath` is where the complete output is saved.
 */
export function truncateMiddle(text: string, limit: number, fullPath?: string): { text: string; truncated: boolean } {
	if (text.length <= limit) return { text, truncated: false };
	const headBudget = Math.floor(limit / 3);
	const tailBudget = limit - headBudget;
	let headEnd = text.lastIndexOf("\n", headBudget);
	if (headEnd < headBudget / 2) headEnd = headBudget; // one very long line: cut inside it
	else headEnd += 1;
	let tailStart = text.indexOf("\n", text.length - tailBudget);
	if (tailStart === -1 || tailStart - (text.length - tailBudget) > tailBudget / 2) tailStart = text.length - tailBudget;
	else tailStart += 1;
	const head = text.slice(0, headEnd);
	const tail = text.slice(tailStart);
	const firstOmitted = countLines(head) + (head.endsWith("\n") || head === "" ? 1 : 0);
	const totalLines = countLines(text);
	const lastOmitted = totalLines - countLines(tail) + (tail.startsWith("\n") ? 0 : text[tailStart - 1] === "\n" ? 0 : 1);
	const omittedChars = tailStart - headEnd;
	const where = fullPath
		? ` Full output (${totalLines} lines): ${fullPath}. Search it with grep -n PATTERN ${fullPath}, or print a range with sed -n 'START,ENDp' ${fullPath}.`
		: "";
	const marker = `${head.endsWith("\n") ? "" : "\n"}[... ${omittedChars} chars omitted (lines ${firstOmitted}-${Math.max(firstOmitted, lastOmitted)} of ${totalLines}).${where} ...]\n`;
	return { text: head + marker + tail, truncated: true };
}

// ---------------------------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** On Windows process.kill(-pgid) does nothing; taskkill ends the process and all its children. */
function killTreeWindows(pid: number): void {
	try {
		spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
	} catch {}
}

/**
 * Git Bash (MSYS) forks helpers that Windows reparents, so `taskkill /T` can miss grandchildren
 * (e.g. `sleep` after `echo x; sleep 300`). The shell writes its MSYS pid to `pidFile` and is the
 * leader of its own MSYS process group; Git Bash's builtin `kill -9 -<pgid>` ends that group.
 */
function killMsysGroup(pidFile: string): void {
	try {
		const msysPid = Number(readFileSync(pidFile, "utf8").trim());
		if (!Number.isInteger(msysPid) || msysPid <= 0) return;
		spawnSync(BASH, ["-c", `kill -9 -${msysPid}`], { stdio: "ignore", windowsHide: true, timeout: KILL_GRACE_MS });
	} catch {}
}

let stopForeground: (pid: number, pidFile: string, exited: () => boolean) => Promise<void>;
let killForeground: (pid: number, pidFile: string) => void;

if (IS_WIN) {
	// Windows: a timeout or abort ends the whole process tree, including background jobs started by the command.
	const kill = (pid: number, pidFile: string) => {
		killMsysGroup(pidFile);
		killTreeWindows(pid);
	};
	stopForeground = async (pid, pidFile, exited) => {
		kill(pid, pidFile);
		const deadline = Date.now() + KILL_GRACE_MS;
		while (!exited() && Date.now() < deadline) await sleep(50);
		if (!exited()) kill(pid, pidFile);
	};
	killForeground = (pid, pidFile) => kill(pid, pidFile);
} else {
	const SIGINT_BIT = 1n << 1n; // signal 2 -> bit 1 of the SigIgn mask

	/** Pids in process group `pgid` (Linux: /proc; elsewhere: ps). */
	function groupMembers(pgid: number): number[] {
		if (existsSync("/proc/self/stat")) {
			const pids: number[] = [];
			for (const entry of readdirSync("/proc")) {
				if (!/^\d+$/.test(entry)) continue;
				try {
					const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
					const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
					if (Number(fields[2]) === pgid) pids.push(Number(entry)); // state ppid pgrp ...
				} catch {}
			}
			return pids;
		}
		const ps = spawnSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8" });
		return (ps.stdout || "")
			.split("\n")
			.map((line) => line.trim().split(/\s+/).map(Number))
			.filter(([pid, group]) => group === pgid && pid > 0)
			.map(([pid]) => pid);
	}

	/**
	 * A process the shell started with `&`: a non-interactive shell runs asynchronous commands with
	 * SIGINT ignored, and an ignored signal stays ignored across exec. (Linux only; elsewhere: false.)
	 */
	function isBackgroundJob(pid: number): boolean {
		try {
			const status = readFileSync(`/proc/${pid}/status`, "utf8");
			const mask = /SigIgn:\s*([0-9a-f]+)/.exec(status)?.[1];
			return mask !== undefined && (BigInt(`0x${mask}`) & SIGINT_BIT) !== 0n;
		} catch {
			return false;
		}
	}

	const signal = (pid: number, sig: NodeJS.Signals) => {
		try {
			process.kill(pid, sig);
		} catch {}
	};

	/** Stop the foreground part of a command: SIGINT to the group (background jobs ignore it), then SIGKILL what is left of the foreground. */
	stopForeground = async (pgid, _pidFile, exited) => {
		signal(-pgid, "SIGINT");
		const deadline = Date.now() + KILL_GRACE_MS;
		while (!exited() && Date.now() < deadline) await sleep(50);
		for (const pid of groupMembers(pgid)) if (!isBackgroundJob(pid)) signal(pid, "SIGKILL");
		signal(pgid, "SIGKILL"); // the shell itself
	};
	killForeground = (pgid, _pidFile) => signal(-pgid, "SIGKILL");
}

let runCounter = 0;

interface ShellRun {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
	aborted: boolean;
	seconds: number;
	output: string;
	outputFile: string;
}

async function runShell(command: string, cwd: string, timeoutS: number, abort?: AbortSignal): Promise<ShellRun> {
	mkdirSync(OUTPUT_DIR, { recursive: true });
	const outputFile = join(OUTPUT_DIR, `run-${process.pid}-${++runCounter}.log`);
	const pidFile = outputFile.replace(/\.log$/, ".pid");
	const fd = openSync(outputFile, "w");
	const started = Date.now();
	// stdout and stderr go to a file, not a pipe: a background job that keeps the descriptor can
	// write to it forever without blocking this call or getting SIGPIPE when the call returns.
	// POSIX: detached puts the shell in its own process group. Windows: the shell records its MSYS
	// pid so the whole MSYS process group can be killed, with taskkill /T as the Windows-level backstop.
	const child = spawn(BASH, ["-c", IS_WIN ? `echo $$ > "${pidFile.replace(/\\/g, "/")}"; ${command}` : command], {
		cwd,
		detached: !IS_WIN,
		windowsHide: true,
		stdio: ["ignore", fd, fd],
		env: process.env,
	});
	closeSync(fd);
	let exited = false;
	let timedOut = false;
	let aborted = false;
	const done = new Promise<{ code: number | null; sig: NodeJS.Signals | null }>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, sig) => {
			exited = true;
			resolve({ code, sig });
		});
	});
	const pid = child.pid as number;
	const timer = setTimeout(() => {
		timedOut = true;
		void stopForeground(pid, pidFile, () => exited);
	}, timeoutS * 1000);
	const onAbort = () => {
		aborted = true;
		killForeground(pid, pidFile);
	};
	abort?.addEventListener("abort", onAbort, { once: true });
	try {
		const { code, sig } = await done;
		const size = statSync(outputFile).size;
		const buffer = Buffer.alloc(size);
		const readFd = openSync(outputFile, "r");
		try {
			// only what was written up to now: background jobs may keep appending
			let offset = 0;
			while (offset < size) {
				const n = readSync(readFd, buffer, offset, size - offset, offset);
				if (n <= 0) break;
				offset += n;
			}
		} finally {
			closeSync(readFd);
		}
		return {
			exitCode: code,
			signal: sig,
			timedOut,
			aborted,
			seconds: (Date.now() - started) / 1000,
			output: buffer.toString("utf8"),
			outputFile,
		};
	} finally {
		clearTimeout(timer);
		abort?.removeEventListener("abort", onAbort);
	}
}

function formatSeconds(s: number): string {
	return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, "0")}s`;
}

// ---------------------------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------------------------

const bashSchema = Type.Object({
	command: Type.String({ description: "Bash command to run" }),
	timeout: Type.Optional(Type.Number({ description: `Seconds before the command is stopped (default ${DEFAULT_TIMEOUT_S})` })),
});

/**
 * What programmatic callers (codemode scripts) resolve to, the same shape Pi's own bash tool
 * declares. Without it a script's `tools.bash(args)` would resolve to plain text and lose
 * `exit_code`, `truncated` and `full_output_path`.
 */
const bashOutputSchema = Type.Object({
	output: Type.String({ description: "Combined stdout and stderr, possibly truncated" }),
	truncated: Type.Boolean(),
	full_output_path: Type.Optional(Type.String({ description: "Full output, when truncated" })),
	exit_code: Type.Number(),
	wall_time_seconds: Type.Number(),
});
/** Same cap as Pi's bash tool: bytes of `structuredContent.output` handed to codemode scripts. */
const STRUCTURED_OUTPUT_MAX_BYTES = 1024 * 1024;

/** Cut `text` to at most `maxBytes` UTF-8 bytes without splitting a multi-byte character. */
function sliceUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return { text, truncated: false };
	let end = maxBytes;
	while (end > 0 && (buf[end] & 0xc0) === 0x80) end--; // buf[end] is the first excluded byte; back up over a split character
	return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

function bashTool(pi?: { getActiveTools?: () => string[] }) {
	return {
		name: "bash",
		label: "bash",
		// no number here: the limit is decided per call (see outputLimit), and a package that
		// registers ctx_* tools may load after this one, so a figure frozen here could be wrong
		description: IS_WIN
			? `Run a bash command (Git Bash) in a fresh shell in the working directory and return its combined stdout and stderr. Stopped after ${DEFAULT_TIMEOUT_S}s unless timeout is set; when a command times out or is interrupted, its child process tree may be ended together with it, so watch long jobs yourself. Output past the limit keeps the start and end, and the full output is saved to a file.`
			: `Run a bash command in a fresh shell in the working directory and return its combined stdout and stderr. Stopped after ${DEFAULT_TIMEOUT_S}s unless timeout is set; background jobs (cmd > log 2>&1 &) keep running. Output past the limit keeps the start and end, and the full output is saved to a file.`,
		promptSnippet: "Run bash commands",
		parameters: bashSchema,
		outputSchema: bashOutputSchema,
		prepareArguments: (args: unknown) => {
			const out = alias(args, { cmd: "command", script: "command", timeout_seconds: "timeout", timeoutSeconds: "timeout", timeout_sec: "timeout" }) as Record<string, unknown>;
			if (out && typeof out.timeout === "string" && /^\d+(\.\d+)?$/.test(out.timeout)) out.timeout = Number(out.timeout);
			return requireArgs("bash", out, { command: "string", timeout: "seconds" }, ["command"]);
		},
		async execute(_id: string, params: { command: string; timeout?: number }, abort: AbortSignal | undefined, _onUpdate: unknown, ctx: { cwd?: string } | undefined) {
			const requested = params.timeout;
			if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
				throw new Error(`Invalid timeout ${requested}: give a positive number of seconds (default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S}).`);
			}
			const timeoutS = Math.min(requested ?? DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S);
			const cwd = ctx?.cwd || process.cwd();
			if (!existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}`);
			const run = await runShell(params.command, cwd, timeoutS, abort);
			// read again per call: a package that registers ctx_* tools may load after this one
			const maxOutputChars = outputLimit(pi);
			let fullPath: string | undefined;
			const fullOutput = collapseCarriageReturns(run.output);
			const structured = sliceUtf8(fullOutput, STRUCTURED_OUTPUT_MAX_BYTES);
			let output = fullOutput;
			if (output.length > maxOutputChars || structured.truncated) {
				fullPath = run.outputFile.replace(/\.log$/, ".full.log");
				copyFileSync(run.outputFile, fullPath); // a snapshot: background jobs may still append to the original
			}
			try {
				unlinkSync(run.outputFile);
			} catch {}
			try {
				unlinkSync(run.outputFile.replace(/\.log$/, ".pid"));
			} catch {}
			output = truncateMiddle(output, maxOutputChars, fullPath).text;
			const notes: string[] = [];
			if (run.aborted) notes.push("[command aborted]");
			else if (run.timedOut)
				notes.push(
					IS_WIN
						? `[timed out after ${formatSeconds(timeoutS)}: the command was stopped together with its child process tree (any background jobs it started may have been ended too). If it needs longer, run it again with a larger timeout (seconds), or start it in the background (nohup CMD > /tmp/NAME.log 2>&1 &) and check the log.]`
						: `[timed out after ${formatSeconds(timeoutS)}: the command was stopped; background jobs it started are still running. If it needs longer, run it again with a larger timeout (seconds), or in the background (nohup CMD > /tmp/NAME.log 2>&1 &) and check the log.]`,
				);
			else if (run.exitCode !== 0) notes.push(run.exitCode === null ? `[killed by ${run.signal}]` : `[exit code ${run.exitCode}]`);
			if (!run.timedOut && run.seconds >= 30) notes.push(`[took ${formatSeconds(run.seconds)}]`);
			const body = output.trim() === "" ? "(no output)" : output.replace(/\n+$/, "");
			const text = notes.length ? `${body}\n${notes.join(" ")}` : body;
			return {
				content: [{ type: "text" as const, text }],
				details: { exitCode: run.exitCode, timedOut: run.timedOut, seconds: run.seconds, fullOutputPath: fullPath },
				// the shape Pi's own bash tool declares, so codemode's `tools.bash(args)` stays structured.
				// Like Pi's bash, `truncated` means `output` itself was cut (at 1 MiB), not the model text.
				structuredContent: {
					output: structured.text,
					truncated: structured.truncated,
					...(structured.truncated && fullPath ? { full_output_path: fullPath } : {}),
					exit_code: run.exitCode ?? -1,
					wall_time_seconds: Math.round(run.seconds * 10) / 10,
				},
				isError: run.aborted || run.timedOut || run.exitCode !== 0,
			};
		},
	};
}

function readTool(cwd: string) {
	const base = createReadToolDefinition(cwd);
	return {
		...base,
		description:
			"Read a text file (up to 2000 lines or 50KB per call; use offset/limit for more) or an image (jpg, png, gif, webp, bmp), which is returned with its path.",
		prepareArguments: (args: unknown) =>
			requireArgs("read", alias(args, { ...PATH_ALIASES, start_line: "offset", line: "offset", lines: "limit", max_lines: "limit" }), { path: "string", offset: "first line, 1-based", limit: "number of lines" }, ["path"]),
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			const result = await base.execute(id, params, abort, onUpdate, ctx);
			const content = result.content.map((block: any) =>
				block.type === "text" && block.text.startsWith("Read image file [")
					? { ...block, text: block.text.replace(/^Read image file \[/, `Image ${params.path} [`) }
					: block,
			);
			return { ...result, content };
		},
	};
}

const editSchema = Type.Object({
	path: Type.String(),
	edits: Type.Array(Type.Object({ oldText: Type.String(), newText: Type.String() })),
});

function editTool(cwd: string) {
	const base = createEditToolDefinition(cwd);
	return {
		...base,
		parameters: editSchema,
		description:
			"Edit one file by exact text replacement. Each edits[].oldText must match exactly once in the original file (keep it small but unique); edits must not overlap. Put all changes to one file in a single call. The result shows the changed lines.",
		prepareArguments: (args: unknown) => {
			let out = alias(args, PATH_ALIASES) as Record<string, any>;
			out = alias(out, { old_string: "oldText", new_string: "newText", old_str: "oldText", new_str: "newText", old: "oldText", new: "newText" }) as Record<string, any>;
			if (Array.isArray(out?.edits))
				out.edits = out.edits.map((e: unknown) => alias(e, { old_string: "oldText", new_string: "newText", old_str: "oldText", new_str: "newText", old: "oldText", new: "newText" }));
			const prepared = base.prepareArguments ? base.prepareArguments(out) : out;
			return requireArgs("edit", prepared, { path: "string", edits: "list of {oldText, newText}" }, ["path", "edits"]);
		},
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			const result: any = await base.execute(id, params, abort, onUpdate, ctx);
			const diff: string = result.details?.diff ?? "";
			let snippet = diff.length > EDIT_SNIPPET_CHARS ? `${diff.slice(0, EDIT_SNIPPET_CHARS)}\n[... diff cut; read the file to see the rest]` : diff;
			snippet = snippet ? `\n${snippet}` : "";
			const n = params.edits?.length ?? 1;
			return { ...result, content: [{ type: "text", text: `Edited ${params.path} (${n} replacement${n === 1 ? "" : "s"}). Changed lines (- old, + new):${snippet}` }] };
		},
	};
}

function writeTool(cwd: string) {
	const base = createWriteToolDefinition(cwd);
	return {
		...base,
		prepareArguments: (args: unknown) =>
			requireArgs("write", alias(args, { ...PATH_ALIASES, contents: "content", text: "content", data: "content" }), { path: "string", content: "string" }, ["path", "content"]),
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			const result: any = await base.execute(id, params, abort, onUpdate, ctx);
			const content: string = params.content ?? "";
			const lines = countLines(content);
			return { ...result, content: [{ type: "text", text: `Wrote ${params.path} (${lines} line${lines === 1 ? "" : "s"}, ${Buffer.byteLength(content)} bytes).` }] };
		},
	};
}

export default function oppi(pi: ExtensionAPI) {
	const cwd = process.cwd();
	pi.registerTool(bashTool(pi) as any);
	pi.registerTool(readTool(cwd) as any);
	pi.registerTool(editTool(cwd) as any);
	pi.registerTool(writeTool(cwd) as any);
	pi.on("before_agent_start", (event: any, ctx: any) => {
		const options = event.systemPromptOptions ?? {};
		const promptCwd = (options.cwd ?? ctx?.cwd ?? cwd).replace(/\\/g, "/");
		const maxOutputChars = outputLimit(pi);
		// Append oppi's tool rules to Pi's prompt (which already has custom prompt, skills, AGENTS.md).
		const current = typeof event?.systemPrompt === "string" ? event.systemPrompt : "";
		if (current.trim() === "") return { systemPrompt: systemPrompt(promptCwd, options.contextFiles ?? [], maxOutputChars) };
		return { systemPrompt: `${current}\n\n${oppiRules(promptCwd, maxOutputChars)}` };
	});
}
