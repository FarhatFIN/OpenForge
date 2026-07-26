/**
 * Tool-calling schema exposed to the model. Keep descriptions precise:
 * they are the model's only manual for using each tool.
 */
import type { ToolDefinition } from "../types.js"

export function builtinToolDefinitions(): ToolDefinition[] {
	return [
		{
			name: "read_file",
			description:
				"Read a file from the project. Returns the content with line numbers. Use offset/limit for large files.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "Path relative to the project root." },
					offset: { type: "integer", description: "1-based line to start from." },
					limit: { type: "integer", description: "Maximum number of lines to return." },
				},
				required: ["path"],
			},
		},
		{
			name: "write_file",
			description:
				"Create a new file or fully overwrite an existing one. Parent directories are created automatically. Prefer edit_file for small changes to existing files.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "Path relative to the project root." },
					content: { type: "string", description: "Full file content." },
				},
				required: ["path", "content"],
			},
		},
		{
			name: "edit_file",
			description:
				"Edit an existing file by exact string replacement. old_string must match the file content exactly (including whitespace) and must be unique unless replace_all is true.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "Path relative to the project root." },
					old_string: { type: "string", description: "Exact text to replace." },
					new_string: { type: "string", description: "Replacement text." },
					replace_all: {
						type: "boolean",
						description: "Replace every occurrence instead of requiring uniqueness.",
					},
				},
				required: ["path", "old_string", "new_string"],
			},
		},
		{
			name: "multi_edit",
			description:
				"Apply several exact-string replacements to ONE file in a single atomic operation. Edits are applied in order; if any anchor is missing or ambiguous, nothing is written and the file stays untouched. Prefer this over repeated edit_file calls on the same file.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "Path relative to the project root." },
					edits: {
						type: "array",
						description: "Ordered list of replacements to apply.",
						items: {
							type: "object",
							properties: {
								old_string: { type: "string", description: "Exact text to replace." },
								new_string: { type: "string", description: "Replacement text." },
								replace_all: {
									type: "boolean",
									description: "Replace every occurrence instead of requiring uniqueness.",
								},
							},
							required: ["old_string", "new_string"],
						},
					},
				},
				required: ["path", "edits"],
			},
		},
		{
			name: "search_code",
			description:
				"Search the project source code. Returns matching lines as path:line: text. Use this before reading files to locate relevant code.",
			parameters: {
				type: "object",
				properties: {
					query: { type: "string", description: "Substring or regular expression to search for." },
					regex: { type: "boolean", description: "Treat query as a regular expression." },
					path_filter: {
						type: "string",
						description: "Only search files whose path contains this substring.",
					},
				},
				required: ["query"],
			},
		},
		{
			name: "run_terminal",
			description:
				"Run a shell command inside the project (tests, builds, linters, git). Output is truncated. Commands may require user approval; dangerous commands always do.",
			parameters: {
				type: "object",
				properties: {
					command: { type: "string", description: "The shell command to execute." },
					cwd: {
						type: "string",
						description: "Working directory relative to the project root. Defaults to the root.",
					},
				},
				required: ["command"],
			},
		},
		{
			name: "git_diff",
			description:
				"Show the current git diff of the project (unstaged by default). Use it to review your own changes before finishing.",
			parameters: {
				type: "object",
				properties: {
					staged: { type: "boolean", description: "Show staged changes instead." },
					path: { type: "string", description: "Limit the diff to one path." },
				},
			},
		},
		{
			name: "git_status",
			description:
				"Show the current git status (branch plus the list of modified, added, deleted and untracked files). Use it to see what has changed before or after editing.",
			parameters: { type: "object", properties: {} },
		},
		{
			name: "git_log",
			description:
				"Show recent commits (one line each). Use it to understand the project history and recent conventions before making changes.",
			parameters: {
				type: "object",
				properties: {
					limit: {
						type: "integer",
						description: "How many commits to show (1-100, default 10).",
					},
				},
			},
		},
		{
			name: "list_files",
			description:
				"List files in the project index, optionally under a directory and/or matching a glob (e.g. src/**/*.ts). Use it to explore an unfamiliar project before reading files.",
			parameters: {
				type: "object",
				properties: {
					path: {
						type: "string",
						description: "Directory relative to the project root. Defaults to the root.",
					},
					glob: {
						type: "string",
						description: 'Optional glob filter, e.g. "src/**/*.test.ts".',
					},
					recursive: {
						type: "boolean",
						description: "Include nested directories (default true).",
					},
				},
			},
		},
		{
			name: "find_symbol",
			description:
				"Find where a function, class, type or exported constant is declared, using the project symbol index. Much cheaper than search_code when you know the name.",
			parameters: {
				type: "object",
				properties: {
					name: { type: "string", description: "Symbol name or part of it." },
				},
				required: ["name"],
			},
		},
		{
			name: "impact_of",
			description:
				"Reverse dependency analysis: list the project files that import the given file, plus its indexed symbols. Call it BEFORE changing a shared module so you know what may break.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "Path relative to the project root." },
				},
				required: ["path"],
			},
		},
		{
			name: "revert_changes",
			description:
				"Undo your own file changes using the automatic checkpoints taken before every write_file/edit_file. Use it when an edit turned out to be wrong instead of trying to patch it back by hand.",
			parameters: {
				type: "object",
				properties: {
					steps: {
						type: "integer",
						description: "How many of the most recent changes to undo (default 1).",
					},
					path: {
						type: "string",
						description: "Undo every change made to this file instead.",
					},
					all: {
						type: "boolean",
						description: "Undo every change made during this session.",
					},
				},
			},
		},
		{
			name: "create_plan",
			description:
				"Record your step-by-step plan BEFORE making changes. Call it once per task with a short list of concrete steps.",
			parameters: {
				type: "object",
				properties: {
					steps: {
						type: "array",
						items: { type: "string" },
						description: "Ordered list of concrete steps.",
					},
				},
				required: ["steps"],
			},
		},
	]
}
