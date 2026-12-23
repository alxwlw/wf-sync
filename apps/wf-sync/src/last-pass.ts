/**
 * The outcome of the daemon's last pass, kept in `last-pass.json` next to the state file, and what
 * `wf-sync status` answers about it. No sums in the file.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { errorMessage, obj } from './json.ts';
import { writeAtomically } from './state.ts';

/** What a finished pass left behind. */
export interface PassRecord {
	startedAt: string;
	finishedAt: string;
	ok: string[];
	failed: { id: string; error: string }[];
	/** Set when the pass broke off as a whole: nobody was synced. */
	error?: string;
}

/** The daemon's own record, for `wf-sync status`. */
export interface DaemonRecord {
	version: 1;
	/** When this daemon started. */
	startedAt: string;
	/** The last pass this daemon finished. */
	pass?: PassRecord;
}

export interface Answer {
	code: 0 | 1 | 2 | 3;
	lines: string[];
}

/**
 * Minutes a pass is given on top of the interval before it is overdue: it takes a while itself, and
 * a first Monobank import, at one request a minute, takes much longer than the later ones.
 */
const PASS_MARGIN_MINUTES = 60;

export const lastPassPath = (stateFile: string): string =>
	join(dirname(stateFile), 'last-pass.json');

export function writeRecord(path: string, record: DaemonRecord): void {
	writeAtomically(path, JSON.stringify(record, null, 2));
}

export function readRecord(path: string): DaemonRecord {
	let record: unknown;
	try {
		record = JSON.parse(readFileSync(path, 'utf8'));
	} catch (e) {
		throw new Error(`Cannot read ${path}: ${errorMessage(e)}`, { cause: e });
	}
	if (obj(record).version !== 1) throw new Error(`Cannot read ${path}: not a version 1 record`);
	return record as DaemonRecord;
}

const oneLine = (text: string): string => text.replace(/\s*\n\s*/g, ' ');

export function lastPassAnswer(
	record: DaemonRecord,
	at: { now: Date; since?: Date; intervalMinutes: number },
): Answer {
	const { pass } = record;
	const limit = at.intervalMinutes + PASS_MARGIN_MINUTES;
	const last = pass?.finishedAt ?? record.startedAt;
	if (at.now.getTime() - Date.parse(last) > limit * 60_000) {
		const sign = pass ? 'the last pass finished' : 'no pass since the daemon started';
		return { code: 1, lines: [`Pass overdue: ${sign} ${last}, the limit is ${limit} min`] };
	}
	if (!pass || (at.since && Date.parse(pass.startedAt) < at.since.getTime())) {
		const from = at.since?.toISOString() ?? record.startedAt;
		return { code: 3, lines: [`No finished pass yet that began at ${from} or later`] };
	}
	const head = `Last pass finished ${pass.finishedAt}`;
	if (pass.error !== undefined)
		return { code: 1, lines: [`${head}: broke off: ${oneLine(pass.error)}`] };
	const ok = `${head}: ${pass.ok.length} connector(s) ok`;
	if (!pass.failed.length) return { code: 0, lines: [ok] };
	return {
		code: 2,
		lines: [
			`${ok}, ${pass.failed.length} failed`,
			...pass.failed.map((f) => `  ${f.id}: ${oneLine(f.error)}`),
		],
	};
}
