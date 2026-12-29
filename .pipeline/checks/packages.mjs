// Every package is known, unchanged, free to use and has no known security hole.
import { join } from 'node:path'
import { cacheFolder, parseReport, scannerSettings } from '../lib.mjs'

const LOCKS = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|poetry\.lock|uv\.lock|pdm\.lock|Pipfile\.lock|[^/]*requirements[^/]*\.txt|requirements\/[^/]+\.txt|Cargo\.lock|go\.mod|Gemfile\.lock|composer\.lock|gradle\.lockfile|Package\.resolved|pubspec\.lock)$/
const NODE_LOCKS = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock)$/
const REQUIREMENTS = /(?:^|\/)(?:[^/]*requirements[^/]*|requirements\/[^/]+)\.txt$/
const PYTHON_LOCKS = /(?:^|\/)(?:poetry|uv|pdm|Pipfile)\.lock$|(?:^|\/)(?:[^/]*requirements[^/]*|requirements\/[^/]+)\.txt$/
// Made up projects that tests read, never installed, and written requirements that are no packages.
const EXAMPLE = /(?:^|\/)(?:fixtures|__fixtures__|testdata)\/|(?:^|\/)docs?\/.*\.txt$/
// Cleared one by one: data that only a build reads, and a library that stays a separate file.
const CLEARED = { 'caniuse-lite': 'CC-BY-4.0', '@img/sharp-*': 'LGPL-3.0-or-later' }
// osv-scanner has no name of its own for these, so they are passed with one.
const KIND = (path) => (REQUIREMENTS.test(path) ? `requirements.txt:${path}` : path)
const FREE = new Set(['MIT', 'MIT-0', 'ISC', '0BSD', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'BlueOak-1.0.0', 'CC0-1.0', 'Unlicense', 'Python-2.0', 'Zlib', 'WTFPL', 'Unicode-3.0'])
// Only for tools whose code never ships.
const FREE_FOR_TOOLS = new Set([...FREE, 'MPL-2.0', 'CC-BY-4.0', 'CC-BY-3.0'])

// Returns the folder of a path, or an empty text for the top.
function folderOf(path) {
  return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
}

// Tells whether a license expression is acceptable: every AND part needs one allowed OR choice.
export function licenseAllowed(expression, allowed) {
  return expression.replace(/[()]/g, ' ').split(/\s+AND\s+/i).every((part) => part.split(/\s+OR\s+/i).some((id) => allowed.has(id.trim())))
}

// Checks where each package of an npm lockfile comes from and what its license allows.
function checkNpmLock(project, path, problem) {
  const lock = JSON.parse(project.read(path))
  if (!lock.packages) return problem('unproven-package', path, 'is written by an old npm. Run npm install with a current one', 'old-lockfile')
  for (const [place, entry] of Object.entries(lock.packages)) {
    // The project's own folders, and packages that arrive inside another one's archive.
    if (!place.includes('node_modules/') || entry.link || entry.inBundle) continue
    const name = place.replace(/^.*node_modules\//, '')
    if (!entry.resolved?.startsWith('https://registry.npmjs.org/')) problem('unproven-package', path, `${name} does not come from the npm registry`, name)
    else if (!entry.integrity?.startsWith('sha512-')) problem('unproven-package', path, `${name} has no sha512 checksum`, name)
    const license = typeof entry.license === 'string' ? entry.license : null
    // An optional package for another kind of machine often states none in the lockfile.
    if (!license && entry.optional) continue
    const installed = join(folderOf(path), place, 'package.json')
    const stated = license ?? (project.has(installed) ? JSON.parse(project.read(installed)).license : null)
    const text = typeof stated === 'string' ? stated : stated?.type
    const cleared = CLEARED[name.startsWith('@img/sharp-') ? '@img/sharp-*' : name]
    if (cleared && text?.includes(cleared)) continue
    if (!text || !licenseAllowed(text, entry.dev || entry.devOptional ? FREE_FOR_TOOLS : FREE)) problem('license', path, `${name} is under ${text ?? 'no stated license'}, which this pipeline has not cleared for a closed product`, name)
  }
}

// Finds Python requirements that do not name one exact version.
function checkRequirements(project, path, problem) {
  for (const raw of project.read(path).split('\n')) {
    const line = raw.replace(/(^|\s)#.*$/, '').trim()
    if (!line || /^(?:-r|-c|--requirement|--constraint|--hash|--require-hashes|--only-binary|--no-binary)\b/.test(line)) continue
    // The project itself, or a folder of it.
    if (/^(?:-e|--editable)?\s*\.{1,2}(?:[/[]|$)/.test(line)) continue
    const index = /^(?:-i|-f|--index-url|--extra-index-url|--find-links|--trusted-host)[=\s]+(\S+)/.exec(line)?.[1]
    if (index) {
      if (!/^https:\/\/pypi\.org\/simple\/?$/.test(index)) problem('unproven-package', path, `takes packages from ${index}`, index)
      continue
    }
    if (!/^[\w.-]+(?:\[[^\]]+\])?\s*===?\s*[^\s*,;]+(?=\s*(?:[;\\]|--hash|$))/.test(line)) problem('loose-version', path, `"${line.slice(0, 80)}" does not name one exact version`, /^[\w.-]+/.exec(line)?.[0] ?? line.slice(0, 40))
  }
}

// Checks where each package of a yarn lockfile comes from.
function checkYarnLock(project, path, problem) {
  for (const [, address] of project.read(path).matchAll(/^\s+resolved "([^"]+)"/gm)) {
    if (!/^https:\/\/registry\.(?:yarnpkg\.com|npmjs\.org)\//.test(address)) problem('unproven-package', path, `${address.split('#')[0]} is not the npm registry`, address.split('#')[0])
  }
  // Yarn 2 and later write it another way.
  for (const [, name] of project.read(path).matchAll(/^\s+resolution: "([^"]+)"/gm)) {
    if (!/@(?:npm|workspace|patch|virtual):/.test(name) || /::__archiveUrl=/.test(name)) problem('unproven-package', path, `${name} does not come from the npm registry`, name)
  }
}

export default {
  title: 'Packages',
  catches: {
    'known-hole': 'a package with a published security hole',
    malware: 'a package known to be malware',
    'no-lockfile': 'packages whose exact versions nobody wrote down',
    'loose-version': 'a Python requirement that installs whatever is newest that day',
    'unproven-package': 'a package from elsewhere than the npm registry, or without a checksum',
    'install-script': 'npm packages that may run code on this machine as they are installed',
    license: 'a package under a license a closed product may not use',
  },
  // Any file that names packages counts.
  applies: (project) => project.own.some((path) => LOCKS.test(path) || /(?:^|\/)(?:package\.json|pyproject\.toml|Cargo\.toml|Pipfile)$/.test(path)),
  async run({ project, settings, problem, note, tool }) {
    const own = project.own.filter((path) => !EXAMPLE.test(path))
    const locks = own.filter((path) => LOCKS.test(path))
    // Looks in the folder of a manifest and in every folder above it, where a workspace keeps its lockfile.
    const hasLock = (path, kind) => {
      for (let folder = folderOf(path); ; folder = folderOf(folder)) {
        if (locks.some((lock) => folderOf(lock).replace(/(?:^|\/)requirements$/, '') === folder && kind.test(lock))) return true
        if (!folder) return false
      }
    }
    for (const path of own.filter((one) => /(?:^|\/)package\.json$/.test(one))) {
      const manifest = JSON.parse(project.read(path))
      const names = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies })
      if (names.length === 0) continue
      if (!hasLock(path, NODE_LOCKS)) problem('no-lockfile', path, 'names packages but has no lockfile')
      const settingsFiles = [join(folderOf(path), '.npmrc'), '.npmrc'].filter((file) => project.has(file))
      if (!settingsFiles.some((file) => /^ignore-scripts\s*=\s*true$/m.test(project.read(file)))) problem('install-script', join(folderOf(path), '.npmrc'), 'must say ignore-scripts=true, so a hijacked package cannot run code as it is installed')
    }
    for (const path of own.filter((one) => /(?:^|\/)pyproject\.toml$/.test(one))) {
      const text = project.read(path)
      const poetry = /^\[tool\.poetry\.dependencies\]([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(text)?.[1].split('\n').some((line) => /^[\w.-]+\s*=/.test(line) && !/^python\s*=/.test(line))
      const list = /^dependencies\s*=\s*\[([\s\S]*?)\]\s*$/m.exec(text)?.[1] ?? ''
      if ((poetry || /["']/.test(list)) && !hasLock(path, PYTHON_LOCKS)) problem('no-lockfile', path, 'names packages but has no lockfile')
    }
    for (const path of own.filter((one) => /(?:^|\/)Pipfile$/.test(one))) if (/^\[(?:dev-)?packages\]\s*\n+\s*[\w"'.-]+\s*=/m.test(project.read(path)) && !hasLock(path, /Pipfile\.lock$/)) problem('no-lockfile', path, 'has no Pipfile.lock')
    for (const path of own.filter((one) => /(?:^|\/)Cargo\.toml$/.test(one))) if (!hasLock(path, /Cargo\.lock$/)) problem('no-lockfile', path, 'has no Cargo.lock')
    for (const path of locks) {
      if (/(?:package-lock|npm-shrinkwrap)\.json$/.test(path)) checkNpmLock(project, path, problem)
      if (/yarn\.lock$/.test(path)) {
        checkYarnLock(project, path, problem)
        note(`${path}: licenses are not checked for this kind of lockfile`)
      }
      if (/(?:pnpm-lock\.yaml|bun\.lock)$/.test(path)) note(`${path}: licenses and where packages come from are not checked for this kind of lockfile`)
      if (REQUIREMENTS.test(path)) checkRequirements(project, path, problem)
    }
    if (locks.length === 0) return

    // The list of holes is downloaded and compared here, so no list of packages leaves the machine.
    const scanner = await tool('osv-scanner')
    const result = await project.run(scanner, ['scan', 'source', '--offline-vulnerabilities', '--download-offline-databases', '--no-resolve', '--config', scannerSettings('osv-scanner.toml'), '--allow-no-lockfiles', '--verbosity', 'error', '--format', 'json', ...locks.flatMap((path) => ['--lockfile', KIND(path)])], { env: { OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: join(cacheFolder(), 'holes') } })
    if (![0, 1].includes(result.code)) throw new Error(`osv-scanner stopped (${result.code}): ${result.err.trim().split('\n').slice(-3).join(' ')}`)
    for (const source of parseReport('osv-scanner', result.out, result).results ?? []) {
      const where = source.source.path.replace(`${project.root}/`, '')
      for (const found of source.packages) {
        const toolOnly = (found.dependency_groups ?? []).length > 0 && found.dependency_groups.every((group) => /^(?:dev|test|lint|docs)/.test(group))
        for (const group of found.groups) {
          const entries = found.vulnerabilities.filter((one) => group.ids.includes(one.id))
          // Says only that nobody looks after the package any more.
          if (entries.length > 0 && entries.every((one) => one.affected?.some((part) => part.database_specific?.informational || part.ecosystem_specific?.informational))) continue
          const malware = group.ids.some((id) => id.startsWith('MAL-'))
          const score = Number.parseFloat(group.max_severity)
          // In a product every Rust hole counts: there Rust does the work that must not go wrong, such as encryption.
          const limit = toolOnly || settings.level === 'showcase' ? 7 : /Cargo\.lock$/.test(where) ? 0 : 4
          // One without a score has not been judged yet, so it counts.
          if (!malware && score < limit) continue
          const id = group.ids.find((one) => one.startsWith('GHSA-')) ?? group.ids[0]
          problem(malware ? 'malware' : 'known-hole', where, `${found.package.name} ${found.package.version}: ${malware ? 'malware' : `severity ${group.max_severity || 'unknown'}`}, ${entries[0]?.summary ?? 'see the advisory'} (https://osv.dev/${id})`, id)
        }
      }
    }
  },
}
