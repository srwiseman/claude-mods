import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Activity, Done, Issue, Landing, Live, Need, Upcoming } from '../types'
import {
  findIssueRef,
  findPrUrl,
  fingerprint,
  githubIssueArgv,
  isBrokenIssue,
  isIssueRead,
  issuePrompt,
  issueRefFromRead,
  looksLikeError,
  parseIssueReply,
} from './issue'
import type { IssueRef } from './issue'

const PANE = 'session-board'
const done = atom({ plugin: 'session-board', key: 'done' } as const, [])
const activity = atom({ plugin: 'session-board', key: 'activity' } as const, { edits: 0, commands: 0 })
const upcoming = atom({ plugin: 'session-board', key: 'upcoming' } as const, [])
const needs = atom({ plugin: 'session-board', key: 'needs' } as const, [])
const spend = atom({ plugin: 'session-board', key: 'spend' } as const, { limits: [] })
const issue = atom({ plugin: 'session-board', key: 'issue' } as const, null as Issue | null)
const live = atom({ plugin: 'session-board', key: 'live' } as const, null as Live | null)
const expanded = atom({ plugin: 'session-board', key: 'isExpanded' } as const, false)
const landing = atom({ plugin: 'session-board', key: 'landing' } as const, null as Landing | null)
// The project the session is in (its repository's folder name), and a plain sentence of what the session is about
const project = atom({ plugin: 'session-board', key: 'project' } as const, null as string | null)
const gist = atom({ plugin: 'session-board', key: 'gist' } as const, null as string | null)

// Where the pane stands: the band shows only while the board itself is out of sight
const pane = { closedByPerson: false, isSeen: false, title: 'Session' }

// The last two parts of a path, enough to say which file without the person's folders
const shortPath = (path: unknown) => String(path ?? '').split('/').slice(-2).join('/') || 'a file'
const oneLine = (text: unknown, max = 60) => {
  const line = (String(text ?? '').split('\n')[0] ?? '').trim()
  return line.length > max ? line.slice(0, max - 1) + '…' : line
}
const LIMIT_NAMES: Record<string, string> = { five_hour: '5-hour limit', seven_day: 'Weekly limit', spend_limit: 'Spend limit' }
const money = (usd: number) => (usd < 10 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(0)}`)
const elapsed = (ms: number) => {
  const minutes = Math.floor(ms / 60000)
  if (minutes < 1) return `${Math.max(0, Math.round(ms / 1000))}s`
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

// What a tool call is doing, in words a person follows; undefined for calls too small to mention
const describeCall = (e: { tool: string } & Record<string, unknown>): string | undefined => {
  const text = (value: unknown) => oneLine(value, 60)
  if (e.tool === 'Bash') return text(e.description ?? e.command)
  if (e.tool === 'Edit' || e.tool === 'Write' || e.tool === 'NotebookEdit') return `Editing ${shortPath(e.file_path ?? e.notebook_path)}`
  if (e.tool === 'Agent') return `Subagent: ${text(e.description ?? 'working on a part')}`
  if (e.tool === 'WebFetch' || e.tool === 'WebSearch') return 'Researching on the web'
  if (e.tool === 'Read' || e.tool === 'Grep' || e.tool === 'Glob') return 'Reading code'
  if (e.tool.startsWith('mcp__')) return `Using ${e.tool.split('__')[1] ?? 'a connector'}`
  return undefined
}

const clockTime = (ms: number) => {
  const d = new Date(ms)
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
}

// The log outlives the process: saved per session in the store, restored when the session comes back
const STORE_PREFIX = 'board:'
const KEEP_DAYS = 30
type Saved = { done: Done[]; activity: Activity; issue?: Issue | null; gist?: string | null; savedAt: number }

const save = async ($: EngineInterface) => {
  const saved: Saved = {
    done: await read($, done),
    activity: await read($, activity),
    issue: await read($, issue),
    gist: await read($, gist),
    savedAt: await $.clock.now(),
  }
  await $.store.set(STORE_PREFIX + (await $.session.id()), saved)
}

const restore = async ($: EngineInterface) => {
  const saved = (await $.store.get(STORE_PREFIX + (await $.session.id()))) as Saved | undefined
  if (saved && (await read($, done)).length === 0) {
    await update($, done, () => saved.done)
    await update($, activity, () => saved.activity)
  }
  if (saved?.gist && !(await read($, gist))) {
    await update($, gist, () => saved.gist ?? null)
  }
  if (saved?.issue && !isBrokenIssue(saved.issue) && !(await read($, issue))) {
    await update($, issue, () => saved.issue ?? null)
  }
}

// Drops saved boards of sessions untouched for a month
const prune = async ($: EngineInterface) => {
  const cutoff = (await $.clock.now()) - KEEP_DAYS * 24 * 60 * 60 * 1000
  for (const key of await $.store.keys()) {
    if (!key.startsWith(STORE_PREFIX)) continue
    const saved = (await $.store.get(key)) as Saved | undefined
    if (!saved || saved.savedAt < cutoff) await $.store.delete(key)
  }
}

// Reads a GitHub issue with the person's own gh; null where gh is missing, logged out, or it is not GitHub
// Reads a GitHub issue with the person's own gh: its text; 'missing' when gh answered that there is no
// such issue (a pull request's number, a typo); 'unavailable' where gh is absent, logged out, or it is not GitHub
const fetchGithubIssue = async ($: EngineInterface, ref: IssueRef): Promise<string | 'missing' | 'unavailable'> => {
  const repo = await $.session.repo()
  if (!ref.number || (!ref.repo && !repo?.remote?.includes('github.com'))) {
    return 'unavailable'
  }
  try {
    const run = await $.process.run(githubIssueArgv(ref), { cwd: repo?.root, timeoutMs: 15000 })
    if (run.exitCode === 0) return run.stdout
    return /could not resolve|not found|pull request/i.test(run.stderr) ? 'missing' : 'unavailable'
  } catch {
    return 'unavailable'
  }
}

// The board's own model calls: Claude Haiku 5.5 at low effort, the fastest and cheapest model for short
// summaries; Haiku 4.5 where 5.5 is refused (not yet offered on the account or provider, or blocked)
const MODEL = 'claude-haiku-5-5'
const FALLBACK_MODEL = 'claude-haiku-4-5-20251001'
let isModelRefused = false

const ask = async ($: EngineInterface, prompt: string): Promise<string | null> => {
  if (!isModelRefused) {
    try {
      // Thinking counts as output, so the room is generous; low effort keeps it brief
      const reply = await $.model.complete({ model: MODEL, prompt, effort: 'low', maxTokens: 2000, timeoutMs: 20000 })
      if (reply.isAnswered) return reply.text
      // Only a refusal of the model itself moves to the fallback; a busy or failed call just skips this summary
      if (reply.reason !== 'api-error' || ![400, 403, 404].includes(reply.status ?? 0)) return null
    } catch {
      // The engine would not send to this model at all
    }
    isModelRefused = true
  }
  const reply = await $.model.complete({ model: FALLBACK_MODEL, prompt, maxTokens: 300, timeoutMs: 20000 })
  return reply.isAnswered ? reply.text : null
}

// Turns an issue's raw text into the few words the board shows
const summarizeIssue = async ($: EngineInterface, text: string, ref: IssueRef | null) => {
  const reply = await ask($, issuePrompt(ref?.key ?? '', text))
  return reply === null ? null : parseIssueReply(reply, ref)
}

// Shows an issue by key at once, then fills in its summary from the tracker when gh can reach it
const followIssue = async ($: EngineInterface, ref: IssueRef) => {
  const current = await read($, issue)
  const isShowing = !!current && !current.isPending && !isBrokenIssue(current)
  if (current?.key === ref.key && isShowing) {
    return
  }
  // A lone #123 names an issue only while none is on the board
  if (ref.isBare && isShowing) {
    return
  }
  const pending: Issue = { key: ref.key, url: ref.url, title: '', summary: '', isPinned: true, isPending: true }
  // The card on show stays until the new issue is confirmed
  if (!isShowing) {
    await update($, issue, () => pending)
  }
  const text = await fetchGithubIssue($, ref)
  if (text === 'missing') {
    // Not an issue after all: keep what was there, or nothing
    await update($, issue, now => (now?.isPending && now.key === ref.key ? (isShowing ? current : null) : now))
  } else if (text === 'unavailable') {
    // Another tracker, or no gh: the person named it, so show it by key until Claude reads it
    if (isShowing) await update($, issue, () => pending)
  } else {
    // gh's JSON carries the issue's address, so the board can link it
    let url = ref.url
    try {
      url = (JSON.parse(text) as { url?: string }).url ?? url
    } catch {
      // Not JSON: keep what the reference said
    }
    await learnIssue($, text, { ...ref, url }, true)
  }
  await save($)
}

// Summarizes an issue's text onto the board, keeping a PR already linked to the same issue
const learnIssue = async ($: EngineInterface, text: string, ref: IssueRef | null, isPinned: boolean) => {
  // A failed read prints an error, not an issue: never summarize one
  if (looksLikeError(text)) {
    return
  }
  // Skip the model call when the summary is already on the board, or would be thrown away
  const current = await read($, issue)
  const hash = fingerprint(text.trim())
  if (current && !current.isPending && !isBrokenIssue(current)) {
    const isSameText = current.sourceHash === hash
    const isSameIssue = !isPinned && ref?.key === current.key
    const isOtherWhilePinned = !isPinned && current.isPinned && ref?.key !== undefined && ref.key !== current.key
    if (isSameText || isSameIssue || isOtherWhilePinned) {
      return
    }
  }
  const summary = await summarizeIssue($, text, ref)
  if (!summary) {
    return
  }
  const at = await $.clock.now()
  await update($, issue, current => {
    // A pinned issue stays until the person names another; Claude reading a different one leaves it
    if (current?.isPinned && !isPinned && current.key !== summary.key && !isBrokenIssue(current) && !current.isPending) {
      return current
    }
    const pr = current?.key === summary.key ? current.pr : undefined
    return {
      ...summary,
      url: summary.url ?? (current?.key === summary.key ? current.url : undefined),
      pr,
      isPinned: isPinned || current?.isPinned,
      sourceHash: hash,
      at,
    }
  })
  await save($)
}

// The project's name as the person knows it: the repository's folder (the main checkout's, from a worktree), else
// the session's own folder
const baseName = (path: string) => path.replace(/\/+$/, '').split('/').pop() || null
const findProject = async ($: EngineInterface) => {
  const repo = await $.session.repo().catch(() => null)
  const name = baseName(repo?.root ?? (await $.session.cwd()))
  await update($, project, now => (now === name ? now : name))
}

// Reads the running cost straight from the engine, not only when it says the cost moved
const refreshSpend = async ($: EngineInterface) => {
  const usage = await $.session.usage()
  await update($, spend, s => ({
    ...s,
    usd: usage.cost?.usd ?? s.usd,
    limits: usage.rateLimits.length ? usage.rateLimits : s.limits,
    context: usage.context.window ? usage.context : s.context,
    // Tokens spent but nothing priced: this setup does not report a cost to mods
    isUnpriced: (s.tokens ?? 0) > 0 && !usage.cost?.usd,
  }))
}

// git, in the session's folder; null outside a repository or where git fails
const git = async ($: EngineInterface, args: string[]): Promise<string | null> => {
  try {
    const run = await $.process.run(['git', ...args], { cwd: await $.session.cwd(), timeoutMs: 10000 })
    return run.exitCode === 0 ? run.stdout : null
  } catch {
    return null
  }
}

// Notes the commit the session started from, once, so later counts are this session's changes alone
const markBase = async ($: EngineInterface) => {
  if ((await read($, activity)).baseSha) {
    return
  }
  const sha = (await git($, ['rev-parse', 'HEAD']))?.trim()
  if (sha) {
    await update($, activity, a => ({ ...a, baseSha: sha }))
  }
}

const lines = (text: string | null) => (text ?? '').split('\n').map(l => l.trim()).filter(Boolean)

// The files this work changes, as a PR would show them: on a feature branch, the branch against where it
// left the default branch; on the default branch, the person's own commits since the session began (never
// what a pull brought in); plus uncommitted edits, and new files created during the session
const countFilesChanged = async ($: EngineInterface) => {
  const base = (await read($, activity)).baseSha
  if (!base) {
    return
  }
  const branch = (await git($, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim()
  const upstream = (await git($, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']))?.trim()
  const isFeatureBranch = !!branch && branch !== 'HEAD' && !!upstream && `origin/${branch}` !== upstream

  let tracked: string[] | null = null
  if (isFeatureBranch && upstream) {
    const forkPoint = (await git($, ['merge-base', 'HEAD', upstream]))?.trim()
    const branchDiff = forkPoint ? await git($, ['diff', '--name-only', forkPoint]) : null
    tracked = branchDiff === null ? null : lines(branchDiff)
  }
  if (tracked === null) {
    const me = (await git($, ['config', 'user.email']))?.trim()
    const mine = me
      ? await git($, ['log', `--author=${me}`, '--format=', '--name-only', `${base}..HEAD`])
      : await git($, ['diff', '--name-only', base, 'HEAD'])
    const uncommitted = await git($, ['diff', '--name-only', 'HEAD'])
    if (mine === null || uncommitted === null) {
      return
    }
    tracked = [...lines(mine), ...lines(uncommitted)]
  }

  const files = new Set([...tracked, ...(await newUntracked($))])
  await update($, activity, a => ({ ...a, filesChanged: files.size }))
}

// Untracked files made during the session: older untracked output is not this work
const newUntracked = async ($: EngineInterface) => {
  const startedAt = (await $.session.usage()).startedAt
  const cwd = await $.session.cwd()
  const added: string[] = []
  const untracked = lines(await git($, ['ls-files', '--others', '--exclude-standard']))
  // Thousands of untracked files are generated output, not this work: skip them rather than check each
  for (const path of untracked.length > 2000 ? [] : untracked) {
    try {
      if ((await $.fs.stat(`${cwd}/${path}`)).mtimeMs >= startedAt) added.push(path)
    } catch {
      // Gone already: not counted
    }
  }
  return added
}

// Whether the session sits in the repository's main checkout, which other sessions and the person may be using
// too, and not in a worktree of its own; null where git cannot say. Asked once a directory.
const sharedByCwd = new Map<string, boolean>()
const isSharedCheckout = async ($: EngineInterface) => {
  const cwd = await $.session.cwd()
  const known = sharedByCwd.get(cwd)
  if (known !== undefined) return known
  const dirs = lines(await git($, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']))
  if (dirs.length !== 2) return null
  sharedByCwd.set(cwd, dirs[0] === dirs[1])
  return dirs[0] === dirs[1]
}

// In a shared checkout the session's own work is what appeared while its own tool calls ran: the commit a call
// made (or merged in) and the files it left changed. What was there before, and what another session or the
// person adds between calls, is not this session's to land. Paths are from the repository's root, so a `cd`
// during the call changes nothing.
type Snap = { head: string; dirty: string[] }
const dirtyFiles = async ($: EngineInterface) => {
  const changed = await git($, ['diff', '--name-only', 'HEAD'])
  const others = await git($, ['ls-files', '--others', '--exclude-standard', '--full-name'])
  return changed === null || others === null ? null : [...lines(changed), ...lines(others)]
}
const snapshot = async ($: EngineInterface): Promise<Snap | null> => {
  if ((await isSharedCheckout($)) !== true) return null
  const head = (await git($, ['rev-parse', 'HEAD']))?.trim()
  const dirty = await dirtyFiles($)
  return head && dirty ? { head, dirty } : null
}
const claim = async ($: EngineInterface, before: Snap | null) => {
  const after = before && (await snapshot($))
  if (!before || !after) return
  const commits = after.head === before.head ? [] : lines(await git($, ['rev-list', `${before.head}..${after.head}`]))
  const was = new Set(before.dirty)
  const files = after.dirty.filter(f => !was.has(f))
  if (!commits.length && !files.length) return
  await update($, activity, a => ({
    ...a,
    ownCommits: [...new Set([...(a.ownCommits ?? []), ...commits])].slice(-500),
    ownFiles: [...new Set([...(a.ownFiles ?? []), ...files])].slice(-2000),
  }))
  await save($)
}
const CHANGES_FILES = new Set(['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

// What "landed" is measured against: the remote's default branch, else a local main or master
const landingTarget = async ($: EngineInterface) => {
  const originHead = (await git($, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']))?.trim()
  for (const ref of [originHead, 'origin/main', 'origin/master', 'main', 'master']) {
    if (ref && (await git($, ['rev-parse', '--verify', '--quiet', ref])) !== null) return ref
  }
  return null
}

// Whether the session can be closed without losing anything: commits not on the default branch (by patch,
// so work rebased and pushed to main reads as landed), how many no remote holds, and uncommitted changes.
// Measured against the last fetch: it never fetches, so work merged elsewhere shows once a fetch brings it in.
// Checks start on a timer, after each command and at each turn's end without waiting for one another, so an older
// check never answers over a newer one: one that looked while a merge was half done, then ran slow, must not
// overwrite the check made after it. (Not "only the newest may answer": with checks starting every few seconds
// on a busy machine, each was overtaken before it finished and none answered at all.)
let landingChecks = 0
let landingAnswered = 0
const checkLanding = async ($: EngineInterface) => {
  const check = ++landingChecks
  const where = await $.session.cwd()
  const target = await landingTarget($)
  if (!target) {
    if (check > landingAnswered) {
      landingAnswered = check
      await update($, landing, () => null)
    }
    return
  }
  // git can fail for a moment (another git holds the index, or the machine is busy past the timeout): ask once
  // more before leaving the last answer standing
  let cherry = await git($, ['cherry', target, 'HEAD'])
  let changed = await git($, ['diff', '--name-only', 'HEAD'])
  if (cherry === null || changed === null) {
    cherry = await git($, ['cherry', target, 'HEAD'])
    changed = await git($, ['diff', '--name-only', 'HEAD'])
  }
  if (cherry === null || changed === null) {
    // git did not answer: the last answer stands, marked as old so it is not read as fresh
    if (check > landingAnswered) await update($, landing, now => (now && !now.missed ? { ...now, missed: true } : now))
    return
  }
  const isRemote = target.startsWith('origin/')
  const notOnTarget = lines(cherry)
    .filter(l => l.startsWith('+'))
    .map(l => l.slice(1).trim())
  // The main checkout holds other people's work too: there, count this session's own (see claim)
  const own = (await isSharedCheckout($)) === true
  let commits = notOnTarget.length
  let unpushed = 0
  let uncommitted = 0
  if (own) {
    const mine = await read($, activity)
    const myCommits = new Set(mine.ownCommits ?? [])
    commits = notOnTarget.filter(sha => myCommits.has(sha)).length
    if (isRemote && commits) {
      unpushed = lines(await git($, ['rev-list', 'HEAD', '--not', '--remotes'])).filter(sha => myCommits.has(sha)).length
    }
    const dirty = new Set((await dirtyFiles($)) ?? lines(changed))
    uncommitted = (mine.ownFiles ?? []).filter(f => dirty.has(f)).length
  } else {
    unpushed = isRemote && commits ? Number((await git($, ['rev-list', '--count', 'HEAD', '--not', '--remotes']))?.trim()) : 0
    uncommitted = new Set([...lines(changed), ...(await newUntracked($))]).size
  }
  if (check < landingAnswered) {
    return
  }
  landingAnswered = check
  const at = await $.clock.now()
  const next: Landing = { target, commits, uncommitted, ...(isRemote ? { unpushed: Number.isFinite(unpushed) ? unpushed : 0 } : {}), at, where, ...(own ? { own } : {}) }
  // Redrawn when the facts change or the minute shown does, not at every look
  const facts = (l: Landing | null) => l && JSON.stringify([l.target, l.commits, l.unpushed, l.uncommitted, l.where, !!l.missed, !!l.own, clockTime(l.at)])
  await update($, landing, now => (facts(now) === facts(next) ? now : next))
}

// When the answer on show was measured, so an old one is never taken for a fresh one
const checkedText = (l: Landing) => (l.missed ? `git has not answered since ${clockTime(l.at)}` : `checked ${clockTime(l.at)}`)

// The whole measurement in a sentence, for /board: where it looked, against what, and what it found
const landingReport = (l: Landing | null) => {
  if (!l) return 'Landing: nothing to measure against here (no main or master branch found).'
  const found = (unlandedText(l) ?? `all on ${l.target}, nothing uncommitted`) + (l.own ? " (this session's own work only: the checkout is shared)" : '')
  return `Landing: ${unlandedText(l) ? 'not landed' : 'landed'}: ${found}. Measured in ${l.where} against ${l.target}, ${checkedText(l)}.`
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

// What has not landed, in a few words; null when everything has
const unlandedText = (l: Landing | null) => {
  if (!l || (!l.commits && !l.uncommitted)) return null
  const branch = l.target.replace(/^origin\//, '')
  const parts: string[] = []
  if (l.commits) {
    parts.push(`${plural(l.commits, 'commit')} not on ${branch}${l.unpushed ? ` (${l.unpushed} unpushed)` : ''}`)
  }
  if (l.uncommitted) parts.push(`${plural(l.uncommitted, 'file')} uncommitted`)
  return parts.join(' · ')
}

const filesLabel = (a: { edits: number; filesChanged?: number }) =>
  a.filesChanged !== undefined
    ? `${a.filesChanged} file${a.filesChanged === 1 ? '' : 's'} changed`
    : `${a.edits} file edit${a.edits === 1 ? '' : 's'}`

const tokenCount = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n)

const addNeed = async ($: EngineInterface, id: string, label: string) => {
  const need: Need = { id, label, at: await $.clock.now() }
  await update($, needs, list => [...list.filter(n => n.id !== id), need])
  await showNeedCount($)
}

const dropNeeds = async ($: EngineInterface, test: (n: Need) => boolean) => {
  await update($, needs, list => list.filter(n => !test(n)))
  await showNeedCount($)
}

// A status line entry so "needs you" shows even when the pane is closed
const showNeedCount = async ($: EngineInterface) => {
  const count = (await read($, needs)).length
  $.ui.status(count > 0 ? `⚑ ${count} need${count === 1 ? 's' : ''} you` : undefined)
  await retitle($)
}

// The pane's title carries the board's state, so even a glance at its header says something
const retitle = async ($: EngineInterface) => {
  if (pane.closedByPerson) {
    return
  }
  const waiting = (await read($, needs)).length
  const title = waiting ? `Session · ⚑ ${waiting}` : (await read($, live)) ? 'Session · working' : 'Session'
  if (title !== pane.title) {
    pane.title = title
    void $.ui.open({ id: PANE, title })
  }
}

// The session as a short write-up: for a PR description, a standup, or a status message
const summaryText = async ($: EngineInterface) => {
  const working = await read($, issue)
  const log = await read($, done)
  const work = await read($, activity)
  const cost = await read($, spend)
  const where = await read($, project)
  const about = await read($, gist)
  const lines: string[] = []
  if (where || about) {
    lines.push([where, about].filter(Boolean).join(': '), '')
  }
  if (working) {
    lines.push(`${working.key}${working.title ? ` ${working.title}` : ''}${working.url ? ` (${working.url})` : ''}`)
    if (working.pr) lines.push(`PR #${working.pr.number}: ${working.pr.url}`)
    lines.push('')
  }
  if (log.length) {
    lines.push('Done:', ...log.map(d => `- ${d.text}`), '')
  }
  const facts = [filesLabel(work), `${work.commands} command${work.commands === 1 ? '' : 's'}`]
  if (cost.usd) facts.push(money(cost.usd))
  lines.push(facts.join(' · '))
  return lines.join('\n').trim()
}

// Everything a drawing reads, read once; each read subscribes the drawing to that value
const readBoard = async ($: EngineInterface) => ({
  log: await read($, done),
  work: await read($, activity),
  next: await read($, upcoming),
  waiting: await read($, needs),
  cost: await read($, spend),
  working: await read($, issue),
  now: await read($, live),
  isExpanded: await read($, expanded),
  landed: await read($, landing),
  where: await read($, project),
  about: await read($, gist),
})

const LIMIT_SHORT: Record<string, string> = { five_hour: '5h', seven_day: 'week', spend_limit: 'spend' }
// How full the context window is, as a whole percentage; the engine's figure, or worked out from its tokens
const contextPercent = (c: { tokens?: number; window: number; percent?: number } | undefined) =>
  c === undefined ? undefined : (c.percent ?? (c.tokens !== undefined && c.window ? Math.round((c.tokens / c.window) * 100) : undefined))

const meter = (percent: number) => {
  const filled = Math.max(0, Math.min(8, Math.round(percent / 12.5)))
  return '▓'.repeat(filled) + '░'.repeat(8 - filled)
}

const putUpcoming = async ($: EngineInterface, item: Upcoming) =>
  update($, upcoming, list => [...list.filter(u => u.id !== item.id), item])

// Drops what has happened: background commands whose notice arrived, and crons and wakeups that fired
const settleUpcoming = async ($: EngineInterface, isGone: (u: Upcoming) => boolean) =>
  update($, upcoming, list => (list.some(isGone) ? list.filter(u => !isGone(u)) : list))

// A notice or a fired prompt names its item by task id, by what it ran, or by the prompt it submits
const mentions = (text: string, u: Upcoming) => {
  const described = u.label.replace(/^Running:\s*/, '').replace(/…$/, '')
  return (
    (!!u.taskId && text.includes(u.taskId)) ||
    (described.length >= 8 && text.includes(described)) ||
    (!!u.prompt && text.trim().startsWith(u.prompt.trim().slice(0, 60)))
  )
}

const TURN_PROMPT = (request: string, actions: string[], message: string, logged: Done[], gistNow: string | null) => `You keep a running log, for a non-programmer, of what an AI coding assistant accomplished in a session.

The user's request this turn:
${request || '(none: the assistant continued on its own)'}

What the assistant did this turn:
${actions.length ? actions.map(a => `- ${a}`).join('\n') : '(no changes)'}

The assistant's final message:
${message.slice(-3000)}

Already in the log (never repeat or restate these):
${logged.length ? logged.map(d => `- ${d.text}`).join('\n') : '(empty)'}

What the session is about so far:
${gistNow ?? '(not yet known)'}

Reply with JSON only, no prose: {"done": [...], "ask": ..., "gist": ...}

"done": 0 to 2 results of THIS turn. Each is one past-tense sentence of at most 12 words saying what now exists or works and why it matters, in plain words anyone understands. Describe outcomes, never commands, file names, commit ids or test counts. Good: "Published the mod to GitHub so it installs on any machine". Bad: "Ran git push", "Edited register.tsx". Only things actually finished. Use [] when the turn only answered a question, investigated, or failed.

"ask": if the final message asks the user to answer, decide, approve or do something, that ask as a to-do of at most 9 words starting with a verb, like "Decide: install mod as plugin or env var?". Otherwise null.

"gist": ${GIST_RULE} Keep the current one word for word unless the work's focus has clearly changed or it was not yet known.`

const GIST_RULE = `one plain sentence of at most 14 words saying what the whole session is working toward, that someone who never saw the code understands at a glance. Name the goal, not the steps or files. Good: "Making the session sidebar show the project and a plain summary of the work". Bad: "Editing register.tsx and running tests".`

const GIST_PROMPT = (talk: string) => `Below is the recent part of a conversation between a person and an AI coding assistant.

${talk}

Reply with JSON only, no prose: {"gist": ${GIST_RULE} Use null if the conversation has not said what the work is yet.}`

// The conversation's own words, newest last: what the person asked and what Claude answered, no tool traffic
const recentTalk = async ($: EngineInterface) => {
  const messages = await $.session.messages({ as: 'api', last: 80 }).catch(() => null)
  if (!Array.isArray(messages)) return ''
  return messages
    .map(m => {
      const text = (m.content as readonly { type: string; text?: string }[])
        .filter(b => b.type === 'text' && b.text)
        .map(b => b.text ?? '')
        .join(' ')
        .replace(/<([a-z-]+)[^>]*>[\s\S]*?<\/\1>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      return text ? `${m.role === 'user' ? 'Person' : 'Assistant'}: ${text.slice(0, 600)}` : ''
    })
    .filter(Boolean)
    .join('\n')
    .slice(-6000)
}

// A session the board joined part-way (a reload, an update, a resume from before gists) has no gist until a turn
// ends: write one now from the conversation so far. One at a time; a turn's own summary takes over after.
let isFillingGist = false
const fillGist = async ($: EngineInterface) => {
  if (isFillingGist || (await read($, gist))) return
  isFillingGist = true
  try {
    const talk = await recentTalk($)
    if (!talk) return
    const reply = await ask($, GIST_PROMPT(talk))
    if (reply === null) return
    const json = JSON.parse(reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1)) as { gist?: unknown }
    if (typeof json.gist === 'string' && json.gist.trim()) {
      const fresh = oneLine(json.gist, 120)
      await update($, gist, now => now ?? fresh)
      await save($)
    }
  } catch {
    // No usable answer: the turn's end tries again
  } finally {
    isFillingGist = false
  }
}

type TurnSummary = { done: string[]; ask: string | null; gist?: string }

// What the turn achieved and what it asks of the person, from one small model call
const summarizeTurn = async (
  $: EngineInterface,
  request: string,
  actions: string[],
  message: string,
): Promise<TurnSummary> => {
  const logged = (await read($, done)).slice(-15)
  const reply = await ask($, TURN_PROMPT(request.slice(0, 1500), actions.slice(-40), message, logged, await read($, gist)))
  if (reply !== null) {
    try {
      const json = JSON.parse(reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1)) as Partial<TurnSummary>
      return {
        done: (Array.isArray(json.done) ? json.done : []).map(d => oneLine(d, 100)).filter(Boolean).slice(0, 2),
        ask: typeof json.ask === 'string' && json.ask.trim() ? oneLine(json.ask, 70) : null,
        ...(typeof json.gist === 'string' && json.gist.trim() ? { gist: oneLine(json.gist, 120) } : {}),
      }
    } catch {
      // Fall through to the plain fallback below
    }
  }
  // No usable answer: log nothing, and surface the last question Claude asked, if any
  const questions = message.match(/[^.!?\n]*\?/g)
  const last = questions?.[questions.length - 1]
  return { done: [], ask: last ? oneLine(last, 70) : null }
}

export const register: Register = on => {
  // The main loop's latest turn, so a summary that lands after a newer turn began is dropped
  let currentTurn = ''
  // Moves the In progress clock while a turn runs
  let ticker: { cancel: () => void } | undefined
  // This turn's request and what changed during it, read when the turn ends
  let request = ''
  let actions: string[] = []
  // Rechecks whether the work has landed while no turn runs
  let landingPoll: { cancel: () => void } | undefined

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'board',
      description: 'Show the session board: what got done, what is next, and what needs you',
    })
    await $.command.register({
      name: 'issue',
      description: 'Set the issue the board shows: a number, key or link, pasted issue text, or "clear"',
      argumentHint: '<#123 | ENG-42 | link | text | clear>',
    })
    await restore($)
    await findProject($).catch(() => undefined)
    void fillGist($)
    // Background lines from before task ids were tracked can never be matched to their notice
    await settleUpcoming($, u => u.label.startsWith('Running:') && !u.taskId)
    await refreshSpend($)
    await markBase($)
    void checkLanding($).catch(() => undefined)
    // Work can land from another terminal while the session sits idle: look again now and then
    landingPoll?.cancel()
    landingPoll = $.clock.every(120000, () => void checkLanding($).catch(() => undefined))
    void prune($).catch(() => undefined)
    void $.ui.open({ id: PANE, title: pane.title })

    return next(e)
  })

  // The engine reports when the cost grows or a usage window moves
  on('session.measure', async ($, e, next) => {
    await update($, spend, s => ({
      ...s,
      usd: e.cost?.usd ?? s.usd,
      limits: e.rateLimits.length ? e.rateLimits : s.limits,
      context: e.context.window ? e.context : s.context,
      isUnpriced: (s.tokens ?? 0) > 0 && !(e.cost?.usd ?? s.usd),
    }))

    return next(e)
  })

  // A /clear starts a new conversation under a new id: start the board over too
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      await update($, done, () => [])
      await update($, activity, () => ({ edits: 0, commands: 0 }))
      await markBase($).catch(() => undefined)
      await update($, needs, () => [])
      await update($, upcoming, () => [])
      await update($, issue, () => null)
      await update($, live, () => null)
      await update($, gist, () => null)
      await checkLanding($).catch(() => undefined)
      await showNeedCount($)
    }

    return next(e)
  })

  // Another pane (the diff panel, say) closing brings the board back, unless the person closed it
  on('ui.close', async ($, e, next) => {
    const closed = await next(e)
    if (e.id === PANE) {
      pane.closedByPerson = e.origin.kind === 'person'
      pane.isSeen = false
      // The band takes over while the pane is gone
      $.ui.invalidate('ui.render')
    } else if (!pane.closedByPerson) {
      void $.ui.open({ id: PANE, title: pane.title })
    }

    return closed
  })

  on('command.run', { command: 'board' }, async $ => {
    pane.closedByPerson = false
    await $.ui.open({ id: PANE, title: pane.title })
    // Asked for by hand, so look again now and say what was measured: the way to tell a wrong answer from an old one
    await checkLanding($).catch(() => undefined)

    return { text: `Session board opened. ${landingReport(await read($, landing))}` }
  })

  on('command.run', { command: 'issue' }, async ($, e) => {
    const arg = e.args.trim()
    if (arg === 'clear') {
      await update($, issue, () => null)
      await save($)
      return { text: 'Issue cleared from the board.' }
    }
    if (!arg) {
      const current = await read($, issue)
      return { text: current ? `Board shows ${current.key}: ${current.title || '(details pending)'}` : 'No issue on the board. Try /issue #123.' }
    }
    const ref = findIssueRef(arg.length < 200 ? `issue ${arg}` : arg)
    if (ref && arg.length < 200) {
      void followIssue($, ref).catch(() => undefined)
      return { text: `Board now follows ${ref.key}.` }
    }
    void learnIssue($, arg, ref, true).catch(() => undefined)
    return { text: 'Summarizing that issue onto the board.' }
  })

  // The person acted, so the "your move" items are settled; a prompt naming an issue puts it on the board
  on('prompt.submit', async ($, e, next) => {
    // Only the person names issues and answers asks: task notices, subagents, peers and wakeups pass through here too
    const isPerson = !e.origin || ['composer', 'bridge', 'sdk'].includes(e.origin.kind)
    // A background command's completion notice, or a cron or wakeup firing, ends its Up next line
    if (e.origin?.kind === 'task-notification') {
      await settleUpcoming($, u => !!u.taskId && mentions(e.text, u))
    } else if (e.origin?.kind === 'scheduled-trigger') {
      await settleUpcoming($, u => !u.isRecurring && !u.taskId && (u.id === 'wakeup' || mentions(e.text, u)))
    }
    if (isPerson) {
      const ref = findIssueRef(e.text)
      if (ref) {
        void followIssue($, ref).catch(() => undefined)
      }
      await dropNeeds($, n => n.id === 'turn' || n.id === 'notify')
    }

    return next(e)
  })

  // Fires only when a permission dialog is really put to the person, never for what a mode decides alone
  on('classic.PermissionRequest', async ($, e, next) => {
    const input = (e.tool_input ?? {}) as Record<string, unknown>
    const subject = input.description ?? input.command ?? input.file_path ?? input.url ?? ''
    await addNeed($, `perm:${e.tool_name}`, `Approve ${e.tool_name}${subject ? `: ${oneLine(subject, 50)}` : ''}`)

    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const id = e.tool_use_id ?? ''
    const isMain = !e.agentId
    const label = isMain ? describeCall(e as unknown as { tool: string } & Record<string, unknown>) : undefined
    if (label) {
      const at = await $.clock.now()
      await update($, live, l => (l ? { ...l, now: at, current: { id, label } } : l))
    }

    if (e.tool === 'AskUserQuestion') {
      const first = (e.questions as readonly { question?: string }[] | undefined)?.[0]?.question
      await addNeed($, id, `Answer: ${oneLine(first ?? 'a question from Claude', 55)}`)
    } else if (e.tool === 'ExitPlanMode') {
      await addNeed($, id, 'Review and approve the plan')
    } else if (e.tool === 'Bash' && e.run_in_background) {
      await putUpcoming($, { id, label: `Running: ${oneLine(e.description ?? e.command, 50)}` })
    }

    // What the checkout held before the call, to tell this session's changes from anyone else's (a subagent's
    // calls are this session's too)
    const before = CHANGES_FILES.has(e.tool) ? await snapshot($).catch(() => null) : null
    try {
      const ran = await next(e)
      await claim($, before).catch(() => undefined)
      if (ran.deny !== undefined || ran.isError) {
        // A background command that never started leaves no Up next line
        await settleUpcoming($, u => u.id === id && !u.taskId)
        return ran
      }
      if (e.tool === 'Bash' && e.run_in_background) {
        const taskId = (ran.result as { backgroundTaskId?: string } | undefined)?.backgroundTaskId
        await update($, upcoming, list => list.map(u => (u.id === id ? { ...u, taskId } : u)))
      }
      // Claude stopping a background command ends its line too
      if (e.tool === 'TaskStop') {
        const stopped = JSON.stringify(e)
        await settleUpcoming($, u => !!u.taskId && stopped.includes(u.taskId))
      }

      const input = e as unknown as Record<string, unknown>
      if (isIssueRead(e.tool, input)) {
        // gh prints the issue on stdout and its errors on stderr; the joined text would carry both
        const text = e.tool === 'Bash' ? ((ran.result as { stdout?: string } | undefined)?.stdout ?? '') : (ran.text ?? '')
        void learnIssue($, text, issueRefFromRead(e.tool, input), false).catch(() => undefined)
      }
      const opensPr =
        (e.tool === 'Bash' && /\bgh\s+pr\s+create\b/.test(String(e.command))) || /create_?pull_?request/i.test(e.tool)
      const pr = opensPr && ran.text ? findPrUrl(ran.text) : null
      if (pr) {
        await update($, issue, current => (current ? { ...current, pr } : current))
        await save($)
      }

      // A finished step worth telling: a command that changed something, or a subagent's part
      const isStep = label && ((e.tool === 'Bash' && !ran.isReadOnly) || e.tool === 'Agent')
      await update($, live, l => {
        if (!l) return l
        const steps = isStep && l.steps[l.steps.length - 1] !== label ? [...l.steps, label].slice(-20) : l.steps
        const isEdit = isMain && (e.tool === 'Edit' || e.tool === 'Write' || e.tool === 'NotebookEdit')
        const isCommand = isMain && e.tool === 'Bash' && !ran.isReadOnly
        return { ...l, steps, edits: l.edits + (isEdit ? 1 : 0), commands: l.commands + (isCommand ? 1 : 0) }
      })

      if (e.tool === 'Edit' || e.tool === 'Write' || e.tool === 'NotebookEdit') {
        const path = e.tool === 'NotebookEdit' ? e.notebook_path : e.file_path
        actions.push(`${e.tool === 'Write' ? 'wrote' : 'edited'} ${shortPath(path)}`)
        await update($, activity, a => ({ ...a, edits: a.edits + 1 }))
      } else if (e.tool === 'Bash' && !ran.isReadOnly) {
        actions.push(`ran: ${oneLine(e.description ?? e.command, 100)}`)
        await update($, activity, a => ({ ...a, commands: a.commands + 1 }))
      } else if (!ran.isReadOnly && !e.tool.startsWith('Task') && e.tool !== 'Read') {
        actions.push(`used ${e.tool}`)
      }

      if (e.tool === 'CronCreate' && ran.result) {
        const job = ran.result as { id: string; humanSchedule: string; recurring?: boolean }
        await putUpcoming($, {
          id: job.id,
          label: `${job.humanSchedule}: ${oneLine(e.prompt, 45)}`,
          prompt: String(e.prompt),
          isRecurring: job.recurring !== false,
        })
      } else if (e.tool === 'CronDelete') {
        await update($, upcoming, list => list.filter(u => u.id !== e.id))
      } else if (e.tool === 'ScheduleWakeup' && ran.result) {
        const wake = ran.result as { scheduledFor: number; stopped?: boolean }
        if (wake.stopped) {
          await update($, upcoming, list => list.filter(u => u.id !== 'wakeup'))
        } else {
          const at = wake.scheduledFor
          await putUpcoming($, { id: 'wakeup', at, prompt: String(e.prompt), label: `Wake at ${clockTime(at)}: ${oneLine(e.reason, 45)}` })
        }
      }

      return ran
    } finally {
      if (label) {
        await update($, live, l => (l?.current?.id === id ? { ...l, current: undefined } : l))
      }
      // The call went ahead or was refused: any dialog for it is answered, and a dialog's notice with it
      await dropNeeds($, n => n.id === id || n.id === `perm:${e.tool}` || n.id === 'notify')
      // A command can land the work (a merge, a push) or move the session (into or out of a worktree): look as
      // soon as it has finished, whatever the timers are doing
      if (isMain && (e.tool === 'Bash' || e.tool === 'EnterWorktree' || e.tool === 'ExitWorktree')) {
        void checkLanding($).catch(() => undefined)
        void findProject($).catch(() => undefined)
      }
    }
  })

  // A call allowed to run has had its dialog answered: clear it now, not when a long command finishes or the turn ends.
  // A question or plan (by call id) stays until its call returns with the answer.
  on('tool.run', async ($, e, next) => {
    if ((await read($, needs)).some(n => n.id === `perm:${e.tool}` || n.id === 'notify')) {
      await dropNeeds($, n => n.id === `perm:${e.tool}` || n.id === 'notify')
    }
    return next(e)
  })

  // Raised for the main loop only, however the turn began: a typed prompt, a wakeup, a task's notice
  on('turn.start', async ($, e, next) => {
    currentTurn = e.turnId
    if (e.text) {
      request = e.text
    }
    // A new turn means the person answered: last turn's ask and any dialog's leftovers are settled
    await dropNeeds($, n => n.id === 'turn' || n.id === 'notify' || n.id.startsWith('perm:'))

    const now = await $.clock.now()
    await settleUpcoming($, u => u.at !== undefined && u.at <= now)
    await update($, live, () => ({ startedAt: now, now, request: oneLine(e.text, 70), steps: [], edits: 0, commands: 0 }))
    void fillGist($)
    await retitle($)
    ticker?.cancel()
    ticker = $.clock.every(15000, () => {
      void $.clock.now().then(at => update($, live, l => (l ? { ...l, now: at } : l)))
      void refreshSpend($).catch(() => undefined)
      void countFilesChanged($).catch(() => undefined)
      void checkLanding($).catch(() => undefined)
    })

    return next(e)
  })

  // Every turn ends here in every kind of session, so the log is written from this
  on('turn.complete', async ($, e, next) => {
    // Every turn's tokens count, a subagent's included
    const used = e.usage
    if (used) {
      const tokens =
        used.input_tokens + used.output_tokens + (used.cache_creation_input_tokens ?? 0) + (used.cache_read_input_tokens ?? 0)
      await update($, spend, s => ({ ...s, tokens: (s.tokens ?? 0) + tokens }))
    }
    await refreshSpend($).catch(() => undefined)

    if (e.agentId) {
      return next(e)
    }

    ticker?.cancel()
    ticker = undefined
    await update($, live, () => null)
    await retitle($)
    await countFilesChanged($).catch(() => undefined)
    await checkLanding($).catch(() => undefined)

    const turnActions = actions
    actions = []
    const turnAtEnd = currentTurn
    const ran = turnActions.filter(a => a.startsWith('ran:')).length
    const touched = new Set(turnActions.filter(a => /^(edited|wrote) /.test(a)).map(a => a.replace(/^\w+ /, ''))).size
    const detail = [ran && `${ran} command${ran === 1 ? '' : 's'}`, touched && `${touched} file${touched === 1 ? '' : 's'} edited`]
      .filter(Boolean)
      .join(' · ')
    const answer = e.reason === 'answer' ? e.answer : ''
    if (answer || turnActions.length) {
      // Summarized in the background so the turn's end is not held up
      void summarizeTurn($, request, turnActions, answer)
        .then(async summary => {
          if (summary.gist) {
            const fresh = summary.gist
            await update($, gist, now => (now === fresh ? now : fresh))
          }
          if (summary.done.length) {
            const at = await $.clock.now()
            await update($, done, list => [...list, ...summary.done.map(text => ({ text, at, detail: detail || undefined }))].slice(-50))
          }
          await save($)
          if (summary.ask && answer && currentTurn === turnAtEnd) {
            await addNeed($, 'turn', summary.ask)
          }
        })
        .catch(() => undefined)
    }

    return next(e)
  })

  // Claude Code is waiting on the person (idle, or a permission dialog)
  on('classic.Notification', async ($, e, next) => {
    // Idle reminders repeat what the turn summary already says, so only real dialogs count
    if (e.notification_type === 'permission_prompt' || e.notification_type === 'elicitation_dialog') {
      await addNeed($, 'notify', oneLine(e.message, 60))
    }

    return next(e)
  })

  // Where settings hooks run, each turn end carries the true list of scheduled and background work
  on('classic.Stop', async ($, e, next) => {
    // The turn is over, so no dialog from it is still open
    await dropNeeds($, n => n.id.startsWith('perm:') || n.id === 'notify')
    const known = await read($, upcoming)
    const crons: Upcoming[] = (e.session_crons ?? []).map(c => {
      const ours = known.find(u => u.id === c.id || (u.id === 'wakeup' && !c.recurring))
      return ours ?? { id: c.id, label: `${c.schedule}${c.recurring ? ' (repeats)' : ''}: ${oneLine(c.prompt, 45)}` }
    })
    const tasks: Upcoming[] = (e.background_tasks ?? [])
      .filter(t => /^(running|pending|in_progress)$/i.test(t.status))
      .map(t => known.find(u => u.taskId === t.id) ?? { id: t.id, taskId: t.id, label: `Running: ${oneLine(t.command ?? t.description, 45)}` })
    await update($, upcoming, () => [...crons, ...tasks])

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    pane.isSeen = true
    const { Box, Text, Button, Link } = $.ui.resolve(e)
    const b = await readBoard($)
    const width = Math.max(20, (e.props.bodyColumns ?? 40) - 1)
    const isPlan = b.cost.limits.some(l => l.kind !== 'spend_limit')
    const limit = [...b.cost.limits].sort((x, y) => y.percentUsed - x.percentUsed)[0]
    const shown = b.isExpanded ? b.log.slice(-12) : b.log.slice(-3)
    const hidden = b.log.length - shown.length
    const ctx = contextPercent(b.cost.context)
    const hasCost = b.cost.usd !== undefined || b.cost.isUnpriced || limit !== undefined || ctx !== undefined
    const unlanded = unlandedText(b.landed)
    // "Landed" is news only once the session has done something; what has not landed always is
    const showsLanding = !!unlanded || (!!b.landed && (b.log.length > 0 || b.work.edits > 0 || b.work.commands > 0))
    const isEmpty = !b.working && !b.now && !b.waiting.length && !b.log.length && !b.next.length && !showsLanding
    const w = b.working
    // Tokens processed are mostly cached context re-read each step: shown only where no cost is reported
    const tokens = (b.cost.tokens ?? 0) > 0 ? ` · ${tokenCount(b.cost.tokens ?? 0)} tokens processed` : ''

    return (
      <Box flexDirection="column" gap={1}>
        {(b.where || b.about) && (
          <Box flexDirection="column">
            {b.where && (
              <Text bold color="cyan" wrap="truncate-end">
                {b.where}
              </Text>
            )}
            {b.about && <Text wrap="wrap">{b.about}</Text>}
          </Box>
        )}

        {w && (
          <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
            {/* Plain text: a terminal without link support draws a Link's URL inline, which would push the title out */}
            <Text bold wrap="wrap">
              {w.key}
              {w.isPending ? '' : ` ${w.title}`}
              {w.state === 'closed' ? ' · closed' : ''}
            </Text>
            {w.isPending ? (
              <Text dimColor wrap="wrap">Details appear once Claude reads the issue.</Text>
            ) : (
              w.summary && <Text dimColor wrap="wrap">{w.summary}</Text>
            )}
            {(w.url || w.pr) && (
              <Box justifyContent="space-between" flexWrap="wrap" columnGap={2}>
                {w.url ? (
                  <Text dimColor>
                    <Link href={w.url} label="Issue ↗" />
                  </Text>
                ) : (
                  <Text> </Text>
                )}
                {w.pr && (
                  <Text color="green">
                    <Link href={w.pr.url} label={`PR #${w.pr.number} ↗`} />
                  </Text>
                )}
              </Box>
            )}
          </Box>
        )}

        {b.waiting.length > 0 && (
          <Box flexDirection="column">
            <Text bold inverse color="yellow">
              {' ⚑ NEEDS YOU '}
            </Text>
            {b.waiting.map(n => (
              <Text color="yellow" wrap="truncate-end">
                {'  '}
                {n.label}
              </Text>
            ))}
          </Box>
        )}

        {(b.now || !isEmpty) && (
          <Box flexDirection="column">
            {b.now ? (
              <Box flexDirection="column">
                <Text bold>● Working · {elapsed(b.now.now - b.now.startedAt)}</Text>
                {!w && b.now.request ? (
                  <Text dimColor wrap="truncate-end">
                    {'  “'}
                    {b.now.request}”
                  </Text>
                ) : null}
                {b.now.steps.slice(-3).map(step => (
                  <Text dimColor wrap="truncate-end">
                    {'  ✓ '}
                    {step}
                  </Text>
                ))}
                <Text wrap="truncate-end">
                  {'  ▸ '}
                  {b.now.current?.label ?? 'Thinking'}
                </Text>
              </Box>
            ) : (
              <Text dimColor={!b.waiting.length}>{b.waiting.length ? '○ Idle · waiting on you' : '○ Idle'}</Text>
            )}
            {b.next.map(u => (
              <Text dimColor wrap="truncate-end">
                {'  ⏱ '}
                {u.label}
              </Text>
            ))}
          </Box>
        )}

        {b.log.length > 0 && (
          <Box flexDirection="column">
            <Text wrap="truncate-end">
              <Text bold color="green">
                Done
              </Text>
              <Text dimColor>
                {'  ·  '}
                {filesLabel(b.work)} · {b.work.commands} command{b.work.commands === 1 ? '' : 's'}
              </Text>
            </Text>
            {shown.map((d, i) => (
              <Box key={`done-${i}`}>
                <Text wrap="wrap">
                  <Text color="green">{'  ✓ '}</Text>
                  {d.text}
                </Text>
                <Box position="absolute" top={-1} left={4} display="none" hover={{ display: 'flex' }} backgroundColor="gray" paddingX={1}>
                  <Text color="white">
                    {clockTime(d.at)}
                    {d.detail ? ` · ${d.detail}` : ''}
                  </Text>
                </Box>
              </Box>
            ))}
            {hidden > 0 && <Button key="more" plain dimColor label={`  + ${hidden} earlier`} onPress={() => update($, expanded, () => true)} />}
            {b.isExpanded && b.log.length > 3 && (
              <Button key="less" plain dimColor label="  Show fewer" onPress={() => update($, expanded, () => false)} />
            )}
          </Box>
        )}

        {showsLanding && b.landed && (
          <Box flexDirection="column">
            {unlanded ? (
              <Text wrap="wrap">
                <Text bold color="yellow">
                  ⚠ Not landed
                </Text>
                <Text color="yellow">
                  {'  ·  '}
                  {unlanded}
                </Text>
                <Text dimColor>
                  {'  ·  '}
                  {checkedText(b.landed)}
                </Text>
              </Text>
            ) : (
              <Text wrap="truncate-end">
                <Text color="green">✓ Landed</Text>
                <Text dimColor>
                  {'  ·  '}
                  {b.landed.own ? 'this session’s work is all' : 'all'} on {b.landed.target}, nothing uncommitted · {checkedText(b.landed)}
                </Text>
              </Text>
            )}
          </Box>
        )}

        {isEmpty && !b.now && (
          <Text dimColor wrap="wrap">
            Nothing yet. Name an issue (/issue #123) or start working, and the board fills in.
          </Text>
        )}

        {(hasCost || b.log.length > 0 || w) && (
          <Box flexDirection="column">
            {hasCost && (
              <Box flexDirection="column">
                <Text dimColor>{'─'.repeat(width)}</Text>
                <Box justifyContent="space-between">
                  <Text dimColor wrap="truncate-end">
                    {b.cost.isUnpriced
                      ? `cost not reported${tokens}`
                      : b.cost.usd !== undefined
                        ? `${money(b.cost.usd)}${isPlan ? ' API-equiv.' : ''}`
                        : 'no cost yet'}
                  </Text>
                  {limit && (
                    <Text color={limit.percentUsed >= 80 ? 'yellow' : undefined} dimColor={limit.percentUsed < 80}>
                      {`${LIMIT_SHORT[limit.kind] ?? limit.kind} ${meter(limit.percentUsed)} ${Math.round(limit.percentUsed)}%`}
                    </Text>
                  )}
                </Box>
                {ctx !== undefined && (
                  <Text color={ctx >= 80 ? 'yellow' : undefined} dimColor={ctx < 80} wrap="truncate-end">
                    {`Context ${meter(ctx)} ${ctx}%`}
                    {b.cost.context?.tokens !== undefined ? ` · ${tokenCount(b.cost.context.tokens)} / ${tokenCount(b.cost.context.window)}` : ''}
                  </Text>
                )}
              </Box>
            )}
            {(b.log.length > 0 || w) && (
              <Box justifyContent="flex-end" marginTop={hasCost ? 1 : 0}>
                <Button
                  key="copy"
                  label="Copy summary"
                  hotkey="c"
                  onPress={async press => {
                    const copied = await $.ui.copy({ text: await summaryText($), surface: press.surface })
                    $.ui.toast(copied.isCopied ? 'Session summary copied' : `Couldn't copy (${copied.reason})`)
                  }}
                />
              </Box>
            )}
          </Box>
        )}
      </Box>
    )
  })

  // One line above the prompt while something is happening and the pane is out of sight
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const b = await readBoard($)
    // Idle with work that has not landed is worth a line too: it is what makes closing the session unsafe
    const unlanded = b.log.length > 0 || b.work.edits > 0 || b.work.commands > 0 ? unlandedText(b.landed) : null
    if (pane.isSeen || e.props.hasSurvey || (!b.now && !b.waiting.length && !unlanded)) {
      return next(e)
    }
    const { Box, Text } = $.ui.resolve(e)
    const first = b.waiting[0]
    const bandCtx = contextPercent(b.cost.context)

    return (
      <Box>
        <Text wrap="truncate-end">
          {b.where && <Text bold color="cyan">{`${b.where} · `}</Text>}
          {b.working && (
            <Text color="cyan">
              {b.working.key}
              {b.working.title ? ` ${b.working.title}` : ''}
              {' · '}
            </Text>
          )}
          {b.now ? (
            <Text>
              ● {b.now.current?.label ?? 'Working'} · {elapsed(b.now.now - b.now.startedAt)}
            </Text>
          ) : (
            <Text dimColor>○ Idle</Text>
          )}
          {first && (
            <Text bold color="yellow">
              {` · ⚑ ${b.waiting.length > 1 ? `${b.waiting.length} need you: ` : ''}${first.label}`}
            </Text>
          )}
          {unlanded && <Text color="yellow">{` · ⚠ Not landed: ${unlanded}`}</Text>}
          {b.cost.usd ? <Text dimColor>{` · ${money(b.cost.usd)}`}</Text> : null}
          {bandCtx !== undefined ? (
            <Text color={bandCtx >= 80 ? 'yellow' : undefined} dimColor={bandCtx < 80}>{` · ctx ${bandCtx}%`}</Text>
          ) : null}
        </Text>
      </Box>
    )
  })
}
