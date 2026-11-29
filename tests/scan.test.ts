import { expect, test } from 'claude-code/testing'

import {
  carryOver,
  CHUNK,
  countedTo,
  countedUpTo,
  fitCache,
  foldAll,
  isArchive,
  readTranscript,
  summarize,
} from '../hooks/scan'
import type { FileAgg, ScanCache } from '../hooks/scan'

const NOW = Date.parse('2026-11-18T12:00:00Z')
const HOUR = 3_600_000
const DAY = 24 * HOUR

/** One response line of a transcript; `block` tells apart the lines one response is written as. */
const reply = (id: string, t: number, out: number, block = 0) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: new Date(t).toISOString(),
    requestId: `req_${id}`,
    sessionId: 's1',
    cwd: '/work/app',
    block,
    message: {
      id: `msg_${id}`,
      model: 'claude-opus-5-5',
      usage: { input_tokens: 10, output_tokens: out, cache_read_input_tokens: 1_000, cache_creation_input_tokens: 0 },
    },
  })

/** A tool result line: large, and no usage of its own. */
const padding = (chars: number) => JSON.stringify({ type: 'user', text: 'ü'.repeat(chars) })

/** Ranges a text by bytes, as `$.fs.read` does a file, and notes each read's start and length. */
function fileOf(text: string) {
  const bytes = new TextEncoder().encode(text)
  const reads: [number, number][] = []

  return {
    size: bytes.length,
    reads,
    read: async (offset: number, length: number) => {
      reads.push([offset, length])

      return new TextDecoder().decode(bytes.slice(offset, offset + length))
    },
  }
}

const total = (agg: FileAgg, column: number) => agg.rows.reduce((s, r) => s + (r[column] ?? 0), 0)
const bytesRead = (file: { reads: [number, number][] }) => file.reads.reduce((s, [, length]) => s + length, 0)

test('reads a transcript larger than one read, piece by piece', async () => {
  // Three 1.5 MB tool results between four replies: more than `$.fs.read` answers at once.
  const big = padding(750_000)
  const text = [reply('a', NOW, 100), big, reply('b', NOW, 200), big, reply('c', NOW, 300), big, reply('d', NOW, 400), ''].join('\n')
  const file = fileOf(text)
  expect(file.size > 2 * CHUNK).toBe(true)

  const agg = await readTranscript(file.read, file.size, NOW)
  expect(total(agg, 2)).toBe(4)
  expect(total(agg, 4)).toBe(1_000)
  // Three pieces, none over the limit of one read, and a look at the file's end.
  expect(file.reads.filter(([, length]) => length > 1_000).length).toBe(3)
  expect(file.reads.every(([, length]) => length <= CHUNK)).toBe(true)
  expect(agg.at).toBe(file.size)
  expect(agg.cwd).toBe('/work/app')
})

test('adds only what was appended since the last read', async () => {
  const first = [reply('a', NOW, 100), reply('b', NOW, 200, 0), ''].join('\n')
  // The session is still writing: the last line is torn.
  const torn = fileOf(first + reply('c', NOW, 300).slice(0, 40))
  const before = await readTranscript(torn.read, torn.size, NOW)
  expect(total(before, 2)).toBe(2)
  expect(before.at).toBe(new TextEncoder().encode(first).length)

  // Later: reply b's second block, the whole of c, and d.
  const grown = [first.trimEnd(), reply('b', NOW, 200, 1), reply('c', NOW, 300), reply('d', NOW, 400), ''].join('\n')
  const later = fileOf(grown)
  const after = await readTranscript(later.read, later.size, NOW + 1, before)
  expect(total(after, 2)).toBe(4)
  expect(total(after, 4)).toBe(1_000)
  // The first part is not read again, beyond a look at how it ended.
  expect(later.reads.some(([offset, length]) => offset === 0 && length > 300)).toBe(false)
  expect(bytesRead(later) < later.size).toBe(true)

  // Nothing new: nothing is read.
  const idle = fileOf(grown)
  const same = await readTranscript(idle.read, idle.size, NOW + 2, after)
  expect(idle.reads.length).toBe(0)
  expect(total(same, 2)).toBe(4)
})

test('a file that shrank, or was cut back and written anew, is read again from its start', async () => {
  const long = fileOf([reply('a', NOW, 100), reply('b', NOW, 200), ''].join('\n'))
  const before = await readTranscript(long.read, long.size, NOW)

  const short = fileOf([reply('z', NOW, 50), ''].join('\n'))
  const shrunk = await readTranscript(short.read, short.size, NOW + 1, before)
  expect(total(shrunk, 2)).toBe(1)
  expect(total(shrunk, 4)).toBe(50)

  // Reply b was taken out and two others written: the file is longer than before, but no longer the same file.
  const anew = fileOf([reply('a', NOW, 100), reply('x', NOW, 10), reply('y', NOW, 20), reply('q', NOW, 30), ''].join('\n'))
  expect(anew.size > (before.at ?? 0)).toBe(true)
  const rewritten = await readTranscript(anew.read, anew.size, NOW + 2, before)
  expect(total(rewritten, 2)).toBe(4)
  expect(total(rewritten, 4)).toBe(160)
})

const HOUR_NOW = Math.floor(NOW / HOUR)
const file = (out: number, mtimeMs = NOW, cwd = '/work/app'): FileAgg => ({
  size: 500,
  mtimeMs,
  sessionId: `s${out}`,
  cwd,
  last: mtimeMs,
  at: 500,
  models: ['claude-opus-5-5'],
  rows: [[HOUR_NOW - 1, 0, 1, 10, out, 1_000, 0, 0, 5_000]],
})
const output = (cache: ScanCache) => summarize(cache, NOW, [], 0).total.output

test('keeps the usage of a deleted transcript, once', async () => {
  const old: ScanCache = { v: 2, files: { '/p/app/kept.jsonl': file(100), '/p/app/deleted.jsonl': file(200) } }
  const onDisk = new Set(['/p/app/kept.jsonl'])

  // Claude Code cleaned `deleted.jsonl` up: its usage moves to the folder's archive.
  const next: ScanCache = { v: 2, files: { '/p/app/kept.jsonl': file(100) } }
  carryOver(old, next, true, onDisk)
  expect(Object.keys(next.files).filter(isArchive).length).toBe(1)
  expect(output(next)).toBe(300)
  expect(summarize(next, NOW, [], 0).projects[0]?.label).toBe('app')
  expect(summarize(next, NOW, [], 0).files).toBe(1)

  // The next scan carries the archive on, and does not add it twice.
  const again: ScanCache = { v: 2, files: { '/p/app/kept.jsonl': file(100) } }
  carryOver(next, again, true, onDisk)
  expect(output(again)).toBe(300)
  expect(foldAll(again).rows.reduce((s, r) => s + (r[2] ?? 0), 0)).toBe(2)

  // A folder that could not be listed deletes nothing: the file is kept as it was.
  const partial: ScanCache = { v: 2, files: { '/p/app/kept.jsonl': file(100) } }
  carryOver(old, partial, false, onDisk)
  expect(Object.keys(partial.files).filter(isArchive).length).toBe(0)
  expect(output(partial)).toBe(300)
})

test('thousands of old transcripts are folded into archives until the cache fits the store', async () => {
  // 13,000 settled files: their entries alone are more than the store holds.
  const cache: ScanCache = { v: 2, files: {} }
  for (let i = 0; i < 13_000; i++) {
    const path = `/home/me/.claude/projects/-home-me-work-project-${i % 40}/0f8fad5b-d9cb-469f-a165-70867728950e-${i}.jsonl`
    cache.files[path] = file(100, NOW - 10 * DAY - i * 60_000, `/home/me/work/project-${i % 40}`)
  }
  const live = '/home/me/.claude/projects/-home-me-work-project-0/live.jsonl'
  cache.files[live] = file(100, NOW - HOUR)
  const before = JSON.stringify(cache).length
  expect(before > 3_500_000).toBe(true)

  const fit = fitCache(cache, NOW)
  expect(JSON.stringify(fit).length <= 2_400_000).toBe(true)
  // Nothing was lost: every request is still counted, by folder.
  expect(summarize(fit, NOW, [], 0).total.req).toBe(13_001)
  expect(output(fit)).toBe(1_300_100)
  expect(Object.keys(fit.files).filter(isArchive).length).toBe(40)
  // The file still being written stays a file of its own, and the newest settled ones too.
  expect(live in fit.files).toBe(true)
  const folded = Object.keys(fit.gone ?? {}).length
  expect(folded > 5_000 && folded < 13_000).toBe(true)

  // A folded file that is still on disk is not read again, unless it grows.
  const oldest = '/home/me/.claude/projects/-home-me-work-project-39/0f8fad5b-d9cb-469f-a165-70867728950e-12999.jsonl'
  expect(countedUpTo(fit, oldest)).toBe(500)
  const grown = fileOf('x'.repeat(499) + '\n' + reply('late', NOW, 7) + '\n')
  const tail = await readTranscript(grown.read, grown.size, NOW, countedTo(500))
  expect(total(tail, 2)).toBe(1)
  expect(total(tail, 4)).toBe(7)
  expect(grown.reads.some(([offset, length]) => offset === 0 && length > 300)).toBe(false)

  // Read again, it is a file once more and no longer remembered as folded; one deleted from disk is dropped too.
  const next: ScanCache = { v: 2, files: { [oldest]: tail } }
  const second = '/home/me/.claude/projects/-home-me-work-project-38/0f8fad5b-d9cb-469f-a165-70867728950e-12998.jsonl'
  const third = '/home/me/.claude/projects/-home-me-work-project-37/0f8fad5b-d9cb-469f-a165-70867728950e-12997.jsonl'
  carryOver(fit, next, true, new Set([oldest, third]))
  expect(countedUpTo(next, oldest)).toBe(undefined)
  expect(countedUpTo(next, second)).toBe(undefined)
  expect(countedUpTo(next, third)).toBe(500)
})

test('folds history by weekday and hour, with what the cache saved', async () => {
  const at = Date.parse('2026-11-17T15:30:00') // a Tuesday afternoon, local time
  const hour = Math.floor(at / HOUR)
  const agg: FileAgg = {
    size: 1,
    mtimeMs: NOW,
    sessionId: 's',
    cwd: '/work/app',
    last: at,
    models: ['claude-opus-5-5'],
    rows: [[hour, 0, 3, 0, 500, 1_000_000, 0, 0, 210_000]],
  }
  const hist = summarize({ v: 2, files: { '/p/app/s.jsonl': agg } }, NOW, [], 1)
  expect(hist.weekdays.map(d => d.req)).toEqual([0, 3, 0, 0, 0, 0, 0])
  expect(hist.dayHours[15]?.req).toBe(3)
  // 1M tokens read at $0.20 instead of $4.00.
  expect(Math.round(hist.total.saved * 100)).toBe(380)
  expect(hist.lastWeek.req + hist.week.req).toBe(3)
  // The 14 days shown are 14 calendar days in a row, whatever the clock did in between.
  const keys = hist.days.map(d => d.key)
  expect(new Set(keys).size).toBe(14)
  expect(keys[0]).toBe('2026-11-18')
  expect(keys[13]).toBe('2026-11-05')
})

test('a settled file drops the ids only a growing one needs', async () => {
  const agg = (mtimeMs: number): FileAgg => ({ size: 1, mtimeMs, sessionId: 's', cwd: '', last: 0, models: [], rows: [], ids: ['a'] })
  const cache = fitCache({ v: 2, files: { old: agg(NOW - 5 * DAY), live: agg(NOW - HOUR) } }, NOW)
  expect(cache.files.old?.ids).toBe(undefined)
  expect(cache.files.live?.ids?.length).toBe(1)
})
