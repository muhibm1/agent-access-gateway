#!/usr/bin/env node
// The one gate: every check this project needs, the same on every machine.
//
//   node .pipeline/gate.mjs                 everything, as before a push
//   node .pipeline/gate.mjs --quick         without the project's own commands
//   node .pipeline/gate.mjs --only secrets  one check, or several with commas
//   node .pipeline/gate.mjs --all           goes on to the commands when a check failed
//   node .pipeline/gate.mjs --live          looks at the live site instead
//   node .pipeline/gate.mjs --list          says what would run here
//
// A check that cannot run counts as failed. Nothing is skipped without a line that says so.
import { spawnSync } from 'node:child_process'
import { appendFileSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { git, globToRegExp, openProject } from './lib.mjs'
import { COMMANDS, readSettings } from './settings.mjs'
import { getTool } from './tools.mjs'

const TITLES = { install: 'Install', types: 'Types', lint: 'Lint', test: 'Tests', build: 'Build' }
// These may never be excepted: an exception for one would switch the pipeline off.
const ALWAYS = new Set(['edited-copy', 'bad-settings', 'old-exception', 'cannot-run', 'public-own-machine', 'no-gate', 'malware'])

// Loads every check, each named after its file.
export async function loadChecks() {
  const folder = new URL('checks/', import.meta.url)
  const names = readdirSync(folder).filter((name) => name.endsWith('.mjs')).sort()
  return Promise.all(names.map(async (name) => ({ name: name.slice(0, -4), ...(await import(new URL(name, folder))).default })))
}

// Runs the checks that look at files, side by side, and returns every problem they found.
export async function runChecks({ project, settings, checks, tool = getTool, today = Date.now() }) {
  const problems = []
  const notes = []
  const ran = []
  await Promise.all(checks.map(async (check) => {
    try {
      if (!check.applies(project, settings)) return
      ran.push(check.name)
      await check.run({
        project,
        settings,
        tool,
        note: (text) => notes.push(text),
        // Records one problem, which must be of a kind the check says it catches.
        problem(id, where, what, rule) {
          if (!Object.hasOwn(check.catches, id)) throw new Error(`it reported "${id}", which it does not list`)
          // A new check starts by warning, so every project has time to follow it.
          const from = check.blocksFrom?.[id]
          problems.push({ check: check.name, id, rule, where, what, warns: Boolean(from) && today < Date.parse(from), from })
        },
      })
    } catch (error) {
      problems.push({ check: check.name, id: 'cannot-run', where: check.title, what: `could not run, so it counts as failed: ${error.message}` })
    }
  }))
  return { problems, notes, ran }
}

// Takes out the problems an exception allows, and reports exceptions that are over or no longer needed.
export function applyExceptions(problems, exceptions, { ran, checks, today = Date.now() }) {
  const used = new Set()
  const left = problems.filter((one) => {
    if (ALWAYS.has(one.id)) return true
    const index = exceptions.findIndex((other) => other.id === one.id && (!other.rule || other.rule === one.rule) && (!other.where || globToRegExp(other.where).test(one.where)) && Date.parse(other.until) >= today - 86_400_000)
    if (index !== -1) used.add(index)
    return index === -1
  })
  for (const [index, one] of exceptions.entries()) {
    const owner = checks.find((check) => Object.hasOwn(check.catches, one.id))
    const name = `exceptions[${index}] (${one.id} ${one.rule ?? one.where})`
    if (ALWAYS.has(one.id)) left.push({ check: 'exceptions', id: 'old-exception', where: 'pipeline.json', what: `${name}: this may never be excepted` })
    else if (!owner && !one.id.startsWith('no-command-')) left.push({ check: 'exceptions', id: 'old-exception', where: 'pipeline.json', what: `${name}: no check reports that` })
    else if (Date.parse(one.until) < today - 86_400_000) left.push({ check: 'exceptions', id: 'old-exception', where: 'pipeline.json', what: `${name} ended on ${one.until}. Solve it, or decide again` })
    else if (!used.has(index) && ran.includes(owner?.name ?? 'commands')) left.push({ check: 'exceptions', id: 'old-exception', where: 'pipeline.json', what: `${name} is not needed any more. Remove it` })
  }
  return left
}

// Lists the commands a project of this kind must have and does not.
export function missingCommands(project, settings) {
  const commands = settings.commands ?? {}
  const has = (pattern) => project.own.some((path) => pattern.test(path))
  const missing = []
  const code = has(/\.(?:[cm]?[jt]sx?|py|rs|go|swift|kt)$/)
  if (code && !commands.test) missing.push(['test', 'has code and no tests'])
  if (has(/(?:^|\/)tsconfig[^/]*\.json$/) && !commands.types) missing.push(['types', 'is written in TypeScript and nothing checks its types'])
  if (code && !commands.lint) missing.push(['lint', 'has code and no linter'])
  if (has(/^(?:vite|next|webpack|astro)\.config\.[cm]?[jt]s$|(?:^|\/)Dockerfile$/) && !commands.build) missing.push(['build', 'is built before it ships and nothing tries that first'])
  return missing.map(([name, why]) => ({ check: 'commands', id: `no-command-${name}`, rule: name, where: 'pipeline.json', what: `the project ${why}. Name the command in "commands"` }))
}

// Runs one of the project's own commands in view, and tells whether it passed.
async function runCommand(project, title, command) {
  const { run, minutes = 20 } = typeof command === 'string' ? { run: command } : command
  console.log(`\n== ${title}: ${run}`)
  try {
    const result = await project.run('bash', ['-euo', 'pipefail', '-c', run], { live: true, timeout: minutes * 60_000, env: { PIPELINE: '1', PIPELINE_BASE: project.base ?? '' } })
    return result.code === 0 ? null : `ended with exit code ${result.code}`
  } catch (error) {
    return error.message
  }
}

// Writes the outcome where a person sees it: the terminal, and GitHub's summary page.
function report(lines) {
  console.log(lines.join('\n'))
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`)
}

// Finds what this branch is compared with: the state before the push on the main branch, otherwise the main branch.
export function findBase(root, settings, wanted) {
  const exists = (ref) => /^0*$/.test(ref ?? '') === false && git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { mayFail: true }) !== null
  if (wanted) return wanted
  const before = process.env.PIPELINE_BASE ?? ''
  // Zeros mean that the branch is new. Anything else must be here, or an edited history would be compared with itself.
  if (/[^0]/.test(before)) {
    if (!exists(before)) throw new Error(`the state to compare with (${before}) is not here. Was the history of ${settings.main} rewritten?`)
    return before
  }
  const main = `origin/${settings.main}`
  // The very first push goes to a repository without a main branch, so there is nothing to compare with.
  // A repository that has other branches only lacks this one, which is a mistake to report.
  if (exists(main)) return main
  const heads = spawnSync('git', ['ls-remote', '--heads', 'origin'], { cwd: root, encoding: 'utf8' })
  return heads.status === 0 && heads.stdout.trim() === '' ? null : main
}

// Reads the command line, runs what it asks for and returns the exit code.
async function main(args) {
  const flag = (name) => args.includes(name)
  const value = (name) => (flag(name) ? args[args.indexOf(name) + 1] : undefined)
  const root = git(process.cwd(), ['rev-parse', '--show-toplevel']).trim()
  const { settings, wrong } = readSettings(root)
  if (wrong.length > 0) {
    report(['The pipeline did not run:', ...wrong.map((one) => `- ${one}`)])
    return 1
  }
  if (flag('--live')) {
    const { checkLive } = await import('./live.mjs')
    const found = await checkLive(settings, root)
    report(found.length === 0 ? [`${settings.live} answers as it should.`] : [`${settings.live} needs attention:`, ...found.map((one) => `- ${one}`)])
    return found.length === 0 ? 0 : 1
  }

  const passedFile = resolve(root, git(root, ['rev-parse', '--git-path', 'pipeline-passed']).trim())
  rmSync(passedFile, { force: true })
  if (!process.env.CI) git(root, ['fetch', '--quiet', 'origin', settings.main], { mayFail: true })
  const base = findBase(root, settings, value('--base'))
  if (!base) console.log(`note: GitHub has no ${settings.main} yet, so nothing is compared with it`)
  const project = openProject(root, { base })
  // Read before anything runs, so a commit made meanwhile is never taken for a checked one.
  const clean = git(root, ['status', '--porcelain']).trim() === ''
  const pair = `${git(root, ['rev-parse', 'HEAD']).trim()} ${base ? (git(root, ['rev-parse', base], { mayFail: true })?.trim() ?? '') : ''}`

  const all = await loadChecks()
  const only = value('--only')?.split(',')
  const unknown = only?.filter((name) => !all.some((check) => check.name === name)) ?? []
  if (unknown.length > 0) throw new Error(`no check called ${unknown.join(', ')}. There are: ${all.map((check) => check.name).join(', ')}`)
  const checks = only ? all.filter((check) => only.includes(check.name)) : all
  if (flag('--list')) {
    for (const check of checks) console.log(`${check.applies(project, settings) ? 'runs   ' : 'not here'} ${check.name}: ${check.title}\n${Object.entries(check.catches).map(([id, what]) => `           ${id}: ${what}`).join('\n')}`)
    return 0
  }

  const started = Date.now()
  const partly = only || flag('--quick')
  // First, because the checks read what is installed, such as the license of each package.
  const install = !partly && settings.commands?.install ? await runCommand(project, TITLES.install, settings.commands.install) : null
  const { problems, notes, ran } = await runChecks({ project, settings, checks })
  if (process.env.GITHUB_EVENT_PATH) {
    // GitHub says itself whether strangers can see the repository.
    const isPrivate = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).repository?.private
    if (typeof isPrivate === 'boolean' && isPrivate === settings.public) problems.push({ check: 'settings', id: 'bad-settings', where: 'pipeline.json', what: `says "public": ${settings.public}, and GitHub says otherwise` })
  }
  if (!only) {
    problems.push(...missingCommands(project, settings))
    ran.push('commands')
  }
  const left = applyExceptions(problems, settings.exceptions ?? [], { ran, checks: all })
  const blocking = left.filter((one) => !one.warns)
  for (const check of checks) {
    if (!ran.includes(check.name)) console.log(`   not needed here: ${check.title}`)
    else console.log(`${blocking.some((one) => one.check === check.name) ? 'FAILED' : 'ok    '} ${check.title}`)
  }
  for (const text of notes) console.log(`note: ${text}`)
  for (const one of left.filter((other) => other.warns)) console.log(`warning (blocks from ${one.from}): ${one.where} ${one.what} [${one.id}]`)

  const failed = blocking.map((one) => `- **${one.where}** ${one.what} [${one.id}${one.rule ? ` ${one.rule}` : ''}]`)
  if (install) failed.unshift(`- **${TITLES.install}** ${install}`)
  const skipped = []
  if (partly) skipped.push(only ? 'every other check and the project\'s commands' : 'the project\'s commands')
  else if (failed.length > 0 && !flag('--all')) skipped.push('the project\'s commands, until the problems above are solved (--all runs them anyway)')
  else {
    const steps = [...COMMANDS.filter((name) => name !== 'install' && settings.commands?.[name]).map((name) => [TITLES[name], settings.commands[name]]), ...(settings.ownChecks ?? []).map((one) => [one.name, one])]
    for (const [title, command] of steps) {
      const wrongWith = await runCommand(project, title, command)
      if (!wrongWith) continue
      failed.push(`- **${title}** ${wrongWith}`)
      if (!flag('--all')) break
    }
  }
  const seconds = Math.round((Date.now() - started) / 1000)
  const shown = failed.length > 100 && !flag('--all') ? [...failed.slice(0, 100), `- and ${failed.length - 100} more (--all shows them)`] : failed
  const lines = failed.length > 0 ? [`\nThe pipeline found ${failed.length} problem(s) in ${seconds} seconds:`, ...shown] : [`\nThe pipeline passed in ${seconds} seconds.`]
  for (const text of skipped) lines.push(`SKIPPED: ${text}. This run does not count as passed.`)
  report(lines)
  // On GitHub a part of the gate must not look like all of it.
  if (failed.length > 0 || (process.env.GITHUB_ACTIONS && skipped.length > 0)) return 1
  // Only a complete run on committed work counts for the push.
  if (skipped.length === 0 && clean && git(root, ['status', '--porcelain']).trim() === '') writeFileSync(passedFile, `${pair}\n`)
  return 0
}

// The real path, because a gate started through a link must not quietly do nothing.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (error) {
    console.error(`The pipeline could not run, which counts as failed: ${error.message}`)
    process.exitCode = 2
  }
}
