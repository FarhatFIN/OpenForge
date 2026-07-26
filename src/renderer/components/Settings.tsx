import React, { useEffect, useState } from "react"
import type { OpenForgeConfig, ProviderId, UiPreferences } from "../../core/config"
import type { AuthState } from "../openforge.d"

const PROVIDERS: Array<{ id: ProviderId; label: string; needsKey: boolean }> = [
	{ id: "openai", label: "OpenAI", needsKey: true },
	{ id: "anthropic", label: "Anthropic", needsKey: true },
	{ id: "gemini", label: "Google Gemini", needsKey: true },
	{ id: "ollama", label: "Ollama (local)", needsKey: false },
]

const ACCENTS = ["#f97316", "#3b82f6", "#8b5cf6", "#10b981", "#ef4444", "#eab308", "#ec4899"]

export function Settings({
	auth,
	onAuthChange,
	onUiChange,
}: {
	auth: AuthState
	onAuthChange: (state: AuthState) => void
	onUiChange: (ui: UiPreferences) => void
}): React.JSX.Element {
	const [config, setConfig] = useState<OpenForgeConfig | null>(null)
	const [allowed, setAllowed] = useState<string[]>([])
	const [apiKey, setApiKey] = useState("")
	const [saved, setSaved] = useState(false)

	useEffect(() => {
		void window.openforge.getConfig().then((c) => setConfig(c))
		void window.openforge.authProviders().then(setAllowed)
	}, [])

	if (!config) return <div className="chat-empty">Loading…</div>

	const setUi = (patch: Partial<UiPreferences>) => {
		const ui = { ...config.ui, ...patch }
		setConfig({ ...config, ui })
		onUiChange(ui)
	}

	const save = async () => {
		const patch: Partial<OpenForgeConfig> = {
			provider: config.provider,
			model: config.model,
			ollamaBaseUrl: config.ollamaBaseUrl,
			maxIterations: config.maxIterations,
			maxCostUsd: config.maxCostUsd,
			autoApprove: config.autoApprove,
			ui: config.ui,
		}
		if (apiKey.trim()) patch.apiKeys = { [config.provider]: apiKey.trim() }
		await window.openforge.setConfig(patch)
		setApiKey("")
		setSaved(true)
		setTimeout(() => setSaved(false), 2000)
	}

	/** Revoke the stored key for the selected provider (empty value = delete). */
	const removeKey = async () => {
		await window.openforge.setConfig({ apiKeys: { [config.provider]: "" } })
		setConfig({ ...config, apiKeys: { ...config.apiKeys, [config.provider]: "" } })
		setApiKey("")
	}

	const logout = async () => {
		onAuthChange(await window.openforge.authLogout())
	}

	const provider = PROVIDERS.find((p) => p.id === config.provider)
	const keyStored = Boolean(config.apiKeys[config.provider])
	const isGuest = auth.status !== "signed_in"

	return (
		<div className="settings">
			<div className="panel-title">Settings</div>
			<div className="settings-form">
				<div className="section-title">Account</div>
				<div className="account-row">
					{auth.status === "signed_in" ? (
						<>
							<span className="chip">{auth.user.email}</span>
							<span className="hint">All providers unlocked</span>
						</>
					) : (
						<>
							<span className="chip guest">Guest mode</span>
							<span className="hint">Local models only — sign in to unlock all providers</span>
						</>
					)}
					<button className="btn small" onClick={() => void logout()}>
						{auth.status === "signed_in" ? "Sign out" : "Sign in…"}
					</button>
				</div>

				<div className="section-title">Appearance</div>
				<label>
					Theme
					<select
						value={config.ui.mode}
						onChange={(e) => setUi({ mode: e.target.value as UiPreferences["mode"] })}
					>
						<option value="dark">Dark</option>
						<option value="light">Light</option>
					</select>
				</label>
				<label>
					Accent color
					<div className="swatches">
						{ACCENTS.map((c) => (
							<button
								key={c}
								className={config.ui.accent === c ? "swatch active" : "swatch"}
								style={{ background: c }}
								title={c}
								onClick={() => setUi({ accent: c })}
							/>
						))}
					</div>
				</label>
				<label>
					Density
					<select
						value={config.ui.density}
						onChange={(e) => setUi({ density: e.target.value as UiPreferences["density"] })}
					>
						<option value="compact">Compact</option>
						<option value="comfortable">Comfortable</option>
					</select>
				</label>

				<div className="section-title">AI provider</div>
				<label>
					Provider
					<select
						value={config.provider}
						onChange={(e) =>
							setConfig({ ...config, provider: e.target.value as ProviderId })
						}
					>
						{PROVIDERS.map((p) => {
							const locked = !allowed.includes(p.id)
							return (
								<option key={p.id} value={p.id} disabled={locked}>
									{locked ? `🔒 ${p.label} — sign in required` : p.label}
								</option>
							)
						})}
					</select>
				</label>
				{isGuest && (
					<p className="hint">
						Guest mode: only local models via Ollama. Sign in to use OpenAI,
						Anthropic and Gemini.
					</p>
				)}

				<label>
					Model
					<input
						value={config.model}
						onChange={(e) => setConfig({ ...config, model: e.target.value })}
					/>
				</label>

				{provider?.needsKey && (
					<label>
						API key {keyStored && <em>(a key is already stored)</em>}
						<input
							type="password"
							value={apiKey}
							placeholder={keyStored ? "Enter a new key to replace it" : "sk-…"}
							onChange={(e) => setApiKey(e.target.value)}
						/>
						{keyStored && (
							<button className="btn small" onClick={() => void removeKey()}>
								Remove stored key
							</button>
						)}
					</label>
				)}

				{config.provider === "ollama" && (
					<label>
						Ollama base URL
						<input
							value={config.ollamaBaseUrl}
							onChange={(e) =>
								setConfig({ ...config, ollamaBaseUrl: e.target.value })
							}
						/>
					</label>
				)}

				<div className="section-title">Agent</div>
				<label>
					Max agent iterations
					<input
						type="number"
						min={1}
						max={100}
						value={config.maxIterations}
						onChange={(e) =>
							setConfig({ ...config, maxIterations: Number(e.target.value) })
						}
					/>
				</label>

				<label>
					Budget per task in USD (0 = no limit)
					<input
						type="number"
						min={0}
						step={0.5}
						value={config.maxCostUsd ?? 0}
						onChange={(e) =>
							setConfig({ ...config, maxCostUsd: Number(e.target.value) })
						}
					/>
				</label>
				<p className="hint">
					The agent stops cleanly once the estimated cost of a single task
					reaches this amount. Local models are always free.
				</p>

				<label className="row">
					<input
						type="checkbox"
						checked={config.autoApprove}
						onChange={(e) =>
							setConfig({ ...config, autoApprove: e.target.checked })
						}
					/>
					Auto-approve safe commands (dangerous commands always ask)
				</label>

				<button className="btn primary" onClick={() => void save()}>
					{saved ? "Saved ✓" : "Save settings"}
				</button>
				<p className="hint">
					Keys are stored locally in ~/.openforge/config.json and never leave
					your machine except to call the provider you selected.
				</p>
			</div>
		</div>
	)
}
