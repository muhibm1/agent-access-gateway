// What people who use the software are owed: no tracking, no unlisted address, and the papers a product needs.
import { PROMISES } from '../settings.mjs'

const TEST = /(?:^|\/)(?:tests?|__tests__|spec|e2e|fixtures|docs|examples?|scripts)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/
const SOURCE = /\.(?:[cm]?[jt]sx?|html|css|py|webmanifest|swift|kt|vue|svelte|astro|go|rs|rb|php|java|cs)$|(?:^|\/)vercel\.json$/
const TRACKER_HOSTS = /\b(?:google-analytics\.com|googletagmanager\.com|doubleclick\.net|googlesyndication\.com|connect\.facebook\.net|facebook\.com\/tr|analytics\.tiktok\.com|bat\.bing\.com|snap\.licdn\.com|px\.ads\.linkedin\.com|cdn\.segment\.com|api\.segment\.io|mixpanel\.com|amplitude\.com|hotjar\.com|fullstory\.com|clarity\.ms|posthog\.com|heapanalytics\.com|mouseflow\.com|logrocket\.(?:com|io)|intercom\.io|matomo\.cloud|plausible\.io|adsrvr\.org|criteo\.com|taboola\.com|outbrain\.com)\b/i
const TRACKER_PACKAGES = /^(?:react-ga4?|ga-4-react|@analytics\/.+|analytics|@segment\/.+|mixpanel(?:-browser)?|@amplitude\/.+|amplitude-js|posthog-(?:js|node|react-native)|@fullstory\/.+|logrocket|@hotjar\/.+|react-hotjar|@microsoft\/clarity|react-facebook-pixel|@vercel\/analytics|@vercel\/speed-insights|firebase-analytics|@react-native-firebase\/analytics|@sentry\/replay)$/
const HOST = /(?:\b(?:https?|wss?):|(?<=["'`(]))\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi

// Removes comments, leaving quoted text and web addresses alone.
function withoutComments(text) {
  return text.replace(/('(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`)|(?<!:)\/\/.*$|\/\*[\s\S]*?\*\//gm, (_match, quoted) => quoted ?? ' ')
}

// Reads the list of allowed addresses, from the settings or from the file they name.
function allowedHosts(project, hosts) {
  const list = typeof hosts === 'string' ? JSON.parse(project.read(hosts)).hosts : hosts
  if (typeof list !== 'object' || list === null) throw new Error('"hosts" in pipeline.json names a file without a "hosts" list')
  return list
}

export default {
  title: 'What people are owed',
  catches: {
    tracker: 'an advertising or analytics service that watches people',
    'unlisted-host': 'a product that talks to an address nobody wrote down',
    'missing-paper': 'a product without a privacy policy, a security contact, a backup plan or a way back',
  },
  // Every project may reach people.
  applies: () => true,
  async run({ project, settings, problem }) {
    const shipped = project.own.filter((path) => SOURCE.test(path) && !TEST.test(path) && !(project.has('core/gate.mjs') && path.startsWith('core/')))
    const product = settings.level === 'product'
    const allowed = product && settings.hosts !== undefined ? allowedHosts(project, settings.hosts) : {}
    for (const path of shipped) {
      const whole = project.read(path)
      const text = /\.(?:[cm]?[jt]sx?)$/.test(path) ? withoutComments(whole) : whole
      const tracker = TRACKER_HOSTS.exec(text)
      if (tracker) problem('tracker', path, `names ${tracker[0]}, which watches people`, tracker[0].toLowerCase())
      if (!product) continue
      for (const host of new Set([...text.matchAll(HOST)].map(([, name]) => name.toLowerCase()))) {
        if (!Object.hasOwn(allowed, host) && !/^(?:127\.|0\.0\.0\.0)/.test(host)) problem('unlisted-host', path, `names ${host}. Add it to "hosts" with what it is for, after deciding that it is fine`, host)
      }
    }
    for (const path of project.own.filter((one) => /(?:^|\/)package\.json$/.test(one) && !TEST.test(one))) {
      const manifest = JSON.parse(project.read(path))
      for (const name of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) if (TRACKER_PACKAGES.test(name)) problem('tracker', path, `installs ${name}, which watches people`, name)
    }
    if (!product) return
    for (const [key, about] of Object.entries(PROMISES)) {
      const path = settings.promises?.[key]
      if (!path) problem('missing-paper', `promises.${key}`, `is not in pipeline.json. Name the file that says ${about}`)
      else if (!project.has(path) || project.read(path).trim().length < 200) problem('missing-paper', path, `should say ${about}, and is missing or nearly empty`)
    }
  },
}
