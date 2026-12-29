// Gets a scanner at its pinned version, checked against its pinned SHA-256 each time a run uses it.
//
// tools.json holds the versions and hashes. A scanner is downloaded once per machine and shared
// by all projects. The weekly run (src/scanners.mjs) proposes newer versions.
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { cacheFolder, run } from './lib.mjs'

export const TOOLS = JSON.parse(readFileSync(new URL('tools.json', import.meta.url), 'utf8'))
const waiting = new Map()

// Returns the SHA-256 of a file.
export function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

// Finds a program by name in an unpacked folder, however deep.
export function findProgram(folder, name) {
  for (const entry of readdirSync(folder, { recursive: true })) {
    if (entry.split('/').pop() === name && statSync(join(folder, entry)).isFile()) return join(folder, entry)
  }
  return null
}

// Unpacks an archive into a folder, whichever kind it is.
export async function unpack(archive, folder) {
  const [command, args] = archive.endsWith('.zip') ? ['unzip', ['-q', '-o', archive, '-d', folder]] : ['tar', ['-xf', archive, '-C', folder]]
  const result = await run(command, args)
  if (result.code !== 0) throw new Error(`${command} could not unpack ${archive}: ${result.err.trim()}`)
}

// Downloads a scanner, compares its hash and puts it in place.
async function install(name, tool, target) {
  const platform = `${process.platform}-${process.arch}`
  const file = tool.files[platform]
  if (!file) throw new Error(`${name} has no pinned download for ${platform}`)
  const fileName = file.name.replaceAll('{version}', tool.version)
  const url = tool.url.replaceAll('{version}', tool.version).replace('{name}', fileName)
  mkdirSync(join(target, '..'), { recursive: true })
  const folder = mkdtempSync(join(target, '..', 'new-'))
  try {
    const archive = join(folder, fileName)
    const got = await run('curl', ['--proto', '=https', '--tlsv1.2', '--silent', '--show-error', '--fail', '--location', '--retry', '3', '--output', archive, url])
    if (got.code !== 0) throw new Error(`${name} ${tool.version} could not be downloaded: ${got.err.trim()}`)
    if (sha256(archive) !== file.sha256) throw new Error(`${name} ${tool.version}: the download is not the file this pipeline pins`)
    let program = archive
    if (tool.inside) {
      const unpacked = join(folder, 'unpacked')
      mkdirSync(unpacked)
      await unpack(archive, unpacked)
      program = findProgram(unpacked, tool.inside.split('/').pop())
      if (!program) throw new Error(`${name} ${tool.version}: the archive holds no ${tool.inside}`)
    }
    if (sha256(program) !== file.program) throw new Error(`${name} ${tool.version}: the program is not the one this pipeline pins`)
    chmodSync(program, 0o755)
    renameSync(program, target)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

// Returns the path of a scanner, installing it first when this machine does not have it.
export function getTool(name) {
  const tool = TOOLS[name]
  if (!tool) throw new Error(`no scanner called ${name}`)
  // The hash is part of the path, so a changed pin is never satisfied by an older download.
  const pin = tool.files[`${process.platform}-${process.arch}`]?.sha256.slice(0, 12)
  const target = join(cacheFolder(), 'tools', `${name}-${tool.version}-${pin}`)
  if (!waiting.has(name)) {
    // Looked at again in every run, because all projects on a machine share it.
    const sound = existsSync(target) && sha256(target) === tool.files[`${process.platform}-${process.arch}`].program
    waiting.set(name, sound ? Promise.resolve(target) : install(name, tool, target).then(() => target))
  }
  return waiting.get(name)
}
