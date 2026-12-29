// A change that makes the checks weaker says why, in the message of its commit.
//
//   Checks-changed: <what is checked differently now, and why that is fine>
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const PIPELINE = [/^\.pipeline\/|^pipeline\.json$/, /^\.github\//, /(?:^|\/)(?:tsconfig[^/]*\.json|biome\.jsonc?|setup\.cfg|tox\.ini|mypy\.ini|clippy\.toml|audit\.toml|\.gitattributes|\.gitleaks[^/]*|\.npmrc|\.hadolint\.ya?ml|\.shellcheckrc|(?:vitest|jest|playwright)\.config\.[cm]?[jt]s|pytest\.ini|\.oxlintrc\.json|eslint\.config\.[cm]?[jt]s|\.eslintrc[^/]*|ruff\.toml|osv-scanner\.toml|zizmor\.ya?ml|actionlint\.ya?ml)$/]
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:test_[^/]+|[^/]+_test)\.(?:py|go)$|(?:^|\/)tests?\/.+\.(?:rs|[cm]?[jt]sx?|py)$/
const TEST = /(?:^|[^.\w])(?:it|test)(?:\.each|\.for)?\s*[(`]|#\[(?:tokio::)?test\]|^\s*(?:async\s+)?def\s+test_|^func\s+Test/gm
const SKIPPED = /\b(?:it|test|describe)\.(?:skip|skipIf|runIf|todo|only|fails)\b|\bcontext\.skip\(|#\[ignore|@?pytest\.(?:mark\.(?:skip|skipif|xfail)|skip)\b|@unittest\.skip|\bt\.Skip\(/g
const SILENCED = /(?:ox|es)lint-disable|@ts-(?:ignore|expect-error|nocheck)|zizmor:\s*ignore|gitleaks:allow|shellcheck\s+disable|hadolint\s+(?:global\s+)?ignore|biome-ignore|ast-grep-ignore|#!?\[allow\(|#\s*(?:ruff:\s*|flake8:\s*)?(?:noqa|nosec|type:\s*ignore)/g
const CODE = /\.(?:[cm]?[jt]sx?|rs|sh|ya?ml|sql|toml|py|go|vue|svelte|json)$|(?:^|\/)[^/.]+$|(?:^|\/)Dockerfile[^/]*$/

// Counts how often a pattern appears in a text.
function count(text, pattern) {
  return text.match(pattern)?.length ?? 0
}

// Tells whether a workflow changed only in which version of an action it pins, as a weekly update does.
function onlyPins(was, is) {
  const withoutPins = (text) => text.replace(/(uses:\s*[\w./-]+)@[0-9a-f]{40}\b.*$/gm, '$1')
  return was !== '' && withoutPins(was) === withoutPins(is)
}

// Returns the commands of a package.json as text, or nothing when it cannot be read.
function commandsOf(text) {
  try {
    return JSON.stringify(JSON.parse(text || '{}').scripts ?? {})
  } catch {
    return ''
  }
}

export default {
  title: 'Weaker checks have a written reason',
  catches: {
    'no-reason': 'a removed or skipped test, a silenced warning or a pipeline edit without a word about why',
  },
  // Every project has a history.
  applies: () => true,
  async run({ project, settings, problem, note }) {
    if (!project.base) return
    const { start } = project
    if (!start) throw new Error(`the main branch (${project.base}) is not here to compare with. Fetch it first`)
    // Its first pull request brings the whole pipeline in, which is reason enough.
    if (project.git(['cat-file', '-e', `${start}:pipeline.json`], { mayFail: true }) === null) return
    const list = (args) => project.git(args).split('\0').filter(Boolean)
    const changed = list(['diff', '--name-only', '--no-renames', '-z', start, '--'])
    const untracked = list(['ls-files', '--others', '--exclude-standard', '-z'])
    const open = new Set([...untracked, ...list(['diff', '--name-only', '--no-renames', '-z', 'HEAD', '--'])])
    const commits = project.git(['log', '--format=%H%x1f%B%x1e', `${start}..HEAD`]).split('\x1e').map((entry) => entry.trim().split('\x1f')).filter(([hash]) => hash)
    const reasons = commits.filter(([, message]) => /^Checks-changed:[ \t]*\S.{14,}/m.test(message))

    // A script the settings name decides what is checked as much as they do.
    const called = JSON.stringify([settings.commands ?? {}, settings.ownChecks ?? []])
    const scripts = new Set([...called.matchAll(/[\w./-]+\.(?:sh|[cm]?js|ts|py)\b/g)].map(([name]) => name.replace(/^\.\//, '')))

    for (const path of [...changed, ...untracked]) {
      const was = project.git(['show', `${start}:${path}`], { mayFail: true }) ?? ''
      const is = project.files.includes(path) ? readFileSync(join(project.root, path), 'utf8') : ''
      const why = []
      if ((PIPELINE.some((pattern) => pattern.test(path)) || scripts.has(path)) && !(path.startsWith('.github/') && onlyPins(was, is))) why.push('decides what is checked')
      if (/(?:^|\/)package\.json$/.test(path) && was && commandsOf(was) !== commandsOf(is)) why.push('changes the commands')
      if (TEST_FILE.test(path)) {
        const lost = count(was, TEST) - count(is, TEST)
        if (lost > 0) why.push(`has ${lost} test(s) fewer`)
        if (count(is, SKIPPED) > count(was, SKIPPED)) why.push('skips or limits more tests')
      }
      if (CODE.test(path) && count(is, SILENCED) > count(was, SILENCED)) why.push('silences a warning')
      if (why.length === 0) continue
      if (open.has(path)) {
        note(`${path} ${why.join(' and ')}: its commit will need a "Checks-changed:" line`)
        continue
      }
      // The reason may come in the commit that makes the change or in a later one.
      const last = project.git(['log', '-1', '--format=%H', `${start}..HEAD`, '--', path]).trim()
      const explained = reasons.some(([hash]) => project.git(['merge-base', '--is-ancestor', last, hash], { mayFail: true }) !== null)
      if (!explained) problem('no-reason', path, `${why.join(' and ')}. Say why in the commit message: "Checks-changed: <what, and why that is fine>"`)
    }
  },
}
