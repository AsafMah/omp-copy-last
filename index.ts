import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

type AssistantPick = {
	index: number;
	text: string;
};

type Selector = {
	label: string;
	indexes: number[];
};

type CommandResult = {
	code: number;
};

type ProcessInputSink = {
	write(input: string | Uint8Array): unknown;
	end(): unknown;
};

const MAX_RANGE_ITEMS = 100;
const encoder = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function hasInputSinkMethods(value: unknown): value is ProcessInputSink {
	return isRecord(value) && typeof value.write === "function" && typeof value.end === "function";
}

async function writeProcessInput(stdin: unknown, input: string): Promise<void> {
	if (hasInputSinkMethods(stdin)) {
		await stdin.write(input);
		await stdin.end();
		return;
	}

	const writer = (stdin as WritableStream<Uint8Array>).getWriter();
	await writer.write(encoder.encode(input));
	await writer.close();
}

function assistantMarkdown(message: unknown): string | undefined {
	if (!isRecord(message) || message.role !== "assistant") return undefined;

	if (typeof message.content === "string") {
		const text = message.content.trim();
		return text.length > 0 ? text : undefined;
	}

	if (!Array.isArray(message.content)) return undefined;

	const parts: string[] = [];
	for (const part of message.content) {
		if (
			isRecord(part) &&
			part.type === "text" &&
			typeof part.text === "string" &&
			part.text.trim().length > 0
		) {
			parts.push(part.text.trim());
		}
	}

	const text = parts.join("\n\n").trim();
	return text.length > 0 ? text : undefined;
}

function assistantPicksNewestFirst(entries: readonly unknown[]): AssistantPick[] {
	const picks: AssistantPick[] = [];
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		const message = isRecord(entry) && entry.type === "message" ? entry.message : undefined;
		const text = assistantMarkdown(message);
		if (text !== undefined) {
			picks.push({ index: picks.length + 1, text });
		}
	}
	return picks;
}

function parseSelector(raw: string): Selector | string {
	const text = raw.trim();
	if (text.length === 0) return { label: "1", indexes: [1] };

	const single = /^(\d+)$/.exec(text);
	if (single) {
		const index = Number(single[1]);
		return index > 0 ? { label: text, indexes: [index] } : "Message indexes start at 1.";
	}

	const range = /^(\d+)\s*\.\.\s*(\d+)$/.exec(text);
	if (!range) return "Use a newest-first number like `1` or an inclusive range like `1..3`.";

	const start = Number(range[1]);
	const end = Number(range[2]);
	if (start <= 0 || end <= 0) return "Message indexes start at 1.";

	const span = Math.abs(end - start) + 1;
	if (span > MAX_RANGE_ITEMS) return `Range is too large (${span}); maximum is ${MAX_RANGE_ITEMS}.`;

	const min = Math.min(start, end);
	const max = Math.max(start, end);
	const indexes: number[] = [];
	for (let current = max; current >= min; current--) {
		indexes.push(current);
	}
	return { label: text, indexes };
}

function selectedMarkdown(picks: readonly AssistantPick[], selector: Selector): string | undefined {
	const selected: string[] = [];
	const includeLabels = selector.indexes.length > 1;
	for (const index of selector.indexes) {
		const pick = picks[index - 1];
		if (pick === undefined) return undefined;
		selected.push(includeLabels ? `## Assistant message ${index}\n\n${pick.text}` : pick.text);
	}
	return selected.join("\n\n---\n\n");
}

async function run(command: string[], input?: string): Promise<CommandResult> {
	try {
		const proc = Bun.spawn(command, {
			stdin: input === undefined ? "ignore" : "pipe",
			stdout: "ignore",
			stderr: "ignore",
			windowsHide: true,
		});

		if (input !== undefined) {
			await writeProcessInput(proc.stdin, input);
		}

		return { code: await proc.exited };
	} catch {
		return { code: 1 };
	}
}

async function copyToWindowsClipboard(text: string): Promise<boolean> {
	const powershell = await run(
		[
			"powershell.exe",
			"-NoProfile",
			"-NonInteractive",
			"-Sta",
			"-ExecutionPolicy",
			"Bypass",
			"-Command",
			"[Console]::InputEncoding = [System.Text.Encoding]::UTF8; $text = [Console]::In.ReadToEnd(); Set-Clipboard -Value $text",
		],
		text,
	);
	if (powershell.code === 0) return true;
	return (await run(["clip.exe"], text)).code === 0;
}

async function copyToClipboard(text: string): Promise<boolean> {
	const platform = os.platform();
	if (platform === "win32") return await copyToWindowsClipboard(text);

	const commands =
		platform === "darwin"
			? [["pbcopy"]]
			: [["wl-copy"], ["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"]];

	for (const command of commands) {
		if ((await run(command, text)).code === 0) return true;
	}
	return false;
}

async function openFile(filePath: string): Promise<boolean> {
	const platform = os.platform();
	const command =
		platform === "win32"
			? ["rundll32", "url.dll,FileProtocolHandler", filePath]
			: platform === "darwin"
				? ["open", filePath]
				: ["xdg-open", filePath];

	return (await run(command)).code === 0;
}

function resolveMarkdown(args: string, entries: readonly unknown[]): { markdown: string; selector: Selector; count: number } | string {
	const selector = parseSelector(args);
	if (typeof selector === "string") return selector;

	const picks = assistantPicksNewestFirst(entries);
	if (picks.length === 0) return "No assistant messages with Markdown text found in this session.";

	const markdown = selectedMarkdown(picks, selector);
	if (markdown === undefined) {
		return `Only ${picks.length} assistant message${picks.length === 1 ? "" : "s"} available.`;
	}

	return { markdown, selector, count: selector.indexes.length };
}

function tempMarkdownPath(selector: Selector): string {
	const safeLabel = selector.label.replace(/[^0-9.-]+/g, "-").replace(/\.+/g, ".");
	return path.join(os.tmpdir(), `omp-assistant-${safeLabel}-${Date.now()}.md`);
}

export default function assistantMarkdownCommands(pi: ExtensionAPI): void {
	pi.setLabel("Assistant Markdown Copy/Open");

	pi.registerCommand("c", {
		description: "Copy assistant Markdown by newest-first index or range, e.g. /c, /c 2, /c 1..3",
		handler: async (args, ctx) => {
			const resolved = resolveMarkdown(args, ctx.sessionManager.getEntries());
			if (typeof resolved === "string") {
				ctx.ui.notify(resolved, "warning");
				return;
			}

			const copied = await copyToClipboard(resolved.markdown);
			ctx.ui.notify(
				copied
					? `Copied assistant message${resolved.count === 1 ? "" : "s"} ${resolved.selector.label}.`
					: "Clipboard command failed.",
				copied ? "info" : "error",
			);
		},
	});

	pi.registerCommand("o", {
		description: "Open assistant Markdown by newest-first index or range, e.g. /o, /o 2, /o 1..3",
		handler: async (args, ctx) => {
			const resolved = resolveMarkdown(args, ctx.sessionManager.getEntries());
			if (typeof resolved === "string") {
				ctx.ui.notify(resolved, "warning");
				return;
			}

			const filePath = tempMarkdownPath(resolved.selector);
			try {
				await Bun.write(filePath, `${resolved.markdown}\n`);
			} catch (error) {
				ctx.ui.notify(`Failed to write ${filePath}: ${error instanceof Error ? error.message : String(error)}`, "error");
				return;
			}
			const opened = await openFile(filePath);
			ctx.ui.notify(
				opened ? `Opened assistant Markdown ${resolved.selector.label}.` : `Wrote ${filePath}, but opening failed.`,
				opened ? "info" : "warning",
			);
		},
	});
}
