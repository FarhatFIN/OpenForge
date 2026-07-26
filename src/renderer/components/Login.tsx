import React, { useState } from "react"
import type { AuthState } from "../openforge.d"

type Mode = "code" | "password" | "register"

const OAUTH_BUTTONS: Array<{ id: "google" | "apple" | "microsoft"; icon: string; label: string }> = [
	{ id: "google", icon: "G", label: "Google" },
	{ id: "apple", icon: "", label: "Apple" },
	{ id: "microsoft", icon: "⊞", label: "Outlook" },
]

export function Login({ onAuthed }: { onAuthed: (state: AuthState) => void }): React.JSX.Element {
	const [mode, setMode] = useState<Mode>("code")
	const [email, setEmail] = useState("")
	const [password, setPassword] = useState("")
	const [code, setCode] = useState("")
	const [awaitingCode, setAwaitingCode] = useState(false)
	const [error, setError] = useState("")
	const [info, setInfo] = useState("")
	const [devCode, setDevCode] = useState("")
	const [busy, setBusy] = useState(false)

	const reset = (nextMode: Mode) => {
		setMode(nextMode)
		setAwaitingCode(false)
		setCode("")
		setError("")
		setInfo("")
		setDevCode("")
	}

	const sendStep = async () => {
		setBusy(true)
		setError("")
		try {
			const result =
				mode === "code"
					? await window.openforge.authRequestCode(email)
					: mode === "password"
						? await window.openforge.authLoginPassword(email, password)
						: await window.openforge.authRegister(email, password)
			if (!result.ok) {
				setError(result.error ?? "Something went wrong.")
				return
			}
			setAwaitingCode(true)
			setInfo(result.message ?? "Code sent. Check your inbox.")
			setDevCode(result.devCode ?? "")
		} finally {
			setBusy(false)
		}
	}

	const confirmStep = async () => {
		setBusy(true)
		setError("")
		try {
			const result =
				mode === "code"
					? await window.openforge.authLoginCode(email, code)
					: mode === "password"
						? await window.openforge.authConfirmLogin(email, code)
						: await window.openforge.authConfirmRegister(email, code)
			if (!result.ok || !result.state) {
				setError(result.error ?? "Incorrect code.")
				return
			}
			onAuthed(result.state)
		} finally {
			setBusy(false)
		}
	}

	const oauth = async (provider: "google" | "apple" | "microsoft") => {
		setBusy(true)
		setError("")
		setInfo("Continue in your browser…")
		try {
			const result = await window.openforge.authOAuth(provider)
			if (!result.ok || !result.state) {
				setInfo("")
				setError(result.error ?? "Sign-in failed.")
				return
			}
			onAuthed(result.state)
		} finally {
			setBusy(false)
		}
	}

	const guest = async () => {
		onAuthed(await window.openforge.authGuest())
	}

	return (
		<div className="login-wrap">
			<div className="login-card">
				<div className="login-logo">⚒ OpenForge</div>
				<div className="login-sub">Open-source AI coding assistant</div>

				<div className="oauth-row">
					{OAUTH_BUTTONS.map((b) => (
						<button
							key={b.id}
							className="oauth-btn"
							disabled={busy}
							onClick={() => void oauth(b.id)}
						>
							<span className="oauth-icon">{b.icon}</span> {b.label}
						</button>
					))}
				</div>

				<div className="divider">
					<span>or use email</span>
				</div>

				<div className="login-tabs">
					{(
						[
							["code", "Email code"],
							["password", "Password"],
							["register", "Register"],
						] as Array<[Mode, string]>
					).map(([id, label]) => (
						<button
							key={id}
							className={mode === id ? "login-tab active" : "login-tab"}
							onClick={() => reset(id)}
						>
							{label}
						</button>
					))}
				</div>

				<div className="login-form">
					{!awaitingCode ? (
						<>
							<input
								type="email"
								placeholder="you@example.com"
								value={email}
								autoFocus
								onChange={(e) => setEmail(e.target.value)}
							/>
							{mode !== "code" && (
								<input
									type="password"
									placeholder={mode === "register" ? "Password (min 8 chars)" : "Password"}
									value={password}
									onChange={(e) => setPassword(e.target.value)}
								/>
							)}
							<button
								className="btn primary wide"
								disabled={busy || !email || (mode !== "code" && !password)}
								onClick={() => void sendStep()}
							>
								{busy
									? "Please wait…"
									: mode === "register"
										? "Create account"
										: "Continue"}
							</button>
						</>
					) : (
						<>
							<div className="hint center">{info}</div>
							{devCode && (
								<div className="dev-code" title="Shown because SMTP is not configured">
									{devCode}
								</div>
							)}
							<input
								type="text"
								inputMode="numeric"
								placeholder="6-digit code"
								maxLength={6}
								value={code}
								autoFocus
								onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
								onKeyDown={(e) => e.key === "Enter" && code.length === 6 && void confirmStep()}
							/>
							<button
								className="btn primary wide"
								disabled={busy || code.length !== 6}
								onClick={() => void confirmStep()}
							>
								Verify & sign in
							</button>
							<button className="btn ghost wide" onClick={() => reset(mode)}>
								Back
							</button>
						</>
					)}
					{error && <div className="login-error">{error}</div>}
				</div>

				<button className="guest-link" onClick={() => void guest()}>
					Continue as guest — local models only (Ollama)
				</button>
			</div>
		</div>
	)
}
