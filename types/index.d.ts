/** What the person chose: whether Council is on in this session, the score a report without a findings
 *  list must reach, the rounds a review may use, and how many reviewers sit per round (0 = Claude picks,
 *  at least 2). */
export type CouncilConfig = {
  isOn: boolean
  target: number
  maxRounds: number
  reviewers: number
}

/** The settings a new session starts with, kept across sessions. */
export type CouncilDefaults = {
  target: number
  maxRounds: number
  reviewers: number
  isOnForNewSessions: boolean
}

/** How bad a finding is: blocker and major keep a round from passing; minor and nit do not. */
export type CouncilSeverity = 'blocker' | 'major' | 'minor' | 'nit'

/** One line of a reviewer's findings list. `declined`: Claude declined it, so it no longer holds its round back. */
export type CouncilFinding = { severity: CouncilSeverity; text: string; declined?: true }

/** A finding Claude chose not to fix, and why: later reviewers are told not to raise it again. `severity`: the
 *  most severe finding it settled when Claude declined it, so a later report's graver finding that only
 *  contains its words is never settled by it. */
export type CouncilDecline = { finding: string; reason: string; at: number; severity?: CouncilSeverity }

/** One reviewer: the Agent call that seated it, its lens, and its score once it reported. */
export type CouncilSeat = {
  /** The Agent call's tool_use_id. */
  id: string
  /** The subagent's id once it started. */
  agentId: string | null
  lens: string
  score: number | null
  /** The findings its report listed; null when the report had no findings list. */
  findings: CouncilFinding[] | null
  /** The tokens its requests used and what /cost credited them (an estimate), once known. */
  tokens: number | null
  costUsd: number | null
  /** running: still reviewing; scored; failed: ended without a score; abandoned: a later round or a replacement took its place. */
  state: 'running' | 'scored' | 'failed' | 'abandoned'
  note: string | null
  createdAt: number
}

export type CouncilRound = {
  number: number
  /** When its first seat was dispatched: a change after this makes the round out of date (in git, only while
   *  the files differ from what it reviewed). */
  startedAt: number
  seats: CouncilSeat[]
  /** In git: the fingerprint of the working copy this round reviewed. A working copy back to it (an edit
   *  undone) is no change. Absent or null outside git. */
  print?: string | null
  /** In git: a commit of the working copy as this round opened (`git stash create`, or HEAD), so a later
   *  round can show what changed since. */
  at?: string | null
  /** In git: each changed path as this round opened, up to 500 paths: its content's blob id, "deleted", or a
   *  status where it counts by name. Null past 500 paths, after a reload, or outside git. */
  files?: Record<string, string> | null
  /** In git: whether the recorded files' contents were written to git's object store as this round opened, so
   *  `git diff <old> <new>` between two rounds works. */
  kept?: boolean
  /** In git: fingerprints taken in quietly while this round was the latest (what its reviewers' runs left
   *  behind, while they ran or as they finished), the newest 20: a working copy back at any of them, or at `print`, is code the round reviewed. */
  absorbed?: string[]
}

/** One review: the rounds that review what a task changed. A task's further requests continue it while it
 *  has work left, or once its round limit stopped it; the person starts a new one. */
export type CouncilCycle = {
  since: number
  /** When files last changed in this review (0: nothing changed). */
  changedAt: number
  /** In git: when the write tools last changed a file the look cannot see (ignored, outside the repository,
   *  in a nested repository): a change after a round started makes it out of date, whatever the fingerprint. */
  blindAt?: number
  rounds: CouncilRound[]
  /** The person accepted this review's scores. */
  isAccepted: boolean
  /** The refusal the finish gate last returned, so the same refusal brings Claude back only once. */
  lastBlock: string | null
  /** Claude stopped again on the same refusal: it is asking the person how to continue. */
  isAsking: boolean
  /** The root of the git repository the session's folder is in, or null outside git. */
  root: string | null
  /** A commit of the working copy as the review began, which its change is measured from. */
  base: string | null
  /** A fingerprint of the working copy's change from `base`, so files changed by any means count. */
  snapshot: string | null
  /** In git: the fingerprint as the review began. Before round 1, a working copy back at it is no change. */
  startPrint?: string | null
  /** When `snapshot` was taken: a difference found later counts only if Claude acted since. */
  snapshotAt: number
  /** Untracked files there when the review began, with their content hash, up to 500: not part of its change
   *  while unchanged. One that changes is dropped from the list. */
  preexisting: { path: string; hash: string }[]
  /** The last round the person chose to go on past a plateau from: plateaus count only later rounds. */
  resumedAfter: number
  /** Findings Claude declined to fix, with its reasons. */
  declined: CouncilDecline[]
}

/** The session's running totals, across reviews: rounds, rounds per lens, and what reviewers spent. */
export type CouncilStats = {
  rounds: number
  /** Rounds each lens sat, by its key (the lens in lower case). */
  lensRounds: Record<string, number>
  /** Tokens: what each request read and wrote, cache reads left out (they dwarf the rest and cost little). */
  tokens: number
  costUsd: number
  /** What each reviewer's agent was last credited, by agent id: its spend counts once, whichever review it sat in. */
  agentSpend: Record<string, { tokens: number; costUsd: number }>
}

declare module 'claude-code' {
  interface PluginState {
    council: {
      /** null until the session seeds it from the saved defaults. */
      config: Shaped<CouncilConfig | null>
      cycle: Shaped<CouncilCycle>
      stats: Shaped<CouncilStats>
      /** When the main conversation last ran a tool that can change files. */
      leadActedAt: number
      /** Whether new sessions start with Council on (mirrors the saved defaults, so the pane redraws). */
      isOnForNewSessions: boolean
      /** Whether the main loop is mid-turn. */
      isWorking: boolean
      /** The Council rules the lead was last given ('' for none). */
      rulesKnown: string
    }
  }
}
