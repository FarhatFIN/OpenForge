import React, { useCallback, useEffect, useRef, useState } from "react"
import type { AgentEvent, TodoItem } from "../../core/types"

interface ChatItem {
	id: number
	kind:
		| "user"
		| "assistant"
		| "tool"
		| "plan"
		| "status"
		| "error"
		| "cancelled"
		| "subagent"
	text: string
	detail?: string
	/** Set while the assistant message is still being streamed. */
	pending?: boolean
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
	const [todos, setTodos] = useState<TodoItem[]>([])
	const bottomRef = useRef<HTMLDivElement>(null)

	const push = useCallback((item: Omit<ChatItem, "id">) => {
		setItems((prev) => [...prev, { ...item, id: nextId++ }])
	}, [])

	/**
	 * Append a streamed chunk to the open assistant bubble, starting one if the
	 * previous item is anything else. Without this every delta would become its
	 * own message and the answer would arrive shredded into hundreds of bubbles.
	 */
	const appendDelta = useCallback((delta: string) => {
		setItems((prev) => {
			const last = prev[prev.length - 1]
			if (last?.kind === "assistant" && last.pending)
				return [...prev.slice(0, -1), { ...last, text: last.text + delta }]
			return [...prev, { id: nextId++, kind: "assistant", text: delta, pending: true }]
		})
	}, [])

	/** Close the open streamed bubble, replacing it with the final text. */
	const settleStream = useCallback((content: string) => {
		setItems((prev) => {
			const last = prev[prev.length - 1]
			if (last?.kind === "assistant" && last.pending)
				return [...prev.slice(0, -1), { ...last, text: content, pending: false }]
			return [...prev, { id: nextId++, kind: "assistant", text: content }]
		})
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
				case "assistant_delta":
					appendDelta(event.delta)
					break
				case "assistant":
					// When it was streamed, replace the in-progress bubble instead of
					// adding a second copy of the same answer.
					if (event.streamed) settleStream(event.content)
					else push({ kind: "assistant", text: event.content })
					break
				case "todos":
					setTodos(event.items)
					break
				case "subagent":
					push({
						kind: "subagent",
						text:
							event.phase === "start"
								? `⤷ subagent: ${event.description}`
								: `⤶ subagent finished (${event.detail ?? "ok"})`,
					})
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
	}, [push, appendDelta, settleStream])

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
			{todos.length > 0 && (
				<div className="todo-panel">
					<div className="todo-head">
						Tasks · {todos.filter((t) => t.status === "completed").length}/{todos.length}
					</div>
					{todos.map((item, index) => (
						<div key={index} className={`todo todo-${item.status}`}>
							<span className="todo-mark">
								{item.status === "completed" ? "✓" : item.status === "in_progress" ? "▸" : "○"}
							</span>
							<span>{item.content}</span>
						</div>
					))}
				</div>
			)}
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
