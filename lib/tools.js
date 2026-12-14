/**
 * Native tool definitions backed by the Semble CLI.
 *
 * Since 3.0.0 the bundle no longer loads an MCP server. The two search tools
 * are registered directly into the host's tool registry (ctx.tools) and every
 * call spawns the same `uvx --from "semble[mcp]==0.9.0" semble` installation the
 * `/semble` command uses, with `--format json` so the result can be parsed
 * here instead of being pasted into the transcript.
 *
 * The CLI is the backend of record: `semble search` and `semble find-related`
 * expose the same ranking, snippet and content-type controls the MCP server
 * did, so `lib/cli.js` stays the single spawn path for both surfaces. All
 * failures (uvx missing, cold-start timeout, non-zero exit, malformed JSON)
 * are thrown as ordinary tool errors: the model sees a readable message and
 * the turn continues.
 */

import { DEFAULT_MAX_CONCURRENT, runSemble, SEMBLE_UVX_PREFIX } from './cli.js'

/**
 * The runner settings derived from the loader row's `config`. The row config
 * arrives as a plain object, so every field is coerced here and falls back to
 * the shipped default when absent or mistyped. `Config` normalizes the same
 * fields before `apply`, but direct callers and tests can still pass raw values.
 *
 * @typedef {object} SembleToolSettings
 * @property {string} command Executable to launch; defaults to `uvx`.
 * @property {string[]} args Arguments placed before the Semble subcommand.
 * @property {Record<string, string>} env Variables layered onto the child environment.
 * @property {number} toolTimeoutMs Kill the child after this many milliseconds.
 * @property {number} maxConcurrent Cap for simultaneous CLI children.
 * @property {string[]} defaultContent Content types used when a call omits `content`.
 * @property {string | null} defaultRepo Configured repository reused when a call omits repo.
 * @property {string | null} lastRepo Most recent single repository; reused when repo is omitted.
 */

/** The first query in a repository also builds its index: chunking plus a
 * one-time model download routinely exceeds the 60 s the reports need, so
 * tools get the five-minute ceiling the MCP row used to carry. */
export const DEFAULT_TOOL_TIMEOUT_MS = 300_000

const DEFAULT_COMMAND = 'uvx'

const CONTENT_TYPES = new Set(['code', 'docs', 'config', 'all'])

const DEFAULT_TOP_K = 5
const MAX_TOP_K = 100
const DEFAULT_MAX_SNIPPET_LINES = 10
const DEFAULT_CONTENT = ['code']

/**
 * Narrow an unknown value to a string-keyed record.
 *
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Drop every non-string value, so a YAML `true` cannot leak into the env.
 *
 * @param {unknown} raw
 */
function collectEnv(raw) {
  if (!isRecord(raw)) return {}
  /** @type {Record<string, string>} */
  const env = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') env[key] = value
  }
  return env
}

/**
 * Coerce the loader row's raw `config` into runner settings.
 *
 * Never throws: a mistyped field falls back to its default with a console
 * warning. Through the plugin path a malformed config rarely gets this far —
 * Cordis validates `Config` first and refuses to load the row on any issue —
 * so the fallbacks here cover direct callers and tests.
 *
 * @param {unknown} raw
 * @returns {SembleToolSettings}
 */
export function parseToolConfig(raw) {
  const config = isRecord(raw) ? raw : {}

  let command = DEFAULT_COMMAND
  if (typeof config.command === 'string' && config.command.trim() !== '') {
    command = config.command.trim()
  } else if (config.command !== undefined) {
    console.warn('[dsh-semble] config.command must be a non-empty string; using uvx')
  }

  let args = SEMBLE_UVX_PREFIX
  if (
    Array.isArray(config.args) &&
    config.args.length > 0 &&
    config.args.every((entry) => typeof entry === 'string')
  ) {
    args = /** @type {string[]} */ (config.args)
  } else if (config.args !== undefined) {
    console.warn('[dsh-semble] config.args must be a non-empty list of strings; using the shipped prefix')
  }

  let toolTimeoutMs = DEFAULT_TOOL_TIMEOUT_MS
  if (typeof config.toolTimeoutMs === 'number' && Number.isFinite(config.toolTimeoutMs) && config.toolTimeoutMs > 0) {
    toolTimeoutMs = config.toolTimeoutMs
  } else if (config.toolTimeoutMs !== undefined) {
    console.warn('[dsh-semble] config.toolTimeoutMs must be a positive number; using 300000')
  }

  let maxConcurrent = DEFAULT_MAX_CONCURRENT
  if (
    typeof config.maxConcurrent === 'number' &&
    Number.isFinite(config.maxConcurrent) &&
    config.maxConcurrent >= 1
  ) {
    maxConcurrent = Math.max(1, Math.trunc(config.maxConcurrent))
  } else if (config.maxConcurrent !== undefined) {
    console.warn('[dsh-semble] config.maxConcurrent must be a positive number; using 2')
  }

  let defaultContent = DEFAULT_CONTENT
  if (config.defaultContent !== undefined) {
    const requested = typeof config.defaultContent === 'string'
      ? [config.defaultContent]
      : config.defaultContent
    const types = Array.isArray(requested)
      ? requested.filter((entry) => typeof entry === 'string' && CONTENT_TYPES.has(entry))
      : []
    if (types.length > 0) {
      defaultContent = [...new Set(types)]
    } else {
      console.warn('[dsh-semble] config.defaultContent must contain code/docs/config/all; using ["code"]')
    }
  }

  let defaultRepo = null
  if (typeof config.defaultRepo === 'string' && config.defaultRepo.trim() !== '') {
    defaultRepo = config.defaultRepo.trim()
  } else if (config.defaultRepo !== undefined) {
    console.warn('[dsh-semble] config.defaultRepo must be a non-empty string; repo stays required on the first call')
  }

  return {
    command,
    args,
    toolTimeoutMs,
    maxConcurrent,
    defaultContent,
    env: collectEnv(config.env),
    defaultRepo,
    lastRepo: null,
  }
}

/**
 * Strict field-by-field validation for the Standard Schema.
 *
 * Deliberately a different layer from parseToolConfig: Cordis turns any issue
 * into a ValidationError and does not load the row, whereas parseToolConfig
 * normalizes bad values to shipped defaults for direct callers. Both read the
 * same fields with the same type predicates, so a config that passes here is
 * one parseToolConfig accepts unchanged.
 *
 * @param {unknown} raw
 * @returns {string[]} one message per malformed field; empty when valid
 */
export function validateToolConfig(raw) {
  if (raw === undefined) return []
  if (!isRecord(raw)) return ['config must be an object']

  const config = raw
  /** @type {string[]} */
  const issues = []

  if (config.command !== undefined &&
      !(typeof config.command === 'string' && config.command.trim() !== '')) {
    issues.push('command must be a non-empty string')
  }
  if (config.args !== undefined &&
      !(Array.isArray(config.args) && config.args.length > 0 &&
        config.args.every((entry) => typeof entry === 'string'))) {
    issues.push('args must be a non-empty list of strings')
  }
  if (config.toolTimeoutMs !== undefined &&
      !(typeof config.toolTimeoutMs === 'number' && Number.isFinite(config.toolTimeoutMs) &&
        config.toolTimeoutMs > 0)) {
    issues.push('toolTimeoutMs must be a positive number')
  }
  if (config.maxConcurrent !== undefined &&
      !(typeof config.maxConcurrent === 'number' && Number.isFinite(config.maxConcurrent) &&
        config.maxConcurrent >= 1)) {
    issues.push('maxConcurrent must be a positive number (>= 1)')
  }
  if (config.defaultContent !== undefined) {
    const requested = typeof config.defaultContent === 'string'
      ? [config.defaultContent]
      : config.defaultContent
    if (!Array.isArray(requested) || requested.length === 0 ||
        !requested.every((entry) => typeof entry === 'string' && CONTENT_TYPES.has(entry))) {
      issues.push('defaultContent must be a non-empty list of code/docs/config/all')
    }
  }
  if (config.defaultRepo !== undefined &&
      !(typeof config.defaultRepo === 'string' && config.defaultRepo.trim() !== '')) {
    issues.push('defaultRepo must be a non-empty string')
  }
  if (config.env !== undefined && !isRecord(config.env)) {
    issues.push('env must be an object of string values')
  } else if (isRecord(config.env)) {
    for (const [key, value] of Object.entries(config.env)) {
      if (typeof value !== 'string') issues.push(`env.${key} must be a string`)
    }
  }

  return issues
}

/**
 * Normalize the `repo` argument: one path or a list of paths. An omitted repo
 * falls back to the last one searched (or `config.defaultRepo`), so repeat
 * calls do not resend the path.
 *
 * @param {unknown} repo
 * @param {string | null} [fallback]
 * @returns {string[]}
 */
function normalizeRepos(repo, fallback = null) {
  const repos = typeof repo === 'string' ? [repo] : Array.isArray(repo) ? repo : []
  const paths = repos.filter((entry) => typeof entry === 'string' && entry.trim() !== '')
  if (paths.length === 0) {
    if (fallback) return [fallback]
    throw new TypeError('repo must be an absolute path (or an https:// git URL) on the first call; later calls may omit it')
  }
  return paths
}

/**
 * Remember a single-repository call so the next call can omit `repo`. A
 * multi-repository call is not remembered: silently reusing one of several
 * would narrow the next search.
 *
 * @param {SembleToolSettings} settings
 * @param {string[]} repos
 */
function rememberRepo(settings, repos) {
  if (repos.length === 1) settings.lastRepo = repos[0]
}

/**
 * Clamp one optional integer flag into the range the CLI accepts.
 *
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clampInteger(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

/**
 * Normalize the optional `content` selection; unknown values are dropped and
 * an empty selection falls back to the configured default (code unless set).
 *
 * @param {unknown} content
 * @param {string[]} [fallback]
 * @returns {string[]}
 */
function normalizeContent(content, fallback = DEFAULT_CONTENT) {
  const requested = typeof content === 'string' ? [content] : Array.isArray(content) ? content : []
  const types = requested.filter((entry) => typeof entry === 'string' && CONTENT_TYPES.has(entry))
  return types.length === 0 ? fallback : [...new Set(types)]
}

/**
 * Shared flags for both subcommands. Order mirrors `semble search --help`:
 * positionals first, then options — argparse accepts either, and this reads
 * like the documented invocation.
 *
 * @param {{ top_k?: unknown, max_snippet_lines?: unknown, content?: unknown }} params
 * @param {string[]} [defaultContent]
 * @returns {string[]}
 */
function sharedFlags(params, defaultContent = DEFAULT_CONTENT) {
  const topK = clampInteger(params.top_k, DEFAULT_TOP_K, 1, MAX_TOP_K)
  const snippetLines = clampInteger(params.max_snippet_lines, DEFAULT_MAX_SNIPPET_LINES, 0, Number.MAX_SAFE_INTEGER)
  return [
    '-k', String(topK),
    '--max-snippet-lines', String(snippetLines),
    '--content', ...normalizeContent(params.content, defaultContent),
    '--format', 'json',
  ]
}

/**
 * Build the argv for `semble search`. The caller has already normalized
 * `repos` to at least one entry.
 *
 * @param {{ query: string, repos: string[], top_k?: unknown, max_snippet_lines?: unknown, content?: unknown }} params
 * @param {string[]} [defaultContent]
 * @returns {string[]}
 */
export function buildSearchArgs(params, defaultContent = DEFAULT_CONTENT) {
  return ['search', params.query, ...params.repos, ...sharedFlags(params, defaultContent)]
}

/**
 * Build the argv for `semble find-related`: the file path as a search result
 * showed it, its 1-indexed line, then the repositories to search.
 *
 * The CLI keys its index by **repo-relative** path, but `semble search`
 * reports hits as absolute paths, so the path is rewritten via
 * {@link repoRelativePath} before it reaches the CLI.
 *
 * @param {{ path: string, line: unknown, repos: string[], top_k?: unknown, max_snippet_lines?: unknown, content?: unknown }} params
 * @param {string[]} [defaultContent]
 * @returns {string[]}
 */
export function buildFindRelatedArgs(params, defaultContent = DEFAULT_CONTENT) {
  const line = clampInteger(params.line, 1, 1, Number.MAX_SAFE_INTEGER)
  const path = repoRelativePath(params.path, params.repos)
  return ['find-related', path, String(line), ...params.repos, ...sharedFlags(params, defaultContent)]
}

/**
 * Rewrite an absolute path that sits inside one of `repos` into its
 * repo-relative form.
 *
 * `semble search` reports hits as absolute paths while the index is keyed by
 * repo-relative path, so handing a hit straight back to `find-related` fails
 * with `No chunk found at /abs/path/lib/x.js:310`. Relative paths, paths
 * outside every repo, and git-URL repos are returned untouched.
 *
 * @param {string} path
 * @param {string[]} repos
 * @returns {string}
 */
export function repoRelativePath(path, repos) {
  if (typeof path !== 'string' || path === '' || !isAbsolutePath(path)) return path
  const normalized = toPosix(path)
  const roots = (Array.isArray(repos) ? repos : [repos])
    .filter((repo) => typeof repo === 'string' && isAbsolutePath(repo))
    .map((repo) => toPosix(repo))
    // Longest root first, so a repo nested inside another wins.
    .sort((a, b) => b.length - a.length)
  // The separator check keeps `/a/foo` from claiming `/a/foobar/x.js`.
  for (const root of roots) {
    if (normalized === root) return normalized.slice(normalized.lastIndexOf('/') + 1)
    if (normalized.startsWith(`${root}/`)) return normalized.slice(root.length + 1)
  }
  return path
}

/**
 * @param {string} path
 * @returns {boolean}
 */
function isAbsolutePath(path) {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)
}

/**
 * Normalize Windows separators to `/` and drop trailing slashes.
 *
 * @param {string} path
 * @returns {string}
 */
function toPosix(path) {
  return path.replace(/\\/g, '/').replace(/\/+$/, '')
}

/** How much of an unexpected payload to quote in an error message. */
const EXCERPT_BYTES = 200

/**
 * Quote the head of an unexpected payload, newlines collapsed, for an error.
 *
 * @param {string} text
 * @returns {string}
 */
function excerpt(text) {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= EXCERPT_BYTES ? flat : `${flat.slice(0, EXCERPT_BYTES)}…`
}

/**
 * Parse `semble --format json` output into hit records plus the repo-label map.
 *
 * Upstream adds a top-level `repos` map (label → source path) when several
 * repositories are searched in one call; a git URL's source is its temp clone,
 * which is the only way to open those hits.
 *
 * Throws an ordinary Error (never a parse crash) so a semver drift upstream
 * surfaces as a readable tool failure instead of an unhandled exception.
 *
 * @param {string} stdout
 * @returns {{ hits: { file_path: string, start_line: number | null, end_line: number | null, score: number | null, content: string }[], repos: Record<string, string> }}
 */
export function parseSearchPayload(stdout) {
  /** @type {unknown} */
  let parsed
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new Error(`semble returned output that is not JSON: ${excerpt(stdout)}`)
  }
  if (!isRecord(parsed)) {
    throw new Error(`semble returned JSON without a "results" list: ${excerpt(stdout)}`)
  }
  const repos = isRecord(parsed.repos)
    ? Object.fromEntries(Object.entries(parsed.repos).filter((entry) => typeof entry[1] === 'string'))
    : {}
  if (!Array.isArray(parsed.results)) {
    // Upstream `search` and `find-related` exit 0 with `{"error": "No results found."}`
    // or `{"error": "No related chunks found for <file>:<line>."}` on zero hits.
    if (typeof parsed.error === 'string' && /^No (?:results|related chunks) found\b/i.test(parsed.error)) {
      return { hits: [], repos: /** @type {Record<string, string>} */ (repos) }
    }
    throw new Error(`semble returned JSON without a "results" list: ${excerpt(stdout)}`)
  }
  const hits = parsed.results.flatMap((hit) => {
    if (!isRecord(hit) || typeof hit.file_path !== 'string') return []
    return [{
      file_path: hit.file_path,
      start_line: typeof hit.start_line === 'number' ? hit.start_line : null,
      end_line: typeof hit.end_line === 'number' ? hit.end_line : null,
      score: typeof hit.score === 'number' ? hit.score : null,
      content: typeof hit.content === 'string' ? hit.content : '',
    }]
  })
  return { hits, repos: /** @type {Record<string, string>} */ (repos) }
}

/**
 * Hit records only.
 *
 * @param {string} stdout
 * @returns {ReturnType<parseSearchPayload>['hits']}
 */
export function parseSearchOutput(stdout) {
  return parseSearchPayload(stdout).hits
}

/**
 * Render parsed hits the way the model should see them: one `file:line`
 * header with the similarity score, then the snippet.
 *
 * @param {string} query
 * @param {string[]} repos
 * @param {ReturnType<parseSearchOutput>} hits
 * @param {Record<string, string>} [repoMap] label → source, for multi-repo calls
 * @returns {string}
 */
export function renderHits(query, repos, hits, repoMap = {}) {
  if (hits.length === 0) {
    return [
      `No hits for "${query}" in ${repos.join(', ')}.`,
      'Search scores are rank-fusion values that stay small (~0.02) even for exactly-relevant code,',
      'so compare hits against each other, not against an absolute scale. An empty result means nothing',
      'relevant was indexed: try a behaviour phrase, or content ["all"] when the answer may live in docs or config.',
    ].join('\n')
  }

  const sources = Object.entries(repoMap)
  let header = `${hits.length} hit(s) for "${query}" in ${repos.join(', ')}:`
  if (sources.length > 0) {
    header += `\n\nSources: ${sources.map(([label, source]) => `${label} → ${source}`).join(', ')}`
  }
  const blocks = hits.map((hit) => {
    const range = hit.start_line === null ? '' : hit.end_line === null ? `:${hit.start_line}` : `:${hit.start_line}-${hit.end_line}`
    const score = hit.score === null ? '' : `  score ${hit.score.toFixed(4)}`
    const head = `${hit.file_path}${range}${score}`
    // `max_snippet_lines: 0` asks for locations only, so upstream sends no
    // content; an empty fence would read as a hit that had code.
    if (typeof hit.content !== 'string' || hit.content.trim() === '') return head
    return [head, '', '```', hit.content, '```'].join('\n')
  })
  return [header, ...blocks].join('\n\n')
}

/**
 * The model-facing parameter schema for both tools, in the raw JSON Schema
 * subset the tool registry enforces (type/oneOf/properties/required/
 * additionalProperties/items/enum plus annotations — no anyOf, no bounds).
 *
 * `repo` is string-or-list via oneOf: a single path and a list never both
 * match, so exact-one behaves like a union here.
 */

/** @type {Record<string, unknown>} */
const REPO_PROPERTY = {
  oneOf: [
    { type: 'string', description: 'Absolute repository path in the host convention (D:\\work\\repo on Windows, /home/me/repo elsewhere), or an https:// git URL. Omit it to reuse the last repository searched; a first call can take it from config.defaultRepo.' },
    { type: 'array', items: { type: 'string' }, description: 'Several repositories searched together; results are prefixed per repository and the output lists each label with its source path.' },
  ],
}

/** @type {Record<string, unknown>} */
const TOP_K_PROPERTY = { type: 'integer', description: 'Number of results, 1–100. Default 5; raise to 10–20 when the first pass misses.' }

/** @type {Record<string, unknown>} */
const MAX_SNIPPET_LINES_PROPERTY = { type: 'integer', description: 'Lines of source per result. Default 10; 0 gives locations only.' }

/** @type {Record<string, unknown>} */
const CONTENT_PROPERTY = {
  type: 'array',
  items: { type: 'string', enum: ['code', 'docs', 'config', 'all'] },
  description: 'Content types to search. Default ["code"]; use ["all"] when the answer may live in docs or config.',
}

/** @type {Record<string, unknown>} */
const SEARCH_PARAMETERS = {
  type: 'object',
  properties: {
    query: { type: 'string', description: 'What the code does, phrased as behaviour — e.g. "persist a chunk to the vector store". A single identifier or a stack trace matches poorly.' },
    repo: REPO_PROPERTY,
    top_k: TOP_K_PROPERTY,
    max_snippet_lines: MAX_SNIPPET_LINES_PROPERTY,
    content: CONTENT_PROPERTY,
  },
  required: ['query'],
  additionalProperties: false,
}

/** @type {Record<string, unknown>} */
const FIND_RELATED_PARAMETERS = {
  type: 'object',
  properties: {
    path: { type: 'string', description: 'File path as a semble_search result showed it (absolute is fine — it is rewritten to repo-relative; backslashes on Windows are kept as given).' },
    line: { type: 'integer', description: '1-indexed line number of the known location.' },
    repo: REPO_PROPERTY,
    top_k: TOP_K_PROPERTY,
    max_snippet_lines: MAX_SNIPPET_LINES_PROPERTY,
    content: CONTENT_PROPERTY,
  },
  required: ['path', 'line'],
  additionalProperties: false,
}

/**
 * Run one subcommand through the CLI and return the rendered hit text.
 *
 * @param {string[]} argv
 * @param {SembleToolSettings} settings
 * @param {{ signal?: AbortSignal }} [exec]
 * @param {{ query?: string, repos?: string[] }} [render]
 */
async function runToHits(argv, settings, exec, render = { query: '', repos: [] }) {
  const result = await runSemble(argv, {
    timeoutMs: settings.toolTimeoutMs,
    signal: exec?.signal,
    command: settings.command,
    prefix: settings.args,
    env: settings.env,
    maxConcurrent: settings.maxConcurrent,
  })
  const payload = parseOrThrow(result, argv, render.repos ?? [])
  return renderHits(render.query ?? '', render.repos ?? [], payload.hits, payload.repos)
}

/**
 * @param {import('./cli.js').RunSembleResult} result
 * @param {string[]} argv
 * @param {string[]} [searched] repositories the call resolved to, named on a
 *   non-zero exit: "No chunk found" reads like a bad path, and a stale
 *   remembered repository is the likelier cause.
 */
function parseOrThrow(result, argv, searched = []) {
  if (result.error !== undefined) {
    throw new Error([
      `The Semble CLI could not be started (${result.error}).`,
      'Install uv first: https://docs.astral.sh/uv/',
      'On Windows, if uv is installed but only a `uvx.cmd` shim is on PATH, set the plugin\'s `command` setting to `uvx.exe`.',
    ].join('\n'))
  }
  if (result.aborted === true) {
    throw new Error('The Semble call was cancelled.')
  }
  if (result.timedOut === true) {
    throw new Error([
      'semble did not finish within its time limit.',
      'The first query in a new repository also builds that repository\'s index (local chunking plus a one-time embedding-model download),',
      'which can exceed the limit on a slow link; raise `toolTimeoutMs` in the plugin settings.',
      result.stderr.trim(),
    ].filter(Boolean).join('\n'))
  }
  if (result.code !== 0) {
    const detail = [result.stdout?.trim(), result.stderr?.trim()].filter(Boolean).join('\n')
    const where = searched.length === 0 ? '' : `\nSearched: ${searched.join(', ')}`
    throw new Error(`semble ${argv[0]} exited with code ${result.code ?? 'unknown'}.${where}\n${detail}`.trim())
  }
  return parseSearchPayload(result.stdout)
}

/**
 * A tool definition shaped for the host's registry: model-facing
 * name/description/parameters, a canonical string output with a text render,
 * an `execute` body, and a cooperative `timeoutMs` ceiling shared with the
 * child-process kill timer.
 *
 * @typedef {object} SembleToolDefinition
 * @property {string} name
 * @property {string} description
 * @property {Record<string, unknown>} parameters Raw JSON Schema (registry subset).
 * @property {number} [timeoutMs]
 * @property {{ schema: Record<string, unknown>, render: (args: unknown, value: string) => Array<{ type: string, text: string }> }} output
 * @property {(args: Record<string, unknown>, exec?: { signal?: AbortSignal }) => Promise<string>} execute
 */

/**
 * Build the two native tool definitions.
 *
 * @param {SembleToolSettings} settings
 * @returns {SembleToolDefinition[]}
 */
export function createSembleTools(settings) {
  return [
    {
      name: 'semble_search',
      description:
        'Semantic code search by behaviour or concept across one or more repositories (代码语义搜索：按功能行为定位代码实现位置，返回 file:line 与代码片段). Call this FIRST for "where/how does X work" or behaviour questions whenever the prompt does not directly name an exact code identifier or file path — do NOT guess keywords to grep first. Switch to it immediately if a grep/glob/ops search returns zero hits or too much noise. Only use grep/read directly when an exact identifier (e.g. FooBar), verbatim string, or file path is already given (never guessed from concepts); if you already have a file:line and need its callers, siblings, or tests, call semble_find_related. Omit repo to reuse the last repository searched.',
      parameters: SEARCH_PARAMETERS,
      timeoutMs: settings.toolTimeoutMs,
      output: {
        schema: { type: 'string' },
        /**
         * @param {unknown} _args
         * @param {string} value
         */
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      /**
       * @param {Record<string, unknown>} args
       * @param {{ signal?: AbortSignal }} [exec]
       */
      async execute(args, exec) {
        const { query, repo, top_k: topK, max_snippet_lines: snippetLines, content } = /** @type {Record<string, unknown>} */ (args)
        if (typeof query !== 'string' || query.trim() === '') {
          throw new TypeError('query must be a non-empty behaviour phrase')
        }
        const repos = normalizeRepos(repo, settings.lastRepo ?? settings.defaultRepo)
        const argv = buildSearchArgs({ query, repos, top_k: topK, max_snippet_lines: snippetLines, content }, settings.defaultContent)
        const text = await runToHits(argv, settings, exec, { query, repos })
        rememberRepo(settings, repos)
        return text
      },
    },
    {
      name: 'semble_find_related',
      description:
        'Given one known location (a file and 1-indexed line from semble_search or read), find semantically related code across the repository (关联代码搜索：根据已知文件行号查找上下游调用、同类实现与对应测试): other implementations of the same interface, callers/callees of a function, sibling handlers, or the tests covering that logic. Call this before refactoring or editing a known location to avoid missing parallel call sites.',
      parameters: FIND_RELATED_PARAMETERS,
      timeoutMs: settings.toolTimeoutMs,
      output: {
        schema: { type: 'string' },
        /**
         * @param {unknown} _args
         * @param {string} value
         */
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      /**
       * @param {Record<string, unknown>} args
       * @param {{ signal?: AbortSignal }} [exec]
       */
      async execute(args, exec) {
        const { path, line, repo, top_k: topK, max_snippet_lines: snippetLines, content } = /** @type {Record<string, unknown>} */ (args)
        if (typeof path !== 'string' || path.trim() === '') {
          throw new TypeError('path must be the file path as a search result showed it')
        }
        const repos = normalizeRepos(repo, settings.lastRepo ?? settings.defaultRepo)
        const argv = buildFindRelatedArgs({ path, line, repos, top_k: topK, max_snippet_lines: snippetLines, content }, settings.defaultContent)
        const text = await runToHits(argv, settings, exec, { query: `related to ${path}:${line}`, repos })
        rememberRepo(settings, repos)
        return text
      },
    },
  ]
}
