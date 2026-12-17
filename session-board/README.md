# session-board

A **Session** pane beside the Claude Code transcript that shows, at a glance, what you're working on, what's happening, what needs you, and what got done.

```
 app
 Fixing sign-in so people can log in after
 resetting a password

╭ #57 Login fails after password reset ────╮
│ Users hit a 500 after a reset; done when │
│ they can sign in.              PR #60 ↗  │
╰──────────────────────────────────────────╯

 ⚑ NEEDS YOU
   Approve Bash: git push --force

 ● Working · 12m
   ✓ Run the checkout tests
   ▸ Push branch and open PR

 Done  ·  3 files changed · 26 commands
   ✓ Fixed login after password resets
   ✓ Added a regression test for resets
   + 4 earlier

 ⚠ Not landed  ·  2 commits not on main
   (1 unpushed) · 1 file uncommitted

 ───────────────────────────────────────
 $1.84                   5h ▓▓▓░░░░░ 42%
 Context ▓▓▓░░░░░ 38% · 380k / 1M
                         [ Copy summary ]
```

Sections only appear when they have something to say. When the pane is closed, or the terminal is too narrow for it, the same picture shrinks to one line above the prompt while Claude works or something needs you:

```
app · #57 Login fails · ● Push branch and open PR · 12m · ⚑ Approve git push · $1.84 · ctx 38%
```

## Sections

- **Project and gist**: the project the session is in (its repository's folder name, the main checkout's even from a worktree, else the session's folder), and under it one plain sentence of what the session is working toward, such as "Fixing sign-in so people can log in after resetting a password". The gist is written as soon as the board loads (from the conversation so far, if the session is already under way) or when the first turn starts, and kept until the work's focus clearly changes. The project also leads the band above the prompt.
- **Issue card**: the issue the session is on, as a title and one-line summary, with links to the issue and to its pull request once one is opened. It picks the issue up when you name one in a prompt (an issue link, `#123`, `issue 123`, or a key like `ENG-42` next to the word issue/ticket/story/bug/task), when Claude reads one (`gh issue view`, a GitHub/Jira/Linear connector, or an issue link), or from `/issue <#123 | ENG-42 | link | pasted text | clear>`. An issue you name stays while Claude reads related ones. GitHub issues are fetched with your own `gh`; other trackers fill in once Claude reads the issue.
- **⚑ Needs you**: shown only when something is waiting on you: a permission dialog actually put to you (none in auto mode unless it asks), a question or plan to approve, or a few-word summary of what Claude's last message asks you to do. A dialog clears as soon as you answer it, even when the command it approved runs on for minutes. The count also shows in the status line and the pane's title.
- **Status**: `● Working · 12m` with the last steps finished (from the short descriptions Claude gives its commands) and the one under way; `○ Idle` otherwise. Scheduled wakeups, recurring jobs and background tasks show beneath it as `⏱` lines. No model calls.
- **Done**: plain-English results of each turn ("Fixed login after password resets"), not a list of commands, newest three with `+ N earlier` to expand; hover one for when it happened and what it took. The header counts the files this work changes, as a PR would show them (on a feature branch, the branch against where it left the default branch; on the default branch, your own commits since the session began, never what a pull brought in; plus uncommitted edits and files created during the session), and the commands run.
- **Landed**: whether you can close the session without losing anything. `⚠ Not landed` counts the commits on this checkout that the default branch (`origin/main`, or a local `main` without a remote) doesn't have, how many of those were never pushed anywhere, and files changed but not committed (new files only if made during the session). A commit whose change is already on main, as after a rebase and push, counts as landed. Once the session has done anything and all of it is on main, it reads `✓ Landed`. It follows the session into a worktree, rechecks every turn and every two minutes while idle, and measures against what was last fetched (it never fetches), so work merged elsewhere on GitHub shows as landed after the next `git fetch`. While idle with the pane closed, unlanded work also shows in the band above the prompt. The line ends with when it was last measured (`checked 16:14`), so an old answer is never taken for a fresh one, and says `git has not answered since 16:14` if a later look failed. It looks again as soon as any command finishes, so a merge and push inside a turn read as landed right away. In the repository's main checkout, which other sessions and you may be using too, it counts only this session's own work: the commits its own commands made or merged in and the files they left changed (`this session's work is all on origin/main`). In a worktree of its own it counts everything there. `/board` looks again on the spot and replies with what it measured: in which directory and against which branch.
- **Footer**: the session's running cost as `/cost` totals it (an API-equivalent estimate on a subscription), your nearest usage limit as a meter, and how full the context window is (`Context ▓▓▓░░░░░ 38% · 380k / 1M`), each yellow from 80%. Where a setup reports no cost to mods, it says so instead of showing $0.00, and shows tokens processed instead.
- **Copy summary** (or `c` while the pane has focus): copies the issue, PR link, Done list and totals as a short write-up for a PR description, standup or status message.

The pane opens by itself in terminals 144+ columns wide; otherwise type `/board`, or rely on the band above the prompt. Links are clickable in terminals that support them (iTerm2, Ghostty, WezTerm, Kitty, VS Code's terminal) and in the Desktop app. Hover details need mouse support (Claude Code's fullscreen layout, or the Desktop app).

## Install

Needs Claude Code v2.1.287 or later (`claude --version`; `claude update` to upgrade).

```
claude plugin marketplace add srwiseman/claude-mods
claude plugin install session-board@srwiseman
```

Or inside a session: `/plugin marketplace add srwiseman/claude-mods`, then `/plugin install session-board@srwiseman`. Start a new session, or run `/reload-plugins`. Run `/plugin` to confirm it loaded (`1 mod active · session-board`).

Optional: with the GitHub CLI installed and logged in (`gh auth login`), GitHub issues get their summary right away instead of once Claude reads them.

Update with `claude plugin marketplace update srwiseman` and `claude plugin update session-board@srwiseman`.

## What it can see and do

Like any mod, it runs with your permissions.

- It reads every prompt and tool call in the session.
- At the end of each turn it sends your request, a list of the files changed and commands run (last two path segments only), and Claude's last message to Claude Haiku 5.5 at low effort (Haiku 4.5 where 5.5 isn't offered yet), which writes the "Done" and "Needs you" lines and the session's gist: one small model call per turn on your plan or API key, a small fraction of a cent.
- When the session has no gist yet (the board was just installed, updated or reloaded mid-session), it sends the text of the last messages, up to 6,000 characters and without tool output, to Haiku once to write one.
- When it follows an issue, it sends the issue's text (up to 6,000 characters) to Haiku for the summary, once per issue, and for GitHub issues it runs `gh issue view` as you.
- It runs read-only git commands in the session's folder (`rev-parse`, `symbolic-ref`, `merge-base`, `config user.email`, `log`, `diff --name-only`, `ls-files`, `cherry`, `rev-list --count`) and reads file times to count files changed and whether the work has landed. It never fetches, commits or pushes.
- The Done log, files-changed count, gist and issue are saved on your machine in Claude Code's plugin store, one entry per session, so they survive restarts and resumes. Entries untouched for 30 days are deleted.

Run `claude plugin validate` on this folder to list every event it handles and every call it makes.
