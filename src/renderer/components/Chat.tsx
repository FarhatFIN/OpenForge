import React, { useCallback, useEffect, useRef, useState } from "react"
import type { AgentEvent } from "../../core/types"

interface ChatItem {
	id: number
	kind: "user" | "assistant" | "tool" | "plan" | "status" | "error" | "cancelled"
	text: string
	detail?: string
}

let nextId = 1

export function Chat(props: {
	hasProject: boolean
	onDone: () => void
}): React.JSX.Element {
	const [items, setItems] = useState<ChatItem[]>([])
	const [task, setTask] = useState("")
	const [running, setRunning] = useState(false)
	const [stopping, setStopping] = useState(false)
	const bottomRef = useRef<HTMLDivElement>(null)

	const push = useCallback((item: Omit<ChatItem, "id">) => {
		setItems((prev) => [...prev, { ...item, id: nextId++ }])
	}, [])

	useEffect(() => {
		return window.openforge.onAgentEvent((event: AgentEvent) => {
			switch (event.type) {
				case "status":
					push({ kind: "status", text: event.message })
					break
				case "plan":
					push({
						kind: "plan",
						text: "Plan",
						detail: event.steps.map((s, i) => `${i + 1}. ${s}`).join("\n"),
					})
					break
				case "assistant":
					push({ kind: "assistant", text: event.content })
					break
				case "tool_call":
					push({
						kind: "tool",
						text: `→ ${event.call.name}`,
						detail: JSON.stringify(event.call.arguments, null, 2).slice(0, 2000),
					})
					break
				case "tool_result":
					push({
						kind: "tool",
						text: `↳ ${event.call.name} result`,
						detail: event.result.slice(0, 2000),
					})
					break
				case "error":
					push({ kind: "error", text: event.message })
					break
				case "cancelled":
					push({ kind: "cancelled", text: event.message })
					break
				case "done":
					break
			}
		})
	}, [push])

	useEffect(() => {
		bottomRef.current?.scrollIntoView({ behavior: "smooth" })
	}, [items])

	const submit = useCallback(async () => {
		const trimmed = task.trim()
		if (!trimmed || running) return
		setTask("")
		push({ kind: "user", text: trimmed })
		setRunning(true)
		setStopping(false)
		try {
			const result = await window.openforge.runAgent(trimmed)
			if (result?.usage)
				push({
					kind: "status",
					text: `Done (${result.stopped}) · ${result.usage.requests} request(s), ${result.usage.inputTokens} in / ${result.usage.outputTokens} out · ~$${result.usage.costUsd.toFixed(4)}`,
				})
		} catch (error) {
			push({ kind: "error", text: String(error) })
		} finally {
			setRunning(false)
			setStopping(false)
			props.onDone()
		}
	}, [task, running, push, props])

	/** Stop the agent: aborts the model request and kills the running command. */
	const stop = useCallback(async () => {
		setStopping(true)
		try {
			await window.openforge.cancelAgent()
		} catch (error) {
			push({ kind: "error", text: String(error) })
		}
	}, [push])

	return (
		<div className="chat">
			<div className="panel-title">AI Agent</div>
			<div className="chat-log">
				{items.length === 0 && (
					<div className="chat-empty">
						{props.hasProject
							? "Describe a task, e.g. “add input validation to the signup form and run the tests”."
							: "Open a project to start working with the agent."}
					</div>
				)}
				{items.map((item) => (
					<div key={item.id} className={`msg msg-${item.kind}`}>
						<div className="msg-text">{item.text}</div>
						{item.detail && (
							<details>
								<summary>details</summary>
								<pre>{item.detail}</pre>
							</details>
						)}
					</div>
				))}
				{running && (
					<div className="msg msg-status">
						{stopping ? "… stopping" : "… agent is working"}
					</div>
				)}
				<div ref={bottomRef} />
			</div>
			<div className="chat-input">
				<textarea
					value={task}
					placeholder="What should the agent do?"
					disabled={!props.hasProject || running}
					onChange={(e) => setTask(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !e.shiftKey) {
							e.preventDefault()
							void submit()
						}
					}}
				/>
				{running ? (
					<button className="btn danger" disabled={stopping} onClick={() => void stop()}>
						{stopping ? "Stopping…" : "Stop"}
					</button>
				) : (
					<button className="btn primary" disabled={!props.hasProject} onClick={() => void submit()}>
						Send
					</button>
				)}
			</div>
		</div>
	)
}
