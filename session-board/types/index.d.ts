// detail: what the turn took (commands, files), shown when the line is hovered
export type Done = { text: string; at: number; detail?: string }
// edits counts the file tools alone; filesChanged is git's count since baseSha, however the files were changed
// `ownCommits` and `ownFiles` are what the session's own tool calls committed and left changed in a checkout it
// shares with others: the only work counted as its own to land there.
export type Activity = { edits: number; commands: number; baseSha?: string; filesChanged?: number; ownCommits?: string[]; ownFiles?: string[] }
// taskId: a background command's id, matched against its completion notice; prompt: what a cron or wakeup
// submits when it fires, so the fired one can be told apart; isRecurring: a cron that stays after firing
export type Upcoming = { id: string; label: string; at?: number; taskId?: string; prompt?: string; isRecurring?: boolean }
// Whether this session's work is safe to walk away from: commits HEAD holds that the default branch does not
// (a patch already there counts as landed), how many of those no remote has, and changes not yet committed.
// target: what it was measured against (origin/main); unpushed is absent where there is no remote to push to
// `at` is when it was measured and `where` the directory it was measured in; `missed` marks an answer git has
// since failed to renew.
export type Landing = { target: string; commits: number; unpushed?: number; uncommitted: number; at: number; where: string; missed?: boolean; own?: boolean }
export type Need = { id: string; label: string; at: number }
export type Limit = { kind: string; percentUsed: number; resetsAt?: string }
// usd as /cost totals it; tokens summed from each turn, so a setup that reports no price still shows use
// context: the live context window's fill, as the status line reports it
export type ContextFill = { tokens?: number; window: number; percent?: number }
export type Spend = { usd?: number; limits: Limit[]; tokens?: number; isUnpriced?: boolean; context?: ContextFill }
// The turn running now: what it was asked, what it is doing, and the steps finished so far
export type Live = {
  startedAt: number
  now: number
  request: string
  current?: { id: string; label: string }
  steps: string[]
  edits: number
  commands: number
}
export type Issue = {
  key: string
  title: string
  summary: string
  state?: 'open' | 'closed'
  url?: string
  pr?: { number: number; url: string }
  // Set by the person (named in a prompt or /issue): Claude reading another issue does not replace it
  isPinned?: boolean
  // Named but not read yet: shown by key until its text is found
  isPending?: boolean
  // Fingerprint of the text last summarized, so re-reading the same issue costs nothing
  sourceHash?: string
  at?: number
}

declare module 'claude-code' {
  interface PluginState {
    'session-board': { done: Done[]; activity: Activity; upcoming: Upcoming[]; needs: Need[]; spend: Spend; issue: Issue | null; live: Live | null; isExpanded: boolean; landing: Landing | null; project: string | null; gist: string | null }
  }
}
