/**
 * A minimal but real MCP server over stdio, used by the MCP client tests.
 *
 * Speaking the actual protocol (rather than mocking the client's internals)
 * is the point: it exercises spawning, newline framing, the initialize
 * handshake, tools/list, tools/call and the error paths end to end.
 *
 * Behaviour is switched with argv[2]:
 *   ok        - normal server (default)
 *   noise     - prints a non-JSON banner to stdout before speaking protocol
 *   slow      - never answers tools/call (exercises the request timeout)
 *   crash     - exits as soon as it is initialized
 */
const mode = process.argv[2] ?? "ok"

if (mode === "noise") process.stdout.write("starting my-mcp-server v1.2.3\n")

const TOOLS = [
	{
		name: "echo",
		description: "Echo the text back.",
		inputSchema: {
			type: "object",
			properties: { text: { type: "string", description: "Text to echo." } },
			required: ["text"],
		},
	},
	{
		name: "boom",
		description: "Always fails.",
		inputSchema: { type: "object", properties: {} },
	},
]

function send(message) {
	process.stdout.write(`${JSON.stringify(message)}\n`)
}

function handle(request) {
	const { id, method, params } = request
	switch (method) {
		case "initialize":
			send({
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: "2024-11-05",
					capabilities: { tools: {} },
					serverInfo: { name: "fixture-server", version: "1.0.0" },
				},
			})
			if (mode === "crash") setTimeout(() => process.exit(3), 10)
			return
		case "tools/list":
			send({ jsonrpc: "2.0", id, result: { tools: TOOLS } })
			return
		case "tools/call": {
			if (mode === "slow") return // deliberately never answers
			const name = params?.name
			if (name === "boom") {
				send({
					jsonrpc: "2.0",
					id,
					result: { content: [{ type: "text", text: "tool blew up" }], isError: true },
				})
				return
			}
			if (name === "echo") {
				send({
					jsonrpc: "2.0",
					id,
					result: {
						content: [
							{ type: "text", text: `echo: ${params?.arguments?.text ?? ""}` },
							{ type: "image", data: "ignored" },
						],
					},
				})
				return
			}
			send({ jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool ${name}` } })
			return
		}
		default:
			// Notifications carry no id and must not be answered.
			if (id !== undefined)
				send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } })
	}
}

let buffer = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
	buffer += chunk
	let newline
	while ((newline = buffer.indexOf("\n")) !== -1) {
		const line = buffer.slice(0, newline).trim()
		buffer = buffer.slice(newline + 1)
		if (!line) continue
		try {
			handle(JSON.parse(line))
		} catch {
			/* ignore malformed input */
		}
	}
})
