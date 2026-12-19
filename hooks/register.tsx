/* Council for Claude Code, after PandaCode's Council (github.com/aicodeking/pandacode):
 * independent read-only reviewers score the work out of 10, and Claude may not end its turn
 * until every reviewer of a current round reaches the target (the lowest score, not the average),
 * the round limit is reached, or the person accepts the scores. */
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { CouncilConfig, CouncilCycle, CouncilRound, CouncilSeat, CouncilStats } from '../types'
import {
  LENS_WARN_ROUNDS, LIMIT_TEXT, MAX_DECLINED, OFF, REPLACED, REVIEWERS, REVIEWER_PROMPT, REVIEWER_TYPE, ROUNDS, TARGETS, WRITE_TOOLS, LENS_CHARS,
  atLimit, counts, emptyCycle, emptyStats, firstAndFinal, fixedLenses, formatScore, isComplete, isInside, isLive, isOutstanding, isScratchPath, isStale,
  leadRules, lensKey, openCount, openOf, plural, lowest, parseScore, place, readDefaults, reviewerBrief, roundPasses, seat as seatIn, seatPasses,
  seatVerdict, settle, stateText, status, validReviewers, validRounds, validTarget, verdict, mayChangeFiles, onlyScoresFail, openFindings, isPlateau, roundResult,
} from './logic'
import { graphemes, lensRows, rowPasses, rowVerdict, scorecardAlt, scorecardSvg, stateWord, type LensRow } from './chart'
import type { CouncilState, ReviewGit } from './logic'

const PANE = 'council'
/** Prompt origins that are no request of their own: a background task's notice and a plugin's prompt (this
 *  mod's wake-ups among them). Every other prompt is a request, and may start a new review. */
const NOT_REQUESTS = new Set(['task-notification', 'plugin'])
const TITLE = 'Council'
/** The tool Claude declines a finding with, as the model calls it. */
const DECLINE_TOOL = 'mcp__council__decline'
// Change a tag when that value's fields change: it declines what an earlier version stored.
const configAtom = atom({ plugin: 'council', key: 'config' } as const, null, { shape: 'config-1' })
const cycleAtom = atom({ plugin: 'council', key: 'cycle' } as const, emptyCycle(0), { shape: 'cycle-2' })
/** The session's totals across reviews: rounds, rounds per lens, tokens and cost. */
const statsAtom = atom({ plugin: 'council', key: 'stats' } as const, emptyStats(), { shape: 'stats-2' })
/** When the main conversation last ran a tool that can change files: a working-copy change counts only after one. */
const leadAtom = atom({ plugin: 'council', key: 'leadActedAt' } as const, 0)
const newSessionsAtom = atom({ plugin: 'council', key: 'isOnForNewSessions' } as const, false)
/** Whether the main loop is mid-turn: state, so a hot reload mid-turn keeps it. */
const workingAtom = atom({ plugin: 'council', key: 'isWorking' } as const, false)
/** The Council rules the lead was last given ('' for none). They ride along with a prompt as context
 *  whenever they change, so a setting changed mid-thread reaches the lead (a system prompt section would
 *  not: a thread keeps the system prompt it started with); a compaction or a new conversation forgets them. */
const rulesAtom = atom({ plugin: 'council', key: 'rulesKnown' } as const, '')

type $ = EngineInterface

const USAGE = [
  '/council                 open the Council pane',
  '/council on | off        turn Council on or off for this session',
  '/council target 8.5      the score a report with no findings list must reach (1-10)',
  '/council rounds 5        rounds a review may use, for the whole task (1-100)',
  '/council reviewers 3     reviewers per round (2-8), or: /council reviewers auto',
  '/council accept          accept the current scores and let Claude finish',
  '/council continue        go on: past a plateau, or with what Council asked',
  '/council reset           start a new review, with a fresh round limit',
  '/council new on | off    start new sessions with Council on or off',
  '/council status          the current round, findings and spend',
].join('\n')

const getConfig = async ($: $): Promise<CouncilConfig> => (await read($, configAtom)) ?? OFF

const abandonLive = (cycle: CouncilCycle, note: string): CouncilCycle => ({
  ...cycle,
  rounds: cycle.rounds.map(round => ({
    ...round,
    seats: round.seats.map(s => (s.state === 'running' ? { ...s, state: 'abandoned' as const, note } : s)),
  })),
})

/** The agents of the seats still running whose agent is known: the reviewers abandonLive marks stopped. A
 *  seat whose agent is still starting has none yet; the spawn hook stops that agent once it has an id. */
const liveAgents = (cycle: CouncilCycle): string[] =>
  cycle.rounds.flatMap(r => r.seats.flatMap(s => (s.state === 'running' && s.agentId ? [s.agentId] : [])))

/** The agents of seats running in `before` that `after` abandoned: a new round opening over them. */
const abandonedAgents = (before: CouncilCycle, after: CouncilCycle): string[] => {
  const ended = new Set(after.rounds.flatMap(r => r.seats.filter(s => s.state === 'abandoned').map(s => s.id)))

  return before.rounds.flatMap(r => r.seats.flatMap(s => (s.state === 'running' && s.agentId && ended.has(s.id) ? [s.agentId] : [])))
}

/** Stops reviewers whose scores no longer count, so they spend nothing more. Sent apart from the caller,
 *  as a wake-up is, so a command never waits on it. One that cannot be stopped (already ended, or the stop
 *  refused) runs on, and its score is not counted. */
function stopReviewers($: $, agentIds: readonly string[]): void {
  if (agentIds.length === 0) return
  $.clock.after(0, async () => {
    await Promise.all(agentIds.map(id => $.tool.call({ tool: 'TaskStop', task_id: id }).catch(() => undefined)))
  })
}

/** A round's seats as shown: those that count, and those stopped before they scored (not the ones a
 *  fresh reviewer replaced). */
const shownSeats = (round: CouncilRound): CouncilSeat[] => round.seats.filter(s => counts(s) || s.note !== REPLACED)

const seatText = (seat: CouncilSeat): string => {
  const open = openOf(seat)
  const value = seat.score !== null ? `${formatScore(seat.score)}${open ? ` (${open} blocker/major)` : ''}` : seat.state === 'running' ? '…' : seat.state === 'failed' ? 'no score' : 'stopped'
  return `${seat.lens.trim()} ${value}`
}

/** Tokens in a few characters: 950, 12k, 1.4M. */
const tokensText = (n: number): string => (n < 1000 ? String(n) : n < 1e6 ? `${Math.round(n / 1000)}k` : `${(Math.round(n / 1e5) / 10).toFixed(1)}M`)
/** An estimated cost: ~$0.42. */
const costText = (usd: number): string => `~$${usd < 10 ? usd.toFixed(2) : Math.round(usd)}`

/** What a round's reviewers spent, when known. */
const roundSpend = (round: CouncilRound): { tokens: number; costUsd: number } =>
  round.seats.reduce((sum, s) => ({ tokens: sum.tokens + (s.tokens ?? 0), costUsd: sum.costUsd + (s.costUsd ?? 0) }), { tokens: 0, costUsd: 0 })

/** A round in one line, or nothing for a round with no seat to show. */
function roundLine(config: CouncilConfig, round: CouncilRound): string | null {
  const seats = shownSeats(round), spend = roundSpend(round)
  if (!seats.length) return null
  // The same words the state uses for why a round passed or failed, so the two never disagree.
  const facts = [round.seats.some(s => counts(s) && s.score !== null) && roundResult(config, round), spend.tokens > 0 && `${tokensText(spend.tokens)} tokens`].filter(Boolean)

  return `Round ${round.number}${facts.length ? ` · ${facts.join(' · ')}` : ''}: ${seats.map(seatText).join(' · ')}`
}

/** The state's tone: success once passed or accepted, warning while a round fails. */
const toneOf = (state: CouncilState): 'success' | 'warning' | undefined =>
  state === 'passed' || state === 'accepted' ? 'success' : state === 'asking' || state === 'fixing' || state === 'limit' ? 'warning' : undefined

/** A lens's latest score in words, with its verdict: open findings where its report listed them. */
const rowValue = (row: LensRow, target: number): string =>
  row.latest.score !== null ? `${formatScore(row.latest.score)} ${rowVerdict(row, target)}` : stateWord(row.latest.state)

/** A lens's bar color: success when it passes, warning when it does not, none without a score. */
const rowTone = (row: LensRow, target: number): 'success' | 'warning' | undefined =>
  row.latest.score === null ? undefined : rowPasses(row, target) ? 'success' : 'warning'

const isWideCode = (code: number): boolean =>
  (code >= 0x1100 && code <= 0x115f) || (code >= 0x231a && code <= 0x231b) || (code >= 0x2e80 && code <= 0x303e) || (code >= 0x3041 && code <= 0x33ff)
  || (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x4e00 && code <= 0x9fff) || (code >= 0xa000 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3)
  || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe4f) || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6)
  || (code >= 0x1f300 && code <= 0x1f64f) || (code >= 0x1f900 && code <= 0x1f9ff) || (code >= 0x20000 && code <= 0x3fffd)

/** A grapheme's width in terminal cells, measured as Ink measures text: an emoji takes two, East Asian
 *  wide and fullwidth characters two each, controls and combining diacritics none, everything else one
 *  per code point (so ✓ and ✗ take one, ✅ and ⚡ two, and an Indic syllable one per code point). */
const cellsOf = (grapheme: string): number => {
  if (/\p{Emoji_Presentation}|️|⃣/u.test(grapheme) && /\p{Extended_Pictographic}|⃣/u.test(grapheme)) return 2
  let cells = 0
  for (const char of grapheme) {
    const code = char.codePointAt(0) ?? 0
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || (code >= 0x300 && code <= 0x36f) || code === 0x200b) continue
    cells += isWideCode(code) ? 2 : 1
  }

  return cells
}
const cellWidth = (text: string): number => graphemes(text).reduce((sum, g) => sum + cellsOf(g), 0)

/** A 0-10 score as a bar of `width` cells, with the target marked ┃ where it judges the report (one with
 *  no findings list), so "just below" reads at a glance. */
const textBar = (score: number | null, width: number, target: number, marksTarget = true): string => {
  const filled = score === null ? 0 : Math.round((Math.min(Math.max(score, 0), 10) / 10) * width)
  const cells: string[] = Array.from({ length: width }, (_, i) => (i < filled ? '█' : '░'))
  if (marksTarget) cells[Math.min(width - 1, Math.max(0, Math.round((target / 10) * width) - 1))] = '┃'

  return cells.join('')
}

/** Text in exactly `width` cells: clipped by whole graphemes with an ellipsis, else padded. */
const clipPad = (text: string, width: number): string => {
  const total = cellWidth(text)
  if (total <= width) return text + ' '.repeat(width - total)
  let used = 0, out = ''
  for (const g of graphemes(text)) {
    if (used + cellsOf(g) > width - 1) break
    used += cellsOf(g)
    out += g
  }

  return `${out}…${' '.repeat(Math.max(0, width - used - 1))}`
}

/** "2 of 5 rounds used", or past a lowered limit "3 rounds used (limit 2)". */
const roundsUsed = (cycle: CouncilCycle, config: CouncilConfig): string =>
  cycle.rounds.length > config.maxRounds ? `${plural(cycle.rounds.length, 'round')} used (limit ${config.maxRounds})` : `${cycle.rounds.length} of ${plural(config.maxRounds, 'round')} used`

/** What this review's reviewers and the session's spent, as far as /cost has counted (an estimate). */
function spendLines(cycle: CouncilCycle, stats: CouncilStats): string[] {
  const review = cycle.rounds.reduce((sum, r) => {
    const s = roundSpend(r)
    return { tokens: sum.tokens + s.tokens, costUsd: sum.costUsd + s.costUsd }
  }, { tokens: 0, costUsd: 0 })
  const lines: string[] = []
  const cost = (usd: number): string => (usd > 0 ? ` · ${costText(usd)} (estimate)` : '')
  if (review.tokens > 0) lines.push(`Reviewers this review: ${plural(cycle.rounds.length, 'round')} · ${tokensText(review.tokens)} tokens (cache reads left out)${cost(review.costUsd)}`)
  if (stats.rounds > 0) lines.push(`Council reviewers this session: ${plural(stats.rounds, 'round')}${stats.tokens > 0 ? ` · ${tokensText(stats.tokens)} tokens (cache reads left out)${cost(stats.costUsd)}` : ''}`)
  return lines
}

/** The lenses of this review that sat LENS_WARN_ROUNDS rounds or more in the session. */
const tiredLenses = (cycle: CouncilCycle, stats: CouncilStats): { lens: string; rounds: number }[] =>
  fixedLenses(cycle).map(lens => ({ lens, rounds: stats.lensRounds[lensKey(lens)] ?? 0 })).filter(l => l.rounds >= LENS_WARN_ROUNDS)

function report(config: CouncilConfig, cycle: CouncilCycle, stats: CouncilStats): string {
  const lines = [
    `Council: ${stateText(config, cycle)}`,
    `Settings: ${config.isOn ? 'on' : 'off'} · target ${formatScore(config.target)} · ${plural(config.maxRounds, 'round')} · ${config.reviewers ? `${config.reviewers} reviewers` : 'auto reviewers'}`,
  ]
  for (const round of cycle.rounds) {
    const line = roundLine(config, round)
    if (line) lines.push(line)
  }
  const table = firstAndFinal(cycle)
  if (cycle.rounds.length > 1 && table.length) lines.push(`First → final: ${table.map(t => `${t.lens} ${formatScore(t.first)} → ${formatScore(t.final)}`).join(' · ')}`)
  const latest = cycle.rounds.at(-1)
  const open = latest ? openFindings(latest) : []
  if (open.length) lines.push(`Open in round ${latest!.number}:`, ...open.map(f => `  [${f.severity}] ${f.lens}: ${f.text}`))
  if (cycle.declined.length) lines.push(`Declined by Claude: ${cycle.declined.map(d => `${d.finding} (${d.reason})`).join(' · ')}`)
  lines.push(...spendLines(cycle, stats))
  lines.push(...tiredLenses(cycle, stats).map(tiredText))
  return lines.join('\n')
}

/** The warning for a lens that sat LENS_WARN_ROUNDS rounds or more, the same in the pane and the status. */
const tiredText = (t: { lens: string; rounds: number }): string =>
  `⚠ ${t.lens} has sat ${t.rounds} rounds this session. Consider accepting, declining what is left, or a different approach.`

/** Whether the Stop gate ran in the main loop's current turn: a plugin above it may pass it by, and
 *  then the gate speaks at the turn's end instead. A reload mid-turn starts it over, which at worst
 *  asks the gate once more at that turn's end, where the same refusal then reads as asking. */
let stopRan = false
/** Writes of the saved defaults, one after another, so two changes at once both reach the store. */
let storeQueue: Promise<void> = Promise.resolve()
/** The session's folder: writes inside it always count as changes. Set at session.start, which a reload runs again. */
let sessionCwd = ''

const isBusy = async ($: $): Promise<boolean> => read($, workingAtom)

/** Runs git in `cwd` (the session's folder unless given); null when it cannot run, fails, or its output
 *  was cut short (a cut listing would hide changes). Git runs with repo hooks off; here also without the
 *  optional index lock (so a commit Claude runs meanwhile never meets a held index.lock) and without an
 *  fsmonitor hook. */
async function git($: $, args: string[], opts: { cwd?: string | null; stdin?: string } = {}): Promise<string | null> {
  try {
    const cwd = opts.cwd || sessionCwd
    const ran = await $.process.run(['git', '--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], { ...(cwd ? { cwd } : {}), timeoutMs: 10000, ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}) })
    return ran.exitCode === 0 && !ran.isStdoutTruncated ? ran.stdout : null
  } catch {
    return null
  }
}

/** FNV-1a over the text, as hex: enough to tell one working copy's change from another. */
function fnv(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return `${h.toString(16)}:${text.length}`
}

/** Paths whose content is hashed into a fingerprint; past this many, the rest count by name and status. */
const MAX_HASHED = 2000

/** A look at the working copy: its fingerprint, and each path's content hash (or status, where it counts
 *  by name). */
type Look = { print: string; hashes: Map<string, string> }

/** Says once per session, in the debug log, that git change detection could not look; edits made with
 *  the write tools still count. */
let gitWarned = false
function warnGit($: $, why: string): void {
  if (gitWarned) return
  gitWarned = true
  $.ui.log(`council: git change detection could not look (${why}); edits made with the write tools still count.`, { to: 'debug' })
}

/** The working copy's change from `base` as a fingerprint: every path that differs from it (tracked
 *  changes, staged or not, and untracked files) with its content's hash, or "deleted". Staging or committing
 *  changes no path's content, so neither changes the fingerprint. Only changed paths are read. Null when
 *  git fails, so a failure never reads as a change. */
async function fingerprint($: $, root: string, base: string, untrackedListing?: string): Promise<Look | null> {
  const changed = await git($, ['diff', '--raw', '-z', '--no-renames', '--no-abbrev', base], { cwd: root })
  const untracked = untrackedListing ?? await git($, ['ls-files', '-o', '--exclude-standard', '-z'], { cwd: root })
  if (changed === null || untracked === null) {
    warnGit($, changed === null ? 'git diff failed or timed out' : 'listing untracked files failed or timed out')
    return null
  }
  // Each path's status, and which paths cannot be hashed as files: a submodule (mode 160000, which counts by
  // the commit it points at), a nested repository (listed with a trailing /), or a name with a line break.
  const status = new Map<string, string>(), byName = new Map<string, string>()
  const fields = changed.split('\0')
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = fields[i] ?? '', path = fields[i + 1] ?? ''
    if (!meta.startsWith(':') || !path) continue
    const [, srcMode, dstMode, , dstSha] = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+)/.exec(meta) ?? []
    status.set(path, meta.trim().split(' ').at(-1) ?? 'M')
    if (srcMode === '160000' || dstMode === '160000') byName.set(path, `submodule ${dstSha ?? ''}`)
  }
  for (const path of untracked.split('\0').filter(Boolean)) {
    status.set(path, '?')
    if (path.endsWith('/')) byName.set(path, 'nested repository')
  }
  for (const path of status.keys()) if (path.includes('\n')) byName.set(path, 'name')
  const paths = [...status.keys()].sort()
  const hashed = paths.filter(path => status.get(path) !== 'D' && !byName.has(path)).slice(0, MAX_HASHED)
  const hashes = new Map<string, string>()
  if (hashed.length) {
    const out = await git($, ['hash-object', '--stdin-paths'], { cwd: root, stdin: hashed.join('\n') })
    const blobs = out?.split('\n').filter(Boolean) ?? []
    if (out === null || blobs.length !== hashed.length) return null
    hashed.forEach((path, i) => hashes.set(path, blobs[i]!))
  }
  for (const path of paths) if (!hashes.has(path)) hashes.set(path, status.get(path) === 'D' ? 'deleted' : `${status.get(path)} ${byName.get(path) ?? 'unhashed'}`)

  return { print: fnv(paths.map(path => `${path}\t${hashes.get(path)}`).join('\n')), hashes }
}

/** Where a review in a git repository is measured from: the repository's root, a commit of the working copy
 *  as it is now (`git stash create`: no branch, index or file is touched; HEAD when nothing changed, or when
 *  `fromHead` asks for the last commit), the fingerprint, and the untracked files already there. Null outside
 *  git, or in a repository with no commit yet. */
async function reviewGit($: $, fromHead = false): Promise<(ReviewGit & { isChanged: boolean }) | null> {
  const root = (await git($, ['rev-parse', '--show-toplevel']))?.trim()
  if (!root) return null
  const head = (await git($, ['rev-parse', 'HEAD'], { cwd: root }))?.trim()
  const base = (fromHead ? head : (await git($, ['stash', 'create'], { cwd: root }))?.trim() || head)
  if (!base) return null
  const untracked = await git($, ['ls-files', '-o', '--exclude-standard', '-z'], { cwd: root })
  const look = untracked === null ? null : await fingerprint($, root, base, untracked)
  const preexisting = fromHead ? [] : (untracked ?? '').split('\0').filter(Boolean).slice(0, 500).map(path => ({ path, hash: look?.hashes.get(path) ?? '' }))

  return { root, base, snapshot: look?.print ?? null, preexisting, isChanged: (look?.hashes.size ?? 0) > 0 }
}

/** A new review, measured in a git repository from the working copy as it is now. */
async function freshReview($: $, now: number): Promise<CouncilCycle> {
  const found = await reviewGit($)
  return emptyCycle(now, found && { root: found.root, base: found.base, snapshot: found.snapshot, preexisting: found.preexisting })
}

/** Tools of Claude's that can change files and are running now: a look while one runs does not take the
 *  working copy as settled, since the tool may still be writing. */
let claudeRunning = 0
/** The look under way, which concurrent callers (reviewers seated together) share. */
let looking: Promise<void> | null = null

/** Marks the review changed when the working copy differs from its last fingerprint, so edits made by any
 *  means count (a shell command's included). A difference counts only if Claude ran a tool that can change
 *  files since that fingerprint: what reviewers' runs leave behind (test output, renders) is taken in
 *  quietly. Outside a git repository, the write tools alone count. */
function noteChanges($: $): Promise<void> {
  looking ??= look($).finally(() => {
    looking = null
  })
  return looking
}

async function look($: $): Promise<void> {
  const cycle = await read($, cycleAtom)
  if (!cycle.base || !cycle.root) {
    // A review begun with no repository known: measure from here on.
    const found = await reviewGit($)
    if (!found) return
    const at = await $.clock.now()
    await update($, cycleAtom, c => (c.base ? c : { ...c, root: found.root, base: found.base, snapshot: found.snapshot, preexisting: found.preexisting, snapshotAt: at }))
    return
  }
  const { root, base } = cycle
  // The time is read before git runs: a tool Claude finishes while git looks counts against the next look.
  const now = await $.clock.now()
  const seen = await fingerprint($, root, base)
  if (seen === null) return
  const actedAt = await read($, leadAtom), busy = claudeRunning > 0
  let changed = false
  await update($, cycleAtom, c => {
    if (c.base !== base) return c
    // An untracked file that was there when the review began, and has changed since, is part of the change now.
    const preexisting = c.preexisting.filter(p => seen.hashes.get(p.path) === p.hash)
    // While a tool of Claude's runs, the working copy is not settled: nothing is taken in.
    if (busy) return preexisting.length === c.preexisting.length ? c : { ...c, preexisting }
    // Every look moves the mark on, so only what Claude does after it can count against the next one.
    if (c.snapshot === seen.print) return { ...c, preexisting, snapshotAt: Math.max(c.snapshotAt, now) }
    changed = c.snapshot !== null && actedAt >= c.snapshotAt
    // The fingerprint is taken again as each round opens, so a difference found now came after the latest round started.
    const after = (c.rounds.at(-1)?.startedAt ?? 0) + 1
    return { ...c, preexisting, snapshot: seen.print, snapshotAt: now, changedAt: changed ? Math.max(now, after, c.changedAt) : c.changedAt }
  })
  if (changed) await refresh($)
}

/** The finish gate: the refusal Claude must act on before it ends its turn, or null. The same refusal
 *  brings Claude back once; stopping on it again means Claude is asking the person, except for a final
 *  word (the round limit's, or a round that cannot complete), said once, after which Claude finishes. */
async function gate($: $): Promise<string | null> {
  if ((await getConfig($)).isOn) await noteChanges($)
  const config = await getConfig($), cycle = await read($, cycleAtom)
  const refusal = verdict(config, cycle)
  if (!refusal || (refusal.isFinal && cycle.lastBlock === refusal.key)) {
    // A refusal that lapsed is forgotten. One only paused while reviewers run is kept: the same refusal once
    // they report is the same bring-back, not a new one. At the round limit nothing is forgotten, so the
    // limit's word is said once per round however the round goes on.
    const keep = refusal !== null || cycle.rounds.some(r => r.seats.some(isLive)) || atLimit(cycle, config)
    if (cycle.isAsking || (cycle.lastBlock && !keep)) await update($, cycleAtom, c => ({ ...c, isAsking: false, lastBlock: keep ? c.lastBlock : null }))
    await refresh($)

    return null
  }
  if (cycle.lastBlock === refusal.key) {
    await update($, cycleAtom, c => ({ ...c, isAsking: true }))
    await refresh($)
    const how = refusal.key.startsWith('plateau:') ? 'Press Keep going or run /council continue for more rounds, or /council accept.' : 'Reply, press the go-on button, or /council accept.'
    $.ui.toast(`Council: ${stateText(config, { ...cycle, isAsking: true })}. ${how}`, { timeoutMs: 8000 })

    return null
  }
  await update($, cycleAtom, c => ({ ...c, lastBlock: refusal.key, isAsking: false }))
  await refresh($)

  return refusal.text
}

async function refresh($: $): Promise<void> {
  const config = await getConfig($)
  $.ui.status(config.isOn ? `Council: ${stateText(config, await read($, cycleAtom))}` : undefined)
}

type Wake = { text: string; refusalKey?: string | undefined }

/** Wakes Claude with a prompt, from a moment after this event (a command's own run may not submit a
 *  prompt: it would wait on the turn the command holds). What it says is worked out when it is sent, so a
 *  later change in the meantime wins. An idle Claude only, unless `evenIfBusy`: then the prompt waits for
 *  the running turn to end. A `refusalKey` marks that refusal as brought back once, undone if the prompt
 *  was dropped. A reload in the 250ms between drops the wake-up; the state it would follow stays. */
function wake($: $, build: () => Promise<Wake | null>, evenIfBusy = false): void {
  $.clock.after(250, async () => {
    if (!evenIfBusy && (await isBusy($))) return
    const message = await build()
    if (!message) return
    const key = message.refusalKey
    let before: string | null = null
    if (key) await update($, cycleAtom, c => ((before = c.lastBlock), { ...c, lastBlock: key }))
    const sent = await $.prompt.submit({ text: message.text }).catch(() => ({ drop: 'failed' as const }))
    if (key && 'drop' in sent && sent.drop) await update($, cycleAtom, c => (c.lastBlock === key ? { ...c, lastBlock: before } : c))
  })
}

const FINISH = 'Verify, then finish with a table of each lens\'s first and final score.'

/** What Claude is to do next: the refusal that stands, else what the cycle's state calls for. */
function nextStep(config: CouncilConfig, cycle: CouncilCycle): Wake {
  if (!config.isOn) return { text: 'Council is off now. Finish your work as usual.' }
  const refusal = verdict(config, cycle)
  if (refusal) return { text: refusal.text, refusalKey: refusal.key }
  const state = status(config, cycle).state
  if (state === 'limit') return { text: LIMIT_TEXT }
  if (state === 'passed') return { text: `The last Council round passed: no reviewer reports an open blocker or major finding. Make no more changes for Council. ${FINISH}` }
  if (!cycle.rounds.some(r => r.seats.some(s => s.score !== null))) return { text: 'Verify, then finish.' }

  return { text: FINISH }
}

/** Writes fields of the saved defaults, after any write before it. */
function writeDefaults($: $, fields: Record<string, unknown>): Promise<void> {
  storeQueue = storeQueue.then(async () => {
    await $.store.set('defaults', { ...readDefaults(await $.store.get('defaults')), ...fields })
  }).catch(() => undefined)

  return storeQueue
}

/** Saves as defaults the fields this change set, and no others: a one-off value set earlier stays out. */
async function saveDefaults($: $, patch: Partial<CouncilConfig>): Promise<void> {
  const fields: Record<string, number> = {}
  if (patch.target !== undefined) fields.target = patch.target
  if (patch.maxRounds !== undefined) fields.maxRounds = patch.maxRounds
  if (patch.reviewers !== undefined) fields.reviewers = patch.reviewers
  if (Object.keys(fields).length) await writeDefaults($, fields)
}

const sameConfig = (a: CouncilConfig, b: CouncilConfig): boolean =>
  a.isOn === b.isOn && a.target === b.target && a.maxRounds === b.maxRounds && a.reviewers === b.reviewers

/** Changes a setting. Unless `isOneOff` (the pane's Lower target and Raise limit, which unstick one task),
 *  what it sets becomes the default. Turning Council on while Claude is idle starts a fresh cycle (it
 *  reviews what comes next), and so does a new target or reviewer count after a cycle passed (the next
 *  work is held to it, not the work that passed). A change that ends Claude's asking, or raises the limit
 *  a cycle stopped at, wakes it once: only the change that clears the asking wakes, so two at once wake once. */
async function setConfig($: $, patch: Partial<CouncilConfig>, isOneOff = false): Promise<void> {
  const now = await $.clock.now(), busy = await isBusy($)
  // Applied to the value as it stands when written, so two changes at once both land.
  let before: CouncilConfig = OFF, after: CouncilConfig = OFF
  await update($, configAtom, current => {
    before = current ?? OFF
    after = { ...before, ...patch }

    return after
  })
  if (sameConfig(before, after)) return
  if (!isOneOff) await saveDefaults($, patch)
  if (after.isOn && !before.isOn) {
    if (!busy) {
      const review = await freshReview($, now)
      await update($, cycleAtom, () => review)
    } else {
      // Turned on mid-request: this request's edits are already in the working copy, so the review is
      // measured from the last commit, and any uncommitted change counts as made.
      const found = await reviewGit($, true)
      if (found) {
        await update($, cycleAtom, c => ({
          ...c, root: found.root, base: found.base, snapshot: found.snapshot, snapshotAt: now, preexisting: [],
          changedAt: found.isChanged ? Math.max(now, c.changedAt) : c.changedAt,
        }))
      }
    }
  }
  if (!after.isOn && before.isOn) {
    let live: string[] = []
    await update($, cycleAtom, c => ((live = liveAgents(c)), abandonLive(c, 'Stopped: Council was turned off.')))
    stopReviewers($, live)
  }
  const raisesBar = after.target !== before.target || after.reviewers !== before.reviewers
  if (before.isOn && after.isOn && raisesBar && status(before, await read($, cycleAtom)).state === 'passed') {
    const review = await freshReview($, now)
    await update($, cycleAtom, c => (status(before, c).state === 'passed' ? review : c))
  }
  let wasAsking = false, stateBefore = 'off' as CouncilState
  await update($, cycleAtom, c => {
    wasAsking = c.isAsking
    stateBefore = status(before, c).state

    return c.isAsking ? { ...c, isAsking: false, lastBlock: null } : c
  })
  if (wasAsking && !busy) {
    wake($, async () => {
      const step = nextStep(await getConfig($), await read($, cycleAtom))
      return { ...step, text: `The user changed the Council settings. ${step.text}` }
    })
  } else if (!wasAsking && !busy && before.isOn && after.isOn && stateBefore === 'limit' && after.maxRounds > before.maxRounds) {
    // A raised round limit reopens a cycle that stopped at the limit below the target, past a plateau too.
    await update($, cycleAtom, c => (isPlateau(after, c) ? resumed(c) : c))
    wake($, async () => {
      const refusal = verdict(await getConfig($), await read($, cycleAtom))
      return refusal && !refusal.isFinal ? { text: `The user raised the Council round limit. ${refusal.text}`, refusalKey: refusal.key } : null
    })
  }
  await refresh($)
}

/** Accepts this cycle's scores: the gate lets Claude finish and no more reviewers are seated. Claude is told
 *  once, at once if idle, else when its running turn ends. */
async function accept($: $): Promise<string> {
  const config = await getConfig($)
  if (!config.isOn) return 'Council is off.'
  let already = false, lifted = false, scored = false, live: string[] = []
  await update($, cycleAtom, c => {
    already = c.isAccepted
    scored = c.rounds.some(r => r.seats.some(s => s.score !== null))
    lifted = !c.isAccepted && (verdict(config, c) !== null || c.isAsking || c.rounds.some(r => r.seats.some(isLive)))
    live = c.isAccepted ? [] : liveAgents(c)

    return c.isAccepted ? c : { ...abandonLive(c, 'Stopped: the user accepted the Council scores.'), isAccepted: true, isAsking: false, lastBlock: null }
  })
  if (already) return 'The Council scores are already accepted.'
  stopReviewers($, live)
  await refresh($)
  const busy = await isBusy($)
  const text = scored
    ? `The user accepted the current Council scores: convene no more reviewers. ${FINISH}`
    : 'The user chose to finish without a Council review: convene no reviewers. Verify, then finish.'
  if (lifted || busy) wake($, async () => ({ text }), true)

  return `Council ${scored ? 'scores accepted' : 'review skipped'}: Claude ${busy ? 'finishes once its current step ends' : 'may finish now'}.`
}

/** Starts a new review, with a fresh round limit, keeping the settings: what the person does once a task's
 *  limit is spent, or to start over. Reviewers still running are stopped. */
async function resetReview($: $): Promise<string> {
  const now = await $.clock.now()
  const review = await freshReview($, now)
  let live: string[] = []
  await update($, cycleAtom, c => ((live = liveAgents(c)), review))
  stopReviewers($, live)
  await refresh($)

  return 'Council started a new review: it reviews what Claude changes from here, with a fresh round limit.'
}

/** The review taken past a plateau: plateaus count again from its latest round, and a finding Claude
 *  declined while it stood answers that round now, as a fix would, so a fresh round may sit. */
function resumed(c: CouncilCycle): CouncilCycle {
  const latest = c.rounds.at(-1)
  const declinedSince = latest ? c.declined.some(d => d.at >= latest.startedAt) : false
  return {
    ...c,
    resumedAfter: latest?.number ?? c.resumedAfter,
    changedAt: declinedSince && latest ? Math.max(c.changedAt, latest.startedAt + 1) : c.changedAt,
  }
}

/** The plateau a toast last told of (review and round), so it is told once. */
let plateauToasted = ''

/** Keep fixing: the person answers Claude's question by sending it back to what the refusal asks. Past a
 *  plateau the person chose to go on: plateaus count again from the latest round. A press that finds Claude
 *  no longer asking (a second press, the band and the pane both) does nothing. */
async function keepFixing($: $): Promise<void> {
  const config = await getConfig($)
  let wasAsking = false
  await update($, cycleAtom, c => {
    wasAsking = c.isAsking
    if (!c.isAsking) return c
    const past = refusalKind(config, c) === 'plateau' ? resumed(c) : c

    return { ...past, isAsking: false, lastBlock: null }
  })
  if (!wasAsking) return
  wake($, async () => {
    const step = nextStep(await getConfig($), await read($, cycleAtom))
    return { ...step, text: `Keep going. ${step.text}` }
  })
  await refresh($)
}

/** The kind of refusal Claude stopped on: plateau, below, stale, incomplete, convene or limit. */
const refusalKind = (config: CouncilConfig, cycle: CouncilCycle): string | undefined => verdict(config, cycle)?.key.split(':')[0]

/** What Claude's question is about, from the refusal it stopped on (never from the scores alone). */
function askingNotice(config: CouncilConfig, cycle: CouncilCycle): string {
  const s = status(config, cycle)
  switch (refusalKind(config, cycle)) {
    case 'plateau': return `The review stopped improving, so Claude stopped to ask. Keep going (or /council continue) for more rounds, or accept the scores; a reply in words is answered without new rounds.${s.open !== null ? ` ${plural(s.open, 'blocker or major finding')} still open.` : ''}`
    case 'below': {
      const latest = cycle.rounds.at(-1)
      return `Claude is asking how to continue: round ${s.round} did not pass${latest ? ` (${roundResult(config, latest)})` : ''}.`
    }
    case 'incomplete': return `Claude stopped with round ${s.round} incomplete and is asking how to continue.`
    case 'stale': return `Files changed after round ${s.round} started, and Claude stopped before a fresh round.`
    case 'convene': return 'Files changed, and Claude stopped without convening a council.'
    default: return 'Claude is asking how to continue.'
  }
}

/** Whether the refusal that stands is a round that cannot complete: no seat the guard takes would help. */
const isStuck = (config: CouncilConfig, cycle: CouncilCycle): boolean => verdict(config, cycle)?.key.endsWith(':stuck') ?? false

/** The button that sends Claude back, named for what it will do. (A round that cannot complete is final:
 *  Claude never stops to ask about it, so there is no button for it.) */
const goOnLabel = (config: CouncilConfig, cycle: CouncilCycle): string => {
  const kind = refusalKind(config, cycle)

  return kind === 'plateau' ? 'Keep going' : kind === 'convene' ? 'Convene reviewers' : kind === 'incomplete' ? 'Seat the missing reviewers' : kind === 'stale' ? 'Review again' : 'Keep fixing'
}

/** The accept button, named for what it does: accept scores, or skip a review nothing has scored in. */
const acceptLabel = (cycle: CouncilCycle): string =>
  cycle.rounds.some(r => r.seats.some(s => s.score !== null)) ? 'Accept and finish' : 'Skip review and finish'

/** Whether the person can accept now: Council has something it would hold Claude to. */
const canAcceptIn = (config: CouncilConfig, cycle: CouncilCycle): boolean => {
  const state = status(config, cycle).state

  return config.isOn && !cycle.isAccepted && (verdict(config, cycle) !== null || ['asking', 'reviewing', 'dispatch', 'fixing'].includes(state))
}

/** Applies reviewers' reports and says each new score aloud, once, however many events carry the report. */
async function settleSeats($: $, match: (seat: CouncilSeat) => boolean, text: string | null, failure?: string): Promise<void> {
  let changed: CouncilSeat[] = []
  await update($, cycleAtom, c => {
    const next = settle(c, match, text, failure)
    const was = new Map(c.rounds.flatMap(r => r.seats).map(s => [s.id, s]))
    changed = next.rounds.flatMap(r => r.seats).filter(s => {
      const old = was.get(s.id)
      return old !== undefined && (old.state !== s.state || old.score !== s.score)
    })

    return next
  })
  if (!changed.length) return
  const config = await getConfig($)
  const now = await read($, cycleAtom)
  const key = `${now.since}:${now.rounds.at(-1)?.number ?? 0}`
  if (config.isOn && plateauToasted !== key && isPlateau(config, now) && !atLimit(now, config)) {
    plateauToasted = key
    $.ui.toast('Council: the review stopped improving. Claude will stop and ask you before another round.', { timeoutMs: 8000 })
  }
  $.ui.toast(`Council: ${changed.map(s => (s.score !== null ? `${s.lens.trim()} scored ${formatScore(s.score)}, ${seatVerdict(config, s)}` : `${s.lens.trim()} ended without a score`)).join(' · ')}`)
  await refresh($)
}

/** Records what a reviewer's agent spent, from the session's agent list, on its seat and in the session's
 *  totals. Called as its turn ends: a stopped reviewer spent too. */
async function recordUsage($: $, agentId: string): Promise<void> {
  const agent = (await $.agent.list().catch(() => [])).find(a => a.id === agentId)
  if (!agent || agent.type !== REVIEWER_TYPE) return
  // Cache reads left out: they dwarf what a reviewer reads and writes, and cost little.
  const tokens = (agent.usage ?? []).reduce((n, u) => n + u.input_tokens + u.output_tokens + (u.cache_creation_input_tokens ?? 0), 0)
  const costUsd = agent.cost?.usd ?? 0
  await update($, cycleAtom, c => ({
    ...c,
    rounds: c.rounds.map(r => ({ ...r, seats: r.seats.map(s => (s.agentId === agentId ? { ...s, tokens, costUsd } : s)) })),
  }))
  // Counted once per agent, against what it was credited before, whichever review it sat in (a reset may have replaced it).
  await update($, statsAtom, s => {
    const was = s.agentSpend[agentId] ?? { tokens: 0, costUsd: 0 }
    if (was.tokens === tokens && was.costUsd === costUsd) return s
    return { ...s, tokens: s.tokens + tokens - was.tokens, costUsd: s.costUsd + costUsd - was.costUsd, agentSpend: { ...s.agentSpend, [agentId]: { tokens, costUsd } } }
  })
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    sessionCwd = e.cwd
    await $.command.register({
      name: 'council',
      description: 'Council: reviewers list findings and score the work until no blocker or major is open',
      argumentHint: '[on|off|accept|continue|reset|status|target N|rounds N|reviewers N|auto|new on|off]',
    })
    try {
      await $.agent.register({
        name: 'reviewer',
        description: 'Independent read-only Council reviewer that lists findings by severity and scores the work out of 10 through one lens. Use only while Council is on, with the lens as the description.',
        prompt: REVIEWER_PROMPT,
        disallowedTools: ['Edit', 'Write', 'NotebookEdit', 'MultiEdit', 'Agent', DECLINE_TOOL],
      })
    } catch (error) {
      $.ui.log(`council: the reviewer agent type was not registered: ${String(error)}`)
    }
    try {
      await $.tool.register({
        name: 'decline',
        description: 'Council: record a reviewer finding you will not fix, and why (out of scope, not worth its cost, or a decision for the user). Later Council reviewers are told not to raise it again unless it gets worse. List every finding you decline in your final message.',
        inputSchema: {
          type: 'object',
          properties: {
            finding: { type: 'string', description: 'The finding, in one line, as the reviewer put it.' },
            reason: { type: 'string', description: 'Why you will not fix it, in one line.' },
          },
          required: ['finding', 'reason'],
          additionalProperties: false,
        },
      })
    } catch (error) {
      $.ui.log(`council: the decline tool was not registered: ${String(error)}`)
    }
    const defaults = readDefaults(await $.store.get('defaults'))
    await update($, newSessionsAtom, () => defaults.isOnForNewSessions)
    if ((await read($, configAtom)) === null) {
      const now = await $.clock.now()
      await update($, configAtom, () => ({ isOn: defaults.isOnForNewSessions, target: defaults.target, maxRounds: defaults.maxRounds, reviewers: defaults.reviewers }))
      const review = defaults.isOnForNewSessions ? await freshReview($, now) : emptyCycle(now)
      await update($, cycleAtom, () => review)
    }
    await refresh($)

    return started
  })

  on('session.end', async ($, e, next) => {
    // A /clear or a /resume moves to another conversation: its council starts over, and the rules go again.
    if (e.reason === 'clear' || e.reason === 'resume') {
      const now = await $.clock.now()
      const review = (await getConfig($)).isOn ? await freshReview($, now) : emptyCycle(now)
      await update($, cycleAtom, () => review)
      await update($, rulesAtom, () => '')
      await refresh($)
    }

    return next(e)
  })

  // A compaction may summarise away the prompt the rules rode with: they go again with the next one.
  on('classic.PostCompact', async ($, e, next) => {
    await update($, rulesAtom, () => '')

    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.isMeta || e.command) return next(e)
    const config = await getConfig($)
    // A request (the person's message, a scheduled task, a channel or another session; not a task's notice
    // or a plugin's prompt, this mod's wake-ups included) starts a new review, but only when the old one has
    // nothing outstanding, so "keep going" after a stop continues its rounds, and a review its round limit
    // stopped stays stopped until the person starts a new one.
    if (!NOT_REQUESTS.has(e.origin.kind)) {
      const now = await $.clock.now()
      const fresh = config.isOn && !isOutstanding(config, await read($, cycleAtom)) ? await freshReview($, now) : emptyCycle(now)
      // At the round limit the gate's one word stays said, even through a message while reviewers run. A
      // plateau stays until the person presses Keep going or runs /council continue: a reply in words may
      // well be "stop".
      await update($, cycleAtom, c => (isOutstanding(config, c) ? { ...c, lastBlock: atLimit(c, config) || isPlateau(config, c) ? c.lastBlock : null, isAsking: false } : fresh))
      await refresh($)
    }
    // The rules ride along with the prompt whenever they differ from what the lead was last given.
    const wanted = config.isOn ? leadRules(config) : ''
    let note: string | null = null
    await update($, rulesAtom, known => {
      note = wanted === known ? null : wanted || 'Council is off now: the Council rules given earlier no longer apply.'

      return wanted
    })
    if (note) return next({ ...e, context: [...(e.context ?? []), note] })

    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      stopRan = false
      await update($, workingAtom, () => true)
      // Working again: whatever woke Claude answered its question. The bring-back stays spent.
      await update($, cycleAtom, c => (c.isAsking ? { ...c, isAsking: false } : c))
    }

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      await update($, workingAtom, () => false)
      // The Stop gate was passed by: speak at the turn's end instead, once the turn has settled.
      if (e.reason === 'answer') {
        $.clock.after(250, async () => {
          if (stopRan || (await isBusy($))) return
          const before = (await read($, cycleAtom)).lastBlock
          const refusal = await gate($)
          if (!refusal) return
          const key = (await read($, cycleAtom)).lastBlock
          const sent = (await isBusy($)) ? { drop: 'busy' as const } : await $.prompt.submit({ text: `Council: ${refusal}` }).catch(() => ({ drop: 'failed' as const }))
          // Not delivered: not said either, so the gate says it at the next turn's end.
          if ('drop' in sent && sent.drop) await update($, cycleAtom, c => (c.lastBlock === key ? { ...c, lastBlock: before } : c))
        })
      }
    } else {
      const agentId = e.agentId
      await settleSeats($, s => s.agentId === agentId, e.isAborted ? null : e.answer, e.isAborted ? 'Interrupted before it scored.' : undefined)
      await recordUsage($, agentId)
      // A reviewer finished: what its run left behind is taken in now, before Claude acts again.
      if ((await getConfig($)).isOn && (await read($, cycleAtom)).rounds.some(r => r.seats.some(s => s.agentId === agentId))) await noteChanges($)
    }

    return next(e)
  })

  // Seats each reviewer in its round, or refuses it with what to do instead.
  on('agent.spawn', async ($, e, next) => {
    if (e.subagentType !== REVIEWER_TYPE) return next(e)
    const config = await getConfig($)
    if (!config.isOn) return { deny: 'Council is off: council:reviewer only sits in a Council round. The user can turn Council on with /council on.' }
    if (e.parentAgentId) return { deny: 'Only the main conversation convenes a council; a subagent cannot.' }
    // Changes made by any means before this round count from before it starts, so it is not out of date.
    await noteChanges($)
    // One line of text: line breaks would break the band, the pane's rows and the table.
    const lens = Array.from(e.description.replace(/\s+/g, ' ').trim()).slice(0, LENS_CHARS).join(''), now = await $.clock.now()
    const seat: CouncilSeat = { id: e.tool_use_id, agentId: null, lens, score: null, findings: null, tokens: null, costUsd: null, state: 'running', note: null, createdAt: now }
    let denied: string | null = null, overtaken: string[] = [], brief = '', isNewRound = false, isReplacement = false
    await update($, cycleAtom, c => {
      const placement = place(config, c, lens)
      denied = 'deny' in placement ? placement.deny : null
      if ('deny' in placement) return c
      brief = reviewerBrief(c, lens, placement.round)
      isNewRound = placement.isNew
      isReplacement = placement.replaces !== null
      // A round starts no earlier than the last change it reviews, so it is never out of date as it opens.
      const after = seatIn(c, placement, { ...seat, createdAt: Math.max(seat.createdAt, c.changedAt) })
      overtaken = abandonedAgents(c, after)

      return after
    })
    if (denied !== null) return { deny: denied }
    // A new round opened over reviewers still running: their scores no longer count.
    stopReviewers($, overtaken)
    await refresh($)
    const spawned = await next({ ...e, prompt: `${brief}\n\n${e.prompt}` })
    if (spawned.deny !== undefined) {
      await update($, cycleAtom, c => ({ ...c, rounds: c.rounds.map(r => ({ ...r, seats: r.seats.filter(s => s.id !== seat.id) })).filter(r => r.seats.length) }))
    } else {
      // The session's totals: a round when one opens, and a round for the lens unless it replaces a seat.
      const key = lensKey(lens)
      if (isNewRound || !isReplacement) {
        await update($, statsAtom, s => ({
          ...s,
          rounds: s.rounds + (isNewRound ? 1 : 0),
          lensRounds: isReplacement ? s.lensRounds : { ...s.lensRounds, [key]: (s.lensRounds[key] ?? 0) + 1 },
        }))
      }
    }
    if (spawned.deny === undefined && spawned.agentId) {
      const agentId = spawned.agentId
      let wasAbandoned = false
      await update($, cycleAtom, c => ({
        ...c,
        rounds: c.rounds.map(r => ({ ...r, seats: r.seats.map(s => (s.id === seat.id ? ((wasAbandoned = s.state === 'abandoned'), { ...s, agentId }) : s)) })),
      }))
      // Accepted, turned off or overtaken while it started: stopped now that it has an id.
      if (wasAbandoned) stopReviewers($, [agentId])
    }
    await refresh($)

    return spawned
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    // A reviewer is never followed up: the next round uses fresh reviewers, who never see earlier scores.
    if (e.tool === 'SendMessage') {
      const to = String(e.to ?? ''), cycle = await read($, cycleAtom)
      if (to && cycle.rounds.some(r => r.seats.some(s => s.agentId === to))) {
        return { deny: 'A Council reviewer is never followed up: dispatch a fresh reviewer for the next round.' }
      }
    }
    // Claude runs a tool that can change files (or launches an agent of its own, or one of those agents does):
    // a working-copy change counts against the next look, and no look while it runs takes the copy as settled.
    // Council's own reviewers never count, seated or not.
    const tool = String(e.tool)
    const launches = tool === 'Agent' && (e as unknown as { subagent_type?: unknown }).subagent_type !== REVIEWER_TYPE
    const isReviewer = async (): Promise<boolean> => {
      if (e.agentId === undefined) return false
      if ((await read($, cycleAtom)).rounds.some(r => r.seats.some(s => s.agentId === e.agentId))) return true
      return (await $.agent.list().catch(() => [])).some(a => a.id === e.agentId && a.type === REVIEWER_TYPE)
    }
    const byClaude = (mayChangeFiles(tool) || launches) && !(await isReviewer())
    if (byClaude) claudeRunning++
    let ran: Awaited<ReturnType<typeof next>>
    try {
      ran = await next(e)
    } finally {
      if (byClaude) claudeRunning = Math.max(0, claudeRunning - 1)
    }
    if (byClaude) {
      const at = await $.clock.now()
      await update($, leadAtom, was => Math.max(was, at))
    }
    if (WRITE_TOOLS.has(String(e.tool)) && ran.deny === undefined && !ran.isError) {
      // A throwaway file (the scratchpad, a temp folder) changes no work under review, unless it is in the session's folder.
      const input = e as unknown as { file_path?: unknown; notebook_path?: unknown }
      const path = String(input.file_path ?? input.notebook_path ?? '')
      if (!path || (sessionCwd && isInside(path, sessionCwd)) || !isScratchPath(path)) {
        const now = await $.clock.now()
        await update($, cycleAtom, c => ({ ...c, changedAt: now }))
        await refresh($)
      }
    }
    if (e.tool === 'Agent' && e.subagent_type === REVIEWER_TYPE) {
      const id = e.tool_use_id
      if (ran.deny !== undefined || ran.isError) await settleSeats($, s => s.id === id, null, `The Agent call failed: ${(ran.deny ?? ran.text ?? '').slice(0, 200)}`)
      else if (ran.text && parseScore(ran.text) !== null) {
        await settleSeats($, s => s.id === id, ran.text)
        const agentId = (await read($, cycleAtom)).rounds.flatMap(r => r.seats).find(s => s.id === id)?.agentId
        if (agentId) await recordUsage($, agentId)
        // What the reviewer's run left behind is taken in now, before Claude acts again.
        if ((await getConfig($)).isOn) await noteChanges($)
      } else {
        // Launched in the background (its turn.complete settles it), or ended without a score. Only an
        // agent the session lists as ended counts as the latter: one not listed yet is still starting.
        const seat = (await read($, cycleAtom)).rounds.flatMap(r => r.seats).find(s => s.id === id)
        const agent = seat?.agentId ? (await $.agent.list()).find(a => a.id === seat.agentId) : undefined
        if (seat && agent && ['completed', 'failed', 'killed'].includes(agent.status)) await settleSeats($, s => s.id === id, ran.text ?? '')
      }
    }

    return ran
  }).catch(($, e, next) => next(e))

  // Claude declines a finding: kept with its reason, passed to later reviewers, listed in the pane.
  on('tool.run', { tool: DECLINE_TOOL }, async ($, e) => {
    const input = e as unknown as { finding?: unknown; reason?: unknown }
    const clip = (v: unknown): string => Array.from(String(v ?? '').replace(/\s+/g, ' ').trim()).slice(0, 300).join('')
    const finding = clip(input.finding), reason = clip(input.reason)
    // Only the main conversation declines: a reviewer or other subagent never silences a finding.
    if (e.agentId !== undefined) return { deny: 'Only the main conversation can decline a Council finding.' }
    if (!finding || !reason) return { deny: 'Give the finding and your reason, one line each.' }
    if (!(await getConfig($)).isOn) return { result: 'Council is off: nothing to decline.' }
    const now = await $.clock.now(), config = await getConfig($)
    // A decline answers a finding of a round that failed as a fix would: that round is out of date, and a
    // fresh one may sit. Anywhere else (a round passed or still running, a plateau, the limit) it is noted only.
    let reopens = false
    await update($, cycleAtom, c => {
      const latest = c.rounds.at(-1)
      reopens = Boolean(latest && !latest.seats.some(isLive) && isComplete(c, config, latest) && !isStale(c, latest) && !roundPasses(config, latest)
        && !atLimit(c, config) && !isPlateau(config, c))
      return {
        ...c,
        changedAt: reopens ? Math.max(now, (latest?.startedAt ?? 0) + 1, c.changedAt) : c.changedAt,
        declined: [...c.declined.filter(d => d.finding !== finding), { finding, reason, at: now }].slice(-MAX_DECLINED),
      }
    })
    await refresh($)

    return {
      result: reopens
        ? `Declined: "${finding}". Convene the fresh round: its reviewers are told not to raise this again unless it gets worse. List it in your final message.`
        : `Declined: "${finding}". Noted for later reviewers; it opens no round now. List it in your final message.`,
    }
  })

  // The finish gate: Claude may not end its turn while Council refuses. The same refusal brings it
  // back once; stopping on it again means Claude is asking the person.
  on('classic.Stop', async ($, e, next) => {
    stopRan = true
    const beneath = await next(e)
    const refusal = await gate($)
    if (!refusal) return beneath

    return { ...beneath, block: beneath.block ? `${beneath.block}\n\n${refusal}` : refusal }
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'council' }, async ($, e) => {
    const [word = '', value = ''] = e.args.trim().toLowerCase().split(/\s+/)
    const config = await getConfig($)
    const say = async (head: string) => ({ text: `${head}\n${report(await getConfig($), await read($, cycleAtom), await read($, statsAtom))}` })
    switch (word) {
      case '': {
        const { isPlaced } = await $.ui.open({ id: PANE, title: TITLE })
        return say(isPlaced ? 'Council pane opened.' : 'This surface shows no pane; the Council\'s state is below.')
      }
      case 'on': {
        if (config.isOn) return say('Council is already on.')
        await setConfig($, { isOn: true })
        // Unasked, the pane opens only where it docks as a sidebar (fullscreen, 110 columns or more),
        // never inline over the conversation.
        const isDocked = e.presentation.isFullscreen && e.presentation.columns >= 110
        const isPlaced = isDocked && (await $.ui.open({ id: PANE, title: TITLE })).isPlaced
        const when = (await isBusy($)) ? 'it reviews this request\'s changes' : 'it reviews what Claude changes from your next message on'
        return say(`Council is on: ${when}.${isPlaced ? '' : ' Open its pane with /council.'}`)
      }
      case 'off':
        await setConfig($, { isOn: false })
        return { text: 'Council is off.' }
      case 'accept':
        return { text: await accept($) }
      case 'continue': {
        if (!config.isOn) return { text: 'Council is off.' }
        const cycle = await read($, cycleAtom)
        if (atLimit(cycle, config) && status(config, cycle).state === 'limit') return say('The round limit is reached: Raise limit in the Council pane, or start a new review with /council reset.')
        if (cycle.isAccepted) return say('The scores are accepted: nothing to continue.')
        if (!isPlateau(config, cycle)) {
          // Any other question Claude stopped on: the same as its go-on button.
          if (!cycle.isAsking) return say('Council is not waiting on you: nothing to continue.')
          await keepFixing($)
          return say('Claude goes on with what Council asked.')
        }
        await update($, cycleAtom, c => ({ ...resumed(c), isAsking: false, lastBlock: null }))
        wake($, async () => {
          const step = nextStep(await getConfig($), await read($, cycleAtom))
          return { ...step, text: `Keep going. ${step.text}` }
        })
        return say('Council goes on past the plateau: Claude convenes the next round.')
      }
      case 'reset':
      case 'new-review':
        if (!config.isOn) return { text: 'Council is off.' }
        return say(await resetReview($))
      case 'status':
        return { text: report(config, await read($, cycleAtom), await read($, statsAtom)) }
      case 'target': {
        const n = Math.round(Number(value) * 10) / 10
        if (!validTarget(n)) return { text: 'The Council target is between 1 and 10, e.g. /council target 9.5' }
        await setConfig($, { target: n })
        return say(`Council target set to ${formatScore(n)}.`)
      }
      case 'rounds': {
        const n = Number(value)
        if (!validRounds(n)) return { text: 'Council takes 1 to 100 rounds, e.g. /council rounds 10' }
        await setConfig($, { maxRounds: n })
        return say(`Council round limit set to ${n}.`)
      }
      case 'auto':
      case 'reviewers': {
        const n = word === 'auto' || value === 'auto' ? 0 : Number(value)
        if (!validReviewers(n) || n === 1) return { text: 'Council seats 2 to 8 reviewers per round, or auto: /council reviewers 3' }
        await setConfig($, { reviewers: n })
        return say(n ? `Council seats exactly ${n} reviewers per round.` : 'Claude picks the reviewers for the work (at least 2).')
      }
      case 'new': {
        const isOn = value === 'on'
        if (value !== 'on' && value !== 'off') return { text: 'Use /council new on or /council new off.' }
        await update($, newSessionsAtom, () => isOn)
        await writeDefaults($, { isOnForNewSessions: isOn })
        return { text: `New sessions start with Council ${isOn ? 'on' : 'off'}.` }
      }
      default:
        return { text: USAGE }
    }
  })

  // One row above the prompt, always there but under a survey, so the pane is one press away. With
  // nothing to report (off, or on with no changes yet) the row is short: on or off, and the button.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const config = await getConfig($)
    const cycle = await read($, cycleAtom), s = status(config, cycle)
    const { Box, Button, Text } = $.ui.resolve(e)
    if (!config.isOn || (s.state === 'waiting' && !cycle.changedAt)) {
      return (
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          <Text bold dimColor>Council</Text>
          <Text dimColor>{config.isOn ? `On · ${plural(config.maxRounds, 'round')} at most` : 'Off'}</Text>
          <Button key="open" label="Council…" onPress={() => $.ui.open({ id: PANE, title: TITLE })} />
        </Box>
      )
    }
    const latest = cycle.rounds.at(-1)
    const seats = latest ? shownSeats(latest).map(seatText).join(' · ') : ''
    const words = stateText(config, cycle)
    // While Claude works, its question is moot: no asking actions.
    const isAsking = s.state === 'asking' && !e.props.isWorking

    return (
      <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
        <Text bold color={toneOf(s.state)}>Council</Text>
        <Text dimColor>{`${words}${seats ? ` · ${seats}` : ''}`}</Text>
        {isAsking && <Button key="keep-fixing" label={goOnLabel(config, cycle)} variant="primary" onPress={() => keepFixing($)} />}
        {canAcceptIn(config, cycle) && <Button key="accept" label={acceptLabel(cycle)} variant={isAsking ? 'secondary' : 'primary'} onPress={() => accept($)} />}
        {s.state === 'limit' && !e.props.isWorking && <Button key="new-review" label="New review" onPress={() => resetReview($)} />}
        <Button key="open" label="Council…" onPress={() => $.ui.open({ id: PANE, title: TITLE })} />
      </Box>
    )
  })

  // The pane: the scorecard (a chart where the surface draws Svg, text bars on the terminal), what to do
  // next, every round, and the settings. Minimized to a widget on the desktop app, a glance.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ui = $.ui.resolve(e)
    const { Box, Button, Markdown, Text } = ui
    // Every build hands every element to every surface, so the surface decides: the terminal draws no Svg.
    const Svg = e.surface !== 'terminal' && 'Svg' in ui ? ui.Svg : undefined
    const config = await getConfig($)
    const cycle = await read($, cycleAtom)
    const stats = await read($, statsAtom)
    const isOnForNew = await read($, newSessionsAtom)
    const isWorking = await read($, workingAtom)
    const s = status(config, cycle), rows = lensRows(cycle), tone = toneOf(s.state)
    const hasScore = cycle.rounds.some(r => r.seats.some(x => x.score !== null))

    const latestRound = cycle.rounds.at(-1)
    if (e.props.placement === 'widget') {
      return (
        <Box flexDirection="column">
          <Text bold color={tone}>{config.isOn ? `Council · ${stateText(config, cycle)}` : 'Council · off'}</Text>
          {config.isOn && latestRound && latestRound.seats.some(x => counts(x) && x.score !== null) && <Text dimColor>{roundResult(config, latestRound)}</Text>}
        </Box>
      )
    }

    // Lower target: only where the scores of a complete, current round are the one thing below it.
    const latest = cycle.rounds.at(-1)
    // Only reports with no findings list are held to the target: where open findings fail the round, a lower target cannot help.
    const failing = latest ? latest.seats.filter(x => counts(x) && x.score !== null && !seatPasses(config, x)) : []
    const scoresBlock = Boolean(latest && isComplete(cycle, config, latest) && !isStale(cycle, latest)) && ['asking', 'fixing', 'limit'].includes(s.state)
      && failing.length > 0 && failing.every(x => openOf(x) === null)
    const lowerTo = scoresBlock && s.lowest !== null && s.lowest < config.target ? [...TARGETS].reverse().find(t => t < config.target && t <= s.lowest!) : undefined
    // Raise limit: past the rounds already used as well as the current limit, while one is left.
    const used = Math.max(config.maxRounds, cycle.rounds.length)
    const raiseCandidate = s.state === 'limit' && used < 100 ? ROUNDS.find(n => n > used) ?? Math.min(100, used + 10) : undefined
    // Not where a raised limit would only find the round stuck: it cannot help that round complete.
    const raiseTo = raiseCandidate !== undefined && !isStuck({ ...config, maxRounds: raiseCandidate }, cycle) ? raiseCandidate : undefined
    const canAccept = canAcceptIn(config, cycle)
    const openNow = latest ? openFindings(latest) : []
    const isAsking = s.state === 'asking' && !isWorking
    const table = firstAndFinal(cycle)
    // A lens name is text in the table, never Markdown.
    const cell = (text: string): string => text.replace(/[\\`*_[\]<>#|~&]/g, c => `\\${c}`)
    // A setting's options: the chosen one marked ✓. Primary is kept for the one action that matters now.
    const choices = (label: string, field: 'target' | 'maxRounds' | 'reviewers', options: readonly number[], name: (n: number) => string) => {
      const value = config[field]
      const all = options.includes(value) ? options : [...options, value].sort((a, b) => a - b)

      return (
        <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
          <Text>{label}</Text>
          {all.map(option => (
            <Button key={`${field}-${option}`} label={option === value ? `✓ ${name(option)}` : name(option)} onPress={() => setConfig($, { [field]: option })} />
          ))}
        </Box>
      )
    }
    const onOff = (label: string, key: string, isOn: boolean, set: (isOn: boolean) => unknown) => (
      <Box flexDirection="row" columnGap={1}>
        <Text>{label}</Text>
        <Button key={`${key}-on`} label={isOn ? '✓ On' : 'On'} onPress={() => set(true)} />
        <Button key={`${key}-off`} label={isOn ? 'Off' : '✓ Off'} onPress={() => set(false)} />
      </Box>
    )
    const settings = (
      <Box flexDirection="column" rowGap={1}>
        <Text bold>Settings</Text>
        {onOff('Council', 'council', config.isOn, isOn => setConfig($, { isOn }))}
        {choices('Fallback target (reports with no findings list)', 'target', TARGETS, formatScore)}
        {choices('Round limit (whole task)', 'maxRounds', ROUNDS, String)}
        {choices('Reviewers', 'reviewers', REVIEWERS, n => (n ? String(n) : 'Auto'))}
        {onOff('New sessions start with Council', 'new', isOnForNew, async isOn => {
          await update($, newSessionsAtom, () => isOn)
          await writeDefaults($, { isOnForNewSessions: isOn })
        })}
      </Box>
    )

    if (!config.isOn) {
      return (
        <Box flexDirection="column" rowGap={1}>
          <Text dimColor>Independent reviewers list what they find by severity; Claude fixes the blockers and majors until a round passes with none open. Turn Council on and Claude convenes reviewers before it finishes work that changed files.</Text>
          {settings}
        </Box>
      )
    }

    // The terminal's scorecard: per lens, its name and verdict on a line and a bar below, all one width
    // (the pane's, at most 60 cells); too narrow for both on a line, the verdict gets its own.
    const width = Math.min(Math.max(e.props.bodyColumns, 12), 60)
    const terminalRows = rows.map(row => {
      const value = rowValue(row, config.target), nameWidth = width - cellWidth(value) - 1
      return (
        <Box flexDirection="column">
          {nameWidth >= 6
            ? (
              <Box flexDirection="row" columnGap={1}>
                <Text>{clipPad(row.lens, nameWidth)}</Text>
                <Text dimColor={row.latest.score === null}>{value}</Text>
              </Box>
            )
            : <Text>{clipPad(row.lens, width)}</Text>}
          {nameWidth < 6 && <Text dimColor={row.latest.score === null}>{value}</Text>}
          <Text color={rowTone(row, config.target)}>{textBar(row.latest.score, width, config.target, row.latest.score !== null && row.latest.open === null)}</Text>
        </Box>
      )
    })
    // With no round yet, what happens next, by state.
    const noRound = s.state === 'accepted' ? 'Accepted before any round: no reviewers will be convened.'
      : s.state === 'asking' ? null
        : cycle.changedAt ? 'Files changed: Claude convenes reviewers before it finishes.'
          : 'No round yet. Claude convenes reviewers before it finishes work that changed files.'
    const roundLines = cycle.rounds.map(r => roundLine(config, r)).filter((line): line is string => line !== null)

    return (
      <Box flexDirection="column" rowGap={1}>
        <Box flexDirection="column">
          <Text bold color={tone}>{stateText(config, cycle)}</Text>
          <Text dimColor>{`Passes with no blocker or major open (a report with no findings list: at ${formatScore(config.target)}) · ${roundsUsed(cycle, config)} · ${config.reviewers ? `${config.reviewers} reviewers` : 'Claude picks the reviewers'}`}</Text>
        </Box>
        {isAsking && (
          <Box borderStyle="round" borderColor="warning" paddingX={1} flexDirection="column">
            <Text>{askingNotice(config, cycle)}</Text>
          </Box>
        )}
        {rows.length === 0
          ? noRound && <Text dimColor>{noRound}</Text>
          : Svg
            ? <Svg source={scorecardSvg(rows, config.target)} alt={scorecardAlt(rows, config.target)} isInteractive />
            : <Box flexDirection="column">{terminalRows}</Box>}
        {openNow.length > 0 && (
          <Box flexDirection="column">
            <Text bold>{`Open in round ${latest!.number}`}</Text>
            {openNow.map(f => <Text>{`[${f.severity}] ${f.lens}: ${f.text}`}</Text>)}
          </Box>
        )}
        {(canAccept || lowerTo !== undefined || raiseTo !== undefined || isAsking || s.state === 'limit') && (
          <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
            {isAsking && <Button key="keep-fixing" label={goOnLabel(config, cycle)} variant="primary" onPress={() => keepFixing($)} />}
            {canAccept && <Button key="accept" label={acceptLabel(cycle)} variant={isAsking ? 'secondary' : 'primary'} onPress={() => accept($)} />}
            {lowerTo !== undefined && <Button key="lower" label={`Lower target to ${formatScore(lowerTo)}`} onPress={() => setConfig($, { target: lowerTo }, true)} />}
            {raiseTo !== undefined && <Button key="raise" label={`Raise limit to ${raiseTo} rounds`} onPress={() => setConfig($, { maxRounds: raiseTo }, true)} />}
            {s.state === 'limit' && !isWorking && <Button key="new-review" label="New review" onPress={() => resetReview($)} />}
          </Box>
        )}
        {roundLines.length > 0 && (
          <Box flexDirection="column">
            <Text bold>Rounds</Text>
            {roundLines.map(line => <Text dimColor>{line}</Text>)}
          </Box>
        )}
        {hasScore && (cycle.rounds.length > 1 || s.state === 'passed' || s.state === 'accepted' || s.state === 'limit') && table.length > 0 && (
          <Markdown text={['| Lens | First | Final |', '| --- | ---: | ---: |', ...table.map(t => `| ${cell(t.lens)} | ${formatScore(t.first)} | ${formatScore(t.final)} |`)].join('\n')} />
        )}
        {cycle.declined.length > 0 && (
          <Box flexDirection="column">
            <Text bold>Declined by Claude</Text>
            {cycle.declined.map(d => <Text dimColor>{`${d.finding} — ${d.reason}`}</Text>)}
          </Box>
        )}
        {[...spendLines(cycle, stats), ...tiredLenses(cycle, stats).map(tiredText)].map(line => <Text dimColor>{line}</Text>)}
        {settings}
      </Box>
    )
  })
}
