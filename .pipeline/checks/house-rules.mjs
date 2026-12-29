// The house rules for commits: the right author, no tool as an author, no tool in a branch name.
const TOOLS = /^\s*co-authored-by:.*\b(?:claude|anthropic|copilot|cursor|openai|chatgpt|codex|gemini)\b|\bgenerated (?:with|by) \[?(?:claude|chatgpt|copilot|cursor|codex)|^claude-session:/im
const BOTS = /\[bot\]@users\.noreply\.github\.com$/

export default {
  title: 'House rules for commits',
  catches: {
    'wrong-author': 'a commit under another name than the owner of the project',
    'tool-credit': 'a commit or branch name that credits a coding tool',
  },
  // Only new commits are looked at, so there must be something to compare with.
  applies: (project) => Boolean(project.base),
  async run({ project, settings, problem }) {
    if (!project.start) throw new Error(`the main branch (${project.base}) is not here to compare with. Fetch it first`)
    const commits = project.git(['log', '--no-merges', '--format=%h%x1f%ae%x1f%B%x1e', `${project.start}..HEAD`]).split('\x1e').map((entry) => entry.trim().split('\x1f')).filter(([hash]) => hash)
    for (const [hash, email, message] of commits) {
      // A bot's update is read here and committed again by the owner.
      if (BOTS.test(email) && email !== settings.author) continue
      if (settings.author && email !== settings.author) problem('wrong-author', hash, `is by ${email}, not ${settings.author}`)
      if (TOOLS.test(message)) problem('tool-credit', hash, 'credits a coding tool in its message')
    }
    // On GitHub the branch is not checked out by its name.
    for (const branch of new Set([process.env.GITHUB_HEAD_REF ?? '', project.git(['branch', '--show-current']).trim()])) {
      if (/claude|copilot|codex/i.test(branch)) problem('tool-credit', branch, 'is a branch named after a coding tool')
    }
  },
}
