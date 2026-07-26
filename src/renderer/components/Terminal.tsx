import React, { useRef, useState } from "react"

interface TermEntry {
	id: number
	command: string
	output: string
}

let nextId = 1

/**
 * Project terminal. Commands run in the main process through the same
 * SecurityGuard as the agent: dangerous commands trigger a native
 * approval dialog.
 */
export function Terminal(): React.JSX.Element {
	const [history, setHistory] = useState<TermEntry[]>([])
	const [command, setCommand] = useState("")
	const [busy, setBusy] = useState(false)
	const inputRef = useRef<HTMLInputElement>(null)
	/** Previously submitted commands, newest last; recalled with ↑/↓. */
	const recall = useRef<string[]>([])
	const [recallIndex, setRecallIndex] = useState<number | null>(null)

	/** Step through the command history like a real shell. */
	const stepHistory = (direction: -1 | 1) => {
		const entries = recall.current
		if (entries.length === 0) return
		const next =
			recallIndex === null
				? direction === -1
					? entries.length - 1
					: null
				: Math.min(entries.length - 1, Math.max(0, recallIndex + direction))
		// Stepping past the newest entry returns to an empty prompt.
		if (next === null || (recallIndex === entries.length - 1 && direction === 1)) {
			setRecallIndex(null)
			setCommand("")
			return
		}
		setRecallIndex(next)
		setCommand(entries[next])
	}

	const run = async () => {
		const trimmed = command.trim()
		if (!trimmed || busy) return
		if (recall.current[recall.current.length - 1] !== trimmed)
			recall.current = [...recall.current, trimmed].slice(-100)
		setRecallIndex(null)
		setCommand("")
		setBusy(true)
		try {
			const output = await window.openforge.runTerminal(trimmed)
			setHistory((prev) => [...prev, { id: nextId++, command: trimmed, output }])
		} catch (error) {
			setHistory((prev) => [
				...prev,
				{ id: nextId++, command: trimmed, output: String(error) },
			])
		} finally {
			setBusy(false)
			inputRef.current?.focus()
		}
	}

	return (
		<div className="terminal">
			<div className="panel-title">Terminal</div>
			<div className="term-log code">
				{history.map((entry) => (
					<div key={entry.id}>
						<div className="term-cmd">$ {entry.command}</div>
						<pre className="term-out">{entry.output}</pre>
					</div>
				))}
				{busy && <div className="term-cmd">…running</div>}
			</div>
			<div className="term-input">
				<span>$</span>
				<input
					ref={inputRef}
					value={command}
					disabled={busy}
					placeholder="npm test"
					onChange={(e) => setCommand(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter") void run()
						else if (e.key === "ArrowUp") {
							e.preventDefault()
							stepHistory(-1)
						} else if (e.key === "ArrowDown") {
							e.preventDefault()
							stepHistory(1)
						}
					}}
				/>
			</div>
		</div>
	)
}
