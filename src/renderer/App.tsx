import React, { useCallback, useEffect, useState } from "react"
import { Chat } from "./components/Chat"
import { FileExplorer } from "./components/FileExplorer"
import { DiffViewer } from "./components/DiffViewer"
import { Terminal } from "./components/Terminal"
import { Settings } from "./components/Settings"
import { AuditLog } from "./components/AuditLog"
import { Usage } from "./components/Usage"
import { Login } from "./components/Login"
import type { AuthState } from "./openforge.d"
import type { UiPreferences } from "../core/config"

type Panel = "diff" | "terminal" | "audit" | "usage" | "settings" | "file"

function applyTheme(ui: UiPreferences): void {
	const root = document.documentElement
	root.dataset.mode = ui.mode
	root.dataset.density = ui.density
	root.style.setProperty("--accent", ui.accent)
}

export function App(): React.JSX.Element {
	const [auth, setAuth] = useState<AuthState | null>(null)
	const [project, setProject] = useState<string | null>(null)
	const [panel, setPanel] = useState<Panel>("diff")
	const [openedFile, setOpenedFile] = useState<{ path: string; content: string } | null>(null)
	const [refreshKey, setRefreshKey] = useState(0)

	useEffect(() => {
		void window.openforge.currentProject().then(setProject)
		void window.openforge.authState().then(setAuth)
		void window.openforge.getConfig().then((c) => applyTheme(c.ui))
	}, [])

	const openProject = useCallback(async () => {
		const root = await window.openforge.openProject()
		if (root) {
			setProject(root)
			setOpenedFile(null)
			setRefreshKey((k) => k + 1)
		}
	}, [])

	const openFile = useCallback(async (path: string) => {
		const content = await window.openforge.readFile(path)
		setOpenedFile({ path, content })
		setPanel("file")
	}, [])

	/** After each agent run, refresh the tree and diff. */
	const onAgentDone = useCallback(() => setRefreshKey((k) => k + 1), [])

	const onAuthChange = useCallback((state: AuthState) => {
		setAuth(state)
		if (state.status === "signed_out") setPanel("diff")
	}, [])

	if (!auth) return <div className="boot">Loading…</div>
	if (auth.status === "signed_out") return <Login onAuthed={setAuth} />

	return (
		<div className="app">
			<header className="topbar">
				<span className="logo">⚒ OpenForge</span>
				<button className="btn" onClick={openProject}>
					{project ? project.split(/[\\/]/).pop() : "Open project…"}
				</button>
				<nav className="tabs">
					{(
						[
							["diff", "Changes"],
							["terminal", "Terminal"],
							["audit", "Audit log"],
							["usage", "Usage"],
							["settings", "Settings"],
						] as Array<[Panel, string]>
					).map(([id, label]) => (
						<button
							key={id}
							className={panel === id ? "tab active" : "tab"}
							onClick={() => setPanel(id)}
						>
							{label}
						</button>
					))}
				</nav>
				<span className={auth.status === "guest" ? "chip guest" : "chip"}>
					{auth.status === "guest" ? "Guest · local models" : auth.user.email}
				</span>
			</header>

			<div className="layout">
				<aside className="sidebar">
					<FileExplorer key={refreshKey} onOpenFile={openFile} hasProject={!!project} />
				</aside>

				<main className="center">
					{panel === "file" && openedFile ? (
						<div className="file-view">
							<div className="panel-title">{openedFile.path}</div>
							<pre className="code">{openedFile.content}</pre>
						</div>
					) : panel === "diff" ? (
						<DiffViewer refreshKey={refreshKey} />
					) : panel === "terminal" ? (
						<Terminal />
					) : panel === "audit" ? (
						<AuditLog refreshKey={refreshKey} />
					) : panel === "usage" ? (
						<Usage refreshKey={refreshKey} onChanged={onAgentDone} />
					) : (
						<Settings auth={auth} onAuthChange={onAuthChange} onUiChange={applyTheme} />
					)}
				</main>

				<aside className="chat-pane">
					<Chat hasProject={!!project} onDone={onAgentDone} />
				</aside>
			</div>
		</div>
	)
}
