import React, { useCallback, useEffect, useState } from "react"
import type { CheckpointEntry, UsageTotals } from "../openforge.d"

function usd(amount: number): string {
	if (!amount) return "$0.00"
	return amount < 0.01 ? `$${amount.toFixed(4)}` : `$${amount.toFixed(2)}`
}

/**
 * Token spend and the checkpoint history, with one-click undo.
 *
 * The `agent:stats` / `agent:checkpoints` / `agent:undo` IPC handlers existed
 * in the main process from the start but had no bridge and no UI, so none of
 * it was reachable from the desktop app.
 */
export function Usage(props: { refreshKey: number; onChanged: () => void }): React.JSX.Element {
	const [totals, setTotals] = useState<UsageTotals | null>(null)
	const [checkpoints, setCheckpoints] = useState<CheckpointEntry[]>([])
	const [error, setError] = useState<string | null>(null)
	const [busy, setBusy] = useState(false)
	const [notice, setNotice] = useState<string | null>(null)

	const load = useCallback(async () => {
		try {
			setError(null)
			const [usage, entries] = await Promise.all([
				window.openforge.usageStats(),
				window.openforge.checkpoints(),
			])
			setTotals(usage)
			setCheckpoints(entries)
		} catch (e) {
			setError(String(e))
		}
	}, [])

	useEffect(() => {
		void load()
	}, [load, props.refreshKey])

	const undo = async (options: { steps?: number; path?: string; all?: boolean }) => {
		setBusy(true)
		try {
			const result = await window.openforge.undo(options)
			const parts: string[] = []
			if (result.restored.length) parts.push(`restored ${result.restored.join(", ")}`)
			if (result.deleted.length) parts.push(`deleted ${result.deleted.join(", ")}`)
			if (result.failed.length)
				parts.push(`failed: ${result.failed.map((f) => `${f.path} (${f.error})`).join(", ")}`)
			setNotice(parts.join(" · ") || "Nothing to undo.")
			await load()
			props.onChanged()
		} catch (e) {
			setNotice(String(e))
		} finally {
			setBusy(false)
		}
	}

	return (
		<div className="usage">
			<div className="panel-title">
				Usage & checkpoints
				<button className="btn small" onClick={() => void load()}>
					Refresh
				</button>
			</div>
			{error && <div className="chat-empty">{error}</div>}

			<div className="usage-section">
				<h3>Token usage</h3>
				{!totals || totals.requests === 0 ? (
					<div className="chat-empty">No model usage recorded yet.</div>
				) : (
					<table className="audit-table">
						<tbody>
							{totals.byModel.map((row) => (
								<tr key={`${row.provider}/${row.model}`}>
									<td className="mono">
										{row.provider}/{row.model}
									</td>
									<td>{row.requests} req</td>
									<td className="mono">
										{row.inputTokens.toLocaleString()} in / {row.outputTokens.toLocaleString()} out
									</td>
									<td className="mono">{usd(row.costUsd)}</td>
								</tr>
							))}
							<tr className="usage-total">
								<td>total</td>
								<td>{totals.requests} req</td>
								<td className="mono">
									{totals.inputTokens.toLocaleString()} in / {totals.outputTokens.toLocaleString()} out
								</td>
								<td className="mono">{usd(totals.costUsd)}</td>
							</tr>
						</tbody>
					</table>
				)}
			</div>

			<div className="usage-section">
				<h3>
					Checkpoints
					{checkpoints.length > 0 && (
						<span className="usage-actions">
							<button className="btn small" disabled={busy} onClick={() => void undo({ steps: 1 })}>
								Undo last
							</button>
							<button className="btn small" disabled={busy} onClick={() => void undo({ all: true })}>
								Undo all
							</button>
						</span>
					)}
				</h3>
				{notice && <div className="usage-notice">{notice}</div>}
				{checkpoints.length === 0 ? (
					<div className="chat-empty">
						No checkpoints yet. One is taken automatically before every file the agent writes.
					</div>
				) : (
					<table className="audit-table">
						<tbody>
							{[...checkpoints].reverse().map((entry) => (
								<tr key={entry.id}>
									<td className="mono">{entry.createdAt.slice(11, 19)}</td>
									<td>{entry.action}</td>
									<td className="mono detail">{entry.path}</td>
									<td>
										{entry.tooLarge ? (
											<span className="dim">too large to restore</span>
										) : (
											<button
												className="btn small"
												disabled={busy}
												onClick={() => void undo({ path: entry.path })}
											>
												Revert file
											</button>
										)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				)}
			</div>
		</div>
	)
}
