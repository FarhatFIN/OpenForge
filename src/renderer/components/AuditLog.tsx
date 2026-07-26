import React, { useEffect, useState } from "react"
import type { AuditEntry } from "../openforge"

/** Full trail of what the agent touched and which actions were approved. */
export function AuditLog(props: { refreshKey: number }): React.JSX.Element {
	const [entries, setEntries] = useState<AuditEntry[]>([])
	const [error, setError] = useState<string | null>(null)

	useEffect(() => {
		window.openforge
			.auditLog()
			.then(setEntries)
			.catch((e) => setError(String(e)))
	}, [props.refreshKey])

	return (
		<div className="audit">
			<div className="panel-title">Agent audit log</div>
			{error && <div className="chat-empty">{error}</div>}
			{!error && entries.length === 0 && (
				<div className="chat-empty">No agent activity yet.</div>
			)}
			<table className="audit-table">
				<tbody>
					{entries.map((entry) => (
						<tr key={entry.id} className={entry.approved ? "" : "denied"}>
							<td className="mono">{entry.createdAt.slice(11, 19)}</td>
							<td>{entry.approved ? "ALLOW" : "DENY"}</td>
							<td>{entry.action}</td>
							<td className="mono detail">{entry.detail.slice(0, 200)}</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	)
}
