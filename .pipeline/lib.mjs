// What every check shares: running programs, reading the project and collecting problems.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const running = new Set()
let stopping = false
// Children have a group of their own, so ctrl-c reaches them only through here.
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  process.on(signal, () => {
    // From here on nothing starts or finishes, so a run that was stopped can never count as passed.
    stopping = true
    const all = [...running]
    // Asked first, so a command can clean up after itself, and made to when it does not.
    for (const child of all) stopGroup(child, 'SIGTERM')
    const end = Date.now() + 5000
    setInterval(() => {
      if (running.size > 0 && Date.now() < end) return
      for (const child of all) stopGroup(child)
      process.exit(code)
    }, 50)
  })
}

// Stops a program and everything it started.
function stopGroup(child, how = 'SIGKILL') {
  try {
    process.kill(-child.pid, how)
  } catch {
    child.kill(how)
  }
}

// Returns the path of the settings a scanner gets here, in place of a project's own.
export function scannerSettings(name) {
  return fileURLToPath(new URL(`scanners/${name}`, import.meta.url))
}

// Tells whether a path is a file, following a link to one.
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    // Gone, or a link that leads nowhere.
    return false
  }
}

// Returns the folder where this machine keeps scanners and vulnerability lists, shared by all projects.
export function cacheFolder() {
  return process.env.PIPELINE_CACHE || join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'pipeline')
}

// Runs a program and resolves with its exit code and output, never rejecting on a bad exit code.
export function run(command, args = [], { cwd, env, input, timeout = 300_000, live = false } = {}) {
  return new Promise((resolve, reject) => {
    if (stopping) return
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: [input === undefined ? 'ignore' : 'pipe', live ? 'inherit' : 'pipe', live ? 'inherit' : 'pipe'], detached: true })
    running.add(child)
    let out = ''
    let err = ''
    let late = false
    // The whole group is stopped, so nothing a command started stays behind.
    const timer = setTimeout(() => { late = true; stopGroup(child) }, timeout)
    child.stdout?.setEncoding('utf8').on('data', (text) => { out += text })
    child.stderr?.setEncoding('utf8').on('data', (text) => { err += text })
    child.on('error', (error) => { clearTimeout(timer); running.delete(child); reject(new Error(`${command} could not start: ${error.message}`)) })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      running.delete(child)
      if (stopping) return
      if (late) reject(new Error(`${command} did not finish within ${Math.round(timeout / 1000)} seconds`))
      else resolve({ code: code ?? 128, signal, out, err })
    })
    if (input !== undefined) child.stdin.end(input)
  })
}

// Runs git in a folder and returns its output, or null when a failure is allowed.
export function git(root, args, { mayFail = false } = {}) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 })
  if (result.status === 0) return result.stdout
  if (mayFail) return null
  throw new Error(`git ${args[0]} failed: ${(result.stderr || result.error?.message || '').trim()}`)
}

// Splits git's zero separated list into paths.
export function paths(text) {
  return (text ?? '').split('\0').filter(Boolean)
}

// Turns a path pattern with * and ** into a regular expression for a whole path.
export function globToRegExp(glob) {
  const source = glob.split(/(\*\*\/?|\*)/).map((part) => {
    if (part === '**/') return '(?:.*/)?'
    if (part === '**') return '.*'
    if (part === '*') return '[^/]*'
    return part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
  })
  return new RegExp(`^${source.join('')}$`)
}

// Describes the project under check: its files, its settings and what this branch changes.
export function openProject(root, { base } = {}) {
  const tracked = paths(git(root, ['ls-files', '-z']))
  const untracked = paths(git(root, ['ls-files', '--others', '--exclude-standard', '-z']))
  // Git also lists files deleted a moment ago, links to folders and other repositories inside this one.
  const files = [...tracked, ...untracked].filter((path) => isFile(join(root, path)))
  const isOwnCopy = (path) => path.startsWith('.pipeline/')
  const start = base ? git(root, ['merge-base', base, 'HEAD'], { mayFail: true })?.trim() || null : null
  return {
    root,
    base,
    start,
    tracked,
    files,
    // Other repositories inside this one, which have checks of their own or none.
    inner: git(root, ['ls-files', '--stage']).split('\n').filter((line) => line.startsWith('160000 ')).map((line) => line.split('\t')[1]),
    // What the project itself wrote, without its copy of the pipeline.
    own: files.filter((path) => !isOwnCopy(path)),
    // Reads a file of the project as text.
    read: (path) => readFileSync(join(root, path), 'utf8'),
    // Tells whether the project has a file or folder.
    has: (path) => existsSync(join(root, path)),
    // Runs git in the project.
    git: (args, options) => git(root, args, options),
    // Runs a program in the project.
    run: (command, args, options = {}) => run(command, args, { cwd: root, ...options }),
  }
}

// Parses JSON a scanner printed, and says which scanner when it is not JSON.
export function parseReport(name, text, result) {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${name} gave no readable report (exit code ${result.code}). ${result.err.trim().split('\n').slice(-3).join(' ')}`)
  }
}
