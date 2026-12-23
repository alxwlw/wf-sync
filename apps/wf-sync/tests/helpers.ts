import type { ConnectorContext } from '../src/connectors/base.ts';
import { createLogger, type Logger, parseLevel } from '../src/log.ts';
import type { World } from '../src/world.ts';
import { FakeWorld } from './fake-world.ts';

/** The log of the code under test: quiet unless LOG_LEVEL asks for more. */
export const quietLog: Logger = createLogger(
	{
		now: () => new Date(),
		out: (...data) => console.log(...data),
		err: (...data) => console.error(...data),
	},
	parseLevel(process.env.LOG_LEVEL) ?? 'error',
	'test',
);

export function ctx(
	state: Record<string, any> = {},
	world: World = new FakeWorld(),
): ConnectorContext {
	return { state, world, log: quietLog, saveState: () => {} };
}

export const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

/** A rendered report table as rows of cells: columns are two or more spaces apart. */
export const tableCells = (table: string) => table.split('\n').map((l) => l.trim().split(/\s{2,}/));
