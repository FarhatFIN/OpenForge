/**
 * ProjectIndexer: walks the project, extracts symbols and import
 * relationships, and produces a compact context summary that fits in the
 * model's context window. Also powers code search.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { extname, isAbsolute, join, relative, sep } from "node:path";

export interface FileEntry {
  /** Path relative to the project root, using "/" separators. */
  path: string;
  size: number;
  language: string;
  symbols: string[];
  imports: string[];
}

export interface SearchMatch {
  path: string;
  line: number;
  text: string;
}

export interface SearchOptions {
  regex?: boolean;
  /** Simple substring filter on the relative path, e.g. "src/core". */
  pathFilter?: string;
  maxResults?: number;
}

export interface SymbolHit {
  path: string;
  symbol: string;
  exported: boolean;
}

/** Ignore files honoured on top of the built-in ignore list. */
export const IGNORE_FILES = [".openforgeignore", ".gitignore"] as const;

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".turbo",
  ".venv",
  "venv",
  "__pycache__",
  ".idea",
  ".cache",
]);

const LANGUAGES: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".cts": "typescript",
  ".mts": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".rb": "ruby",
  ".php": "php",
  ".css": "css",
  ".scss": "css",
  ".html": "html",
  ".json": "json",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".md": "markdown",
  ".sh": "shell",
  ".sql": "sql",
  ".toml": "toml",
};

const MAX_INDEXED_FILE_SIZE = 1024 * 1024; // 1 MB
/** Upper bounds for search: a hostile pattern must not be able to hang the app. */
const MAX_QUERY_LENGTH = 1000;
const MAX_SCANNED_LINE_LENGTH = 4000;
/** Nested unbounded quantifiers - the classic catastrophic-backtracking shape. */
const REDOS_PATTERNS: RegExp[] = [
  /\([^()]*[+*]\)[+*]/,
  /\([^()]*\{\d{3,}[,}]/,
  /\[[^\]]*\][+*]\s*[+*]/,
  /(?:[+*]\?*){3,}/,
];

/**
 * Reject regular expressions that can blow up exponentially. `search_code` is
 * callable by the model, so an unvalidated pattern such as `(a+)+$` was a
 * one-line denial of service against the whole agent.
 */
export function assertSafeRegex(pattern: string): void {
  const quantifiers = (pattern.match(/[+*]|\{\d+,?\d*\}/g) ?? []).length;
  if (quantifiers > 20)
    throw new Error(
      "This pattern has too many quantifiers and could hang the search. Simplify it.",
    );
  for (const risky of REDOS_PATTERNS)
    if (risky.test(pattern))
      throw new Error(
        "This pattern contains nested unbounded quantifiers, which can hang the search (ReDoS). Rewrite it or use regex=false.",
      );
}

/**
 * Minimal gitignore-style matcher: supports comments, negation ("!"),
 * directory rules ("build/"), anchored rules ("/dist") and "*"/"**" globs.
 * Good enough to keep generated output out of the index without pulling
 * in a dependency (OpenForge ships with zero runtime dependencies).
 */
export class IgnoreMatcher {
  private readonly rules: Array<{
    re: RegExp;
    negated: boolean;
    dirOnly: boolean;
  }> = [];

  constructor(patterns: string[] = []) {
    for (const raw of patterns) this.add(raw);
  }

  static fromProject(root: string): IgnoreMatcher {
    const patterns: string[] = [];
    for (const name of IGNORE_FILES) {
      const file = join(root, name);
      if (!existsSync(file)) continue;
      try {
        patterns.push(...readFileSync(file, "utf8").split(/\r?\n/));
      } catch {
        /* unreadable ignore file: skip */
      }
    }
    return new IgnoreMatcher(patterns);
  }

  get size(): number {
    return this.rules.length;
  }

  private add(raw: string): void {
    let pattern = raw.trim();
    if (!pattern || pattern.startsWith("#")) return;
    const negated = pattern.startsWith("!");
    if (negated) pattern = pattern.slice(1);
    const dirOnly = pattern.endsWith("/");
    if (dirOnly) pattern = pattern.slice(0, -1);
    const anchored = pattern.startsWith("/");
    if (anchored) pattern = pattern.slice(1);
    if (!pattern) return;

    let source = "";
    for (let i = 0; i < pattern.length; i++) {
      const char = pattern[i];
      if (char === "*") {
        if (pattern[i + 1] === "*") {
          i++; // consume the second "*"
          if (pattern[i + 1] === "/") {
            // Bug fix: "**/" means "in any directory, including none". It used
            // to compile to ".*", so a rule like "**/build" also ignored
            // "mybuild" and "notbuild/x" - files the user never excluded.
            source += "(?:.*/)?";
            i++;
          } else {
            source += ".*";
          }
        } else source += "[^/]*";
      } else if (char === "?") source += "[^/]";
      else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
    const prefix = anchored || pattern.includes("/") ? "" : "(?:.*/)?";
    this.rules.push({
      re: new RegExp(`^${prefix}${source}(?:/.*)?$`),
      negated,
      dirOnly,
    });
  }

  /** `path` is project-relative and "/" separated. */
  ignores(path: string, isDir = false): boolean {
    let ignored = false;
    for (const rule of this.rules) {
      // Glitch fix: the old condition (`!isDir && !rule.re.test(path)`) was a
      // no-op - a "build/" rule was applied to plain files too, and a matching
      // file rule short-circuited before the negation was evaluated.
      if (rule.dirOnly && !isDir) continue;
      if (rule.re.test(path)) ignored = !rule.negated;
    }
    return ignored;
  }
}

function extractSymbols(content: string, language: string): string[] {
  const symbols = new Set<string>();
  const push = (re: RegExp) => {
    for (const match of content.matchAll(re)) {
      const name = match[1];
      if (name) symbols.add(name);
    }
  };
  if (language === "typescript" || language === "javascript") {
    push(
      /(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g,
    );
    push(/(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/g);
    push(/export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g);
    push(/export\s+(?:type|interface|enum)\s+([A-Za-z_$][\w$]*)/g);
  } else if (language === "python") {
    push(/^\s*def\s+([A-Za-z_]\w*)/gm);
    push(/^\s*class\s+([A-Za-z_]\w*)/gm);
  } else if (language === "go") {
    push(/^func\s+(?:\([^)]*\)\s+)?([A-Za-z_]\w*)/gm);
    push(/^type\s+([A-Za-z_]\w*)/gm);
  } else if (language === "rust") {
    push(/(?:pub\s+)?fn\s+([A-Za-z_]\w*)/g);
    push(/(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/g);
  }
  return [...symbols].slice(0, 40);
}

function extractImports(content: string, language: string): string[] {
  const imports = new Set<string>();
  if (language === "typescript" || language === "javascript") {
    for (const m of content.matchAll(
      /import\s+[^'"]*?from\s+['"]([^'"]+)['"]/g,
    ))
      imports.add(m[1]);
    for (const m of content.matchAll(/import\s*\(\s*['"]([^'"]+)['"]\s*\)/g))
      imports.add(m[1]);
    for (const m of content.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g))
      imports.add(m[1]);
  } else if (language === "python") {
    for (const m of content.matchAll(/^\s*from\s+(\S+)\s+import/gm))
      imports.add(m[1]);
    for (const m of content.matchAll(/^\s*import\s+([\w.]+)/gm))
      imports.add(m[1]);
  }
  return [...imports].slice(0, 60);
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  entry: FileEntry;
  /** File body, kept for search so re-reads are avoided. */
  content: string | null;
}

export class ProjectIndexer {
  private entries: FileEntry[] = [];
  private indexedAt: Date | null = null;
  /**
   * Incremental cache keyed by relative path. The agent re-indexes after
   * every write; without this, every write re-read the whole project.
   */
  private cache = new Map<string, CacheEntry>();
  private ignore: IgnoreMatcher;

  constructor(
    readonly root: string,
    options: { respectIgnoreFiles?: boolean } = {},
  ) {
    this.ignore =
      options.respectIgnoreFiles === false
        ? new IgnoreMatcher()
        : IgnoreMatcher.fromProject(root);
  }

  /** Re-read .gitignore / .openforgeignore (they may have just changed). */
  reloadIgnoreRules(): void {
    this.ignore = IgnoreMatcher.fromProject(this.root);
  }

  get lastIndexedAt(): Date | null {
    return this.indexedAt;
  }

  /** (Re)build the index. Safe (and cheap) to call repeatedly. */
  index(): FileEntry[] {
    const entries: FileEntry[] = [];
    const nextCache = new Map<string, CacheEntry>();
    const walk = (dir: string): void => {
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of names) {
        if (name.startsWith(".") && name !== ".github") continue;
        const full = join(dir, name);
        let stat;
        try {
          stat = lstatSync(full);
        } catch {
          continue;
        }
        // Never follow links while indexing. Besides avoiding cycles, this keeps
        // project summaries and searches inside the selected project root.
        if (stat.isSymbolicLink()) continue;
        const relPath = relative(this.root, full).split(sep).join("/");
        if (stat.isDirectory()) {
          if (!IGNORED_DIRS.has(name) && !this.ignore.ignores(relPath, true))
            walk(full);
          continue;
        }
        if (this.ignore.ignores(relPath)) continue;
        const language = LANGUAGES[extname(name).toLowerCase()];
        if (!language || stat.size > MAX_INDEXED_FILE_SIZE) {
          const entry: FileEntry = {
            path: relPath,
            size: stat.size,
            language: language ?? "binary",
            symbols: [],
            imports: [],
          };
          entries.push(entry);
          nextCache.set(relPath, {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            entry,
            content: null,
          });
          continue;
        }
        // Reuse the previous parse when the file is untouched.
        const cached = this.cache.get(relPath);
        if (
          cached &&
          cached.mtimeMs === stat.mtimeMs &&
          cached.size === stat.size
        ) {
          entries.push(cached.entry);
          nextCache.set(relPath, cached);
          continue;
        }
        let content = "";
        try {
          content = readFileSync(full, "utf8");
        } catch {
          /* unreadable: index metadata only */
        }
        const entry: FileEntry = {
          path: relPath,
          size: stat.size,
          language,
          symbols: extractSymbols(content, language),
          imports: extractImports(content, language),
        };
        entries.push(entry);
        nextCache.set(relPath, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          entry,
          content,
        });
      }
    };
    walk(this.root);
    entries.sort((a, b) => a.path.localeCompare(b.path));
    this.entries = entries;
    this.cache = nextCache;
    this.indexedAt = new Date();
    return entries;
  }

  get files(): FileEntry[] {
    if (!this.indexedAt) this.index();
    return this.entries;
  }

  /**
   * Re-index a single file after the agent wrote it.
   *
   * The agent used to trigger a full project walk after every write, which
   * dominated the runtime of any multi-file task on a real repository. This
   * updates (or inserts, or removes) exactly one entry instead.
   *
   * @param target Absolute path, or a path relative to the project root.
   */
  refreshFile(target: string): void {
    if (!this.indexedAt) {
      this.index();
      return;
    }
    const absolute = isAbsolute(target) ? target : join(this.root, target);
    const relPath = relative(this.root, absolute).split(sep).join("/");
    // Anything outside the root, ignored, or hidden is not part of the index.
    if (!relPath || relPath.startsWith("..") || isAbsolute(relPath)) return;
    const removeEntry = () => {
      this.entries = this.entries.filter((entry) => entry.path !== relPath);
      this.cache.delete(relPath);
    };
    if (relPath.split("/").some((part) => part.startsWith(".") && part !== ".github")) {
      removeEntry();
      return;
    }
    if (this.ignore.ignores(relPath)) {
      removeEntry();
      return;
    }
    let stat;
    try {
      stat = lstatSync(absolute);
    } catch {
      removeEntry();
      return;
    }
    if (!stat.isFile()) {
      removeEntry();
      return;
    }
    const language = LANGUAGES[extname(relPath).toLowerCase()];
    let content: string | null = null;
    let entry: FileEntry;
    if (!language || stat.size > MAX_INDEXED_FILE_SIZE) {
      entry = {
        path: relPath,
        size: stat.size,
        language: language ?? "binary",
        symbols: [],
        imports: [],
      };
    } else {
      try {
        content = readFileSync(absolute, "utf8");
      } catch {
        content = "";
      }
      entry = {
        path: relPath,
        size: stat.size,
        language,
        symbols: extractSymbols(content, language),
        imports: extractImports(content, language),
      };
    }
    this.cache.set(relPath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      entry,
      content,
    });
    const index = this.entries.findIndex((existing) => existing.path === relPath);
    if (index >= 0) this.entries[index] = entry;
    else {
      this.entries.push(entry);
      this.entries.sort((a, b) => a.path.localeCompare(b.path));
    }
  }

  /** Read a file through the index cache (used by search). */
  private contentOf(path: string): string | null {
    const cached = this.cache.get(path);
    if (cached?.content !== undefined && cached.content !== null)
      return cached.content;
    try {
      const content = readFileSync(join(this.root, path), "utf8");
      if (cached) cached.content = content;
      return content;
    } catch {
      return null;
    }
  }

  /** Exact/partial symbol lookup across the whole project. */
  findSymbol(name: string): SymbolHit[] {
    const needle = name.toLowerCase();
    const exact: SymbolHit[] = [];
    const partial: SymbolHit[] = [];
    for (const file of this.files) {
      for (const symbol of file.symbols) {
        const lower = symbol.toLowerCase();
        if (lower === needle)
          exact.push({ path: file.path, symbol, exported: true });
        else if (lower.includes(needle))
          partial.push({ path: file.path, symbol, exported: true });
      }
    }
    return [...exact, ...partial].slice(0, 50);
  }

  /** Files that import the given project-relative path (reverse deps). */
  dependents(path: string): string[] {
    const graph = this.dependencyGraph();
    const result: string[] = [];
    for (const [file, deps] of graph) {
      if (deps.includes(path)) result.push(file);
    }
    return result.sort();
  }

  /**
   * Resolve relative imports to project files: a map of
   * file -> internal files it depends on.
   */
  dependencyGraph(): Map<string, string[]> {
    const known = new Set(this.files.map((f) => f.path));
    const resolveImport = (from: string, spec: string): string | null => {
      if (!spec.startsWith(".")) return null;
      const dir = from.includes("/")
        ? from.slice(0, from.lastIndexOf("/"))
        : "";
      const joined = [...(dir ? dir.split("/") : [])];
      for (const part of spec.split("/")) {
        if (part === "." || part === "") continue;
        if (part === "..") joined.pop();
        else joined.push(part);
      }
      const base = joined.join("/");
      const candidates = [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.js`,
        `${base}.jsx`,
        base.replace(/\.js$/, ".ts"),
        base.replace(/\.js$/, ".tsx"),
        `${base}/index.ts`,
        `${base}/index.js`,
      ];
      return candidates.find((c) => known.has(c)) ?? null;
    };
    const graph = new Map<string, string[]>();
    for (const file of this.files) {
      const deps = file.imports
        .map((s) => resolveImport(file.path, s))
        .filter((d): d is string => d !== null);
      if (deps.length) graph.set(file.path, deps);
    }
    return graph;
  }

  /** Compact project overview injected into the agent's system prompt. */
  summary(maxChars = 6000): string {
    const lines: string[] = [];
    for (const file of this.files) {
      const symbols = file.symbols.length
        ? `  [${file.symbols.slice(0, 8).join(", ")}]`
        : "";
      lines.push(`${file.path} (${file.language})${symbols}`);
    }
    let output = "";
    let written = 0;
    for (const line of lines) {
      if (output.length + line.length + 1 > maxChars) {
        // `written` is the exact number of files already listed; deriving it
        // from output.split("\n").length was off by one.
        output += `... and ${lines.length - written} more files\n`;
        break;
      }
      output += `${line}\n`;
      written++;
    }
    return output.trimEnd();
  }

  /** Plain-text / regex code search across indexed text files. */
  searchCode(query: string, options: SearchOptions = {}): SearchMatch[] {
    const maxResults = options.maxResults ?? 50;
    const matches: SearchMatch[] = [];
    let matcher: (line: string) => boolean;
    if (typeof query !== "string" || query.length === 0)
      throw new Error("Search query must be a non-empty string.");
    if (query.length > MAX_QUERY_LENGTH)
      throw new Error(
        `Search query is too long (max ${MAX_QUERY_LENGTH} characters).`,
      );
    if (options.regex) {
      assertSafeRegex(query);
      let re: RegExp;
      try {
        re = new RegExp(query, "i");
      } catch (error) {
        throw new Error(
          `Invalid regular expression "${query}": ${
            error instanceof Error ? error.message : String(error)
          }. Set regex=false for a plain-text search.`,
        );
      }
      // Catastrophic backtracking is driven by input length as much as by the
      // pattern, so long lines are truncated before matching.
      matcher = (line) => re.test(line.slice(0, MAX_SCANNED_LINE_LENGTH));
    } else {
      const needle = query.toLowerCase();
      matcher = (line) => line.toLowerCase().includes(needle);
    }
    for (const file of this.files) {
      if (file.language === "binary") continue;
      if (options.pathFilter && !file.path.includes(options.pathFilter))
        continue;
      const content = this.contentOf(file.path);
      if (content === null) continue;
      const lines = content.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (matcher(lines[i])) {
          matches.push({
            path: file.path,
            line: i + 1,
            text: lines[i].trim().slice(0, 240),
          });
          if (matches.length >= maxResults) return matches;
        }
      }
    }
    return matches;
  }
}
