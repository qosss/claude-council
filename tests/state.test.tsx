import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { LIMIT_TEXT } from '../hooks/logic'

/** The engine beneath the mod, with the prompts it was handed and its store readable by the test. A prompt
 *  `refuses` matches is dropped, as a hook beneath or a host limit may drop it, and is not recorded. */
function engine(on: On, whileSpawning?: () => Promise<unknown>, refuses?: (text: string) => boolean) {
  let agents = 0
  const submitted: { text: string; context: readonly string[] | undefined }[] = []
  // The defaults these tests were written for (target 9, 10 rounds); new installs start at 8 and 5.
  const store = new Map<string, unknown>([['defaults', { target: 9, maxRounds: 10, reviewers: 0, isOnForNewSessions: false }]])
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => {
    store.set(e.key, JSON.parse(JSON.stringify(e.value)))
    return { value: undefined }
  })
  const clock = mock.clock(on, { now: 1_000 })
  on('command.register', () => ({ value: { command: 'council' } }))
  on('agent.register', () => ({ value: { agent: 'council:reviewer' } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__council__${e.name}` } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  // The tasks the mod stopped, by id.
  const stopped: string[] = []
  on('tool.call', (_, e) => {
    if (e.tool === 'TaskStop' && e.task_id) stopped.push(e.task_id)
    return { result: {}, text: '' }
  })
  // What the person does while an agent is still starting, if anything.
  on('agent.spawn', async () => {
    const agentId = `agent-${++agents}`
    await whileSpawning?.()
    return { model: 'test-model', agentId }
  })
  on('agent.list', () => ({ value: [] }))
  on('classic.Stop', () => ({}))
  on('classic.PostCompact', () => ({}))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('prompt.submit', (_, e) => {
    if (refuses?.(e.text)) return { drop: 'Refused beneath the mod.' }
    submitted.push({ text: e.text, context: e.context })
    return { text: e.text }
  })
  const texts = () => submitted.map(s => s.text)

  return { clock, submitted, texts, store, stopped }
}

const council = (args: string) => ({ command: 'council', args, origin: { kind: 'composer' as const }, presentation: { isFullscreen: true, columns: 100 } })
const spawn = (lens: string, id: string) => ({
  tool_use_id: id, prompt: 'Review it.', description: lens, subagentType: 'council:reviewer',
  provider: { plugin: 'council', tier: 'user' as const }, parentModel: 'test-model', background: false, fork: false,
})
const done = (agentId: string, answer: string, turnId: string) =>
  ({ agentId, answer, durationMs: 1, isAborted: false, turnId, reason: 'answer' as const })
const typed = (text: string) => ({ text, wait: false, origin: { kind: 'composer' as const } })
const BAND = {
  plugin: 'council', component: 'AbovePrompt', requestId: 'band',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 80, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const
const PANE = {
  plugin: 'council', component: 'Pane', requestId: 'council',
  props: { title: 'Council', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

type Clock = ReturnType<typeof engine>['clock']

async function changed($: Engine, clock: Clock, args = 'on') {
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run(council(args))
  await clock.advance(10)
  await $.tool.call({ tool: 'Write', file_path: '/x.ts', content: 'x' })
  await clock.advance(10)
}
async function round($: Engine, answers: [string, string]) {
  const a = await $.agent.spawn(spawn('security', 't1'))
  const b = await $.agent.spawn(spawn('ux', 't2'))
  await $.turn.complete(done(a.agentId!, answers[0], 'r1'))
  await $.turn.complete(done(b.agentId!, answers[1], 'r2'))
}
async function ask($: Engine) {
  await $.classic.Stop({ stop_hook_active: false })
  await $.classic.Stop({ stop_hook_active: true })
}
const status = async ($: Engine) => (await $.command.run(council('status'))).text

test('asking before any round shows it, with Keep fixing and Accept', async ($, on) => {
  const { clock } = engine(on)
  await changed($, clock)
  await ask($)
  expect(await status($)).toMatch(/Needs you: no council convened yet/)
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ type: 'Button', key: 'keep-fixing' })).toBeTruthy()
  expect(await band.find({ type: 'Button', key: 'accept' })).toBeTruthy()
  await band.unmount()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await pane.find({ type: 'Text', text: /without convening/ }))?.text).toBe('Files changed, and Claude stopped without convening a council.')
  await pane.unmount()
})

test('Accept is offered when no reviewer scored, and once accepted no reviewer is seated', async ($, on) => {
  const { clock, texts } = engine(on)
  await changed($, clock)
  await round($, ['No score.', 'No score either.'])
  await ask($)
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await Promise.all([band.press({ key: 'accept' }), $.command.run(council('accept'))])
  await clock.advance(300)
  expect(texts().filter(t => t.startsWith('The user chose to finish without a Council review'))).toHaveLength(1)
  expect((await $.agent.spawn(spawn('security', 't9'))).deny).toMatch(/accepted the Council scores/)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
  await band.unmount()
})

test('Accept while Claude works reaches it once its turn ends', async ($, on) => {
  const { clock, texts } = engine(on)
  await changed($, clock)
  await $.turn.start({ text: 'Fix it.', turnId: 'main-1' })
  await round($, ['Council score: 6/10', 'Council score: 9.5/10'])
  expect((await $.command.run(council('accept'))).text).toMatch(/finishes once its current step ends/)
  await clock.advance(300)
  expect(texts().at(-1)).toMatch(/^The user accepted the current Council scores: convene no more reviewers/)
})

test('a one-off value never reaches the defaults through a later setting', async ($, on) => {
  const { clock, store } = engine(on)
  await changed($, clock)
  await round($, ['Council score: 8.5/10', 'Council score: 9.5/10'])
  await ask($)
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await pane.press({ key: 'lower' })
  await pane.press({ key: 'reviewers-3' })
  expect(store.get('defaults')).toMatchObject({ reviewers: 3 })
  expect((store.get('defaults') as { target: number }).target).not.toBe(8.5)
  await pane.unmount()
})

test('a full round that is not complete is never skipped by re-seating a lens', async ($, on) => {
  const { clock } = engine(on)
  await changed($, clock, 'reviewers 2')
  await $.command.run(council('on'))
  await round($, ['Council score: 6/10', 'No score.'])
  expect((await $.agent.spawn(spawn('security', 't3'))).deny).toMatch(/"security" already sits in Council round 1/)
  expect((await $.agent.spawn(spawn('perf', 't4'))).deny).toMatch(/round 1 is full: seat again only a lens whose reviewer ended without a score \(ux\)/)
  expect((await $.agent.spawn(spawn('ux', 't5'))).deny).toBeUndefined()
  expect(await status($)).toMatch(/Round 1 of 10 · reviewing/)
})

test('a change while asking that lands on the limit says so, never that the work passes', async ($, on) => {
  const { clock, texts } = engine(on)
  await changed($, clock)
  await round($, ['Council score: 6/10', 'Council score: 9.5/10'])
  await ask($)
  await $.command.run(council('rounds 1'))
  await clock.advance(300)
  expect(texts()).toHaveLength(1)
  expect(texts()[0]).toMatch(/round limit is reached: make no more changes/)
  expect(texts()[0]).not.toMatch(/passes/)
})

test('two changes at once while asking wake Claude once', async ($, on) => {
  const { clock, texts } = engine(on)
  await changed($, clock)
  await round($, ['Council score: 8.5/10', 'Council score: 9.5/10'])
  await ask($)
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await Promise.all([pane.press({ key: 'lower' }), pane.press({ key: 'keep-fixing' })])
  await clock.advance(300)
  expect(texts()).toHaveLength(1)
  await pane.unmount()
})

test('the rules ride along when they change, and a plugin\'s prompt is not the person\'s reply', async ($, on) => {
  const { clock, submitted } = engine(on)
  await changed($, clock)
  await $.prompt.submit(typed('Build it.'))
  await $.prompt.submit(typed('More.'))
  await $.command.run(council('target 9.5'))
  await $.prompt.submit(typed('And this.'))
  await $.command.run(council('off'))
  await $.prompt.submit(typed('Thanks.'))
  const contexts = submitted.map(s => s.context?.join('\n') ?? '')
  expect(contexts[0]).toMatch(/at most 10 rounds/)
  expect(contexts[1]).toBe('')
  expect(contexts[2]).toMatch(/9\.5\/10 or more/)
  expect(contexts[3]).toMatch(/Council is off now/)

  // Brought back once on a refusal; a plugin's prompt in between does not reset that.
  await $.command.run(council('on'))
  await clock.advance(10)
  await $.tool.call({ tool: 'Write', file_path: '/y.ts', content: 'y' })
  await $.classic.Stop({ stop_hook_active: false })
  await $.prompt.submit({ text: 'A plugin speaks.', wait: false, origin: { kind: 'plugin', name: 'other' } })
  await $.classic.Stop({ stop_hook_active: true })
  expect(await status($)).toMatch(/Needs you/)
})

test('a reviewer count changed mid-cycle never asks a later round for seats no lens may fill', async ($, on) => {
  const { clock } = engine(on)
  await changed($, clock)
  await round($, ['Council score: 6/10', 'Council score: 9.5/10'])
  await $.command.run(council('reviewers 3'))
  await clock.advance(10)
  await $.tool.call({ tool: 'Edit', file_path: '/x.ts', old_string: 'x', new_string: 'y' })
  await clock.advance(10)
  const a = await $.agent.spawn(spawn('security', 't3'))
  const b = await $.agent.spawn(spawn('ux', 't4'))
  await $.turn.complete(done(a.agentId!, 'Council score: 9.5/10', 'r3'))
  await $.turn.complete(done(b.agentId!, 'Council score: 9.5/10', 'r4'))
  expect(await status($)).toMatch(/Passed at 9\.5/)
})

/** Rounds 1 to `count` with three lenses, security below the target but rising 0.5 a round (so no plateau
 *  stops them), a change before every round after the first. */
const LENSES = ['security', 'ux', 'correctness'] as const
let seats = 0
async function rounds($: Engine, clock: Clock, count: number) {
  for (let n = 1; n <= count; n++) {
    if (n > 1) await edit($, clock)
    // All seated before any scores: round 1 completes once two have scored.
    const seated = []
    for (const lens of LENSES) {
      const spawned = await $.agent.spawn(spawn(lens, `s${++seats}`))
      expect(spawned.deny).toBeUndefined()
      seated.push({ lens, agentId: spawned.agentId! })
    }
    for (const { lens, agentId } of seated) await $.turn.complete(done(agentId, `Council score: ${lens === 'security' ? 4 + n * 0.5 : 9.5}/10`, `r-${agentId}`))
  }
}
async function edit($: Engine, clock: Clock) {
  await clock.advance(10)
  await $.tool.call({ tool: 'Edit', file_path: '/x.ts', old_string: 'x', new_string: 'y' })
  await clock.advance(10)
}
/** The last round, `limit`, with every lens but security seated and scored. */
async function lastRoundWithoutSecurity($: Engine, clock: Clock, limit: number) {
  await changed($, clock, `rounds ${limit}`)
  await $.command.run(council('on'))
  await rounds($, clock, limit - 1)
  await edit($, clock)
  for (const lens of LENSES.slice(1)) {
    const id = `s${++seats}`
    const spawned = await $.agent.spawn(spawn(lens, id))
    await $.turn.complete(done(spawned.agentId!, 'Council score: 9.5/10', `r-${id}`))
  }
  expect(await status($)).toMatch(new RegExp(`Round ${limit} · lowest 9\\.5: ux 9\\.5 · correctness 9\\.5\n`))
}
/** A main-loop turn that ends without the Stop gate, as when another plugin passes the Stop event by. */
async function turn($: Engine, clock: Clock, text: string, id: string) {
  await $.prompt.submit(typed(text))
  await $.turn.start({ text, turnId: id })
  await $.turn.complete({ answer: 'Done.', durationMs: 1, isAborted: false, turnId: id, reason: 'answer' })
  await clock.advance(300)
}
/** A turn a Council prompt started (a plugin's prompt, not a request), ending without the Stop gate. */
async function promptedTurn($: Engine, clock: Clock, id: string) {
  await $.turn.start({ text: 'Council: …', turnId: id })
  await $.turn.complete({ answer: 'Done.', durationMs: 1, isAborted: false, turnId: id, reason: 'answer' })
  await clock.advance(300)
}
const councilPrompts = (texts: () => string[]) => texts().filter(t => t.startsWith('Council'))
const LIMIT = LIMIT_TEXT
/** The limit's word on a last round where security never sat: it names the lens, so the round never reads as passed. */
const withoutSecurity = (round: number) => `${LIMIT} Round ${round} is incomplete: no score from security.`

test('at the round limit, a last round that can seat no one more says the limit once, never asks for the seat, and stays quiet', async ($, on) => {
  const { clock, texts } = engine(on)
  await lastRoundWithoutSecurity($, clock, 5)
  // Files change after round 5 started: the spawn guard seats no one more in it, and opens no round 6.
  await edit($, clock)
  expect((await $.agent.spawn(spawn('security', 'late'))).deny).toMatch(/round limit \(5\) is reached/)

  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBe(withoutSecurity(5))
  // Said once: Claude finishes, and is not asking the person.
  expect((await $.classic.Stop({ stop_hook_active: true })).block).toBeUndefined()
  expect(await status($)).toMatch(/Stopped at round limit \(5 of 5\): files changed after the last round/)
  expect(await status($)).not.toMatch(/Needs you|waiting for Claude/)
  // The guard still refuses the seat.
  expect((await $.agent.spawn(spawn('security', 'later'))).deny).toMatch(/round limit \(5\) is reached/)

  // The next turns, by the Stop gate and past it: no prompt comes back between them.
  for (const [i, text] of ['keep going', 'thanks'].entries()) {
    await turn($, clock, text, `main-${i}`)
    expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
  }
  expect(councilPrompts(texts)).toEqual([])
})

test('at the round limit, where another plugin passes the Stop gate by, the limit arrives once between turns and never again', async ($, on) => {
  const { clock, texts } = engine(on)
  await lastRoundWithoutSecurity($, clock, 5)
  await edit($, clock)
  // Claude's turns end with no Stop event: the gate speaks at the first turn's end, and after no other.
  for (let i = 0; i < 4; i++) {
    await promptedTurn($, clock, `main-${i}`)
    expect(councilPrompts(texts)).toHaveLength(1)
  }
  // The guard still refuses the seat the old gate kept asking for.
  expect((await $.agent.spawn(spawn('security', 'late'))).deny).toMatch(/round limit \(5\) is reached/)
  // The person's next messages start a new cycle: still nothing comes back.
  await turn($, clock, 'keep going', 'main-4')
  await turn($, clock, 'and again', 'main-5')
  // Whatever it says, it says it once: the loop would be one prompt per turn.
  expect(councilPrompts(texts)).toHaveLength(1)
  expect(councilPrompts(texts)).toEqual([`Council: ${withoutSecurity(5)}`])
})

test('at the round limit, a limit word that was dropped on its way is not counted as said', async ($, on) => {
  let refuse = true
  const { clock, texts } = engine(on, undefined, text => refuse && text.startsWith('Council'))
  await lastRoundWithoutSecurity($, clock, 5)
  await edit($, clock)
  await promptedTurn($, clock, 'main-0')
  expect(councilPrompts(texts)).toEqual([])
  // The next turn's end says it, once it can enter; then never again.
  refuse = false
  await promptedTurn($, clock, 'main-1')
  await promptedTurn($, clock, 'main-2')
  expect(councilPrompts(texts)).toEqual([`Council: ${withoutSecurity(5)}`])
})

test('at the round limit, a current last round missing a lens gets only the limit word too, once, past the Stop gate', async ($, on) => {
  const { clock, texts } = engine(on)
  await lastRoundWithoutSecurity($, clock, 5)
  for (let i = 0; i < 3; i++) await promptedTurn($, clock, `main-${i}`)
  expect(councilPrompts(texts)).toEqual([`Council: ${withoutSecurity(5)}`])
})

test('at the round limit, an incomplete last round gets only the limit word; Raise limit lets it finish', async ($, on) => {
  const { clock, texts } = engine(on)
  await lastRoundWithoutSecurity($, clock, 3)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBe(withoutSecurity(3))
  // Said once: Claude finishes, and asks no one.
  expect((await $.classic.Stop({ stop_hook_active: true })).block).toBeUndefined()
  expect(await status($)).toMatch(/Stopped at round limit \(3 of 3\): round 3 incomplete/)
  // The person may let the round finish: the gate then asks for the seat, and the guard takes it.
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await pane.press({ key: 'raise' })
  await pane.unmount()
  await clock.advance(300)
  expect(texts()).toEqual(['The user raised the Council round limit. Council round 3 is incomplete: seat the round-1 lenses that have not sat yet (security). Use the Agent tool with subagent_type "council:reviewer" and the lens as the description.'])
  expect((await $.agent.spawn(spawn('security', 'last'))).deny).toBeUndefined()
})

test('at the round limit, the next request stays in the stopped review, quietly, until the person starts a new one', async ($, on) => {
  const { clock, texts } = engine(on)
  await lastRoundWithoutSecurity($, clock, 3)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBe(withoutSecurity(3))
  await turn($, clock, 'keep going', 'main-1')
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
  // The limit covers the task: the review stays stopped, and the guard opens no round.
  expect(await status($)).toMatch(/Stopped at round limit \(3 of 3\)/)
  await edit($, clock)
  expect((await $.agent.spawn(spawn('ux', 'after'))).deny).toMatch(/round limit \(3\) is reached/)
  expect(councilPrompts(texts)).toEqual([])
  // A new review, by the person, starts over with a fresh limit.
  await $.command.run(council('reset'))
  expect(await status($)).toMatch(/Waiting for changes to review/)
  await edit($, clock)
  expect((await $.agent.spawn(spawn('ux', 'fresh'))).deny).toBeUndefined()
})

test('the last round at the limit takes a seat Claude makes anyway; then nothing more is said, and the guard says the limit too', async ($, on) => {
  const { clock } = engine(on)
  await changed($, clock, 'rounds 1')
  await $.command.run(council('on'))
  const a = await $.agent.spawn(spawn('security', 't1'))
  await $.turn.complete(done(a.agentId!, 'Council score: 4/10', 'r1'))
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBe(`${LIMIT} Round 1 is incomplete: fewer than 2 reviewers scored.`)
  const b = await $.agent.spawn(spawn('ux', 't2'))
  expect(b.deny).toBeUndefined()
  await $.turn.complete(done(b.agentId!, 'Council score: 9/10', 'r2'))
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
  expect(await status($)).toMatch(/Stopped at round limit \(1 of 1\): round 1 did not pass \(security 4\.0 below target 9\.0\)/)
  // Complete and below the target at the limit: the guard's word is the limit's, never "convene a fresh round".
  expect((await $.agent.spawn(spawn('ux', 't3'))).deny).toMatch(/^The Council round limit \(1\) is reached: make no more changes/)
})

test('at the round limit, a reviewer running in the background or a message meanwhile never brings the word back', async ($, on) => {
  const { clock, texts } = engine(on)
  await lastRoundWithoutSecurity($, clock, 3)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBe(withoutSecurity(3))
  // Claude seats it anyway, in the background: its turn ends while it runs, and the person writes meanwhile.
  const seated = await $.agent.spawn({ ...spawn('security', 'bg'), background: true })
  expect(seated.deny).toBeUndefined()
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
  await $.prompt.submit(typed('How is it going?'))
  // It ends without a score: the same word, already said.
  await $.turn.complete(done(seated.agentId!, 'No score.', 'r-bg'))
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
  await turn($, clock, 'ok', 'main-1')
  expect(councilPrompts(texts)).toEqual([])
})

test('at the round limit, a round that passes after the limit word and then changes never hears it again', async ($, on) => {
  const { clock } = engine(on)
  await lastRoundWithoutSecurity($, clock, 3)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBe(withoutSecurity(3))
  const seated = await $.agent.spawn(spawn('security', 'last'))
  await $.turn.complete(done(seated.agentId!, 'Council score: 9.5/10', 'r-last'))
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
  expect(await status($)).toMatch(/Passed at 9\.5/)
  await edit($, clock)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
})

test('below the limit, a round files changed after asks for a fresh round, which the guard opens', async ($, on) => {
  const { clock } = engine(on)
  await changed($, clock)
  await round($, ['Council score: 9.5/10', 'No score.'])
  await edit($, clock)
  expect(await status($)).toMatch(/Round 1 of 10 · files changed: waiting for a fresh round/)
  const block = (await $.classic.Stop({ stop_hook_active: false })).block
  expect(block).toMatch(/Files changed after Council round 1 started \(or Claude declined one of its findings\), so its scores \(security 9\.5\) are out of date/)
  // Between rounds every finding from every report is fixed in one pass, not one at a time.
  expect(block).not.toMatch(/fix ALL/)
  expect(block).not.toMatch(/round 1 is incomplete/)
  const fresh = await $.agent.spawn(spawn('ux', 't3'))
  expect(fresh.deny).toBeUndefined()
  expect(await status($)).toMatch(/Round 2 of 10/)
})

test('below the limit, a retry in the background that fails too turns into asking, not a second bring-back', async ($, on) => {
  const { clock } = engine(on)
  await changed($, clock)
  await round($, ['Council score: 9/10', 'No score.'])
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toMatch(/dispatch a fresh reviewer .* \(ux\)/)
  const again = await $.agent.spawn({ ...spawn('ux', 't3'), background: true })
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
  await $.turn.complete(done(again.agentId!, 'Still no score.', 'r3'))
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
  expect(await status($)).toMatch(/Needs you: round 1 incomplete/)
})

test('a lowered reviewer count never makes a round with only a retry left read as stuck', async ($, on) => {
  const { clock } = engine(on)
  await changed($, clock)
  const seated = []
  for (const [lens, id] of [['security', 't1'], ['ux', 't2'], ['perf', 't3']] as const) seated.push(await $.agent.spawn(spawn(lens, id)))
  await $.turn.complete(done(seated[0]!.agentId!, 'Council score: 9.5/10', 'r1'))
  await $.turn.complete(done(seated[1]!.agentId!, 'Council score: 9.5/10', 'r2'))
  await $.turn.complete(done(seated[2]!.agentId!, 'No score.', 'r3'))
  await $.command.run(council('reviewers 2'))
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toMatch(/dispatch a fresh reviewer for each lens whose reviewer ended without a score \(perf\)/)
  expect((await $.agent.spawn(spawn('perf', 't4'))).deny).toBeUndefined()
})

/** Round 1 where ux ended without a score three times, and security once. */
async function uxOutOfRetries($: Engine) {
  await round($, ['No score.', 'No score.'])
  for (const id of ['t3', 't4']) {
    const again = await $.agent.spawn(spawn('ux', id))
    await $.turn.complete(done(again.agentId!, 'No score.', `r-${id}`))
  }
  expect((await $.agent.spawn(spawn('ux', 't5'))).deny).toMatch(/ended without a score 3 times/)
}

test('a round with a lens out of retries asks for no seat, is said once, and the next turns stay quiet', async ($, on) => {
  const { clock, texts } = engine(on)
  await changed($, clock)
  await uxOutOfRetries($)
  expect(await status($)).toMatch(/Round 1 of 10 · cannot complete: no score from ux after 3 tries/)
  const block = (await $.classic.Stop({ stop_hook_active: false })).block
  expect(block).toBe('Council round 1 cannot complete: the "ux" reviewer ended without a score 3 times. Stop retrying, finish, and tell the user which lenses have no score.')
  // The guard says the same of every seat in that round: security's retry, and a lens new to it.
  expect((await $.agent.spawn(spawn('security', 't6'))).deny).toBe(block)
  expect((await $.agent.spawn(spawn('perf', 't7'))).deny).toBe(block)
  // Said once: Claude finishes without asking, and no button sends it back to seat a reviewer.
  expect((await $.classic.Stop({ stop_hook_active: true })).block).toBeUndefined()
  expect(await status($)).toMatch(/cannot complete: no score from ux after 3 tries/)
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await pane.find({ type: 'Button', key: 'keep-fixing' })).toBeFalsy()
  expect(await pane.find({ type: 'Button', key: 'accept' })).toBeTruthy()
  await pane.unmount()
  // The next turns, past the Stop gate: nothing comes back.
  await turn($, clock, 'ok just finish', 'main-1')
  await promptedTurn($, clock, 'main-2')
  expect(councilPrompts(texts)).toEqual([])
})

test('at the round limit, a round with a lens out of retries says the limit once and offers no Raise limit', async ($, on) => {
  const { clock } = engine(on)
  await changed($, clock, 'rounds 1')
  await $.command.run(council('on'))
  await uxOutOfRetries($)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBe(`${LIMIT} Round 1 is incomplete: no score from security and ux.`)
  expect((await $.classic.Stop({ stop_hook_active: true })).block).toBeUndefined()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await pane.find({ type: 'Button', key: 'raise' })).toBeFalsy()
  await pane.unmount()
})

test('a reviewer that keeps failing turns into asking, and retries stop after three', async ($, on) => {
  const { clock } = engine(on)
  await changed($, clock)
  await round($, ['Council score: 9/10', 'No score.'])
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toMatch(/incomplete/)
  const again = await $.agent.spawn(spawn('ux', 't3'))
  await $.turn.complete(done(again.agentId!, 'Still no score.', 'r3'))
  // The same refusal: Claude is now asking, not brought back again.
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
  expect(await status($)).toMatch(/Needs you: round 1 incomplete/)
  const third = await $.agent.spawn(spawn('ux', 't4'))
  await $.turn.complete(done(third.agentId!, 'Nope.', 'r4'))
  expect((await $.agent.spawn(spawn('ux', 't5'))).deny).toMatch(/ended without a score 3 times/)
})

test('a resumed conversation starts its council over, and the rules go again after a compaction', async ($, on) => {
  const { clock, submitted } = engine(on)
  await changed($, clock)
  await $.prompt.submit(typed('Build it.'))
  await $.classic.PostCompact({ trigger: 'auto', compact_summary: 'Summary.' })
  await $.prompt.submit(typed('Continue.'))
  expect(submitted.map(s => s.context?.length ?? 0)).toEqual([1, 1])
  await $.session.end({ reason: 'resume', sessionId: 's', resume: { kind: 'none' } } as never)
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
})

test('two settings at once both reach the saved defaults', async ($, on) => {
  const { clock, store } = engine(on)
  await changed($, clock)
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await Promise.all([pane.press({ key: 'target-9.5' }), pane.press({ key: 'maxRounds-25' })])
  expect(store.get('defaults')).toMatchObject({ target: 9.5, maxRounds: 25 })
  await pane.unmount()
})

test('a new target after a pass holds the next work to it, not the work that passed', async ($, on) => {
  const { clock } = engine(on)
  await changed($, clock)
  await round($, ['Council score: 9/10', 'Council score: 9/10'])
  expect(await status($)).toMatch(/Passed at 9\.0/)
  await $.command.run(council('target 9.5'))
  expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
  expect(await status($)).toMatch(/Waiting for changes to review/)
})

test('accepting while reviewers run stops them and shows them stopped', async ($, on) => {
  const { clock, stopped } = engine(on)
  await changed($, clock)
  await $.agent.spawn(spawn('security', 't1'))
  await $.agent.spawn(spawn('ux', 't2'))
  await $.command.run(council('accept'))
  await clock.advance(10)
  expect(stopped).toEqual(['agent-1', 'agent-2'])
  // Accepting again stops nothing more.
  await $.command.run(council('accept'))
  await clock.advance(10)
  expect(stopped).toHaveLength(2)
  expect(await status($)).toMatch(/Round 1: security stopped · ux stopped/)
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await pane.find({ type: 'Text', text: /stopped$/ }))?.text).toBe('stopped')
  await pane.unmount()
})

test('turning Council off stops only the reviewers still running', async ($, on) => {
  const { clock, stopped } = engine(on)
  await changed($, clock)
  const a = await $.agent.spawn(spawn('security', 't1'))
  await $.agent.spawn(spawn('ux', 't2'))
  await $.turn.complete(done(a.agentId!, 'Council score: 8/10', 'r1'))
  await $.command.run(council('off'))
  await clock.advance(10)
  expect(stopped).toEqual(['agent-2'])
})

test('a reviewer accepted away while it was still starting is stopped once it has an id', async ($, on) => {
  let acceptNow = false
  const { clock, stopped } = engine(on, async () => {
    if (acceptNow) await $.command.run(council('accept'))
  })
  await changed($, clock)
  await $.agent.spawn(spawn('security', 't1'))
  acceptNow = true
  await $.agent.spawn(spawn('ux', 't2'))
  await clock.advance(10)
  expect(stopped.sort()).toEqual(['agent-1', 'agent-2'])
})

test('a new round opened over running reviewers stops them', async ($, on) => {
  const { clock, stopped } = engine(on)
  await changed($, clock)
  await $.agent.spawn(spawn('security', 't1'))
  await $.agent.spawn(spawn('ux', 't2'))
  await clock.advance(10)
  await $.tool.call({ tool: 'Write', file_path: '/y.ts', content: 'y' })
  await clock.advance(10)
  await $.agent.spawn(spawn('security', 't3'))
  await clock.advance(10)
  expect(stopped).toEqual(['agent-1', 'agent-2'])
})
