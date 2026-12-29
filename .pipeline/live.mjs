// Looks at the live site the way a stranger would, and lists what is wrong. It only reads.
import { connect } from 'node:tls'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const HEADERS = {
  'strict-transport-security': [/max-age=(?:[1-9]\d{7,})/, 'browsers may use plain http again'],
  'content-security-policy': [/(?:default-src|script-src)/, 'a script from anywhere may run'],
  'x-content-type-options': [/^nosniff$/i, 'browsers may guess what a file is'],
  'referrer-policy': [/^(?:no-referrer|same-origin|strict-origin(?:-when-cross-origin)?)$/i, 'other sites may see full addresses'],
}
const PRIVATE_PATHS = ['/.env', '/.git/config', '/.env.production', '/backup.sql', '/package-lock.json']

// Fetches an address without following redirects and gives up after 15 seconds.
function get(url) {
  return fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) })
}

// Returns how many days the site's certificate is still good for.
function certificateDays(host) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port: 443, servername: host, timeout: 15_000 }, () => {
      resolve(Math.floor((Date.parse(socket.getPeerCertificate().valid_to) - Date.now()) / 86_400_000))
      socket.destroy()
    })
    socket.on('error', reject)
    socket.on('timeout', () => socket.destroy(new Error('no answer')))
  })
}

// Checks the live site a project names and returns a line for each thing that is wrong.
export async function checkLive(settings, root, { get: load = get, days = certificateDays } = {}) {
  if (!settings.live) return ['pipeline.json names no "live" address']
  const wrong = []
  const page = await load(settings.live)
  const text = await page.text()
  if (page.status !== 200) wrong.push(`the front page answers ${page.status}`)
  for (const [name, [pattern, risk]] of Object.entries(HEADERS)) if (!pattern.test(page.headers.get(name) ?? '')) wrong.push(`the ${name} header is missing or weak, so ${risk}`)
  if (!page.headers.get('x-frame-options') && !/frame-ancestors/.test(page.headers.get('content-security-policy') ?? '')) wrong.push('another site can show this one in a frame and trick people into clicking')
  // What vercel.json promises for every page must arrive unchanged.
  if (existsSync(join(root, 'vercel.json'))) {
    const promised = (JSON.parse(readFileSync(join(root, 'vercel.json'), 'utf8')).headers ?? []).find((rule) => rule.source === '/(.*)')?.headers ?? []
    for (const { key, value } of promised) if (page.headers.get(key) !== value) wrong.push(`the ${key} header is not what vercel.json says`)
  }
  const plain = await load(settings.live.replace(/^https/, 'http'))
  if (!plain.headers.get('location')?.startsWith('https://')) wrong.push('plain http is not sent on to https')
  const script = /<script[^>]+src="(\/[^"]+\.js)"/.exec(text)?.[1]
  if (script) {
    const answer = await load(new URL(script, settings.live))
    if (answer.status !== 200 || !/javascript/.test(answer.headers.get('content-type') ?? '')) wrong.push(`its main script ${script} does not load`)
    const map = await load(new URL(`${script}.map`, settings.live))
    if (map.status === 200 && /json/.test(map.headers.get('content-type') ?? '')) wrong.push('its original source code can be downloaded (source maps)')
  } else if (settings.commands?.build) wrong.push('its front page names no script, so the app does not start')
  for (const path of PRIVATE_PATHS) {
    const answer = await load(new URL(path, settings.live))
    // Many sites answer every address with their front page.
    if (answer.status === 200 && !/html/.test(answer.headers.get('content-type') ?? '')) wrong.push(`${path} can be downloaded by anybody`)
  }
  const left = await days(new URL(settings.live).hostname)
  if (!(left >= 14)) wrong.push(`its certificate ends in ${left} days`)
  return wrong
}
