// No key or password in the project, its history included, and no private file.
import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseReport, scannerSettings } from '../lib.mjs'

const PRIVATE = [
  [/(?:^|\/)\.env(?:\.(?!(?:[^/]+\.)?(?:example|sample|template|dist)$)[^/]+)?$/, 'holds settings for one machine, often with passwords'],
  [/(?:^|\/)id_(?:rsa|dsa|ecdsa|ed25519)$|\.(?:p12|pfx|jks|keystore|mobileprovision)$/, 'is a private key'],
  [/\.(?:dump|bak)$|(?:^|\/)(?:dump|backup)[^/]*\.sql(?:\.gz)?$/, 'looks like a copy of a database'],
  [/(?:^|\/)\.(?:npmrc|pypirc|netrc)$/, 'holds a sign-in', /_authToken|_password|password\s*[=:]|_auth\s*=/],
  [/\.(?:pem|key)$/, 'is a private key', /PRIVATE KEY/],
]
const BIG = 20 * 1024 * 1024

export default {
  title: 'Leaked secrets',
  catches: {
    'leaked-secret': 'a key or password in a file, or anywhere in the history',
    'private-file': 'a file that must never be shared: .env, private keys, database copies',
    'env-not-ignored': 'a project where git would accept a .env file',
    'huge-file': 'a file over 20 MB, which stays in the history for good',
  },
  // Every project can leak.
  applies: () => true,
  async run({ project, problem, tool }) {
    if (project.git(['rev-parse', '--is-shallow-repository']).trim() === 'true') throw new Error('only part of the history is here, so an old leak would be missed. Fetch it all: git fetch --unshallow')
    const gitleaks = await tool('gitleaks')
    const folder = mkdtempSync(join(tmpdir(), 'secrets-'))
    try {
      // The branch's whole history, then edits that are not committed yet, staged or not.
      // Merges are compared with their first parent, and every file counts as text, whatever .gitattributes says.
      const scans = [['--log-opts=--diff-merges=first-parent --text --no-color --no-ext-diff --no-textconv HEAD'], ['--pre-commit'], ['--staged']]
      // A person's own git colors would hide everything from the scanner.
      const count = Number(process.env.GIT_CONFIG_COUNT ?? 0)
      const own = [['color.ui', 'false'], ['color.diff', 'false'], ['log.showRoot', 'true'], ['diff.external', '']]
      const env = Object.fromEntries([['GIT_CONFIG_COUNT', String(count + own.length)], ...own.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${count + index}`, key], [`GIT_CONFIG_VALUE_${count + index}`, value]])])
      const found = new Map()
      await Promise.all(scans.map(async (flags, index) => {
        const report = join(folder, `${index}.json`)
        const result = await project.run(gitleaks, ['git', '--redact', '--no-banner', '--no-color', '--log-level', 'info', '--exit-code', '3', '--config', scannerSettings('gitleaks.toml'), '--gitleaks-ignore-path', scannerSettings('none'), '--ignore-gitleaks-allow', '--report-format', 'json', '--report-path', report, ...flags, '.'], { env })
        if (![0, 3].includes(result.code)) throw new Error(`gitleaks stopped: ${result.err.trim()}`)
        if (index === 0 && !/scanned ~[1-9]/.test(result.err)) throw new Error('gitleaks looked at nothing in the history')
        for (const leak of parseReport('gitleaks', readFileSync(report, 'utf8'), result)) found.set(`${leak.File}:${leak.StartLine}:${leak.RuleID}`, leak)
      }))
      // One line for each file and kind, because one bad data file can hold thousands.
      const groups = Map.groupBy(found.values(), (leak) => `${leak.File}\0${leak.RuleID}`)
      for (const [leak, ...more] of groups.values()) problem('leaked-secret', leak.File, `line ${leak.StartLine}${leak.Commit ? ` in commit ${leak.Commit.slice(0, 8)}` : ''}${more.length > 0 ? ` and ${more.length} more places` : ''}: looks like a secret. Make the key useless first, then remove it`, leak.RuleID)
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
    for (const path of project.tracked.filter((one) => project.has(one))) {
      const reason = PRIVATE.find(([pattern, , inside]) => pattern.test(path) && (!inside || inside.test(project.read(path))))
      if (reason) problem('private-file', path, `${reason[1]} and must not be in git`)
      else if (lstatSync(join(project.root, path)).size > BIG) problem('huge-file', path, 'is over 20 MB')
    }
    if (project.git(['check-ignore', '--no-index', '.env'], { mayFail: true }) === null) problem('env-not-ignored', '.gitignore', 'does not keep .env out of git')
  },
}
