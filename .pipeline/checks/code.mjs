// Code that is known to go wrong: security mistakes in every language the project uses.
import { fileURLToPath } from 'node:url'
import { parseReport, scannerSettings } from '../lib.mjs'

const TEST = /(?:^|\/)(?:tests?|__tests__|spec|e2e|fixtures)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:test_[^/]+|[^/]+_test|conftest)\.py$/
const UNKNOWN = /\.(?:vue|svelte|astro|go|rs|rb|php|java|kt|swift|cs|c|cc|cpp)$/
const WEB = /\.(?:[cm]?[jt]s|[jt]sx)$/
const PYTHON = /\.py$/
const DOCKER = /(?:^|\/)(?:Dockerfile(?!\.dockerignore$)[^/]*|[^/]+\.Dockerfile|Containerfile)$/
// ruff: S is security, the rest are mistakes that stop the program.
const PYTHON_RULES = 'S,E9,F63,F7,F82,B006,B017,B023,PLE'
// These fire on every use of a common call, whether it is safe or not, so nobody would read them.
const TOO_BROAD = 'S101,S108,S110,S112,S310,S311,S404,S603,S607'

// Splits a long list of files, because a command line has a limit.
function batches(list, size = 400) {
  return Array.from({ length: Math.ceil(list.length / size) }, (_, index) => list.slice(index * size, (index + 1) * size))
}

// Tells whether a file is a shell script, by its name or its first line.
function isShell(project, path) {
  if (!/\.(?:sh|bash)$/.test(path) && /\.[^/]+$/.test(path)) return false
  const start = project.read(path).slice(0, 80)
  if (/^#!.*\b(?:ba|da)?sh\b/.test(start)) return true
  return /\.(?:sh|bash)$/.test(path) && !/^#!.*\b(?:zsh|fish)\b/.test(start)
}

export default {
  title: 'Code mistakes',
  catches: {
    'risky-code': 'JavaScript and TypeScript that opens a hole, such as code built from text',
    'risky-python': 'Python that opens a hole or cannot run',
    'shell-mistake': 'a shell script that breaks on an odd file name or a failed command',
    'docker-mistake': 'a Dockerfile that builds something else tomorrow',
    'root-container': 'a container whose program may do anything inside it',
    'merge-leftover': 'a conflict somebody forgot to solve',
  },
  // Every project has files to look at.
  applies: () => true,
  async run({ project, problem, note, tool }) {
    const { own } = project
    const longLines = new Set()
    // Tells whether a finding is on a line only a build writes. It is judged where it was written.
    const isBuilt = (path, line) => {
      const long = /\.[cm]?js$/.test(path) && (project.read(path).split('\n')[line - 1] ?? '').replace(/\s+/g, ' ').length > 5000
      if (long) longLines.add(path)
      return long
    }
    const unread = Map.groupBy(own.filter((path) => UNKNOWN.test(path)), (path) => path.split('.').pop())
    if (unread.size > 0) note(`no rules here for code in ${[...unread.keys()].join(', ')}: the project's linter has to cover it`)
    if (project.inner.length > 0) note(`${project.inner.join(', ')}: another repository inside this one, not looked at`)
    const web = own.filter((path) => WEB.test(path) && !TEST.test(path))
    const python = own.filter((path) => PYTHON.test(path))
    const docker = own.filter((path) => DOCKER.test(path))
    const shell = own.filter((path) => isShell(project, path))
    const otherShells = own.filter((path) => /\.(?:sh|zsh|fish)$/.test(path) && !shell.includes(path))
    if (otherShells.length > 0) note(`${otherShells.join(', ')}: written for zsh or fish, which nothing here can check. Bash scripts are checked`)
    await Promise.all([
      ...batches(web).map(async (files) => {
        const result = await project.run(await tool('ast-grep'), ['scan', '--config', fileURLToPath(new URL('../rules/config.yml', import.meta.url)), '--json=compact', '--no-ignore', 'hidden', ...files])
        if (![0, 1].includes(result.code)) throw new Error(`ast-grep stopped: ${result.err.trim()}`)
        for (const one of parseReport('ast-grep', result.out, result)) if (!isBuilt(one.file, one.range.start.line + 1)) problem('risky-code', one.file, `line ${one.range.start.line + 1}: ${one.message}`, one.ruleId)
      }),
      ...batches(python).map(async (files) => {
        const result = await project.run(await tool('ruff'), ['check', '--isolated', '--no-cache', '--output-format', 'json', '--select', PYTHON_RULES, '--ignore', TOO_BROAD, '--force-exclude', ...files])
        if (![0, 1].includes(result.code)) throw new Error(`ruff stopped: ${result.err.trim()}`)
        for (const one of parseReport('ruff', result.out, result)) {
          const path = one.filename.replace(`${project.root}/`, '')
          // Tests use made up passwords and run programs on purpose.
          if (TEST.test(path) && (one.code ?? '').startsWith('S')) continue
          problem('risky-python', path, `line ${one.location.row}: ${one.message}`, one.code ?? 'syntax')
        }
      }),
      ...batches(shell).map(async (files) => {
        const result = await project.run(await tool('shellcheck'), ['--format', 'json1', '--norc', '--severity', 'warning', '--external-sources', ...files])
        if (![0, 1].includes(result.code)) throw new Error(`shellcheck stopped: ${result.err.trim()}`)
        for (const one of parseReport('shellcheck', result.out, result).comments) problem('shell-mistake', one.file, `line ${one.line}: ${one.message}`, `SC${one.code}`)
      }),
      ...batches(docker).map(async (files) => {
        const result = await project.run(await tool('hadolint'), ['--config', scannerSettings('hadolint.yaml'), '--format', 'json', '--failure-threshold', 'none', '--no-color', ...files])
        for (const one of parseReport('hadolint', result.out, result)) if (one.level === 'error' || one.level === 'warning') problem('docker-mistake', one.file, `line ${one.line}: ${one.message}`, one.code)
      }),
    ])
    if (longLines.size > 0) note(`findings on lines over 5000 characters, which a build wrote, are left out: ${[...longLines].join(', ')}`)
    for (const path of docker) {
      // A stage built on an earlier one keeps its user.
      const users = {}
      let user
      for (const stage of project.read(path).split(/^FROM\s+/im).slice(1)) {
        const [, from, name] = /^(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(stage) ?? []
        user = [...stage.matchAll(/^USER\s+(\S+)/gim)].pop()?.[1] ?? users[from?.toLowerCase()] ?? (/nonroot/.test(from) ? 'nonroot' : undefined)
        if (name) users[name.toLowerCase()] = user
      }
      // An image such as distroless:nonroot sets its user itself.
      if ((!user || /^(?:root|0)(?::|$)/.test(user))) problem('root-container', path, 'ends as root. Add a USER line for the program')
    }
    const marks = project.git(['grep', '-lIzE', '--untracked', '^(<{7}|>{7}) ', '--', '.', ':!.pipeline'], { mayFail: true })
    for (const path of (marks ?? '').split('\0').filter(Boolean)) problem('merge-leftover', path, 'still holds the marks of a merge conflict')
  },
}
