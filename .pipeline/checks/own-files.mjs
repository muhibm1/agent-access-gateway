// The project's copy of the pipeline is the released one, and its settings make sense.
import { sha256 } from '../tools.mjs'
import { join } from 'node:path'

const GATE = /^run:\s*["']?node (?:\.pipeline|core)\/gate\.mjs(?: --all)?["']?\s*$/
// Each of these can leave the gate out or hide that it failed. A job that needs another one is skipped with it.
const HIDES = /^["']?(?:if|shell|defaults|needs)["']?\s*:|^["']?continue-on-error["']?\s*:\s*(?!false\s*$)|^<</

// Splits lines into the blocks that start at the indentation of the first one.
function blocks(lines) {
  const indent = (line) => /^ */.exec(line)[0].length
  const all = []
  for (const line of lines) {
    if (all.length === 0 || indent(line) <= indent(all[0][0])) all.push([line])
    else all.at(-1).push(line)
  }
  return all
}

// Returns the lines below a key among blocks, or none.
function below(all, key) {
  return all.find(([first]) => new RegExp(`^\\s*["']?${key}["']?\\s*:\\s*$`).test(first))?.slice(1) ?? []
}

// Tells whether a workflow runs the whole gate in a job that fails when the gate fails.
export function runsGate(text) {
  const lines = text.replace(/(^|\s)#.*$/gm, '').split('\n').filter((line) => line.trim())
  const top = blocks(lines)
  const hides = (all) => all.some(([first]) => HIDES.test(first.trim()))
  if (hides(top)) return false
  return blocks(below(top, 'jobs')).some((job) => {
    const parts = blocks(job.slice(1))
    if (hides(parts)) return false
    // A list may stand at the same indentation as its key.
    const at = parts.findIndex(([first]) => /^\s*steps:\s*$/.test(first))
    if (at === -1) return false
    const nested = parts[at].slice(1)
    const steps = nested.length > 0 ? blocks(nested) : parts.slice(at + 1).filter(([first]) => /^\s*- /.test(first))
    return steps.some((step) => {
      const keys = blocks(step.map((line, index) => (index === 0 ? line.replace('- ', '  ') : line)))
      return keys.some((key) => key.length === 1 && GATE.test(key[0].trim())) && !hides(keys)
    })
  })
}

export default {
  title: 'The pipeline itself',
  catches: {
    'edited-copy': 'a changed, missing or extra file in .pipeline',
    'no-gate': 'no workflow that runs the pipeline on pull requests',
    'no-updates': 'packages that nobody keeps up to date',
  },
  // Every project has these.
  applies: () => true,
  async run({ project, problem }) {
    if (project.has('.pipeline/manifest.json')) {
      const { files } = JSON.parse(project.read('.pipeline/manifest.json'))
      const here = project.files.filter((path) => path.startsWith('.pipeline/') && path !== '.pipeline/manifest.json')
      for (const [name, hash] of Object.entries(files)) {
        if (!project.has(`.pipeline/${name}`)) problem('edited-copy', `.pipeline/${name}`, 'is missing. "pipeline update" puts it back')
        else if (sha256(join(project.root, '.pipeline', name)) !== hash) problem('edited-copy', `.pipeline/${name}`, 'was edited here. Change it in the pipeline repository, so every project gets it')
      }
      for (const path of here) if (!Object.hasOwn(files, path.slice('.pipeline/'.length))) problem('edited-copy', path, 'is not part of the pipeline')
    } else if (!project.has('core/gate.mjs')) problem('edited-copy', '.pipeline/manifest.json', 'is missing, so nobody can tell whether this copy is the released one')

    const workflows = project.own.filter((path) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path))
    const gate = workflows.some((path) => {
      const text = project.read(path)
      return /\bpull_request\b/.test(text.replace(/(^|\s)#.*$/gm, '')) && runsGate(text)
    })
    if (!gate) problem('no-gate', '.github/workflows', 'has no workflow that always runs "node .pipeline/gate.mjs" on pull requests and fails with it')
    if (!project.has('.github/dependabot.yml') && !project.has('.github/dependabot.yaml')) problem('no-updates', '.github/dependabot.yml', 'is missing, so nobody hears about new versions')
  },
}
