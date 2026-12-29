// Reads and checks a project's settings, pipeline.json.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const LEVELS = ['product', 'showcase']
export const COMMANDS = ['install', 'types', 'lint', 'test', 'build']
// What a product must be able to show, each a file in the project.
export const PROMISES = {
  privacyPolicy: 'what people are told about their data',
  security: 'how someone reports a security hole',
  backups: 'how data is copied and brought back',
  rollback: 'how a bad release is taken back',
}
const KEYS = ['about', 'level', 'public', 'main', 'commands', 'ownChecks', 'hosts', 'promises', 'live', 'author', 'exceptions']
const DAY = 86_400_000

// Tells whether a value is a plain object.
function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Tells whether a value is a command: a line of shell, or a line with its own time limit.
function isCommand(value) {
  return (typeof value === 'string' && value.trim() !== '') || (isObject(value) && typeof value.run === 'string' && value.run.trim() !== '' && (value.minutes === undefined || value.minutes > 0))
}

// Tells whether a text is a real date written like 2027-01-31.
function isDate(text) {
  return typeof text === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(Date.parse(text)) && new Date(text).toISOString().startsWith(text)
}

// Lists what is wrong with one exception.
function exceptionProblems(one, index, today) {
  const name = `exceptions[${index}]`
  if (!isObject(one)) return [`${name} must be an object`]
  const wrong = []
  if (typeof one.id !== 'string' || !one.id) wrong.push(`${name} must name the problem in "id"`)
  if (!one.rule && !one.where) wrong.push(`${name} must say which one, in "rule" or "where". An exception for everything is a check switched off`)
  if (['*', '**', '**/*'].includes(one.where) && !one.rule) wrong.push(`${name} covers every file. Name the files`)
  if (one.id === 'leaked-secret' && !(one.rule && one.where && !one.where.startsWith('*'))) wrong.push(`${name} must name the kind of secret in "rule" and the files in "where", starting with their folder`)
  if (['known-hole', 'license', 'unproven-package'].includes(one.id) && !one.rule) wrong.push(`${name} must name which one in "rule", or it would also cover what is found tomorrow`)
  if (typeof one.why !== 'string' || one.why.trim().length < 15) wrong.push(`${name} needs its reason in "why"`)
  if (!isDate(one.until)) wrong.push(`${name} needs an end date in "until", like 2027-03-31`)
  else if (Date.parse(one.until) > today + 366 * DAY) wrong.push(`${name} may last a year at most`)
  for (const key of Object.keys(one)) if (!['id', 'rule', 'where', 'why', 'until'].includes(key)) wrong.push(`${name} has an unknown "${key}"`)
  return wrong
}

// Lists everything wrong with a project's settings.
export function settingsProblems(settings, today = Date.now()) {
  if (!isObject(settings)) return ['pipeline.json must hold an object']
  const wrong = []
  for (const key of Object.keys(settings)) if (!KEYS.includes(key)) wrong.push(`unknown setting "${key}"`)
  if (!LEVELS.includes(settings.level)) wrong.push(`"level" must be one of ${LEVELS.join(', ')}`)
  if (typeof settings.public !== 'boolean') wrong.push('"public" must be true or false: can strangers see the repository?')
  if (typeof settings.main !== 'string' || !settings.main) wrong.push('"main" must name the main branch')
  if (settings.author !== undefined && typeof settings.author !== 'string') wrong.push('"author" must be an email address')
  if (settings.live !== undefined && !/^https:\/\/[^\s/]+$/.test(settings.live)) wrong.push('"live" must be the address of the live site, like https://example.com')
  const commands = settings.commands ?? {}
  if (!isObject(commands)) wrong.push('"commands" must be an object')
  else {
    for (const [name, value] of Object.entries(commands)) {
      if (!COMMANDS.includes(name)) wrong.push(`unknown command "${name}". Use ${COMMANDS.join(', ')}, or "ownChecks" for the rest`)
      else if (!isCommand(value)) wrong.push(`the command "${name}" is empty or has no "run"`)
    }
  }
  if (settings.ownChecks !== undefined) {
    if (!Array.isArray(settings.ownChecks)) wrong.push('"ownChecks" must be a list')
    else for (const [index, one] of settings.ownChecks.entries()) if (!isObject(one) || !one.name || !isCommand(one)) wrong.push(`ownChecks[${index}] needs a "name" and a "run"`)
  }
  if (settings.promises !== undefined && !isObject(settings.promises)) wrong.push('"promises" must be an object')
  for (const key of Object.keys(isObject(settings.promises) ? settings.promises : {})) if (!Object.hasOwn(PROMISES, key)) wrong.push(`unknown promise "${key}"`)
  if (settings.hosts !== undefined && !isObject(settings.hosts) && typeof settings.hosts !== 'string') wrong.push('"hosts" must list each address with its reason, or name the file that does')
  if (settings.exceptions !== undefined) {
    if (!Array.isArray(settings.exceptions)) wrong.push('"exceptions" must be a list')
    else wrong.push(...settings.exceptions.flatMap((one, index) => exceptionProblems(one, index, today)))
  }
  return wrong
}

// Reads pipeline.json, or explains why it cannot.
export function readSettings(root) {
  const path = join(root, 'pipeline.json')
  if (!existsSync(path)) return { settings: null, wrong: ['pipeline.json is missing. "pipeline add" writes it'] }
  try {
    const settings = JSON.parse(readFileSync(path, 'utf8'))
    return { settings, wrong: settingsProblems(settings) }
  } catch (error) {
    return { settings: null, wrong: [`pipeline.json cannot be read: ${error.message}`] }
  }
}
