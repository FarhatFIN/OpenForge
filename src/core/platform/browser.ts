/**
 * Opening a URL in the user's real browser.
 *
 * This replaces the previous no-op stub: OAuth sign-in built an authorization
 * URL and then never opened it, so "Continue with Google/Microsoft/Apple"
 * silently hung until it timed out. The CLI had the same stub.
 *
 * Security notes:
 *  - The URL is validated first. Only https:// is allowed, plus http:// on the
 *    loopback interface (the PKCE callback). Without this, a `file://`,
 *    `javascript:` or `-` prefixed "URL" coming from a provider response or a
 *    config file would be handed straight to the OS handler - local code
 *    execution and argument injection in one step.
 *  - The child process is spawned with `shell: false`, so no shell parses the
 *    URL (no `;`, `&&`, backticks).
 *  - The environment is scrubbed of API keys before the browser inherits it.
 */
import { spawn } from "node:child_process"
import { scrubEnvironment } from "../security/env.js"

export class UrlOpenError extends Error {}

/** Validate a URL before handing it to the operating system. */
export function assertOpenableUrl(target: string): URL {
	if (typeof target !== "string" || target.length === 0 || target.length > 4096)
		throw new UrlOpenError("Refusing to open an empty or oversized URL.")
	if (/[\r\n\0]/.test(target))
		throw new UrlOpenError("Refusing to open a URL containing control characters.")
	if (target.startsWith("-"))
		throw new UrlOpenError("Refusing to open a URL that looks like a command-line flag.")
	let url: URL
	try {
		url = new URL(target)
	} catch {
		throw new UrlOpenError(`Not a valid URL: ${target}`)
	}
	if (url.protocol === "https:") return url
	if (
		url.protocol === "http:" &&
		(url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]")
	)
		return url
	throw new UrlOpenError(
		`Refusing to open "${url.protocol}//" URLs; only https (or http on localhost) is allowed.`,
	)
}

/**
 * Open `target` in the default browser. Resolves once the helper process has
 * been started; it never blocks the caller on the browser itself.
 */
export function openExternalUrl(
	target: string,
	platform: NodeJS.Platform = process.platform,
): Promise<void> {
	const url = assertOpenableUrl(target).toString()
	return new Promise<void>((resolve, reject) => {
		let file: string
		let args: string[]
		if (platform === "darwin") {
			file = "open"
			args = [url]
		} else if (platform === "win32") {
			// The empty "" is the window title expected by `start`; without it the
			// URL itself would be treated as the title.
			file = "cmd.exe"
			args = ["/d", "/s", "/c", "start", "", url]
		} else {
			file = "xdg-open"
			args = [url]
		}
		try {
			const child = spawn(file, args, {
				shell: false,
				stdio: "ignore",
				detached: platform !== "win32",
				env: scrubEnvironment(process.env),
			})
			child.once("error", (error) => {
				// No browser available (headless server, minimal container): print
				// the URL so the user can still finish signing in manually.
				console.log(`\nOpen this URL to continue:\n${url}\n`)
				reject(new UrlOpenError(`Could not launch a browser: ${error.message}`))
			})
			child.unref()
			setTimeout(() => resolve(), 50).unref?.()
		} catch (error) {
			reject(
				new UrlOpenError(
					`Could not launch a browser: ${error instanceof Error ? error.message : String(error)}`,
				),
			)
		}
	})
}
