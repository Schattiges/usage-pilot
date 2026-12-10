// Project memory: a short map of the project in CLAUDE.md, which every chat
// starts with, and a memory folder beside it for what is read only when needed
// (an index of every folder and source file, where tools are installed, notes).
// Claude then goes straight to a file instead of searching for it.
//
// The map is built from the files themselves, with no model call, and from what
// past chats in the project touched: the files read and edited most, the
// commands that worked. Nothing here leaves the machine.

import { basename, dayKey } from './fmt'

export const START = '<!-- usage-pilot:memory:start -->'
export const END = '<!-- usage-pilot:memory:end -->'

const MAX_DEPTH = 6
const MAX_DIRS = 400
const MAX_FILES = 6_000
/** How many source files the index describes, and how much of each is read for it. */
const MAX_INDEXED = 200
const HEAD_BYTES = 24 * 1024
const MAX_SYMBOLS = 16
/** The most the index file holds, in characters: it is read whole when it is needed. */
const INDEX_LIMIT = 60_000
const CHARS_PER_TOKEN = 3.6

export type Entry = { name: string; kind: string; size: number }
/** Lists a folder by its path relative to the project root ('' is the root). */
export type Lister = (dir: string) => Promise<readonly Entry[]>
/** Reads the first `length` bytes of a file by its path relative to the project root. */
export type HeadReader = (path: string, length: number) => Promise<string>
/** Runs a command and answers its output, or undefined where it cannot run. */
export type Runner = (argv: readonly string[]) => Promise<{ exitCode: number; stdout: string; stderr: string } | undefined>

export type Found = { path: string; size: number }
export type Walked = { files: Found[]; dirs: string[]; isCut: boolean }

export type Command = { run: string; what: string }
export type Indexed = { path: string; about: string; symbols: string[] }
export type Tool = { name: string; path: string; version: string }

export type ProjectMap = {
  name: string
  at: number
  stack: string[]
  commands: Command[]
  keyFiles: { path: string; what: string }[]
  walked: Walked
  indexed: Indexed[]
}

// ------------------------------------------------------------ what is left out

const SKIP_DIRS = new Set([
  'node_modules',
  'bower_components',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  'coverage',
  '__pycache__',
  'venv',
  'env',
  'Pods',
  'DerivedData',
  'obj',
  'site-packages',
  'tmp',
  'temp',
  'logs',
])
/** Hidden folders worth a look: the rest (.git, .venv, .next, caches) are left out. */
const KEEP_HIDDEN = new Set(['.github', '.claude-plugin', '.devcontainer', '.husky'])
const SKIP_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])
const LOCKFILES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'bun.lock',
  'Cargo.lock',
  'poetry.lock',
  'uv.lock',
  'Pipfile.lock',
  'composer.lock',
  'Gemfile.lock',
  'go.sum',
  'flake.lock',
])

export type Ignore = { names: Set<string>; paths: string[]; exts: Set<string> }

/** The plain entries of a .gitignore: folder and file names, paths from the root, and `*.ext`. */
export function parseIgnore(text: string): Ignore {
  const ignore: Ignore = { names: new Set(), paths: [], exts: new Set() }
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line.startsWith('!')) continue
    const ext = /^\*\.([A-Za-z0-9]+)$/.exec(line)
    if (ext?.[1]) {
      ignore.exts.add(ext[1].toLowerCase())
      continue
    }
    if (/[*?[\]]/.test(line)) continue
    const plain = line.replace(/^\/+|\/+$/g, '')
    if (!plain) continue
    if (plain.includes('/')) ignore.paths.push(plain)
    else ignore.names.add(plain)
  }

  return ignore
}

const extOf = (name: string): string => {
  const dot = name.lastIndexOf('.')

  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

const depthOf = (path: string): number => path.split('/').length

// ------------------------------------------------------------ the walk

/** Lists the project breadth first, shallow folders before deep ones, within fixed bounds. */
export async function walk(list: Lister, ignore: Ignore, memoryFolder: string): Promise<Walked> {
  const files: Found[] = []
  const dirs: string[] = []
  let isCut = false
  let level = ['']
  const isSkipped = (name: string, path: string, isDir: boolean): boolean => {
    if (ignore.names.has(name) || ignore.paths.includes(path) || path === memoryFolder) return true
    if (isDir) return SKIP_DIRS.has(name) || (name.startsWith('.') && !KEEP_HIDDEN.has(name))

    return SKIP_FILES.has(name) || ignore.exts.has(extOf(name))
  }
  for (let depth = 0; depth <= MAX_DEPTH && level.length > 0; depth++) {
    const next: string[] = []
    for (let i = 0; i < level.length; i += 16) {
      if (dirs.length >= MAX_DIRS || files.length >= MAX_FILES) {
        isCut = true
        break
      }
      const batch = level.slice(i, i + 16)
      const listed = await Promise.all(batch.map(dir => list(dir).catch(() => undefined)))
      batch.forEach((dir, at) => {
        const entries = listed[at]
        if (!entries) return
        if (dir) dirs.push(dir)
        for (const e of [...entries].sort((a, b) => (a.name < b.name ? -1 : 1))) {
          const path = dir ? `${dir}/${e.name}` : e.name
          if (e.kind === 'dir') {
            if (!isSkipped(e.name, path, true)) next.push(path)
          } else if (e.kind === 'file' && !isSkipped(e.name, path, false)) {
            files.push({ path, size: e.size })
          }
        }
      })
    }
    if (depth === MAX_DEPTH && next.length > 0) isCut = true
    level = next
  }

  return { files, dirs, isCut }
}

// ------------------------------------------------------------ stack and commands

type Manifest = { stack: string[]; commands: Command[] }

const has = (files: ReadonlySet<string>, ...names: string[]) => names.some(n => files.has(n))

const SCRIPT_ORDER = ['dev', 'start', 'build', 'test', 'lint', 'typecheck', 'check', 'format']
const SCRIPT_WHAT: Record<string, string> = {
  dev: 'run in development',
  start: 'run',
  build: 'build',
  test: 'test',
  lint: 'lint',
  typecheck: 'type-check',
  check: 'check',
  format: 'format',
}

const FRAMEWORKS: readonly (readonly [RegExp, string])[] = [
  [/^next$/, 'Next.js'],
  [/^react$/, 'React'],
  [/^vue$/, 'Vue'],
  [/^nuxt$/, 'Nuxt'],
  [/^svelte$/, 'Svelte'],
  [/^@angular\/core$/, 'Angular'],
  [/^astro$/, 'Astro'],
  [/^express$/, 'Express'],
  [/^fastify$/, 'Fastify'],
  [/^@nestjs\/core$/, 'NestJS'],
  [/^electron$/, 'Electron'],
  [/^vite$/, 'Vite'],
  [/^tailwindcss$/, 'Tailwind'],
  [/^vitest$/, 'Vitest'],
  [/^jest$/, 'Jest'],
  [/^@playwright\/test$/, 'Playwright'],
]

function fromPackageJson(text: string, root: ReadonlySet<string>): Manifest {
  let pkg: { scripts?: Record<string, unknown>; dependencies?: object; devDependencies?: object; workspaces?: unknown }
  try {
    pkg = JSON.parse(text) as typeof pkg
  } catch {
    return { stack: ['Node'], commands: [] }
  }
  const pm = has(root, 'pnpm-lock.yaml') ? 'pnpm' : has(root, 'yarn.lock') ? 'yarn' : has(root, 'bun.lockb', 'bun.lock') ? 'bun' : 'npm'
  const deps = Object.keys({ ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) })
  const stack = [has(root, 'tsconfig.json') || deps.includes('typescript') ? 'TypeScript' : 'JavaScript', `Node (${pm})`]
  for (const [re, label] of FRAMEWORKS) if (deps.some(d => re.test(d))) stack.push(label)
  if (pkg.workspaces) stack.push('workspaces')
  const scripts = Object.keys(pkg.scripts ?? {}).filter(name => !/^(pre|post)/.test(name))
  const ordered = [...SCRIPT_ORDER.filter(s => scripts.includes(s)), ...scripts.filter(s => !SCRIPT_ORDER.includes(s))]
  const commands = ordered.slice(0, 10).map(name => ({
    run: (name === 'test' || name === 'start') && pm !== 'bun' ? `${pm} ${name}` : `${pm} run ${name}`,
    what: SCRIPT_WHAT[name] ?? name,
  }))

  return { stack, commands }
}

function fromPython(texts: ReadonlyMap<string, string>, root: ReadonlySet<string>, hasTests: boolean): Manifest {
  const all = [texts.get('pyproject.toml'), texts.get('requirements.txt'), texts.get('Pipfile'), texts.get('setup.py')]
    .filter(Boolean)
    .join('\n')
    .toLowerCase()
  const pm = has(root, 'uv.lock') ? 'uv' : has(root, 'poetry.lock') ? 'poetry' : has(root, 'Pipfile') ? 'pipenv' : 'pip'
  const run = pm === 'pip' ? '' : `${pm} run `
  const stack = [`Python (${pm})`]
  for (const [word, label] of [['django', 'Django'], ['fastapi', 'FastAPI'], ['flask', 'Flask']] as const) {
    if (all.includes(word)) stack.push(label)
  }
  const commands: Command[] = []
  if (has(root, 'manage.py')) commands.push({ run: `${run}python manage.py runserver`, what: 'run' })
  if (all.includes('pytest') || hasTests) commands.push({ run: `${run}pytest`, what: 'test' })
  if (all.includes('ruff')) commands.push({ run: `${run}ruff check .`, what: 'lint' })
  if (all.includes('mypy')) commands.push({ run: `${run}mypy .`, what: 'type-check' })

  return { stack, commands }
}

/** The targets of a Makefile or the recipes of a justfile, by name. */
export function targetsOf(text: string): string[] {
  const names: string[] = []
  for (const line of text.split('\n')) {
    const m = /^([A-Za-z0-9][\w.-]*)(?:\s+[\w+*-]+)*\s*:(?!=)/.exec(line)
    const name = m?.[1]
    if (name && !names.includes(name)) names.push(name)
  }

  return names.slice(0, 10)
}

/** What the project is built with and how it is built, tested and run, read from its own files. */
export function detect(walked: Walked, texts: ReadonlyMap<string, string>): Manifest {
  const root = new Set(walked.files.filter(f => !f.path.includes('/')).map(f => f.path))
  const top = new Set(walked.dirs.filter(d => !d.includes('/')))
  const hasTests = top.has('tests') || top.has('test')
  const stack: string[] = []
  const commands: Command[] = []
  const take = (m: Manifest) => {
    for (const s of m.stack) if (!stack.includes(s)) stack.push(s)
    for (const c of m.commands) if (!commands.some(x => x.run === c.run)) commands.push(c)
  }
  const pkg = texts.get('package.json')
  if (pkg !== undefined) take(fromPackageJson(pkg, root))
  if (has(root, 'deno.json', 'deno.jsonc')) take({ stack: ['Deno'], commands: [] })
  if (has(root, 'pyproject.toml', 'requirements.txt', 'setup.py', 'Pipfile')) take(fromPython(texts, root, hasTests))
  if (has(root, 'Cargo.toml')) {
    const run = walked.files.some(f => f.path === 'src/main.rs') ? [{ run: 'cargo run', what: 'run' }] : []
    take({ stack: ['Rust (cargo)'], commands: [{ run: 'cargo build', what: 'build' }, { run: 'cargo test', what: 'test' }, ...run] })
  }
  if (has(root, 'go.mod')) {
    take({ stack: ['Go'], commands: [{ run: 'go build ./...', what: 'build' }, { run: 'go test ./...', what: 'test' }] })
  }
  if (has(root, 'pom.xml')) {
    take({ stack: ['Java (Maven)'], commands: [{ run: 'mvn package', what: 'build' }, { run: 'mvn test', what: 'test' }] })
  }
  if (has(root, 'build.gradle', 'build.gradle.kts')) {
    const gradle = has(root, 'gradlew') ? './gradlew' : 'gradle'
    take({
      stack: [has(root, 'build.gradle.kts') ? 'Kotlin/Java (Gradle)' : 'Java (Gradle)'],
      commands: [{ run: `${gradle} build`, what: 'build' }, { run: `${gradle} test`, what: 'test' }],
    })
  }
  if ([...root].some(f => /\.(sln|csproj|fsproj)$/.test(f))) {
    take({ stack: ['.NET'], commands: [{ run: 'dotnet build', what: 'build' }, { run: 'dotnet test', what: 'test' }] })
  }
  if (has(root, 'Gemfile')) take({ stack: ['Ruby (bundler)'], commands: [] })
  if (has(root, 'composer.json')) take({ stack: ['PHP (composer)'], commands: [] })
  if (has(root, 'mix.exs')) take({ stack: ['Elixir (mix)'], commands: [{ run: 'mix test', what: 'test' }] })
  if (has(root, 'pubspec.yaml')) take({ stack: ['Dart/Flutter'], commands: [{ run: 'flutter test', what: 'test' }] })
  if (has(root, 'Package.swift')) {
    take({ stack: ['Swift (SwiftPM)'], commands: [{ run: 'swift build', what: 'build' }, { run: 'swift test', what: 'test' }] })
  }
  if (has(root, 'CMakeLists.txt')) take({ stack: ['C/C++ (CMake)'], commands: [] })
  if (walked.files.some(f => f.path === '.claude-plugin/plugin.json')) {
    const tests = walked.files.some(f => /\.test\.[cm]?[jt]sx?$/.test(f.path))
    take({
      stack: ['Claude Code plugin'],
      commands: [{ run: 'claude plugin validate .', what: 'validate' }, ...(tests ? [{ run: 'claude plugin test .', what: 'test' }] : [])],
    })
  }
  const make = texts.get('Makefile')
  if (make !== undefined) take({ stack: [], commands: targetsOf(make).map(t => ({ run: `make ${t}`, what: t })) })
  const just = texts.get('justfile')
  if (just !== undefined) take({ stack: [], commands: targetsOf(just).map(t => ({ run: `just ${t}`, what: t })) })
  if (has(root, 'Dockerfile', 'docker-compose.yml', 'docker-compose.yaml', 'compose.yaml', 'compose.yml')) stack.push('Docker')

  const counts = new Map<string, number>()
  const count = (label: string | undefined) => {
    if (label) counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const most = () => [...counts].sort((a, b) => b[1] - a[1]).map(([label]) => label)
  for (const f of walked.files) count(LANGUAGE[extOf(f.path)])
  const language = most()[0]
  // The language most files are written in, where no manifest has named one.
  const named = Object.values(LANGUAGE)
  if (language && !stack.some(s => named.some(l => s === l || s.startsWith(`${l} `) || s.startsWith(`${l}/`)))) stack.unshift(language)
  if (stack.length === 0) {
    // No code at all: say what the files mostly are.
    for (const f of walked.files) count(KIND[extOf(f.path)])
    stack.push(...most().slice(0, 3))
  }

  return { stack, commands: commands.slice(0, 12) }
}

/** The files `detect` reads, where the project has them. */
export const MANIFESTS = ['package.json', 'pyproject.toml', 'requirements.txt', 'setup.py', 'Pipfile', 'Makefile', 'justfile']

// ------------------------------------------------------------ files worth naming

const LANGUAGE: Record<string, string> = {
  ts: 'TypeScript',
  tsx: 'TypeScript',
  mts: 'TypeScript',
  cts: 'TypeScript',
  js: 'JavaScript',
  jsx: 'JavaScript',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  py: 'Python',
  rs: 'Rust',
  go: 'Go',
  java: 'Java',
  kt: 'Kotlin',
  cs: 'C#',
  rb: 'Ruby',
  php: 'PHP',
  swift: 'Swift',
  c: 'C',
  h: 'C',
  cpp: 'C++',
  cc: 'C++',
  hpp: 'C++',
  dart: 'Dart',
  ex: 'Elixir',
  exs: 'Elixir',
  scala: 'Scala',
  lua: 'Lua',
  sh: 'Shell',
  bash: 'Shell',
  ps1: 'PowerShell',
  sql: 'SQL',
  vue: 'Vue',
  svelte: 'Svelte',
}

/** What a folder without code mostly holds. */
const KIND: Record<string, string> = {
  md: 'Markdown notes',
  txt: 'text files',
  pdf: 'PDFs',
  jpg: 'images',
  jpeg: 'images',
  png: 'images',
  tif: 'images',
  tiff: 'images',
  csv: 'CSV data',
  json: 'JSON data',
  xlsx: 'spreadsheets',
  docx: 'Word documents',
  html: 'HTML pages',
  ged: 'GEDCOM family trees',
}

const DIR_ROLE: Record<string, string> = {
  src: 'source',
  lib: 'library code',
  app: 'the app',
  test: 'tests',
  tests: 'tests',
  __tests__: 'tests',
  spec: 'tests',
  e2e: 'end-to-end tests',
  docs: 'documentation',
  doc: 'documentation',
  scripts: 'scripts',
  bin: 'executables',
  tools: 'tools',
  examples: 'examples',
  public: 'static files',
  static: 'static files',
  assets: 'assets',
  migrations: 'database migrations',
  config: 'configuration',
  types: 'type declarations',
  hooks: 'hooks',
  components: 'UI components',
  pages: 'pages',
  api: 'API',
  cmd: 'entry points',
  internal: 'internal packages',
  pkg: 'packages',
  packages: 'workspace packages',
  '.github': 'CI and GitHub settings',
}

const KEY_FILES: readonly (readonly [RegExp, string])[] = [
  [/^readme(\.\w+)?$/i, 'what the project is'],
  [/^contributing(\.\w+)?$/i, 'how to contribute'],
  [/^changelog(\.\w+)?$/i, 'what changed'],
  [/^package\.json$/, 'scripts and dependencies'],
  [/^pyproject\.toml$/, 'project settings and dependencies'],
  [/^requirements\.txt$/, 'dependencies'],
  [/^Cargo\.toml$/, 'crate and dependencies'],
  [/^go\.mod$/, 'module and dependencies'],
  [/^(pom\.xml|build\.gradle(\.kts)?)$/, 'build and dependencies'],
  [/^Makefile$|^justfile$/, 'task runner'],
  [/^Dockerfile$|^(docker-)?compose\.ya?ml$/, 'containers'],
  [/^tsconfig\.json$/, 'TypeScript settings'],
  [/^(vite|next|nuxt|astro|svelte|webpack|rollup)\.config\.\w+$/, 'build settings'],
  [/^\.env\.example$/, 'the environment variables it needs'],
  [/^\.claude-plugin\/plugin\.json$/, 'plugin manifest'],
  [/^\.github\/workflows\/[^/]+\.ya?ml$/, 'CI'],
  [/^(src\/)?(main|index|app|server|cli)\.\w+$/, 'entry point'],
  [/^manage\.py$/, 'Django entry point'],
  [/^cmd\/[^/]+\/main\.go$/, 'entry point'],
  [/^src\/(main|lib)\.rs$/, 'entry point'],
]

export function keyFilesOf(walked: Walked): { path: string; what: string }[] {
  const out: { path: string; what: string }[] = []
  for (const [re, what] of KEY_FILES) {
    for (const f of walked.files) {
      if (out.length >= 14) return out
      const isSource = what !== 'entry point' || LANGUAGE[extOf(f.path)] !== undefined
      if (re.test(f.path) && isSource && !out.some(o => o.path === f.path)) out.push({ path: f.path, what })
    }
  }

  return out
}

// ------------------------------------------------------------ the index of source files

const EXPORTED_JS =
  /^export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|enum|type|const|let|var|namespace)\s+([A-Za-z_$][\w$]*)/gm
const PLAIN_JS = /^(?:async\s+)?(?:function\*?|class)\s+([A-Za-z_$][\w$]*)/gm
const TYPED =
  /^\s*(?:(?:public|internal|open|abstract|final|sealed|static|data|partial|private|protected)\s+)*(?:class|interface|enum|record|object|struct|protocol|trait)\s+([A-Z]\w*)/gm

const SYMBOLS: Record<string, RegExp[]> = {
  TypeScript: [EXPORTED_JS, PLAIN_JS],
  JavaScript: [EXPORTED_JS, PLAIN_JS],
  Vue: [EXPORTED_JS],
  Svelte: [EXPORTED_JS],
  Python: [/^(?:async\s+)?(?:def|class)\s+([A-Za-z]\w*)/gm],
  Go: [/^(?:func\s+(?:\([^)]*\)\s*)?|type\s+)([A-Z]\w*)/gm],
  Rust: [/^\s*pub(?:\([^)]*\))?\s+(?:async\s+|unsafe\s+|const\s+)*(?:fn|struct|enum|trait|mod|type|static)\s+([A-Za-z_]\w*)/gm],
  Java: [TYPED],
  Kotlin: [TYPED, /^(?:(?:public|internal|suspend|inline)\s+)*fun\s+(?:<[^>]*>\s*)?([a-z]\w*)/gm],
  'C#': [TYPED],
  Scala: [TYPED],
  Swift: [TYPED, /^(?:(?:public|internal|open)\s+)*func\s+([a-z]\w*)/gm],
  Dart: [TYPED],
  Ruby: [/^\s*(?:class|module)\s+([A-Z][\w:]*)/gm, /^def\s+(?:self\.)?([a-z_]\w*[?!]?)/gm],
  PHP: [/^\s*(?:abstract\s+|final\s+)*(?:class|interface|trait|enum)\s+(\w+)/gm, /^function\s+(\w+)/gm],
  Elixir: [/^\s*defmodule\s+([A-Z][\w.]*)/gm],
  Shell: [/^(?:function\s+)?([A-Za-z_]\w*)\s*\(\)/gm],
  Lua: [/^(?:local\s+)?function\s+([\w.:]+)/gm],
}

/** What a source file declares at its top level, in the order it declares them. */
export function symbolsOf(text: string, language: string): string[] {
  const found: string[] = []
  for (const re of SYMBOLS[language] ?? []) {
    re.lastIndex = 0
    for (const m of text.matchAll(re)) {
      const name = m[1]
      if (name && !found.includes(name)) found.push(name)
    }
    // JavaScript: what a module exports says more than its helpers.
    if (found.length > 0 && re === EXPORTED_JS) break
  }

  return found.length > MAX_SYMBOLS ? [...found.slice(0, MAX_SYMBOLS), '…'] : found
}

const NOISE = /copyright|licen[sc]e|spdx|eslint|prettier|@ts-|coding[:=]|vim:|generated|do not edit|pragma|noqa|shellcheck/i

/** A file's own first words about itself: its leading comment, or a document's first heading. */
export function aboutOf(text: string, ext: string): string {
  const lines = text.split('\n').slice(0, 40)
  if (ext === 'md' || ext === 'mdx') {
    const heading = lines.find(l => /^#\s+\S/.test(l))

    return heading ? clip(heading.replace(/^#\s+/, '')) : ''
  }
  let isDocstring = false
  let said = ''
  let taken = 0
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith('#!') || /^(['"])use \w+\1;?$/.test(line) || line === '<?php') continue
    let words: string
    if (isDocstring) {
      if (/^("""|''')/.test(line)) break
      words = line.replace(/("""|''')$/, '').trim()
    } else {
      const doc = /^[rRuU]?("""|''')(.*)$/.exec(line)
      if (doc) {
        isDocstring = true
        words = (doc[2] ?? '').replace(/("""|''')$/, '').trim()
      } else {
        const comment = /^(?:\/\/+!?|\/\*+!?|\*+(?!\/)|#(?!include|define|if|pragma|region)|--|;;|<!--)\s?(.*)$/.exec(line)
        if (!comment) break
        words = (comment[1] ?? '').replace(/\*\/$|-->$/, '').trim()
      }
    }
    if (!words || /^[-=*#/\\_~ ]+$/.test(words) || words.startsWith('@')) {
      if (said) break
      continue
    }
    if (NOISE.test(words)) return ''
    said = said ? `${said} ${words}` : words
    // A sentence that runs over the line's end is read to its full stop, three lines at most.
    if (/[.!?:]$/.test(words) || ++taken >= 3) break
  }
  const sentence = /^(.*?[.!?])(\s|$)/.exec(said)?.[1] ?? said

  return clip(sentence.length >= 20 ? sentence : said)
}

function clip(text: string, max = 140): string {
  const flat = text.replace(/\s+/g, ' ').replace(/[`|]/g, "'").trim()

  return flat.length > max ? flat.slice(0, max - 1).trimEnd() + '…' : flat
}

/** The files the index describes: source files and documents, the shallowest first. */
export function indexable(walked: Walked): Found[] {
  return walked.files
    .filter(f => {
      const ext = extOf(f.path)

      return (LANGUAGE[ext] !== undefined || ext === 'md' || ext === 'mdx') && f.size > 0 && !LOCKFILES.has(basename(f.path))
    })
    .sort((a, b) => depthOf(a.path) - depthOf(b.path) || (a.path < b.path ? -1 : 1))
    .slice(0, MAX_INDEXED)
}

export async function indexFiles(read: HeadReader, files: readonly Found[]): Promise<Indexed[]> {
  const out: Indexed[] = []
  for (let i = 0; i < files.length; i += 12) {
    const batch = files.slice(i, i + 12)
    const heads = await Promise.all(batch.map(f => read(f.path, Math.min(f.size, HEAD_BYTES)).catch(() => undefined)))
    batch.forEach((f, at) => {
      const head = heads[at]
      if (head === undefined) return
      const ext = extOf(f.path)
      const language = LANGUAGE[ext]
      out.push({ path: f.path, about: aboutOf(head, ext), symbols: language ? symbolsOf(head, language) : [] })
    })
  }

  return out
}

/** Reads the project into a map. Only `list` and `read` touch the disk. */
export async function mapProject(list: Lister, read: HeadReader, name: string, memoryFolder: string, now: number): Promise<ProjectMap> {
  const ignore = parseIgnore(await read('.gitignore', 16 * 1024).catch(() => ''))
  const walked = await walk(list, ignore, memoryFolder)
  const rootFiles = new Set(walked.files.filter(f => !f.path.includes('/')).map(f => f.path))
  const texts = new Map<string, string>()
  for (const file of MANIFESTS) {
    if (!rootFiles.has(file)) continue
    const text = await read(file, 256 * 1024).catch(() => undefined)
    if (text !== undefined) texts.set(file, text)
  }
  const { stack, commands } = detect(walked, texts)
  const indexed = await indexFiles(read, indexable(walked))

  return { name, at: now, stack, commands, keyFiles: keyFilesOf(walked), walked, indexed }
}

// ------------------------------------------------------------ what past chats touched

/**
 * What chats in one project used, counted as it happens, with no model call:
 * files as [reads, edits, last day], commands that worked as [runs, last day],
 * tools run from a full path as [runs, last day]. Days count from 1970.
 */
export type Learned = {
  files: Record<string, number[]>
  cmds: Record<string, number[]>
  tools: Record<string, number[]>
  /** The last day anything was added. */
  last: number
}

export const emptyLearned = (): Learned => ({ files: {}, cmds: {}, tools: {}, last: 0 })

export function asLearned(stored: unknown): Learned {
  const l = stored as Partial<Learned> | undefined
  const table = (x: unknown): Record<string, number[]> => {
    const out: Record<string, number[]> = {}
    if (typeof x !== 'object' || x === null) return out
    for (const [key, v] of Object.entries(x)) {
      if (Array.isArray(v) && v.every(n => typeof n === 'number' && Number.isFinite(n))) out[key] = v as number[]
    }

    return out
  }

  return { files: table(l?.files), cmds: table(l?.cmds), tools: table(l?.tools), last: Number(l?.last) || 0 }
}

const flat = (path: string) => path.replace(/\\/g, '/')

/** A path under `root` as the project names it, or undefined outside it. */
export function relativeTo(root: string, path: string): string | undefined {
  const base = flat(root).replace(/\/+$/, '')
  const full = flat(path)
  if (!/^(\/|[A-Za-z]:\/)/.test(full)) return full.replace(/^\.\//, '') || undefined
  // A drive's letter and a Windows path's case do not tell two files apart.
  const isWindows = /^[A-Za-z]:\//.test(base)
  const same = isWindows ? full.toLowerCase().startsWith(base.toLowerCase() + '/') : full.startsWith(base + '/')

  return same ? full.slice(base.length + 1) : undefined
}

const RUNNERS =
  /^(npm|pnpm|yarn|bun|npx|node|deno|python3?|py|uv|poetry|pipenv|pytest|cargo|go|make|just|mvn|gradle|\.\/gradlew|dotnet|composer|php|bundle|rake|mix|flutter|dart|swift|claude|docker|tsc|eslint|vitest|jest|ruff|mypy|cmake|ctest)$/
const WORTH = /\b(test|tests|pytest|jest|vitest|spec|build|compile|lint|eslint|ruff|clippy|check|typecheck|tsc|mypy|format|fmt|dev|start|serve|run|validate|migrate)\b/
/** Tools every machine has on its path: naming where they are helps nobody. */
const COMMON_BIN = /^(\/usr\/(local\/)?s?bin|\/s?bin|\/opt\/homebrew\/bin)\//

/** The first word of a command, a quoted path with spaces kept whole. */
function firstWord(command: string): string {
  const m = /^\s*(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(command)

  return m?.[1] ?? m?.[2] ?? m?.[3] ?? ''
}

export type Call = { tool: string; path?: string; command?: string; isError: boolean }

/** Adds one to column `at` of a row of `counts` counters followed by the day. */
const bump = (table: Record<string, number[]>, key: string, at: number, counts: number, day: number) => {
  const row = table[key] ?? Array.from({ length: counts + 1 }, () => 0)
  row[at] = (row[at] ?? 0) + 1
  row[counts] = day
  table[key] = row
}

/** Counts one finished tool call. Answers whether anything was learned from it. */
export function observe(l: Learned, call: Call, root: string, home: string, memoryFolder: string, day: number): boolean {
  if (call.isError) return false
  if (call.path && (call.tool === 'Read' || call.tool === 'Edit' || call.tool === 'Write' || call.tool === 'NotebookEdit')) {
    const rel = relativeTo(root, call.path)
    if (!rel || rel.startsWith('../') || rel.startsWith(`${memoryFolder}/`) || /(^|\/)CLAUDE\.md$/.test(rel)) return false
    bump(l.files, rel, call.tool === 'Read' ? 0 : 1, 2, day)
    l.last = day

    return true
  }
  if (call.tool !== 'Bash' || !call.command) return false
  // `cd <somewhere> &&` in front says where, not what.
  const command = call.command.trim().replace(/^cd\s+("[^"]*"|'[^']*'|\S+)\s*&&\s*/, '')
  if (command.includes('\n') || command.length > 140) return false
  const word = firstWord(command)
  const tool = flat(word)
  let isLearned = false
  const isOutside = tool.startsWith('~/') || (/^(\/|[A-Za-z]:\/)/.test(tool) && relativeTo(root, tool) === undefined)
  if (isOutside && !COMMON_BIN.test(tool)) {
    const base = flat(home).replace(/\/+$/, '')
    const shown = base && tool.toLowerCase().startsWith(base.toLowerCase() + '/') ? `~${tool.slice(base.length)}` : tool
    bump(l.tools, shown, 0, 1, day)
    isLearned = true
  }
  if (RUNNERS.test(word) && WORTH.test(command) && !/[|;<>`$]|&&|\|\|/.test(command)) {
    bump(l.cmds, command.replace(/\s+/g, ' '), 0, 1, day)
    isLearned = true
  }
  if (isLearned) l.last = day

  return isLearned
}

const score = (row: number[]) => (row[0] ?? 0) + 3 * (row[1] ?? 0)

/** Forgets what has not been used for 90 days and keeps the most used of the rest. */
export function prune(l: Learned, day: number): Learned {
  const keep = (table: Record<string, number[]>, most: number, by: (row: number[]) => number) =>
    Object.fromEntries(
      Object.entries(table)
        .filter(([, row]) => (row[row.length - 1] ?? 0) > day - 90)
        .sort(([, a], [, b]) => by(b) - by(a))
        .slice(0, most),
    )

  return { files: keep(l.files, 60, score), cmds: keep(l.cmds, 20, r => r[0] ?? 0), tools: keep(l.tools, 12, r => r[0] ?? 0), last: l.last }
}

/** The files chats came back to: touched at least three times, edits counting triple. */
export function topFiles(l: Learned, most: number): string[] {
  return Object.entries(l.files)
    .filter(([, row]) => score(row) >= 3)
    .sort(([, a], [, b]) => score(b) - score(a))
    .slice(0, most)
    .map(([path]) => path)
}

/** The commands that worked at least twice. */
export function topCommands(l: Learned, most: number): string[] {
  return Object.entries(l.cmds)
    .filter(([, row]) => (row[0] ?? 0) >= 2)
    .sort(([, a], [, b]) => (b[0] ?? 0) - (a[0] ?? 0))
    .slice(0, most)
    .map(([command]) => command)
}

// ------------------------------------------------------------ where tools are

/** The tools a stack needs, by the names a shell finds them under. */
export function toolsFor(stack: readonly string[]): string[] {
  const all = stack.join(' ')
  const out = ['git']
  const add = (...names: string[]) => out.push(...names.filter(n => !out.includes(n)))
  if (/Node|TypeScript|JavaScript/.test(all)) add('node', /pnpm/.test(all) ? 'pnpm' : /yarn/.test(all) ? 'yarn' : /bun/.test(all) ? 'bun' : 'npm')
  if (/Deno/.test(all)) add('deno')
  if (/Python/.test(all)) add('python3', 'python', /\(uv\)/.test(all) ? 'uv' : /poetry/.test(all) ? 'poetry' : 'pip')
  if (/Rust/.test(all)) add('cargo', 'rustc')
  if (/\bGo\b/.test(all)) add('go')
  if (/Java|Kotlin/.test(all)) add('java', /Maven/.test(all) ? 'mvn' : 'gradle')
  if (/\.NET/.test(all)) add('dotnet')
  if (/Ruby/.test(all)) add('ruby', 'bundle')
  if (/PHP/.test(all)) add('php', 'composer')
  if (/Docker/.test(all)) add('docker')
  if (/Claude Code plugin/.test(all)) add('claude')
  if (/CMake/.test(all)) add('cmake')
  if (/Flutter/.test(all)) add('flutter')

  return out
}

const VERSION_ARGS: Record<string, string[]> = { go: ['version'], java: ['-version'] }

/** Where each tool is on this machine and which version, for those that are installed. */
export async function locate(run: Runner, names: readonly string[], isWindows: boolean): Promise<Tool[]> {
  const found = await Promise.all(
    names.map(async (name): Promise<Tool | undefined> => {
      const where = await run([isWindows ? 'where' : 'which', name])
      const path = where?.exitCode === 0 ? (where.stdout.split('\n')[0] ?? '').trim() : ''
      if (!path) return undefined
      const said = await run([name, ...(VERSION_ARGS[name] ?? ['--version'])])
      // Some tools say their version on standard error (java); one that fails says nothing worth keeping.
      const line = said?.exitCode === 0 ? ((said.stdout || said.stderr).split('\n').find(l => l.trim()) ?? '').trim() : ''

      return { name, path: flat(path), version: clip(line, 60) }
    }),
  )

  return found.filter((t): t is Tool => t !== undefined)
}

// ------------------------------------------------------------ the files written

const extsOf = (files: readonly Found[]): string => {
  const counts = new Map<string, number>()
  for (const f of files) {
    const ext = extOf(f.path)
    if (ext) counts.set(ext, (counts.get(ext) ?? 0) + 1)
  }

  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([ext]) => `.${ext}`)
    .join(' ')
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const code = (text: string) => `\`${text.replace(/`/g, "'")}\``

export type Shown = { folder: string; learned: Learned; hasTools: boolean; hasHandoff: boolean }

/** The part of CLAUDE.md every chat starts with: short, since every request re-reads it. */
export function renderBlock(map: ProjectMap, shown: Shown): string {
  const { walked } = map
  const top = walked.dirs.filter(d => !d.includes('/'))
  const layout = top.slice(0, 14).map(dir => {
    const inside = walked.files.filter(f => f.path.startsWith(`${dir}/`))
    const children = walked.dirs.filter(d => d.startsWith(`${dir}/`) && depthOf(d) === 2).map(d => `${basename(d)}/`)
    const role = DIR_ROLE[dir]
    const exts = extsOf(inside)

    return (
      `  - ${code(`${dir}/`)} ${plural(inside.length, 'file')}${exts ? ` (${exts})` : ''}` +
      (role ? `: ${role}` : '') +
      (children.length ? ` · holds ${children.slice(0, 6).join(' ')}${children.length > 6 ? ' …' : ''}` : '')
    )
  })
  const seen = topCommands(shown.learned, 4).filter(c => !map.commands.some(m => m.run === c))
  const commands = [...map.commands.slice(0, 8).map(c => `${code(c.run)} (${c.what})`), ...seen.map(c => `${code(c)} (worked before)`)]
  const often = topFiles(shown.learned, 8)
  const lines = [
    START,
    '## Project memory',
    '',
    `Kept by the Usage Pilot plugin, written ${dayKey(map.at)}; \`/map\` refreshes it. Look here before searching the project.`,
    '',
    map.stack.length ? `- **Stack:** ${map.stack.join(' · ')}` : '',
    commands.length ? `- **Commands:** ${commands.join(' · ')}` : '',
    layout.length ? `- **Layout** (${plural(walked.files.length, 'file')}${walked.isCut ? ', more not listed' : ''}):` : '',
    ...layout,
    top.length > 14 ? `  - … and ${top.length - 14} more folders, in ${code(`${shown.folder}/index.md`)}` : '',
    map.keyFiles.length ? `- **Key files:** ${map.keyFiles.slice(0, 10).map(k => `${code(k.path)} (${k.what})`).join(' · ')}` : '',
    often.length ? `- **Worked on most:** ${often.map(code).join(' · ')}` : '',
    '- **More, read only when you need it:**',
    `  - ${code(`${shown.folder}/index.md`)}: every folder, and each source file with what it defines. Read it to find where something is, instead of searching.`,
    shown.hasTools ? `  - ${code(`${shown.folder}/tools.md`)}: where the tools are installed on each machine.` : '',
    `  - ${code(`${shown.folder}/notes.md`)}: decisions, conventions and gotchas. Add a line when you learn something a later chat would have to find out again.`,
    shown.hasHandoff ? `  - ${code(`${shown.folder}/handoff.md`)}: where the last chat that wrote a handoff left off (it names its date).` : '',
    END,
  ]

  return lines.filter((line, i) => line !== '' || i === 2 || i === 4).join('\n')
}

/** The index: every folder with what is in it, and each source file with what it says and defines. */
export function renderIndex(map: ProjectMap): string {
  const { walked } = map
  const folder = (dir: string): string => {
    const inside = walked.files.filter(f => (dir ? f.path.startsWith(`${dir}/`) && depthOf(f.path) === depthOf(dir) + 1 : !f.path.includes('/')))
    if (inside.length === 0) return ''
    const names = inside.slice(0, 10).map(f => basename(f.path))
    const more = inside.length > names.length ? `, … ${inside.length - names.length} more (${extsOf(inside)})` : ''

    return `- ${code(dir ? `${dir}/` : './')} (${inside.length}): ${names.join(', ')}${more}`
  }
  const head = [
    `# Project index: ${map.name}`,
    '',
    `Written by the Usage Pilot plugin on ${dayKey(map.at)} from ${plural(walked.files.length, 'file')}` +
      `${walked.isCut ? ' (a large project: deep or late folders are not listed)' : ''}. \`/map\` writes it again, so keep your own notes in notes.md.`,
    '',
    '## Folders',
    '',
    ...['', ...walked.dirs].map(folder).filter(Boolean),
  ]
  const described = map.indexed.filter(f => f.about || f.symbols.length > 0)
  const entry = (f: Indexed) => {
    const about = f.about && !/[.!?…]$/.test(f.about) ? `${f.about}.` : f.about
    const defines = f.symbols.length ? `Defines ${f.symbols.join(', ')}${f.symbols.at(-1) === '…' ? '' : '.'}` : ''

    return `- ${code(f.path)}: ${[about, defines].filter(Boolean).join(' ')}`
  }
  const lines = [...head]
  if (described.length > 0) lines.push('', '## Files', '')
  let size = lines.join('\n').length
  let left = described.length
  for (const f of described) {
    const line = entry(f)
    if (size + line.length > INDEX_LIMIT) break
    lines.push(line)
    size += line.length + 1
    left -= 1
  }
  if (left > 0) lines.push(`- … and ${left} more files.`)

  return lines.join('\n') + '\n'
}

export const NOTES = `# Project notes

What a new chat would otherwise have to find out again: decisions and why, conventions, gotchas, where things are that the index does not say. One line each, newest last. Claude adds to this file; so can you.

`

/** One machine's part of tools.md. */
export function toolsSection(device: string, os: string, tools: readonly Tool[], learned: Learned, day: string): string {
  const seen = Object.entries(learned.tools)
    .sort(([, a], [, b]) => (b[0] ?? 0) - (a[0] ?? 0))
    .slice(0, 10)
    .map(([path, row]) => `- ${code(path)} (run ${row[0] ?? 0}×)`)

  return [
    `## ${device}${os ? ` (${os})` : ''}`,
    '',
    `Checked ${day}.`,
    '',
    ...(tools.length ? ['| Tool | Path | Version |', '|---|---|---|', ...tools.map(t => `| ${t.name} | ${code(t.path)} | ${t.version.replace(/\|/g, '/')} |`)] : []),
    ...(seen.length ? ['', 'Run from a full path in past chats:', ...seen] : []),
    '',
  ].join('\n')
}

const TOOLS_HEAD = `# Where the tools are

The tools this project uses and where each machine has them, so nobody has to look for them. Written by the Usage Pilot plugin (\`/map\`): one section per machine, and each machine rewrites only its own.

`

/** tools.md with this machine's section replaced, the other machines' kept. */
export function placeTools(existing: string | undefined, device: string, section: string): string {
  const text = existing ?? ''
  const at = text.search(/^## /m)
  const head = (at < 0 ? text : text.slice(0, at)).trim() || TOOLS_HEAD.trim()
  const others = (at < 0 ? [] : text.slice(at).split(/\n(?=## )/)).filter(s => {
    const title = (s.split('\n')[0] ?? '').replace(/^## /, '').trim()

    return title !== device && !title.startsWith(`${device} (`)
  })

  return [head, section.trim(), ...others.map(s => s.trim())].join('\n\n') + '\n'
}

// ------------------------------------------------------------ CLAUDE.md

/** The memory block of a CLAUDE.md, or undefined where it has none. */
export function blockOf(text: string): string | undefined {
  const from = text.indexOf(START)
  const to = text.indexOf(END, from + START.length)

  return from >= 0 && to > from ? text.slice(from, to + END.length) : undefined
}

/** CLAUDE.md with the memory block put in: over the old block, else after what is there. */
export function placeBlock(existing: string | undefined, block: string, name: string): string {
  if (existing === undefined || existing.trim() === '') return `# ${name}\n\n${block}\n`
  const old = blockOf(existing)
  if (old !== undefined) return existing.replace(old, () => block)

  return `${existing.replace(/\s+$/, '')}\n\n${block}\n`
}

/** CLAUDE.md without the memory block; empty where the block was all it held. */
export function removeBlock(existing: string, name: string): string {
  const old = blockOf(existing)
  if (old === undefined) return existing
  const rest = existing.replace(old, () => '').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '')

  return rest === '' || rest === `# ${name}` ? '' : `${rest}\n`
}

/** The day a block says it was written, in ms, or undefined. */
export function blockDate(block: string): number | undefined {
  const m = /written (\d{4}-\d{2}-\d{2})/.exec(block)
  const t = m?.[1] ? Date.parse(`${m[1]}T12:00:00`) : NaN

  return Number.isFinite(t) ? t : undefined
}

/** Whether two blocks say the same but for the day they were written. */
export function isSameBlock(a: string, b: string): boolean {
  const plain = (text: string) => text.replace(/written \d{4}-\d{2}-\d{2}/, '')

  return plain(a) === plain(b)
}

export function tokensOf(text: string): number {
  return Math.round(text.length / CHARS_PER_TOKEN)
}

/** The prompt that has Claude fill the notes, sent only when the person asks for it. */
export function notesPrompt(folder: string): string {
  return (
    `Read ${folder}/index.md, then the few files it shows to be central. Add to ${folder}/notes.md, as short lines: ` +
    'how the project is put together (which file does what, and how they call each other), its conventions, ' +
    'what must not be broken, and anything that took you a search to find. Do not repeat what CLAUDE.md or the index already say. ' +
    'Keep it under 40 lines.'
  )
}
