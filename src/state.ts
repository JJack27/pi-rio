import { DETAIL_PROFILES, isChineseUiLanguage } from "./prompts.ts";
import type {
	ArchivedTopic,
	DetailLevel,
	FileChangeNote,
	IntentPatch,
	IntentPhase,
	IntentState,
	IntentStep,
	ToolCallSummary,
	TouchedFile,
} from "./types.ts";

const VALID_PHASES: ReadonlySet<IntentPhase> = new Set([
	"explore",
	"plan",
	"edit",
	"verify",
	"debug",
	"done",
]);

export function createEmptyState(now = Date.now()): IntentState {
	return {
		goal: "",
		rawPrompt: undefined,
		runSeq: 0,
		steps: [],
		touchedFiles: [],
		history: [],
		warning: undefined,
		isRunning: false,
		isAnalyzing: false,
		startedAt: now,
		lastUpdatedAt: now,
	};
}

export function cleanText(value: string | undefined, maxLen: number): string {
	if (!value) return "";
	const singleLine = value.replace(/\s+/g, " ").trim();
	if (singleLine.length <= maxLen) return singleLine;
	return `${singleLine.slice(0, Math.max(1, maxLen - 1))}…`;
}

/** Format raw user message into a clean tree-root prompt (collapsing temp clipboard image paths). */
export function formatRootQuestion(rawPrompt: string | undefined, maxLen = 76, resolvedLang = "en"): string {
	const isZh = isChineseUiLanguage(resolvedLang);
	const fallback = isZh ? "执行新请求" : "New request";
	const imageTag = isZh ? "[图片]" : "[image]";
	if (!rawPrompt) return fallback;
	const stripped = rawPrompt
		.replace(/(?:\/[\w.~+-]+)+\/pi-clipboard-[\w-]+\.(?:png|jpe?g|webp|gif|bmp)/gi, imageTag)
		.replace(/\s+/g, " ")
		.trim();
	return cleanText(stripped, maxLen) || fallback;
}

export function normalizePhase(phase: unknown, fallback: IntentPhase = "explore"): IntentPhase {
	if (typeof phase === "string" && VALID_PHASES.has(phase as IntentPhase)) {
		return phase as IntentPhase;
	}
	return fallback;
}

export function inferPhaseFromTools(toolCalls: ToolCallSummary[]): IntentPhase {
	if (toolCalls.length === 0) return "plan";
	const names = toolCalls.map((t) => t.toolName.toLowerCase());
	if (names.some((n) => n === "edit" || n === "write")) return "edit";
	if (
		toolCalls.some(
			(t) =>
				t.toolName === "bash" &&
				/\b(test|vitest|jest|pytest|cargo test|go test|tsc|typecheck|lint|build)\b/i.test(t.target),
		)
	) {
		return "verify";
	}
	return "explore";
}

export function summarizeToolTarget(toolName: string, args: unknown): string {
	const obj = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
	switch (toolName) {
		case "read":
		case "edit":
		case "write": {
			const rawPath = typeof obj.path === "string" ? obj.path : "";
			return shortenPath(rawPath) || toolName;
		}
		case "bash": {
			const cmd = typeof obj.command === "string" ? obj.command : "";
			return cleanText(cmd, 48) || "bash";
		}
		case "mcp": {
			const tool =
				typeof obj.tool === "string"
					? obj.tool
					: typeof obj.search === "string"
						? `search:${obj.search}`
						: "mcp";
			return cleanText(tool, 40);
		}
		default: {
			if (typeof obj.tool === "string") return cleanText(`${toolName}:${obj.tool}`, 44);
			if (typeof obj.path === "string") return shortenPath(obj.path);
			if (typeof obj.query === "string") return cleanText(obj.query, 40);
			if (typeof obj.command === "string") return cleanText(obj.command, 40);
			return toolName;
		}
	}
}

export function shortenPath(filePath: string): string {
	if (!filePath) return "";
	const normalized = filePath.replace(/^@/, "").replace(/\\/g, "/");
	const parts = normalized.split("/").filter(Boolean);
	if (parts.length <= 2) return parts.join("/");
	return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

export function startNewRun(
	state: IntentState,
	rawPrompt: string,
	now = Date.now(),
	resolvedLang = "en",
): IntentState {
	const nextHistory = [...state.history];
	const prevFallback = isChineseUiLanguage(resolvedLang) ? "上一请求" : "Previous request";
	if (state.steps.length > 0 || state.touchedFiles.length > 0) {
		const archived: ArchivedTopic = {
			id: (nextHistory.at(-1)?.id ?? 0) + 1,
			goal: state.goal || prevFallback,
			rawPrompt: state.rawPrompt,
			steps: state.steps.map((s) => ({
				...cloneStep(s),
				status: s.status === "active" ? ("done" as const) : s.status,
				endedAt: s.endedAt ?? now,
			})),
			touchedFiles: state.touchedFiles.map((f) => ({ ...f })),
			startedAt: state.startedAt,
			endedAt: now,
		};
		nextHistory.push(archived);
	}

	return {
		goal: formatRootQuestion(rawPrompt, 76, resolvedLang),
		rawPrompt: formatRootQuestion(rawPrompt, 280, resolvedLang),
		runSeq: state.runSeq + 1,
		steps: [],
		touchedFiles: [],
		history: nextHistory,
		warning: undefined,
		isRunning: true,
		isAnalyzing: false,
		startedAt: now,
		lastUpdatedAt: now,
	};
}

export function summarizeToolDetail(toolName: string, args: unknown): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	const obj = args as Record<string, unknown>;
	if (toolName === "edit") {
		if (Array.isArray(obj.edits) && obj.edits.length > 0) {
			const first = obj.edits[0] as Record<string, unknown> | undefined;
			const oldStr = typeof first?.oldText === "string" ? cleanText(first.oldText, 64) : "";
			const newStr = typeof first?.newText === "string" ? cleanText(first.newText, 64) : "";
			const extra = obj.edits.length > 1 ? ` (+${obj.edits.length - 1} edits)` : "";
			if (oldStr || newStr) return `${oldStr} => ${newStr}${extra}`;
		} else {
			const oldStr = typeof obj.oldText === "string" ? cleanText(obj.oldText, 64) : "";
			const newStr = typeof obj.newText === "string" ? cleanText(obj.newText, 64) : "";
			if (oldStr || newStr) return `${oldStr} => ${newStr}`;
		}
	} else if (toolName === "write") {
		const content = typeof obj.content === "string" ? obj.content : "";
		if (content) return `write ${countLines(content)} lines: ${cleanText(content, 84)}`;
	}
	return undefined;
}

function countLines(text: string): number {
	if (!text) return 0;
	return text.split("\n").length;
}

export function extractFileMutation(
	toolName: string,
	args: unknown,
): { path: string; action: "edited" | "written"; addedLines: number; removedLines: number } | null {
	if (toolName !== "edit" && toolName !== "write") return null;
	if (!args || typeof args !== "object") return null;
	const obj = args as Record<string, unknown>;
	const rawPath = typeof obj.path === "string" ? obj.path.replace(/^@/, "").trim() : "";
	if (!rawPath) return null;

	if (toolName === "write") {
		const content = typeof obj.content === "string" ? obj.content : "";
		return {
			path: rawPath,
			action: "written",
			addedLines: countLines(content),
			removedLines: 0,
		};
	}

	let addedLines = 0;
	let removedLines = 0;
	if (Array.isArray(obj.edits)) {
		for (const item of obj.edits) {
			if (!item || typeof item !== "object") continue;
			const e = item as Record<string, unknown>;
			const oldStr = typeof e.oldText === "string" ? e.oldText : "";
			const newStr = typeof e.newText === "string" ? e.newText : "";
			if (oldStr !== newStr) {
				addedLines += countLines(newStr);
				removedLines += countLines(oldStr);
			}
		}
	} else {
		const oldStr = typeof obj.oldText === "string" ? obj.oldText : "";
		const newStr = typeof obj.newText === "string" ? obj.newText : "";
		if (oldStr !== newStr) {
			addedLines = countLines(newStr);
			removedLines = countLines(oldStr);
		}
	}

	return {
		path: rawPath,
		action: "edited",
		addedLines,
		removedLines,
	};
}

export function recordFileMutation(
	state: IntentState,
	mutation: { path: string; action: "edited" | "written"; addedLines: number; removedLines: number },
	turnIndex: number,
	now = Date.now(),
): void {
	const existing = state.touchedFiles.find((f) => f.path === mutation.path);
	const analysis = state.steps.findLast((step) => !step.isPlaceholder && step.turnIndices.includes(turnIndex));
	const fallbackNote = analysis?.phase === "edit" ? analysis.intent : undefined;

	if (existing) {
		existing.editCount += 1;
		existing.addedLines += mutation.addedLines;
		existing.removedLines += mutation.removedLines;
		existing.lastTurnIndex = turnIndex;
		existing.lastRunSeq = state.runSeq;
		if (fallbackNote) existing.lastNote = fallbackNote;
	} else {
		const entry: TouchedFile = {
			path: mutation.path,
			shortPath: shortenPath(mutation.path) || mutation.path,
			action: mutation.action,
			editCount: 1,
			addedLines: mutation.addedLines,
			removedLines: mutation.removedLines,
			lastNote: fallbackNote,
			lastTurnIndex: turnIndex,
			firstRunSeq: state.runSeq,
			lastRunSeq: state.runSeq,
		};
		state.touchedFiles.push(entry);
	}
	state.lastUpdatedAt = now;
}

export function ensurePlaceholderStep(
	state: IntentState,
	turnIndex: number,
	toolCalls: ToolCallSummary[],
	now = Date.now(),
	resolvedLang = "en",
): IntentStep {
	const existing = state.steps.findLast((step) => step.isPlaceholder && step.turnIndices.includes(turnIndex));
	if (existing) return existing;

	const phase = inferPhaseFromTools(toolCalls);
	const isZh = isChineseUiLanguage(resolvedLang);
	const fallbackIntent =
		phase === "edit"
			? isZh
				? "正在修改代码"
				: "Editing files"
			: phase === "verify"
				? isZh
					? "正在运行验证检查"
					: "Running verification checks"
				: toolCalls.length > 0
					? isZh
						? "正在调研上下文"
						: "Exploring context"
					: isZh
						? "正在分析思路"
						: "Analyzing next move";

	const step: IntentStep = {
		id: state.steps.length + 1,
		phase,
		status: "active",
		intent: fallbackIntent,
		tools: [],
		startedAt: now,
		turnIndices: [turnIndex],
		runSeq: state.runSeq,
		isPlaceholder: true,
	};
	state.steps.push(step);
	state.lastUpdatedAt = now;
	return step;
}

export function recordToolStart(
	state: IntentState,
	toolCallId: string,
	toolName: string,
	args: unknown,
	turnIndex: number,
	now = Date.now(),
	resolvedLang = "en",
): void {
	const target = summarizeToolTarget(toolName, args);
	const step = ensurePlaceholderStep(state, turnIndex, [{ toolCallId, toolName, target }], now, resolvedLang);
	const existing = step.tools.find((t) => t.toolCallId === toolCallId);
	if (existing) {
		existing.status = "running";
		existing.target = target;
	} else {
		step.tools.push({
			toolCallId,
			toolName,
			target,
			status: "running",
			turnIndex,
		});
	}
	state.lastUpdatedAt = now;
}

export function recordToolEnd(
	state: IntentState,
	toolCallId: string,
	isError: boolean,
	durationMs?: number,
	errorSnippet?: string,
	now = Date.now(),
): void {
	for (let i = state.steps.length - 1; i >= 0; i--) {
		const record = state.steps[i]!.tools.find((t) => t.toolCallId === toolCallId);
		if (record) {
			record.status = isError ? "error" : "ok";
			if (durationMs !== undefined) record.durationMs = durationMs;
			if (isError && errorSnippet) record.errorSnippet = cleanText(errorSnippet, 100);
			state.lastUpdatedAt = now;
			return;
		}
	}
}

export function applyFileNotes(
	state: IntentState,
	patch: Pick<IntentPatch, "changeNote" | "fileChanges">,
	turnIndex: number,
	detail: DetailLevel,
): void {
	const limits = DETAIL_PROFILES[detail].limits;
	const note = patch.changeNote ? cleanText(patch.changeNote, limits.changeNote) : undefined;
	const files = state.touchedFiles.filter((file) => file.lastTurnIndex === turnIndex);
	if (note) {
		for (const file of files) file.lastNote = note;
	}

	if (patch.fileChanges && patch.fileChanges.length > 0) {
		for (const fc of patch.fileChanges) {
			const needle = fc.path.replace(/^@/, "").replace(/\\/g, "/").toLowerCase();
			if (!needle || !fc.why) continue;
			const matched = files.find((f) => {
				const full = f.path.replace(/\\/g, "/").toLowerCase();
				const short = f.shortPath.toLowerCase();
				return full === needle || short === needle || full.endsWith(`/${needle}`) || short.endsWith(needle);
			});
			if (matched) {
				matched.lastNote = cleanText(fc.why, limits.fileWhy);
			}
		}
	}
}

export function applyPatch(
	state: IntentState,
	patch: IntentPatch,
	turnIndex: number,
	now = Date.now(),
	detail: DetailLevel = "medium",
	resolvedLang = "en",
): void {
	const limits = DETAIL_PROFILES[detail].limits;
	const changeNote = cleanText(patch.changeNote, limits.changeNote);
	applyFileNotes(state, {
		changeNote: changeNote || (patch.phase === "edit" ? patch.intent : undefined),
		fileChanges: patch.fileChanges,
	}, turnIndex, detail);

	const warning = patch.warning === null ? null : cleanText(patch.warning, limits.warning) || undefined;
	if (warning !== undefined) state.warning = warning ?? undefined;

	const intent = cleanText(patch.intent, limits.intent);
	const hypothesis = cleanText(patch.hypothesis, limits.hypothesis);
	const evidence = cleanText(patch.evidence, limits.evidence);
	const nextPlan = cleanText(patch.nextPlan, limits.nextPlan);
	const verdict = cleanText(patch.prevVerdict, limits.verdict);
	if (patch.op === "keep" && !intent && !hypothesis && !evidence && !nextPlan && !verdict && !changeNote &&
		!patch.fileChanges?.length && warning === undefined) return;

	const previous = state.steps.findLast((step) => !step.isPlaceholder);
	const localStep = state.steps.findLast((step) => step.isPlaceholder && step.turnIndices.includes(turnIndex));
	if (previous?.status === "active") {
		previous.status = patch.op === "pivot" || (patch.op === "resolve_and_push" && patch.prevOutcome === "rejected")
			? "rejected"
			: "done";
		previous.endedAt = now;
	}
	if (localStep?.status === "active") {
		localStep.status = "done";
		localStep.endedAt = now;
	}

	// Verdicts and revised findings are new entries. A slow model must never rewrite a row already shown.
	const done = patch.op === "done" || !state.isRunning;
	state.steps.push({
		id: state.steps.length + 1,
		phase: patch.op === "done" ? "done" : normalizePhase(patch.phase, previous?.phase ?? localStep?.phase),
		status: done ? "done" : "active",
		intent: intent || (isChineseUiLanguage(resolvedLang) ? "分析更新" : "Analysis update"),
		hypothesis: hypothesis || undefined,
		evidence: evidence || undefined,
		nextPlan: nextPlan || undefined,
		verdict: verdict || undefined,
		warning,
		changeNote: changeNote || undefined,
		fileChanges: patch.fileChanges?.map((file) => ({ ...file })),
		tools: [],
		startedAt: now,
		endedAt: done ? now : undefined,
		turnIndices: [turnIndex],
		runSeq: state.runSeq,
	});
	state.lastUpdatedAt = now;
}

export function finalizeRun(state: IntentState, aborted: boolean, now = Date.now()): void {
	state.isRunning = false;
	if (aborted) {
		state.isAnalyzing = false;
	}
	for (const step of state.steps) {
		if (step.status === "active") {
			step.status = aborted ? "aborted" : "done";
			step.endedAt = now;
		}
		for (const tool of step.tools) {
			if (tool.status === "running") {
				tool.status = aborted ? "error" : "ok";
			}
		}
	}
	state.lastUpdatedAt = now;
}

export function cloneSnapshot(state: IntentState): IntentState {
	return {
		goal: state.goal,
		rawPrompt: state.rawPrompt,
		runSeq: state.runSeq,
		warning: state.warning,
		isRunning: false,
		isAnalyzing: false,
		startedAt: state.startedAt,
		lastUpdatedAt: state.lastUpdatedAt,
		touchedFiles: state.touchedFiles.map((f) => ({ ...f })),
		steps: state.steps.map(cloneStep),
		history: state.history.map((h) => ({
			...h,
			touchedFiles: h.touchedFiles.map((f) => ({ ...f })),
			steps: h.steps.map(cloneStep),
		})),
	};
}

function cloneStep(step: IntentStep): IntentStep {
	return {
		...step,
		turnIndices: [...step.turnIndices],
		tools: step.tools.map((tool) => ({ ...tool })),
		fileChanges: step.fileChanges?.map((file) => ({ ...file })),
	};
}
