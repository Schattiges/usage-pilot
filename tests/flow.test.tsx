import { expect, test } from 'claude-code/testing'

import { COMMAND, disk, HOME, NOW, ROOT, world } from './world'

const HOUR = 3_600_000
const TRANSCRIPT = `${HOME}/.claude/projects/-work-shop/s1.jsonl`

/** One reply in a transcript: Opus 5.5 at $20 per MTok out, so 250k tokens are $5.00. */
const reply = (id: string, t: number, out: number) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: new Date(t).toISOString(),
    requestId: `req_${id}`,
    sessionId: 's1',
    cwd: ROOT,
    message: {
      id: `msg_${id}`,
      model: 'claude-opus-5-5',
      usage: { input_tokens: 0, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  })

const PREFLIGHT_PANE = {
  plugin: 'usage-pilot',
  component: 'Pane',
  requestId: 'usage-pilot-preflight',
  surface: 'desktop',
  props: {
    title: 'Preflight',
    isFocused: false,
    bodyColumns: 100,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 60 },
    view: {},
  },
} as const

test(
  'a budget is announced once a day, with a warning at 80%, not again by every chat',
  { options: { dailyBudgetUsd: 6, projectMemory: 'off' } },
  async ($, on) => {
    const files = disk({ 'package.json': '{}' })
    files.set(TRANSCRIPT, [reply('a', NOW - HOUR, 250_000), ''].join('\n'))
    const { clock, toasts } = world(on, files)
    const start = async () => {
      await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
      await clock.advance(3_500)
      await clock.advance(100)
    }
    const about = (word: string) => toasts.filter(t => t.startsWith('Daily budget') && t.includes(word)).length

    // $5 of $6 is 83%: near, not reached.
    await start()
    expect(toasts.some(t => t.startsWith('Daily budget at 83%: $5.00 of $6.00 today'))).toBe(true)
    expect(about('reached')).toBe(0)

    // A second chat the same day stays quiet about what was already said.
    await start()
    expect(about(' at 83%')).toBe(1)

    // Past the budget it is said once more, as reached, and then no more that day.
    files.set(TRANSCRIPT, [reply('a', NOW - HOUR, 250_000), reply('b', NOW - HOUR / 2, 100_000), ''].join('\n'))
    await start()
    expect(toasts.some(t => t.startsWith('Daily budget reached: $7.00 of $6.00 today'))).toBe(true)
    await start()
    expect(about('reached')).toBe(1)
    expect(about(' at 83%')).toBe(1)
  },
)

test(
  'a prompt sent from the Preflight pane goes out once, and the next typed prompt gets its own check',
  { options: { preflight: 'always', projectMemory: 'off' } },
  async ($, on) => {
    const { clock, toasts } = world(on, disk({ 'package.json': '{}' }))
    const reached: { text: string; origin: string }[] = []
    let helperCalls = 0
    on('session.messages', () => ({ value: [] }))
    on('model.complete', () => {
      helperCalls += 1

      return {
        value: {
          isAnswered: true as const,
          text: '{"effort":"medium","plan":["Read","Fix"],"steps":3,"improved":"Fix the login bug and add a test."}',
          usage: { input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          model: 'claude-haiku-5-5',
        },
      }
    })
    on('prompt.submit', (_, e) => {
      reached.push({ text: e.text, origin: e.origin.kind })

      return { text: e.text }
    })
    on('ui.close', () => ({ value: undefined }))
    await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })

    // Typed: held back and checked.
    const first = await $.prompt.submit({ text: 'fix the login bug', origin: { kind: 'composer' }, wait: true })
    expect('drop' in first).toBe(true)
    await clock.advance(10)
    expect(helperCalls).toBe(1)
    expect(reached.length).toBe(0)

    // Sent from the pane: it reaches the model once, as this plugin's own prompt, unchecked.
    const ui = await $.ui.mount(PREFLIGHT_PANE)
    await ui.press({ key: 'pf-send-mine' })
    await clock.advance(10)
    await ui.unmount()
    expect(toasts.filter(t => t.startsWith('Usage Pilot:'))).toEqual([])
    expect(reached.map(r => r.text)).toEqual(['fix the login bug'])
    expect(reached[0]?.origin).toBe('plugin')
    expect(helperCalls).toBe(1)

    // The next prompt the person types is checked like the first: nothing was left switched off.
    const second = await $.prompt.submit({ text: 'now add a test for it', origin: { kind: 'composer' }, wait: true })
    expect('drop' in second).toBe(true)
    await clock.advance(10)
    expect(helperCalls).toBe(2)
    expect(reached.length).toBe(1)

    // `!!` in front sends a prompt as it is, without the marks.
    await $.prompt.submit({ text: '!! just do it', origin: { kind: 'composer' }, wait: true })
    expect(reached[1]?.text).toBe('just do it')
    expect(helperCalls).toBe(2)
  },
)

test('/tokens answers with where things stand, and /map explains itself', { options: { projectMemory: 'off' } }, async ($, on) => {
  const files = disk({ 'package.json': '{}' })
  files.set(TRANSCRIPT, [reply('a', NOW - HOUR, 250_000), ''].join('\n'))
  const { clock } = world(on, files)
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await clock.advance(3_500)
  await clock.advance(100)

  const answer = await $.command.run({ ...COMMAND, command: 'tokens', args: '' })
  expect(answer.text?.startsWith('Opened Token stats. Today $5.00 · this chat ')).toBe(true)

  const shown = await $.command.run({ ...COMMAND, command: 'map', args: 'show' })
  expect(shown.text).toBe('No project map here yet: /map writes one.')
  const notes = await $.command.run({ ...COMMAND, command: 'map', args: 'notes' })
  expect(notes.text).toBe('There is no project map yet: run /map first.')
})
