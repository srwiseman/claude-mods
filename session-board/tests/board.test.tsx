import { expect, mock, test } from 'claude-code/testing'
import type { On, RenderPropsOf } from 'claude-code'

import { findIssueRef, fingerprint, isBrokenIssue, issueRefFromRead, looksLikeError } from '../hooks/issue'

const PANE = { bodyColumns: 60 } as unknown as RenderPropsOf['Pane']
const settle = () => new Promise(r => setTimeout(r, 250))
const USAGE = { input_tokens: 1200, output_tokens: 300, cache_creation_input_tokens: 0, cache_read_input_tokens: 48500, model: 'claude-opus-5-5' }
const ended = (answer: string, turnId = 't1', agentId?: string) =>
  ({ answer, durationMs: 1000, isAborted: false, turnId, reason: 'answer', usage: USAGE, ...(agentId ? { agentId } : {}) }) as never

const NOW = Date.UTC(2026, 9, 6, 15, 30)
const BAND = { hasSurvey: false, isWorking: true, maxRows: 3, bodyColumns: 120 } as unknown as RenderPropsOf['AbovePrompt']
// What the engine was asked: pane titles, and the text put on the clipboard
let titles: string[] = []
let copied = ''
// What git answers in the test repository, by command line; a test may change any of them
let gitAnswers: Record<string, string> = {}
// A test's own answer to one git command line (it may come late); undefined leaves it to gitAnswers
let gitOverride: ((line: string) => unknown) | undefined
// When each untracked file was last written; unlisted files are new
let mtimes: Record<string, number> = {}
// Every model call the board made, and whether the account refuses Haiku 5.5
let modelCalls: { model: string; effort?: string }[] = []
let refuseNewest = false
// The context window as the engine reports it at session start
let contextFill: object = {}

// The plugin's store, kept where a test can look at it
const world = (on: On, summary: (prompt: string) => object, store = new Map<string, unknown>(), usd = 0.5) => {
  titles = []
  copied = ''
  mtimes = {}
  gitOverride = undefined
  modelCalls = []
  refuseNewest = false
  contextFill = {}
  gitAnswers = {
    'git rev-parse HEAD': 'abc123\n',
    'git rev-parse --abbrev-ref HEAD': 'main\n',
    'git symbolic-ref --short refs/remotes/origin/HEAD': 'origin/main\n',
    'git config user.email': 'me@example.com\n',
    'git log --author=me@example.com --format= --name-only abc123..HEAD': 'src/cart.ts\n',
    'git diff --name-only HEAD': 'src/checkout.ts\n',
    'git ls-files --others --exclude-standard': 'src/checkout.test.ts\nsrc/cart.ts\n',
  }
  on('fs.stat', (_$, e) => ({ value: { kind: 'file', size: 1, mtimeMs: mtimes[String(e.path).replace('/repo/', '')] ?? NOW + 1000, isLink: false } }) as never)
  mock.clock(on, { now: NOW })
  on('store.get', (_$, e) => ({ value: store.get(e.key) }) as never)
  on('store.set', (_$, e) => (store.set(e.key, e.value), { value: undefined }) as never)
  on('store.delete', (_$, e) => (store.delete(e.key), { value: undefined }) as never)
  on('store.keys', () => ({ value: [...store.keys()] }) as never)
  on('session.id', () => ({ value: 'session-1' }) as never)
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }) as never)
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: undefined }) as never)
  on('ui.open', (_$, e) => (titles.push(String(e.title)), { value: { isPlaced: true } }) as never)
  on('ui.copy', (_$, e) => ((copied = e.text), { value: { isCopied: true } }) as never)
  on('ui.toast', () => ({ value: undefined }) as never)
  on('ui.invalidate', () => ({ value: undefined }) as never)
  // What the engine draws above the prompt when the board has nothing to say there
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Box', props: {}, children: [] }) as never)
  on('classic.PermissionRequest', () => ({}))
  on('session.usage', () => ({ value: { startedAt: NOW, context: contextFill, rateLimits: [], cost: { usd } } }) as never)
  on('session.measure', (_$, e) => ({ changed: e.changed }) as never)
  on('session.repo', () => ({ value: { root: '/repo', remote: 'https://github.com/acme/app.git', internal: false, name: null } }) as never)
  on('session.cwd', () => ({ value: '/repo' }) as never)
  on('process.run', (_$, e) => {
    const line = e.argv.join(' ')
    const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }) as never
    const own = gitOverride?.(line)
    if (own !== undefined) return own as never
    if (line in gitAnswers) return ok(gitAnswers[line] ?? '')
    if (line.startsWith('gh issue view 57')) {
      return ok(JSON.stringify({ number: 57, title: 'Login fails after password reset', body: 'Users get a 500 after resetting their password. Expected: they can sign in.', state: 'OPEN', url: 'https://github.com/acme/app/issues/57' }))
    }
    return { value: { exitCode: 1, stdout: '', stderr: 'not found', isStdoutTruncated: false, isStderrTruncated: false } } as never
  })
  on('ui.status', () => ({ value: undefined }) as never)
  on('classic.Notification', () => ({}))
  on('classic.Stop', () => ({}))
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('prompt.submit', (_$, e) => ({ text: e.text }) as never)
  on('model.complete', (_$, e) => {
    modelCalls.push({ model: e.model, effort: e.effort })
    if (refuseNewest && e.model === 'claude-haiku-5-5') {
      return { value: { isAnswered: false, reason: 'api-error', status: 404, error: 'not_found_error', usage: {} } } as never
    }
    return { value: { isAnswered: true, text: JSON.stringify(summary(e.prompt)), usage: {} } } as never
  })
  on('tool.call', (_$, e) => {
    if (e.tool === 'Bash' && e.command.startsWith('gh issue view 57')) {
      const out = 'title:\tLogin fails after password reset\nstate:\tOPEN\nnumber:\t57\n--\nUsers get a 500.'
      return { result: { stdout: out, stderr: '', interrupted: false }, text: out } as never
    }
    if (e.tool === 'Bash' && e.command.startsWith('gh issue view 99')) {
      const out = 'title:\tUnrelated dark mode request\nnumber:\t99'
      return { result: { stdout: out, stderr: '', interrupted: false }, text: out } as never
    }
    if (e.tool === 'Bash' && e.command.startsWith('gh issue view 77')) {
      // An older gh rejects a field; chained with `|| true` the call still reads as a success
      const err = 'Unknown JSON field: "issueType"\nAvailable fields:\n  assignees\n  body\n  title'
      return { result: { stdout: '', stderr: err, interrupted: false }, text: err } as never
    }
    if (e.tool === 'Bash' && e.command.startsWith('gh issue view 404')) {
      const out = 'title:\tPage not found after login\nstate:\tOPEN\nnumber:\t404\n--\nError: users see a 404 page.'
      return { result: { stdout: out, stderr: '', interrupted: false }, text: out } as never
    }
    if (e.tool === 'Bash' && e.command.startsWith('gh pr create')) {
      return { result: {}, text: 'https://github.com/acme/app/pull/60' } as never
    }
    if (e.tool === 'Bash' && e.command === 'npm ci --broken') {
      return { result: { stdout: '', stderr: 'npm ERR!', interrupted: false }, text: 'npm ERR!', isError: true } as never
    }
    if (e.tool === 'Bash' && e.run_in_background) {
      return { result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bg123' } } as never
    }
    if (e.tool === 'CronCreate') {
      return { result: { id: 'cron1', humanSchedule: 'Today at 5pm', recurring: false } } as never
    }
    if (e.tool === 'ScheduleWakeup') {
      return { result: { scheduledFor: Date.UTC(2026, 9, 6, 16, 0), clampedDelaySeconds: 1800, wasClamped: false } }
    }
    return { result: {} as never }
  })
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`logs outcomes, schedule and needs on ${surface}`, async ($, on) => {
    let sent = ''
    world(on, prompt => {
      sent = prompt
      return { done: ['Fixed the login bug so users can sign in again'], ask: null }
    })

    await $.turn.start({ text: 'fix the login bug', turnId: 't1' })
    await $.tool.call({ tool: 'Edit', file_path: '/Users/someone/repo/src/auth.ts', old_string: 'a', new_string: 'b' })
    await $.tool.call({ tool: 'Bash', command: 'npm test', description: 'Run the test suite' })
    await $.turn.complete(ended('Fixed it; tests pass.'))
    await settle()
    await $.tool.call({ tool: 'ScheduleWakeup', delaySeconds: 1800, reason: 'check the CI run', prompt: 'check CI', noop: false })

    // The model is shown the request and the actions, never the person's home folder
    expect(sent).toContain('fix the login bug')
    expect(sent).toContain('edited src/auth.ts')
    expect(sent).toContain('ran: Run the test suite')
    expect(sent.includes('/Users/someone')).toBe(false)

    const ui = await $.ui.mount({ plugin: 'session-board', surface, component: 'Pane', props: PANE, requestId: 'session-board' })
    expect(await ui.find({ text: /✓ Fixed the login bug so users can sign in again/ })).toBeDefined()
    expect(await ui.find({ text: /1 file edit · 1 command$/ })).toBeDefined()
    expect(await ui.find({ text: /Wake at .*check the CI run/ })).toBeDefined()
    // Tool calls that no dialog was shown for (auto mode) never reach "Needs you"
    expect(await ui.find({ text: /NEEDS YOU/ })).toBeUndefined()
  })
}

test('only a dialog really shown counts, and it clears once answered', async ($, on) => {
  world(on, () => ({ done: [], ask: null }))
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })

  await $.classic.Notification({ message: 'Claude is waiting for your input', notification_type: 'idle_prompt' })
  expect(await ui.find({ text: /NEEDS YOU/ })).toBeUndefined()

  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'git push', description: 'Push to GitHub' } } as never)
  expect(await ui.find({ text: /⚑ NEEDS YOU/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^  Approve Bash: Push to GitHub$/ })).toBeDefined()
  expect(titles).toContain('Session · ⚑ 1')

  await $.tool.call({ tool: 'Bash', command: 'git push', description: 'Push to GitHub' })
  expect(await ui.find({ text: /NEEDS YOU/ })).toBeUndefined()
  expect(titles[titles.length - 1]).toBe('Session')
})

test('the log is saved, restored after a restart, and reset by /clear', async ($, on) => {
  const stored = new Map<string, unknown>([
    ['board:session-1', { done: [{ text: 'Shipped the login fix', at: NOW }], activity: { edits: 3, commands: 2 }, savedAt: NOW }],
    ['board:old-session', { done: [], activity: { edits: 0, commands: 0 }, savedAt: NOW - 40 * 24 * 60 * 60 * 1000 }],
  ])
  world(on, () => ({ done: ['Added a dark mode toggle'], ask: null }), stored)

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })
  expect(await ui.find({ text: /✓ Shipped the login fix/ })).toBeDefined()
  expect(await ui.find({ text: /3 file edits · 2 commands$/ })).toBeDefined()
  expect(stored.has('board:old-session')).toBe(false)

  await $.turn.complete(ended('Added it.'))
  await settle()
  const saved = stored.get('board:session-1') as { done: { text: string }[] }
  expect(saved.done.map(d => d.text)).toEqual(['Shipped the login fix', 'Added a dark mode toggle'])

  await $.session.end({ reason: 'clear', sessionId: 'session-1', resume: {} } as never)
  expect(await ui.find({ text: /Done  ·/ })).toBeUndefined()
})

test('a question-only turn logs nothing but surfaces the ask', async ($, on) => {
  world(on, () => ({ done: [], ask: 'Decide: install mod as a plugin?' }))
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })

  await $.turn.complete(ended('Two ways. Want me to set up option 1?'))
  await settle()

  expect(await ui.find({ text: /Done  ·/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^  Decide: install mod as a plugin\?$/ })).toBeDefined()
})

test('shows the session cost and plan limits as they move', async ($, on) => {
  world(on, () => ({ done: [], ask: null }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })
  expect(await ui.find({ type: 'Text', text: /^\$0\.50$/ })).toBeDefined()

  await $.session.measure({
    context: {},
    cost: { usd: 3.4 },
    rateLimits: [{ kind: 'five_hour', percentUsed: 85 }, { kind: 'seven_day', percentUsed: 12.5 }],
    changed: ['cost', 'rateLimits'],
  } as never)
  expect(await ui.find({ type: 'Text', text: /^\$3\.40 API-equiv\.$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^5h ▓▓▓▓▓▓▓░ 85%$/ })).toBeDefined()
})

test('a subagent finishing logs nothing; an ask overtaken by a newer turn is dropped', async ($, on) => {
  let calls = 0
  world(on, () => (calls++, { done: ['Shipped it'], ask: 'Decide: ship now?' }))
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })

  await $.turn.start({ text: 'ship it', turnId: 't1' })
  await $.turn.complete(ended('Subagent report', 't1', 'agent-7'))
  await settle()
  expect(calls).toBe(0)

  await $.turn.complete(ended('Ready. Ship now?', 't1'))
  await $.turn.start({ text: '', turnId: 't2' })
  await settle()
  expect(await ui.find({ text: /✓ Shipped it/ })).toBeDefined()
  expect(await ui.find({ text: /NEEDS YOU/ })).toBeUndefined()
})

test('finds issues people name, and ignores look-alikes', () => {
  expect(findIssueRef('can you take issue 57?')?.key).toBe('#57')
  expect(findIssueRef('work through #12 to a PR')?.key).toBe('#12')
  expect(findIssueRef('see https://github.com/acme/app/issues/88')).toEqual({
    key: '#88', url: 'https://github.com/acme/app/issues/88', repo: 'acme/app', number: 88,
  })
  expect(findIssueRef('pick up the ENG-42 ticket')?.key).toBe('ENG-42')
  expect(findIssueRef('https://acme.atlassian.net/browse/PAY-7')?.key).toBe('PAY-7')
  expect(findIssueRef('fix the UTF-8 bug in the parser')).toBeNull()
  expect(findIssueRef('bump to version 2.0 and ENG-42 later')).toBeNull()
  expect(findIssueRef('make the font size 12')).toBeNull()
})

test('shows the issue being worked on, links its PR, and keeps it when Claude reads another', async ($, on) => {
  world(on, prompt =>
    prompt.includes('issue tracker')
      ? prompt.includes('Login fails')
        ? { key: '#57', title: 'Login fails after password reset', summary: 'Users hit a 500 after a reset; done when they can sign in.', state: 'open' }
        : { key: '#99', title: 'Unrelated dark mode request', summary: 'Add dark mode.', state: 'open' }
      : { done: [], ask: null },
  )
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })

  await $.prompt.submit({ text: "Let's work issue #57 through to a PR" } as never)
  await settle()
  expect(await ui.find({ type: 'Text', text: /^#57 Login fails after password reset$/ })).toBeDefined()
    expect(await ui.find({ text: /done when they can sign in/ })).toBeDefined()

  await $.tool.call({ tool: 'Bash', command: 'gh issue view 99', description: 'Read a related issue' })
  await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill', description: 'Open the pull request' })
  await settle()
  expect(await ui.find({ type: 'Text', text: /^#57 Login fails after password reset$/ })).toBeDefined()
  expect(await ui.find({ text: /PR #60 ↗/ })).toBeDefined()
  const drawn = JSON.stringify(await ui.drawn())
  expect(drawn).toContain('"href":"https://github.com/acme/app/pull/60"')
  expect(drawn).toContain('"href":"https://github.com/acme/app/issues/57"')

  await $.command.run({ command: 'issue', args: 'clear' } as never)
  expect(await ui.find({ text: /#57/ })).toBeUndefined()
})

test('shows live progress while a turn runs, and clears it when the turn ends', async ($, on) => {
  world(on, () => ({ done: ['Fixed the flaky checkout test'], ask: null }))
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })

  await $.turn.start({ text: 'fix the flaky checkout test', turnId: 't1' })
  expect(await ui.find({ text: /● Working · 0s/ })).toBeDefined()
  expect(await ui.find({ text: /“fix the flaky checkout test”/ })).toBeDefined()
  expect(await ui.find({ text: /▸ Thinking/ })).toBeDefined()

  await $.tool.call({ tool: 'Edit', file_path: '/repo/src/checkout.ts', old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Bash', command: 'npm test -- checkout', description: 'Run the checkout tests' })
  await $.tool.call({ tool: 'Bash', command: 'npm test -- checkout', description: 'Run the checkout tests' })
  expect(await ui.find({ text: /✓ Run the checkout tests/ })).toBeDefined()
  expect((await ui.findAll({ type: 'Text', text: /✓ Run the checkout tests/ })).length).toBe(1)

  await $.turn.complete(ended('Fixed it.'))
  await settle()
  expect(await ui.find({ text: /● Working/ })).toBeUndefined()
  expect(await ui.find({ text: /✓ Fixed the flaky checkout test/ })).toBeDefined()
})

test('says the cost is not reported, with tokens, where the setup prices nothing', async ($, on) => {
  world(on, () => ({ done: [], ask: null }), new Map(), 0)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })
  expect(await ui.find({ type: 'Text', text: /^\$0\.00$/ })).toBeDefined()

  await $.turn.complete(ended('Done.'))
  await settle()
  expect(await ui.find({ type: 'Text', text: /^cost not reported · 50k tokens processed$/ })).toBeDefined()
})

test('counts files changed with git, however Claude changed them', async ($, on) => {
  world(on, () => ({ done: ['Fixed checkout totals'], ask: null }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })

  await $.turn.start({ text: 'fix checkout totals', turnId: 't1' })
  // Edited through the shell, as auto mode often does: no Edit tool call at all
  await $.tool.call({ tool: 'Bash', command: "sed -i '' 's/a/b/' src/cart.ts", description: 'Fix the rounding in cart totals' })
  await $.turn.complete(ended('Fixed.'))
  await settle()

  expect(await ui.find({ text: /3 files changed · 1 command$/ })).toBeDefined()
})

test('says what has not landed, so the session can be closed without asking', async ($, on) => {
  world(on, () => ({ done: ['Fixed checkout totals'], ask: null }))
  gitAnswers['git rev-parse --verify --quiet origin/main'] = 'def456\n'
  gitAnswers['git cherry origin/main HEAD'] = '+ aaa111\n- bbb222\n+ ccc333\n'
  gitAnswers['git rev-list --count HEAD --not --remotes'] = '1\n'
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })

  await $.turn.start({ text: 'fix checkout totals', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'git commit -am fix', description: 'Commit the fix' })
  await $.turn.complete(ended('Committed.'))
  await settle()

  // A commit already on main by patch (rebased and pushed) counts as landed; new untracked files count as uncommitted
  expect(await ui.find({ text: /⚠ Not landed/ })).toBeDefined()
  expect(await ui.find({ text: /2 commits not on main \(1 unpushed\) · 3 files uncommitted/ })).toBeDefined()

  // Landed: pushed to main and nothing left in the working tree
  gitAnswers['git cherry origin/main HEAD'] = '- aaa111\n- ccc333\n'
  gitAnswers['git diff --name-only HEAD'] = ''
  gitAnswers['git ls-files --others --exclude-standard'] = ''
  await $.turn.start({ text: 'land it', turnId: 't2' })
  await $.turn.complete(ended('Landed.', 't2'))
  await settle()
  expect(await ui.find({ text: /⚠ Not landed/ })).toBeUndefined()
  expect(await ui.find({ text: /✓ Landed/ })).toBeDefined()
  expect(await ui.find({ text: /all on origin\/main, nothing uncommitted/ })).toBeDefined()
})

test('a slow check that looked mid-merge does not overwrite the check made after it', async ($, on) => {
  world(on, () => ({ done: [], ask: null }))
  gitAnswers['git rev-parse --verify --quiet origin/main'] = 'def456\n'
  gitAnswers['git cherry origin/main HEAD'] = ''
  gitAnswers['git diff --name-only HEAD'] = ''
  gitAnswers['git ls-files --others --exclude-standard'] = ''
  // The first look at the working tree is answered late, with what a merge had half written; later looks are clean
  let diffs = 0
  gitOverride = line => {
    if (line !== 'git diff --name-only HEAD') return undefined
    const stdout = diffs++ === 0 ? 'a.ts\nb.ts\nc.ts\nd.ts\ne.ts\nf.ts\n' : ''
    const answer = { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    return diffs === 1 ? new Promise(r => setTimeout(() => r(answer), 150)) : answer
  }
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })

  await $.turn.start({ text: 'merge it', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'git merge feature', description: 'Merge the branch' })
  await $.turn.complete(ended('Merged.'))
  await settle()
  expect(await ui.find({ text: /6 files uncommitted/ })).toBeUndefined()
  expect(await ui.find({ text: /✓ Landed/ })).toBeDefined()
})

test('the band says what has not landed while idle and the pane is out of sight', async ($, on) => {
  world(on, () => ({ done: [], ask: null }))
  gitAnswers['git rev-parse --verify --quiet origin/main'] = 'def456\n'
  gitAnswers['git cherry origin/main HEAD'] = '+ aaa111\n+ ccc333\n'
  gitAnswers['git rev-list --count HEAD --not --remotes'] = '0\n'
  const before = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'AbovePrompt', props: BAND })
  // Nothing done in this session yet: a dirty tree it inherited is not news above the prompt
  expect(await before.find({ text: /Not landed/ })).toBeUndefined()

  await $.turn.start({ text: 'commit it', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'git commit -am fix', description: 'Commit the fix' })
  await $.turn.complete(ended('Committed.'))
  await settle()
  const band = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'AbovePrompt', props: BAND })
  expect(await band.find({ text: /○ Idle/ })).toBeDefined()
  expect(await band.find({ text: /⚠ Not landed: 2 commits not on main · 3 files uncommitted/ })).toBeDefined()
})

test('without a remote, measures against the local main and says nothing of pushing', async ($, on) => {
  world(on, () => ({ done: [], ask: null }))
  delete gitAnswers['git symbolic-ref --short refs/remotes/origin/HEAD']
  gitAnswers['git rev-parse --verify --quiet main'] = 'def456\n'
  gitAnswers['git cherry main HEAD'] = '+ aaa111\n'
  gitAnswers['git diff --name-only HEAD'] = ''
  gitAnswers['git ls-files --others --exclude-standard'] = ''
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })
  await settle()

  expect(await ui.find({ text: /·  1 commit not on main$/ })).toBeDefined()
  expect(await ui.find({ text: /unpushed/ })).toBeUndefined()
})

test('knows which issue a read is for, from the call itself', () => {
  expect(issueRefFromRead('Bash', { command: 'gh issue view 57 --comments' })?.key).toBe('#57')
  expect(issueRefFromRead('Bash', { command: 'gh issue view 12 --repo acme/app' })).toEqual({ key: '#12', number: 12, repo: 'acme/app' })
  expect(issueRefFromRead('WebFetch', { url: 'https://github.com/acme/app/issues/88' })?.key).toBe('#88')
  expect(issueRefFromRead('mcp__github__get_issue', { owner: 'acme', repo: 'app', issue_number: 31 })?.key).toBe('#31')
  expect(issueRefFromRead('mcp__atlassian__getJiraIssue', { issueIdOrKey: 'PAY-7' })?.key).toBe('PAY-7')
  expect(fingerprint('same text')).toBe(fingerprint('same text'))
  expect(fingerprint('same text')).not.toBe(fingerprint('same text!'))
})

test('summarizes an issue once, however often Claude re-reads it', async ($, on) => {
  let issueCalls = 0
  world(on, prompt => {
    if (!prompt.includes('issue tracker')) return { done: [], ask: null }
    issueCalls++
    return { key: '#57', title: 'Login fails after password reset', summary: 'Users hit a 500 after a reset.', state: 'open' }
  })
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })

  await $.prompt.submit({ text: 'take issue #57' } as never)
  await settle()
  expect(issueCalls).toBe(1)

  // Claude reads the same issue twice, then a related one, while #57 is pinned
  await $.tool.call({ tool: 'Bash', command: 'gh issue view 57', description: 'Read the issue' })
  await $.tool.call({ tool: 'Bash', command: 'gh issue view 57 --comments', description: 'Read the comments' })
  await $.tool.call({ tool: 'Bash', command: 'gh issue view 99', description: 'Read a related issue' })
  await settle()
  expect(issueCalls).toBe(1)
  expect(await ui.find({ type: 'Text', text: /^#57 Login fails after password reset$/ })).toBeDefined()
})

test('keeps Done short, expands on request, and copies the session as a write-up', async ($, on) => {
  let turn = 0
  world(on, prompt =>
    prompt.includes('issue tracker')
      ? { key: '#57', title: 'Login fails after password reset', summary: 'Users hit a 500.', state: 'open' }
      : { done: [`Result ${++turn}`], ask: null },
  )
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })
  await $.prompt.submit({ text: 'take issue #57' } as never)
  for (const id of ['t1', 't2', 't3', 't4', 't5']) {
    await $.turn.start({ text: 'go', turnId: id })
    await $.tool.call({ tool: 'Bash', command: 'npm test', description: 'Run the tests' })
    await $.turn.complete(ended('ok', id))
    await settle()
  }

  expect(await ui.find({ text: /Result 5/ })).toBeDefined()
  expect(await ui.find({ text: /Result 2/ })).toBeUndefined()
  await $.ui.press({ plugin: 'session-board', key: 'more' })
  expect(await ui.find({ text: /Result 1/ })).toBeDefined()
  await $.ui.press({ plugin: 'session-board', key: 'less' })
  expect(await ui.find({ text: /Result 1/ })).toBeUndefined()

  await $.ui.press({ plugin: 'session-board', key: 'copy' })
  expect(copied).toContain('#57 Login fails after password reset (https://github.com/acme/app/issues/57)')
  expect(copied).toContain('- Result 1')
  expect(copied).toContain('- Result 5')
})

test('shows a one-line band above the prompt while working and the pane is out of sight', async ($, on) => {
  world(on, () => ({ done: [], ask: null }))
  const idle = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'AbovePrompt', props: BAND })
  expect(await idle.find({ text: /●/ })).toBeUndefined()

  await $.turn.start({ text: 'fix it', turnId: 't1' })
  const band = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'AbovePrompt', props: BAND })
  expect(await band.find({ text: /● Working · 0s/ })).toBeDefined()

  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'git push', description: 'Push to GitHub' } } as never)
  expect(await band.find({ text: /⚑ Approve Bash: Push to GitHub/ })).toBeDefined()
})

test('tells error output from issues, including issues about errors', () => {
  expect(looksLikeError('Unknown JSON field: "issueType"\nAvailable fields:\n  body')).toBe(true)
  expect(looksLikeError('GraphQL: Could not resolve to an issue or pull request with the number of 9999.')).toBe(true)
  expect(looksLikeError('To get started with GitHub CLI, please run:  gh auth login')).toBe(true)
  expect(looksLikeError('{"error": "Not Found"}')).toBe(true)
  expect(looksLikeError('')).toBe(true)
  expect(looksLikeError('title:\tPage not found after login\nstate:\tOPEN\n--\nError: 404')).toBe(false)
  expect(looksLikeError('{"number": 12, "title": "Error: request failed", "body": "..."}')).toBe(false)
  expect(isBrokenIssue({ title: 'Unknown JSON field issueType', summary: '' })).toBe(true)
  expect(isBrokenIssue({ title: 'Page not found after login', summary: 'Users see a 404.' })).toBe(false)
})

test('never puts a failed read on the board, but still reads issues about errors', async ($, on) => {
  let issueCalls = 0
  world(on, prompt => {
    if (!prompt.includes('issue tracker')) return { done: [], ask: null }
    issueCalls++
    return { key: '#404', title: 'Page not found after login', summary: 'Users see a 404 after signing in.', state: 'open' }
  })
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })

  await $.tool.call({ tool: 'Bash', command: 'gh issue view 77 --json title,issueType || true', description: 'Read the issue' })
  await settle()
  expect(issueCalls).toBe(0)
  expect(await ui.find({ text: /Unknown JSON field/ })).toBeUndefined()

  await $.tool.call({ tool: 'Bash', command: 'gh issue view 404', description: 'Read the issue' })
  await settle()
  expect(issueCalls).toBe(1)
  expect(await ui.find({ type: 'Text', text: /^#404 Page not found after login$/ })).toBeDefined()
})

test('drops a broken issue card saved by an earlier version', async ($, on) => {
  const stored = new Map<string, unknown>([
    ['board:session-1', { done: [], activity: { edits: 0, commands: 0 }, issue: { key: '#77', title: 'Unknown JSON field issueType', summary: '' }, savedAt: NOW }],
  ])
  world(on, () => ({ done: [], ask: null }), stored)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })
  expect(await ui.find({ text: /Unknown JSON field/ })).toBeUndefined()
})

test('reads the issue a person names, not numbers in PRs, steps or other messages', () => {
  expect(findIssueRef('address the review on PR #60')).toBeNull()
  expect(findIssueRef('see pull request #60 and step #2')).toBeNull()
  expect(findIssueRef('look at #12 too')).toEqual({ key: '#12', number: 12, isBare: true })
  expect(findIssueRef('now take issue 88')).toEqual({ key: '#88', number: 88 })
})

test('stays on the issue at hand when other numbers come up mid-task', async ($, on) => {
  world(on, prompt =>
    prompt.includes('issue tracker') ? { key: '#57', title: 'Login fails after password reset', summary: 'Users hit a 500.', state: 'open' } : { done: [], ask: null },
  )
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })
  const showing57 = async () => expect(await ui.find({ type: 'Text', text: /^#57 Login fails after password reset$/ })).toBeDefined()

  await $.prompt.submit({ text: 'take issue #57', origin: { kind: 'composer' } } as never)
  await settle()
  await showing57()

  // A background task's notice, a PR number, and a stray #12 from the person
  await $.prompt.submit({ text: 'Task finished: rebased onto #88 and pushed', origin: { kind: 'task-notification' } } as never)
  await $.prompt.submit({ text: 'address the review on PR #60', origin: { kind: 'composer' } } as never)
  await $.prompt.submit({ text: 'also the flaky test from #12', origin: { kind: 'composer' } } as never)
  await settle()
  await showing57()

  // Named clearly, but gh says there is no such issue (a PR's number): the card stays
  await $.prompt.submit({ text: 'now take issue 99', origin: { kind: 'composer' } } as never)
  await settle()
  await showing57()
  expect(await ui.find({ text: /Details appear/ })).toBeUndefined()

  // Named clearly on another tracker: the board follows the person
  await $.prompt.submit({ text: 'switch to the ENG-42 ticket', origin: { kind: 'composer' } } as never)
  await settle()
  expect(await ui.find({ type: 'Text', text: /^ENG-42$/ })).toBeDefined()
})

test('a task notice does not clear what needs you', async ($, on) => {
  world(on, () => ({ done: [], ask: null }))
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })
  await $.classic.Notification({ message: 'Claude needs your permission to use Bash', notification_type: 'permission_prompt' })
  await $.prompt.submit({ text: 'Background build finished', origin: { kind: 'task-notification' } } as never)
  expect(await ui.find({ text: /NEEDS YOU/ })).toBeDefined()
  await $.prompt.submit({ text: 'ok', origin: { kind: 'composer' } } as never)
  expect(await ui.find({ text: /NEEDS YOU/ })).toBeUndefined()
})

test('a card stuck waiting for details gives way to the issue Claude reads', async ($, on) => {
  const stored = new Map<string, unknown>([
    ['board:session-1', { done: [], activity: { edits: 0, commands: 0 }, issue: { key: '#88', title: '', summary: '', isPinned: true, isPending: true }, savedAt: NOW }],
  ])
  world(on, prompt =>
    prompt.includes('issue tracker') ? { key: '#57', title: 'Login fails after password reset', summary: 'Users hit a 500.', state: 'open' } : { done: [], ask: null },
  stored)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })
  expect(await ui.find({ text: /Details appear/ })).toBeDefined()

  await $.tool.call({ tool: 'Bash', command: 'gh issue view 57', description: 'Read the issue' })
  await settle()
  expect(await ui.find({ type: 'Text', text: /^#57 Login fails after password reset$/ })).toBeDefined()
})

test('Up next lines end when their work does, without the Stop hook', async ($, on) => {
  world(on, () => ({ done: [], ask: null }))
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })
  const shows = async (text: RegExp) => (await ui.find({ text })) !== undefined

  // A background install: listed while it runs, gone when its notice arrives
  await $.tool.call({ tool: 'Bash', command: 'npm ci', description: 'Install JS dependencies', run_in_background: true })
  expect(await shows(/Running: Install JS dependencies/)).toBe(true)
  await $.prompt.submit({ text: '<task-notification><task-id>bg123</task-id><status>completed</status></task-notification>', origin: { kind: 'task-notification' } } as never)
  expect(await shows(/Install JS dependencies/)).toBe(false)

  // One that failed to start never shows
  await $.tool.call({ tool: 'Bash', command: 'npm ci --broken', description: 'Install broken deps', run_in_background: true })
  expect(await shows(/Install broken deps/)).toBe(false)

  // Stopped by Claude
  await $.tool.call({ tool: 'Bash', command: 'npm run dev', description: 'Start the dev server', run_in_background: true })
  expect(await shows(/Start the dev server/)).toBe(true)
  await $.tool.call({ tool: 'TaskStop', task_id: 'bg123' } as never)
  expect(await shows(/Start the dev server/)).toBe(false)

  // A wakeup and a one-shot cron, gone once they fire
  await $.tool.call({ tool: 'ScheduleWakeup', delaySeconds: 1800, reason: 'check the CI run', prompt: 'check CI', noop: false })
  await $.tool.call({ tool: 'CronCreate', cron: '0 17 * * *', prompt: 'post the release notes', recurring: false } as never)
  expect(await shows(/Wake at .*check the CI run/)).toBe(true)
  expect(await shows(/post the release notes/)).toBe(true)
  await $.prompt.submit({ text: 'check CI', origin: { kind: 'scheduled-trigger' } } as never)
  expect(await shows(/check the CI run/)).toBe(false)
  expect(await shows(/post the release notes/)).toBe(true)
  await $.prompt.submit({ text: 'post the release notes', origin: { kind: 'scheduled-trigger' } } as never)
  expect(await shows(/post the release notes/)).toBe(false)
})

test('counts the files a PR would show, not what a pull or old build output added', async ($, on) => {
  world(on, () => ({ done: ['Fixed checkout totals'], ask: null }))
  const pr = Array.from({ length: 30 }, (_, i) => `src/feature/file${i}.ts`)
  const oldBuild = Array.from({ length: 400 }, (_, i) => `dist/chunk${i}.js`)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })

  // Claude branched, pulled a newer main, and the repo holds old untracked build output
  Object.assign(gitAnswers, {
    'git rev-parse --abbrev-ref HEAD': 'fix-57\n',
    'git merge-base HEAD origin/main': 'fork1\n',
    'git diff --name-only fork1': pr.join('\n') + '\n',
    'git diff --name-only abc123': Array.from({ length: 479 }, (_, i) => `x${i}`).join('\n'),
    'git ls-files --others --exclude-standard': [...oldBuild, 'src/feature/new.test.ts'].join('\n') + '\n',
  })
  for (const path of oldBuild) mtimes[path] = NOW - 86_400_000

  await $.turn.start({ text: 'fix checkout totals', turnId: 't1' })
  await $.turn.complete(ended('Fixed.'))
  await settle()
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })
  expect(await ui.find({ text: /31 files changed/ })).toBeDefined()

  // Back on main after a pull: only the person's own commits count
  Object.assign(gitAnswers, { 'git rev-parse --abbrev-ref HEAD': 'main\n', 'git ls-files --others --exclude-standard': '' })
  await $.turn.start({ text: 'small fix', turnId: 't2' })
  await $.turn.complete(ended('Done.', 't2'))
  await settle()
  expect(await ui.find({ text: /2 files changed/ })).toBeDefined()
})

test('shows tokens only where no cost is reported', async ($, on) => {
  world(on, () => ({ done: [], ask: null }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.turn.complete(ended('Done.'))
  await settle()
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })
  expect(await ui.find({ type: 'Text', text: /^\$0\.50$/ })).toBeDefined()
  expect(await ui.find({ text: /tokens/ })).toBeUndefined()
})

test('summarizes with Claude Haiku 5.5 at low effort', async ($, on) => {
  world(on, prompt =>
    prompt.includes('issue tracker') ? { key: '#57', title: 'Login fails after password reset', summary: 'Users hit a 500.', state: 'open' } : { done: ['Fixed it'], ask: null },
  )
  await $.prompt.submit({ text: 'take issue #57' } as never)
  await $.turn.complete(ended('Fixed.'))
  await settle()
  expect(modelCalls.length).toBe(2)
  expect(modelCalls.every(c => c.model === 'claude-haiku-5-5' && c.effort === 'low')).toBe(true)
})

test('falls back to Haiku 4.5 once where 5.5 is refused, and stays there', async ($, on) => {
  world(on, () => ({ done: ['Fixed it'], ask: null }))
  refuseNewest = true
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })

  await $.turn.complete(ended('Fixed.'))
  await settle()
  expect(modelCalls.map(c => c.model)).toEqual(['claude-haiku-5-5', 'claude-haiku-4-5-20251001'])
  expect(await ui.find({ text: /✓ Fixed it/ })).toBeDefined()

  await $.turn.complete(ended('Again.', 't2'))
  await settle()
  expect(modelCalls.map(c => c.model)).toEqual(['claude-haiku-5-5', 'claude-haiku-4-5-20251001', 'claude-haiku-4-5-20251001'])
})

test('shows how full the context window is, in the footer and the band', async ($, on) => {
  world(on, () => ({ done: [], ask: null }))
  contextFill = { tokens: 380_000, window: 1_000_000, percent: 38 }
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'go', turnId: 't1' })
  const band = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'AbovePrompt', props: BAND })
  expect(await band.find({ text: /ctx 38%/ })).toBeDefined()

  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })
  expect(await ui.find({ type: 'Text', text: /^Context ▓▓▓░░░░░ 38% · 380k \/ 1M$/ })).toBeDefined()

  await $.session.measure({ context: { tokens: 850_000, window: 1_000_000, percent: 85 }, rateLimits: [], changed: ['context'] } as never)
  const near = await ui.find({ type: 'Text', text: /^Context ▓▓▓▓▓▓▓░ 85%/ })
  expect(near?.props.color).toBe('yellow')
})

test('a merge and push inside a turn read as landed as soon as the command ends, with when it was checked', async ($, on) => {
  world(on, () => ({ done: [], ask: null }))
  gitAnswers['git rev-parse --verify --quiet origin/main'] = 'def456\n'
  gitAnswers['git cherry origin/main HEAD'] = '+ aaa111\n'
  gitAnswers['git rev-list --count HEAD --not --remotes'] = '0\n'
  gitAnswers['git diff --name-only HEAD'] = ''
  gitAnswers['git ls-files --others --exclude-standard'] = ''
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })

  await $.turn.start({ text: 'land it', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'git commit -am fix', description: 'Commit the fix' })
  await settle()
  expect(await ui.find({ text: /1 commit not on main/ })).toBeDefined()
  expect(await ui.find({ text: /checked \d+:\d\d/ })).toBeDefined()

  // The turn is still running: no turn end and no timer has come round, only the command that landed it
  gitAnswers['git cherry origin/main HEAD'] = '- aaa111\n'
  await $.tool.call({ tool: 'Bash', command: 'git merge feature && git push', description: 'Merge and push' })
  await settle()
  expect(await ui.find({ text: /⚠ Not landed/ })).toBeUndefined()
  expect(await ui.find({ text: /✓ Landed/ })).toBeDefined()
})

test('an answer git has stopped renewing says so instead of standing as fresh', async ($, on) => {
  world(on, () => ({ done: [], ask: null }))
  gitAnswers['git rev-parse --verify --quiet origin/main'] = 'def456\n'
  gitAnswers['git cherry origin/main HEAD'] = '+ aaa111\n'
  gitAnswers['git rev-list --count HEAD --not --remotes'] = '0\n'
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })
  await $.turn.start({ text: 'commit it', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'git commit -am fix', description: 'Commit the fix' })
  await settle()
  expect(await ui.find({ text: /1 commit not on main/ })).toBeDefined()

  gitOverride = line =>
    line === 'git cherry origin/main HEAD'
      ? { value: { exitCode: 128, stdout: '', stderr: 'fatal', isStdoutTruncated: false, isStderrTruncated: false } }
      : undefined
  await $.tool.call({ tool: 'Bash', command: 'git push', description: 'Push' })
  await settle()
  expect(await ui.find({ text: /git has not answered since \d+:\d\d/ })).toBeDefined()
})

test("in the main checkout, another session's commits and files are not this session's to land", async ($, on) => {
  world(on, () => ({ done: [], ask: null }))
  const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
  // The repository's main checkout, where someone else has an unpushed commit and a changed file already
  gitAnswers['git rev-parse --path-format=absolute --git-dir --git-common-dir'] = '/repo/.git\n/repo/.git\n'
  gitAnswers['git rev-parse --verify --quiet origin/main'] = 'def456\n'
  gitAnswers['git cherry origin/main HEAD'] = '+ other1\n'
  gitAnswers['git diff --name-only HEAD'] = 'theirs.ts\n'
  gitAnswers['git ls-files --others --exclude-standard --full-name'] = ''
  gitAnswers['git rev-list HEAD --not --remotes'] = 'other1\n'
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })

  await $.turn.start({ text: 'look around', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'ls', description: 'List the files' })
  await settle()
  expect(await ui.find({ text: /⚠ Not landed/ })).toBeUndefined()
  expect(await ui.find({ text: /this session’s work is all on origin\/main/ })).toBeDefined()

  // This session's own command commits one change and leaves another file edited
  // (the first look at HEAD is before the command runs, every later one after it)
  let heads = 0
  gitOverride = line => {
    if (line === 'git rev-parse HEAD') return ok(heads++ === 0 ? 'abc123\n' : 'new999\n')
    if (line === 'git diff --name-only HEAD') return ok(heads < 2 ? 'theirs.ts\n' : 'theirs.ts\nmine.ts\n')
    if (line === 'git rev-list abc123..new999') return ok('new999\n')
    if (line === 'git cherry origin/main HEAD') return ok(heads < 2 ? '+ other1\n' : '+ other1\n+ new999\n')
    if (line === 'git rev-list HEAD --not --remotes') return ok(heads < 2 ? 'other1\n' : 'other1\nnew999\n')
    return undefined
  }
  await $.tool.call({ tool: 'Bash', command: 'git commit -am fix && touch mine.ts', description: 'Commit the fix' })
  await settle()
  expect(await ui.find({ text: /1 commit not on main \(1 unpushed\) · 1 file uncommitted/ })).toBeDefined()
})

test('in a worktree of its own, everything on the checkout is the session’s to land', async ($, on) => {
  world(on, () => ({ done: [], ask: null }))
  gitAnswers['git rev-parse --path-format=absolute --git-dir --git-common-dir'] = '/repo/.git/worktrees/fix\n/repo/.git\n'
  gitAnswers['git rev-parse --verify --quiet origin/main'] = 'def456\n'
  gitAnswers['git cherry origin/main HEAD'] = '+ aaa111\n+ ccc333\n'
  gitAnswers['git rev-list --count HEAD --not --remotes'] = '0\n'
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })
  await $.turn.start({ text: 'commit it', turnId: 't1' })
  await $.tool.call({ tool: 'Bash', command: 'git commit -am fix', description: 'Commit the fix' })
  await settle()
  expect(await ui.find({ text: /2 commits not on main · 3 files uncommitted/ })).toBeDefined()
})

test('a dialog answered mid-turn stops needing you as soon as its call runs', async ($, on) => {
  world(on, () => ({ done: [], ask: null }))
  on('tool.run', () => ({ result: {} }) as never)
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })
  await $.turn.start({ text: 'deploy it', turnId: 't1' })
  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'npm run deploy' } } as never)
  await $.classic.Notification({ message: 'Claude needs your permission to use Bash', notification_type: 'permission_prompt' })
  expect(await ui.find({ text: /NEEDS YOU/ })).toBeDefined()
  // Approved: the command starts (and may run for minutes); the turn is still going
  await $.tool.run({ tool: 'Bash', command: 'npm run deploy' } as never)
  expect(await ui.find({ text: /NEEDS YOU/ })).toBeUndefined()
  expect(titles[titles.length - 1]).toBe('Session · working')
})

test('a dialog notice left over from the last turn is gone when the next begins', async ($, on) => {
  world(on, () => ({ done: [], ask: null }))
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })
  await $.classic.Notification({ message: 'Claude needs your permission to use Bash', notification_type: 'permission_prompt' })
  await $.turn.start({ text: 'carry on', turnId: 't2' })
  expect(await ui.find({ text: /NEEDS YOU/ })).toBeUndefined()
})

test('the board names the project and says in plain words what the session is about', async ($, on) => {
  const stored = new Map<string, unknown>()
  let sent = ''
  let gist = 'Fixing sign-in so people can log in after resetting a password'
  world(on, prompt => ((sent = prompt), { done: ['Fixed the login bug'], ask: null, gist }), stored)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })
  // The repository's folder, known from the start
  expect(await ui.find({ type: 'Text', text: /^repo$/ })).toBeDefined()

  await $.turn.start({ text: 'fix the login bug', turnId: 't1' })
  await $.turn.complete(ended('Fixed it.'))
  await settle()
  expect(await ui.find({ type: 'Text', text: /^Fixing sign-in so people can log in after resetting a password$/ })).toBeDefined()
  expect((stored.get('board:session-1') as { gist?: string }).gist).toBe(gist)

  // The next turn is shown the gist, and a reply without one keeps it
  gist = ''
  await $.turn.start({ text: 'and add a test', turnId: 't2' })
  await $.turn.complete(ended('Added.', 't2'))
  await settle()
  expect(sent).toContain('Fixing sign-in so people can log in')
  expect(await ui.find({ type: 'Text', text: /^Fixing sign-in/ })).toBeDefined()

  // The copied summary leads with both
  await $.ui.press({ plugin: 'session-board', key: 'copy' })
  expect(copied.split('\n')[0]).toBe('repo: Fixing sign-in so people can log in after resetting a password')

  // Forgotten on /clear
  await $.session.end({ reason: 'clear', sessionId: 'session-1', resume: {} } as never)
  expect(await ui.find({ type: 'Text', text: /^Fixing sign-in/ })).toBeUndefined()
})

test('the band above the prompt names the project', async ($, on) => {
  world(on, () => ({ done: [], ask: null }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.turn.start({ text: 'fix it', turnId: 't1' })
  const band = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'AbovePrompt', props: BAND })
  expect(await band.find({ text: /repo · / })).toBeDefined()
})

test('a session joined part-way gets its gist from the conversation right away, not after the next turn', async ($, on) => {
  let sent = ''
  world(on, prompt => ((sent = prompt), { gist: 'Adding a dark mode to the settings screen' }))
  on('session.messages', () => ({
    value: [
      { role: 'user', content: [{ type: 'text', text: 'please add dark mode to settings <system-reminder>secret context</system-reminder>' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Looking at the settings screen.' }, { type: 'tool_use', id: 'x', name: 'Read', input: {} }] },
    ],
  }) as never)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await settle()
  const ui = await $.ui.mount({ plugin: 'session-board', surface: 'terminal', component: 'Pane', props: PANE, requestId: 'session-board' })
  expect(await ui.find({ type: 'Text', text: /^Adding a dark mode to the settings screen$/ })).toBeDefined()
  expect(sent).toContain('Person: please add dark mode to settings')
  expect(sent).toContain('Assistant: Looking at the settings screen.')
  expect(sent.includes('secret context')).toBe(false)
})
