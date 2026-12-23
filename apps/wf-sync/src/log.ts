export type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Where log lines go, and the clock that stamps them. */
export interface LogOutput {
	now(): Date;
	out(...data: unknown[]): void;
	err(...data: unknown[]): void;
}

export interface Logger {
	debug(msg: string, ...rest: unknown[]): void;
	info(msg: string, ...rest: unknown[]): void;
	warn(msg: string, ...rest: unknown[]): void;
	error(msg: string, ...rest: unknown[]): void;
	child(scope: string): Logger;
}

export function parseLevel(text: string | undefined): Level | undefined {
	return text !== undefined && Object.hasOwn(ORDER, text) ? (text as Level) : undefined;
}

export function createLogger(output: LogOutput, level: Level = 'info', scope = 'wf-sync'): Logger {
	const emit = (at: Level, msg: string, rest: unknown[]) => {
		if (ORDER[at] < ORDER[level]) return;
		const line = `${output.now().toISOString()} ${at.toUpperCase().padEnd(5)} [${scope}] ${msg}`;
		if (at === 'error' || at === 'warn') output.err(line, ...rest);
		else output.out(line, ...rest);
	};
	return {
		debug: (m, ...r) => emit('debug', m, r),
		info: (m, ...r) => emit('info', m, r),
		warn: (m, ...r) => emit('warn', m, r),
		error: (m, ...r) => emit('error', m, r),
		child: (s) => createLogger(output, level, `${scope}:${s}`),
	};
}
