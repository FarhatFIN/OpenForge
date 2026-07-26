/**
 * Mail delivery for verification / login codes.
 *
 * - SmtpMailer: minimal SMTP client on node:tls / node:net.
 *     * port 465      -> implicit TLS (SMTPS)
 *     * port 587 / 25 -> STARTTLS upgrade (new: previously unsupported, which
 *       is why most corporate mail servers simply could not be used)
 * - ConsoleMailer: development fallback when SMTP is not configured.
 *
 * Security fixes applied during the audit:
 *  - Header injection: `to`, `subject` and `from` are stripped of CR/LF, so a
 *    crafted address can no longer inject extra SMTP commands or headers
 *    (a Bcc to the attacker, a second RCPT TO, a forged body).
 *  - Certificate validation is explicit (`rejectUnauthorized: true`, minimum
 *    TLS 1.2) instead of relying on defaults.
 *  - The reply reader now also listens for `error`, `close` and `timeout`. It
 *    previously only listened for `data`, so a dropped connection left the
 *    promise pending forever and the whole sign-in hung.
 *  - Credentials are never sent before the channel is encrypted.
 */
import { connect as netConnect, type Socket } from "node:net"
import { connect as tlsConnect, type TLSSocket } from "node:tls"

export interface SmtpConfig {
	host: string
	port?: number
	user: string
	pass: string
	from: string
	/** Force implicit TLS (defaults to true for port 465, false otherwise). */
	secure?: boolean
	/** Only for self-signed servers on a trusted network. Off by default. */
	allowInsecureTls?: boolean
}

export interface SendResult {
	delivered: boolean
}

export interface Mailer {
	readonly kind: "smtp" | "console"
	send(to: string, subject: string, text: string): Promise<SendResult>
}

const SOCKET_TIMEOUT_MS = 15_000

/**
 * Remove everything that could break out of a header line. SMTP headers are
 * CRLF-delimited, so a single "\r\n" in an address or subject is enough to
 * inject arbitrary headers or commands.
 */
export function sanitizeHeaderValue(value: string): string {
	return String(value)
		.replace(/[\r\n\u2028\u2029\0]/g, " ")
		.trim()
		.slice(0, 512)
}

/** Strict-enough address check before it is placed in MAIL FROM / RCPT TO. */
export function sanitizeAddress(value: string): string {
	const clean = sanitizeHeaderValue(value)
	if (!/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(clean))
		throw new Error(`Refusing to use an invalid email address: "${clean}"`)
	return clean
}

export class ConsoleMailer implements Mailer {
	readonly kind = "console" as const

	async send(to: string, subject: string, text: string): Promise<SendResult> {
		console.log(
			`[openforge mail \u2014 dev mode, SMTP not configured]\nTo: ${sanitizeHeaderValue(to)}\nSubject: ${sanitizeHeaderValue(subject)}\n${text}\n`,
		)
		return { delivered: false }
	}
}

export class SmtpMailer implements Mailer {
	readonly kind = "smtp" as const

	constructor(private readonly cfg: SmtpConfig) {}

	private get port(): number {
		return this.cfg.port ?? 465
	}

	private get useImplicitTls(): boolean {
		return this.cfg.secure ?? this.port === 465
	}

	async send(to: string, subject: string, text: string): Promise<SendResult> {
		const recipient = sanitizeAddress(to)
		const sender = sanitizeAddress(this.cfg.from)
		const safeSubject = sanitizeHeaderValue(subject)

		let socket = await this.openSocket()
		try {
			await this.expect(socket, 220)
			await this.command(socket, "EHLO openforge.local", 250)

			if (!this.useImplicitTls) {
				// Upgrade before authenticating: credentials must never travel in
				// the clear.
				await this.command(socket, "STARTTLS", 220)
				socket = await this.upgrade(socket)
				await this.command(socket, "EHLO openforge.local", 250)
			}

			await this.command(socket, "AUTH LOGIN", 334)
			await this.command(socket, Buffer.from(this.cfg.user, "utf8").toString("base64"), 334)
			await this.command(socket, Buffer.from(this.cfg.pass, "utf8").toString("base64"), 235)
			await this.command(socket, `MAIL FROM:<${sender}>`, 250)
			await this.command(socket, `RCPT TO:<${recipient}>`, 250)
			await this.command(socket, "DATA", 354)
			const body = [
				`From: OpenForge <${sender}>`,
				`To: <${recipient}>`,
				`Subject: ${safeSubject}`,
				`Date: ${new Date().toUTCString()}`,
				"MIME-Version: 1.0",
				"Content-Type: text/plain; charset=utf-8",
				"",
				// Normalise to CRLF and dot-stuff, so the body cannot terminate
				// DATA early or smuggle a command.
				String(text).replace(/\r?\n/g, "\r\n").replace(/^\./gm, ".."),
				".",
			].join("\r\n")
			await this.command(socket, body, 250)
			await this.command(socket, "QUIT", 221).catch(() => undefined)
			return { delivered: true }
		} finally {
			socket.removeAllListeners()
			socket.destroy()
		}
	}

	private openSocket(): Promise<Socket | TLSSocket> {
		return new Promise((resolve, reject) => {
			let settled = false
			const done = (fn: () => void) => {
				if (settled) return
				settled = true
				fn()
			}
			const socket = this.useImplicitTls
				? tlsConnect(
						{
							host: this.cfg.host,
							port: this.port,
							servername: this.cfg.host,
							rejectUnauthorized: this.cfg.allowInsecureTls !== true,
							minVersion: "TLSv1.2",
						},
						() => done(() => resolve(socket)),
					)
				: netConnect({ host: this.cfg.host, port: this.port }, () =>
						done(() => resolve(socket)),
					)
			socket.setTimeout(SOCKET_TIMEOUT_MS, () => {
				socket.destroy()
				done(() => reject(new Error("SMTP connection timed out.")))
			})
			socket.once("error", (error: Error) =>
				done(() => reject(new Error(`SMTP connection failed: ${error.message}`))),
			)
		})
	}

	/** STARTTLS upgrade of an established plaintext socket. */
	private upgrade(socket: Socket | TLSSocket): Promise<TLSSocket> {
		return new Promise((resolve, reject) => {
			socket.removeAllListeners("data")
			const secure = tlsConnect(
				{
					socket: socket as Socket,
					servername: this.cfg.host,
					rejectUnauthorized: this.cfg.allowInsecureTls !== true,
					minVersion: "TLSv1.2",
				},
				() => {
					if (this.cfg.allowInsecureTls !== true && !secure.authorized) {
						secure.destroy()
						reject(
							new Error(
								`SMTP server certificate rejected: ${secure.authorizationError}`,
							),
						)
						return
					}
					secure.setTimeout(SOCKET_TIMEOUT_MS)
					resolve(secure)
				},
			)
			secure.once("error", (error: Error) =>
				reject(new Error(`STARTTLS failed: ${error.message}`)),
			)
		})
	}

	/**
	 * Read one complete SMTP reply. Rejects on socket error / close / timeout
	 * instead of hanging forever.
	 */
	private expect(socket: Socket | TLSSocket, code: number): Promise<string> {
		return new Promise((resolve, reject) => {
			let buffer = ""
			let settled = false
			const cleanup = () => {
				socket.off("data", onData)
				socket.off("error", onError)
				socket.off("close", onClose)
				socket.off("timeout", onTimeout)
			}
			const finish = (fn: () => void) => {
				if (settled) return
				settled = true
				cleanup()
				fn()
			}
			const onData = (chunk: Buffer) => {
				buffer += chunk.toString("utf8")
				if (buffer.length > 64 * 1024) {
					finish(() => reject(new Error("SMTP reply was too large.")))
					return
				}
				// Final line of an SMTP reply is "NNN text" (space, not dash).
				if (!/^\d{3}[ ][^\r\n]*\r?\n/m.test(buffer)) return
				const status = Number(buffer.match(/^(\d{3})[ ]/m)?.[1] ?? 0)
				if (status === code) finish(() => resolve(buffer))
				else
					finish(() =>
						reject(new Error(`SMTP error (expected ${code}): ${buffer.trim()}`)),
					)
			}
			const onError = (error: Error) =>
				finish(() => reject(new Error(`SMTP socket error: ${error.message}`)))
			const onClose = () =>
				finish(() => reject(new Error("SMTP connection closed before a reply arrived.")))
			const onTimeout = () => {
				socket.destroy()
				finish(() => reject(new Error("SMTP reply timed out.")))
			}
			socket.on("data", onData)
			socket.once("error", onError)
			socket.once("close", onClose)
			socket.once("timeout", onTimeout)
		})
	}

	private command(
		socket: Socket | TLSSocket,
		line: string,
		expectCode: number,
	): Promise<string> {
		const reply = this.expect(socket, expectCode)
		socket.write(`${line}\r\n`)
		return reply
	}
}

export function createMailer(smtp?: SmtpConfig): Mailer {
	if (smtp?.host && smtp.user && smtp.pass && smtp.from) return new SmtpMailer(smtp)
	return new ConsoleMailer()
}
