// GitHub's workflow files have no mistakes, no security holes, and use the right machines.
import { parseReport, scannerSettings } from '../lib.mjs'

const HOSTED = /^(?:ubuntu|macos|windows)-[\w.-]+$/

// Removes quotes and spaces around a value.
function bare(text) {
  return text.trim().replace(/^["']|["']$/g, '').trim()
}

// Lists every value a key has anywhere in a workflow, written on one line or as a list below it.
function valuesOf(text, key) {
  const found = []
  for (const [, same, below] of text.matchAll(new RegExp(`(?:^|[\\s{,])["']?${key}["']?[ \\t]*:[ \\t]*(?:(\\[[^\\]]*\\]|(?:\\$\\{\\{[^\\n]*?\\}\\}|[^\\s,}])(?:\\$\\{\\{[^\\n]*?\\}\\}|[^\\n,}])*)|((?:\\n[ \\t]*-[ \\t]+[^\\n]*)*))`, 'g'))) {
    if (same?.trim()) found.push(...same.replace(/^\[|\]$/g, '').split(','))
    else if (below) found.push(...below.trim().split('\n').map((line) => line.replace(/^\s*-\s+/, '')))
    else found.push('')
  }
  return found.map(bare)
}

// Lists the machines of a workflow that are not GitHub's, and those nobody can tell from the file.
export function machines(text) {
  const foreign = new Set()
  const unclear = new Set()
  for (const value of valuesOf(text, 'runs-on')) {
    const matrix = /^\$\{\{\s*matrix\.(?:[\w-]+\.)*([\w-]+)\s*\}\}$/.exec(value)
    // Of "condition && 'one' || 'other'", either can be the machine.
    const choice = /^\$\{\{(?:(?!&&|\|\|).)*&&\s*'([^']+)'\s*\|\|\s*'([^']+)'\s*\}\}$/.exec(value)
    const names = matrix ? valuesOf(text, matrix[1]) : choice ? choice.slice(1) : [value]
    if (names.length === 0 || (matrix && /\b(?:matrix|include)["']?:\s*\$\{\{/.test(text))) unclear.add(value)
    for (const name of names) {
      if (HOSTED.test(name)) continue
      if (name === '' || name.includes('${{') || name.startsWith('*')) unclear.add(name || 'a group or a list written another way')
      else foreign.add(name)
    }
  }
  if (/(?<![\w.-])self-hosted(?![\w.-])/.test(text.replace(/(^|\s)#.*$/gm, ''))) foreign.add('self-hosted')
  // A workflow of another repository chooses its machines there, out of sight.
  for (const [, other] of text.matchAll(/uses:\s*["']?([\w.-]+\/[\w.-]+\/\.github\/workflows\/[^\s"']+)/g)) unclear.add(other)
  return { foreign, unclear }
}

export default {
  title: 'GitHub workflows',
  catches: {
    'workflow-mistake': 'a workflow file GitHub would misread',
    'workflow-hole': 'a workflow a stranger could abuse, such as an action that is not pinned',
    'public-own-machine': 'a public project that runs on our own machine, where any stranger could run code',
    'unclear-machine': 'a public project whose workflow does not say which machine it runs on',
  },
  // Only projects with GitHub files have these.
  applies: (project) => project.own.some((path) => /^\.github\/.+\.ya?ml$/.test(path)),
  async run({ project, settings, problem, tool }) {
    const files = project.own.filter((path) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path))
    if (files.length > 0) {
      const [actionlint, shellcheck] = await Promise.all([tool('actionlint'), tool('shellcheck')])
      const result = await project.run(actionlint, ['-config-file', scannerSettings('actionlint.yaml'), '-format', '{{json .}}', '-shellcheck', shellcheck, '-pyflakes', '', ...files])
      if (![0, 1].includes(result.code)) throw new Error(`actionlint stopped: ${result.err.trim()}`)
      for (const one of parseReport('actionlint', result.out || '[]', result) ?? []) {
        // GitHub's own way to name an action in this repository, which zizmor asks for and actionlint 1 does not know.
        if (/^specifying action "\$\/\S+" in invalid format/.test(one.message)) continue
        // Our own machine has a name actionlint cannot know.
        if (one.kind !== 'runner-label') problem('workflow-mistake', one.filepath, `line ${one.line}: ${one.message}`, one.kind)
        else if (settings.public) problem('public-own-machine', one.filepath, `line ${one.line} runs on a machine that is not GitHub's`)
      }
    }
    const zizmor = await tool('zizmor')
    const result = await project.run(zizmor, ['--offline', '--no-config', '--quiet', '--no-exit-codes', '--format', 'json-v1', '.github'])
    if (result.code !== 0) throw new Error(`zizmor stopped: ${result.err.trim()}`)
    for (const one of parseReport('zizmor', result.out, result)) {
      if (one.ignored) continue
      const place = one.locations.find((spot) => spot.symbolic.kind === 'Primary') ?? one.locations[0]
      const file = place.symbolic.key.Local?.given_path ?? place.symbolic.key.Local?.verbatim_path ?? '.github'
      problem('workflow-hole', file, `line ${(place.concrete?.location.start_point.row ?? 0) + 1}: ${one.desc} (${one.url})`, one.ident)
    }
    if (settings.public) {
      for (const path of files) {
        const text = project.read(path).replace(/(^|\s)#.*$/gm, '')
        const { foreign, unclear } = machines(text)
        for (const name of foreign) problem('public-own-machine', path, `runs on "${name}". A public project uses GitHub's machines only, like ubuntu-24.04`)
        for (const name of unclear) problem('unclear-machine', path, `does not say which machine it runs on: ${name}`, name)
      }
    }
  },
}
