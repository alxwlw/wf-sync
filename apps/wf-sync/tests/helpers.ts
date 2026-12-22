import type { ConnectorContext } from '../src/connectors/base.ts';
import { createLogger, setLevel } from '../src/log.ts';
import type { World } from '../src/world.ts';
import { FakeWorld } from './fake-world.ts';

setLevel((process.env.LOG_LEVEL as any) ?? 'error');

export function ctx(
	state: Record<string, any> = {},
	world: World = new FakeWorld(),
): ConnectorContext {
	return { state, world, log: createLogger('test'), saveState: () => {} };
}

export const json = (data: unknown, status = 200) =>
	new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

/** A rendered report table as rows of cells: columns are two or more spaces apart. */
export const tableCells = (table: string) => table.split('\n').map((l) => l.trim().split(/\s{2,}/));
