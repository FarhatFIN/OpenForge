import React, { useEffect, useState } from "react"

/** Minimal unified-diff renderer with add/remove/hunk coloring. */
export function DiffViewer(props: { refreshKey: number }): React.JSX.Element {
	const [diff, setDiff] = useState<string>("")
	const [loading, setLoading] = useState(false)

	const load = async () => {
		setLoading(true)
		try {
			setDiff(await window.openforge.gitDiff())
		} catch (error) {
			setDiff(String(error))
		} finally {
			setLoading(false)
		}
	}

	useEffect(() => {
		void load()
	}, [props.refreshKey])

	const lines = diff.split("\n")
	return (
		<div className="diff">
			<div className="panel-title">
				Changes (git diff)
				<button className="btn small" onClick={() => void load()}>
					{loading ? "…" : "Refresh"}
				</button>
			</div>
			{!diff.trim() ? (
				<div className="chat-empty">No uncommitted changes.</div>
			) : (
				<pre className="code diff-body">
					{lines.map((line, i) => {
						const cls = line.startsWith("+++") || line.startsWith("---")
							? "diff-file"
							: line.startsWith("@@")
								? "diff-hunk"
								: line.startsWith("+")
									? "diff-add"
									: line.startsWith("-")
										? "diff-del"
										: ""
						return (
							<div key={i} className={cls}>
								{line || " "}
							</div>
						)
					})}
				</pre>
			)}
		</div>
	)
}
