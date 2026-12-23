import { mkdir, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { DetailLevel, IntentState, SidecarStats } from "./types.ts";

export const LIVE_DIR = join(homedir(), ".pi", "agent", "rio-live");
const STALE_DEAD_MS = 24 * 60 * 60 * 1000;

export interface LiveSessionPayload {
	version: 1;
	sessionId: string;
	cwd: string;
	projectName: string;
	pid: number;
	detail: DetailLevel;
	language: string;
	orcaWorktreeId?: string;
	orcaPaneKey?: string;
	orcaTabId?: string;
	alive: boolean;
	updatedAt: number;
	stats: SidecarStats;
	state: IntentState;
}

function sanitizeFileName(sessionId: string): string {
	return sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || `pid-${process.pid}`;
}

export function getLiveFilePath(sessionId: string): string {
	return join(LIVE_DIR, `${sanitizeFileName(sessionId)}.json`);
}

interface LiveUpdate {
	sessionId: string;
	cwd: string;
	alive: boolean;
	detail: DetailLevel;
	language: string;
	stats: SidecarStats;
	state: IntentState;
}

export function createLivePublisher(): (update: LiveUpdate) => Promise<void> {
	let pending: LiveUpdate | undefined;
	let writing: Promise<void> | undefined;
	return (update) => {
		pending = update;
		// The live file is a projection, not the log. One writer keeps the final update last.
		writing ??= Promise.resolve().then(async () => {
			try {
				while (pending) {
					const next = pending;
					pending = undefined;
					await publishLiveSession(next);
				}
			} finally {
				writing = undefined;
			}
		});
		return writing;
	};
}

async function publishLiveSession(params: LiveUpdate): Promise<void> {
	try {
		await mkdir(LIVE_DIR, { recursive: true });

		const payload: LiveSessionPayload = {
			version: 1,
			sessionId: params.sessionId,
			cwd: params.cwd,
			projectName: basename(params.cwd) || params.cwd,
			pid: process.pid,
			detail: params.detail,
			language: params.language,
			orcaWorktreeId: process.env.ORCA_WORKTREE_ID || undefined,
			orcaPaneKey: process.env.ORCA_PANE_KEY || undefined,
			orcaTabId: process.env.ORCA_TAB_ID || undefined,
			alive: params.alive,
			updatedAt: Date.now(),
			stats: { ...params.stats },
			state: {
				...params.state,
				isRunning: params.alive && params.state.isRunning,
				isAnalyzing: params.alive && params.state.isAnalyzing,
			},
		};

		const target = getLiveFilePath(params.sessionId);
		const tmp = `${target}.${process.pid}.tmp`;
		await writeFile(tmp, JSON.stringify(payload), "utf8");
		await rename(tmp, target);
	} catch {
		// Best-effort live sync; never interrupt Pi
	}
}

export async function pruneStaleLiveFiles(now = Date.now()): Promise<void> {
	try {
		for (const name of await readdir(LIVE_DIR)) {
			if (!name.endsWith(".json")) continue;
			const full = join(LIVE_DIR, name);
			try {
				const st = await stat(full);
				if (now - st.mtimeMs > STALE_DEAD_MS) {
					await unlink(full);
				}
			} catch {
				// Ignore individual file errors
			}
		}
	} catch {
		// Ignore directory errors
	}
}
