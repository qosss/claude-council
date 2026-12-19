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

/** One line of a reviewer's findings list. */
export type CouncilFinding = { severity: CouncilSeverity; text: string }

/** A finding Claude chose not to fix, and why: later reviewers are told not to raise it again. */
export type CouncilDecline = { finding: string; reason: string; at: number }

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
  /** When its first seat was dispatched: a change after this makes the round out of date. */
  startedAt: number
  seats: CouncilSeat[]
}

/** One review: the rounds that review what a task changed. A task's further requests continue it while it
 *  has work left, or once its round limit stopped it; the person starts a new one. */
export type CouncilCycle = {
  since: number
  /** When files last changed in this review (0: nothing changed). */
  changedAt: number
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
