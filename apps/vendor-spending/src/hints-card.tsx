/** "Worth a look": the spikes and the new vendors. */

import { Button, Card } from '@wealthfolio/ui';
import { useState } from 'react';

import { useFormats } from './format.ts';
import type { Hint } from './hints.ts';

const SHOWN_HINTS = 5;

/** The median of an even number of months can lie between two numbers: both are told. */
const usually = (payments: number) =>
	Number.isInteger(payments)
		? `not ${payments}`
		: `usually ${Math.floor(payments)} or ${Math.ceil(payments)}`;

function HintLine({ hint }: { hint: Hint }) {
	const { money, month, day } = useFormats();
	const spike = hint.kind === 'spike';
	return (
		<li className="vs-hint">
			<span aria-hidden="true" className={spike ? 'vs-mark vs-spike' : 'vs-mark vs-new'}>
				{spike ? '↑' : '●'}
			</span>
			<span className="vs-who">
				<strong>{hint.label}</strong>
				{hint.label !== hint.row && <span className="vs-muted"> {hint.row}</span>}
			</span>
			{hint.kind === 'spike' ? (
				<>
					<span>{month(hint.month)}</span>
					<span className="vs-figures">
						{money(hint.amount, hint.currency)}, usually {money(hint.usual.amount, hint.currency)}
					</span>
					{hint.payments > hint.usual.payments && (
						<span className="vs-muted">
							{hint.payments} payments, {usually(hint.usual.payments)}
						</span>
					)}
				</>
			) : (
				<span className="vs-figures">
					new, first charged {day(hint.date)}, {money(hint.amount, hint.currency)}
				</span>
			)}
		</li>
	);
}

export function HintsCard({ hints }: { hints: readonly Hint[] }) {
	const [all, setAll] = useState(false);
	if (!hints.length) return null;
	const shown = all ? hints : hints.slice(0, SHOWN_HINTS);
	return (
		<Card className="vs-hints">
			<h2 className="vs-subtitle">Worth a look</h2>
			<ul className="vs-list">
				{shown.map((hint, index) => (
					<HintLine key={`${index} ${hint.kind} ${hint.label}`} hint={hint} />
				))}
			</ul>
			{shown.length < hints.length && (
				<Button variant="ghost" size="sm" className="vs-more" onClick={() => setAll(true)}>
					Show {hints.length - shown.length} more
				</Button>
			)}
		</Card>
	);
}
