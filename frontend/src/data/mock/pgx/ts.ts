// In-browser TimescaleDB: PostgreSQL plus hypertables split into 1-day chunks.
// "now" is fixed at the end of the seed data, so presets always give the same answer.
import alasql from 'alasql'
import { PgEngine, type Res, type Seed } from '../pg'
import type { ChunksViz, ExecEvent, Preset } from '../../../types'
import { T } from '../timing'
import { expandGroupAliases, rng, stripCasts } from './util'

export const TS_NOW = '2026-12-11 12:00:00+00'
const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR
const UNIT: Record<string, number> = { second: 1e3, sec: 1e3, minute: MIN, min: MIN, hour: HOUR, hr: HOUR, day: DAY, week: 7 * DAY, month: 30 * DAY }

/** 'YYYY-MM-DD HH:MM:SS+00', the way PostgreSQL prints a timestamptz in UTC. */
export const fmtTs = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ') + '+00'
export function parseTs(s: string): number {
  let t = String(s).trim().replace(' ', 'T')
  if (/^\d{4}-\d\d-\d\d$/.test(t)) t += 'T00:00:00'
  if (!/(Z|[+-]\d\d(:?\d\d)?)$/.test(t)) t += 'Z'
  else t = t.replace(/([+-]\d\d)$/, '$1:00')
  return Date.parse(t)
}
export function intervalMs(s: string): number {
  let ms = 0
  for (const m of String(s).matchAll(/(\d+(?:\.\d+)?)\s*(second|sec|minute|min|hour|hr|day|week|month)s?\b/gi)) ms += +m[1] * UNIT[m[2].toLowerCase()]
  return ms
}
const NOW_MS = parseTs(TS_NOW)
const dayOf = (ts: string) => fmtTs(parseTs(ts)).slice(0, 10)

const A = alasql as any
A.fn.time_bucket = (w: any, ts: any) => {
  if (ts == null) return null
  const ms = intervalMs(String(w)) || HOUR
  return fmtTs(Math.floor(parseTs(String(ts)) / ms) * ms)
}

function makeSeed(): Seed {
  const r = rng(7)
  const rows: Record<string, any>[] = []
  let id = 1
  for (let t = NOW_MS - 3.5 * DAY; t <= NOW_MS; t += 3 * HOUR) {
    const h = new Date(t).getUTCHours()
    const wave = Math.sin(((h - 9) / 24) * 2 * Math.PI)
    const v = (base: number, amp: number) => Math.round((base + amp * wave + (r() - 0.5) * 0.8) * 10) / 10
    rows.push({ id: id++, ts: fmtTs(t), sensor: 'freezer', temp_c: v(-18, 0.6) })
    rows.push({ id: id++, ts: fmtTs(t), sensor: 'lisbon-store', temp_c: v(18.5, 3) })
    rows.push({ id: id++, ts: fmtTs(t), sensor: 'austin-store', temp_c: v(21, 4) })
  }
  return {
    readings: {
      meta: {
        columns: [{ name: 'id', type: 'integer', pk: true }, { name: 'ts', type: 'timestamptz' }, { name: 'sensor', type: 'text' }, { name: 'temp_c', type: 'double precision' }],
        indexes: [{ name: 'readings_pkey', column: 'id' }, { name: 'readings_ts_idx', column: 'ts' }],
      },
      rows,
    },
  }
}

export const TS_PRESETS: Preset[] = [
  { name: 'Latest hour', blurb: 'Only the newest chunk is opened: chunk exclusion', query: `SELECT ts, sensor, temp_c\nFROM readings\nWHERE ts > now() - interval '1 hour'\nORDER BY ts DESC;` },
  { name: 'A day in the middle', blurb: 'A window two days back touches one or two chunks', query: `SELECT sensor, round(avg(temp_c)::numeric, 1) AS avg_c\nFROM readings\nWHERE ts BETWEEN now() - interval '3 days' AND now() - interval '2 days'\nGROUP BY sensor;` },
  { name: 'Six-hour averages', blurb: 'time_bucket() groups readings into fixed windows', query: `SELECT time_bucket('6 hours', ts) AS bucket, round(avg(temp_c)::numeric, 1) AS avg_c\nFROM readings\nWHERE sensor = 'freezer'\nGROUP BY bucket\nORDER BY bucket;` },
  { name: 'No time filter', blurb: 'Without a time filter every chunk is scanned', query: `SELECT sensor, max(temp_c) AS max_c\nFROM readings\nGROUP BY sensor;` },
  { name: 'Insert a reading', blurb: 'The row is routed to the chunk for its timestamp', query: `INSERT INTO readings (ts, sensor, temp_c)\nVALUES (now(), 'freezer', -17.6);` },
  { name: 'Compress old chunks', blurb: 'Chunks older than a day become column batches', query: `SELECT compress_chunk(c, if_not_compressed => true)\nFROM show_chunks('readings', older_than => INTERVAL '1 day') c;` },
  { name: 'Drop old chunks', blurb: 'Retention drops whole chunks instead of deleting rows', query: `SELECT drop_chunks('readings', older_than => INTERVAL '2 days');` },
]

interface Hyper { timeColumn: string; hyperId: number; next: number; chunkNo: Record<string, number>; compressed: Set<number> }
interface Chunk { no: number; name: string; day: string; from: string; to: string; fromMs: number; toMs: number; rows: number; compressed: boolean }

export class TsEngine extends PgEngine {
  declare hypers: Record<string, Hyper>
  declare lastScanned: string[] | undefined

  constructor() { super({ id: 'ts', label: 'TimescaleDB', seed: makeSeed(), presets: TS_PRESETS }) }

  reset() {
    super.reset()
    this.hypers = { readings: { timeColumn: 'ts', hyperId: 1, next: 1, chunkNo: {}, compressed: new Set() } }
    this.lastScanned = undefined
    this.chunks('readings')
  }
  empty() { super.empty(); this.hypers = {}; this.lastScanned = undefined }

  execute(q: string, opts: { explainOnly?: boolean } = {}): ExecEvent[] {
    this.lastScanned = undefined
    return super.execute(q, opts)
  }

  /** The table's chunks, one per UTC day that has rows. New days get the next chunk number. */
  chunks(table: string): Chunk[] {
    const h = this.hypers[table]
    if (!h) return []
    const count: Record<string, number> = {}
    for (const r of this.rows(table)) { const d = dayOf(r[h.timeColumn]); count[d] = (count[d] ?? 0) + 1 }
    return Object.keys(count).sort().map(day => {
      if (!h.chunkNo[day]) h.chunkNo[day] = h.next++
      const no = h.chunkNo[day], fromMs = parseTs(day), toMs = fromMs + DAY
      return { no, name: `_hyper_${h.hyperId}_${no}_chunk`, day, from: fmtTs(fromMs), to: fmtTs(toMs), fromMs, toMs, rows: count[day], compressed: h.compressed.has(no) }
    })
  }

  protected rewrite(sql: string): string {
    let s = sql
      .replace(/now\(\)\s*([-+])\s*interval\s*'([^']+)'/gi, (_, op, iv) => `'${fmtTs(NOW_MS + (op === '-' ? -1 : 1) * intervalMs(iv))}'`)
      .replace(/\bnow\(\)/gi, `'${TS_NOW}'`)
      .replace(/\binterval\s*'([^']+)'/gi, "'$1'")
    s = stripCasts(s)
    return expandGroupAliases(s)
  }

  /** The [from, to] window a WHERE clause puts on the time column, or null if it has none. */
  private timeRange(where: string | null, col: string): [number, number] | null {
    if (!where) return null
    let lo = -Infinity, hi = Infinity, found = false
    const c = `(?:\\w+\\.)?${col}`
    for (const m of where.matchAll(new RegExp(`\\b${c}\\s+BETWEEN\\s+'([^']+)'\\s+AND\\s+'([^']+)'`, 'gi'))) {
      lo = Math.max(lo, parseTs(m[1])); hi = Math.min(hi, parseTs(m[2])); found = true
    }
    for (const m of where.matchAll(new RegExp(`\\b${c}\\s*(>=|>|<=|<|=)\\s*'([^']+)'`, 'gi'))) {
      const v = parseTs(m[2]); found = true
      if (m[1].startsWith('>')) lo = Math.max(lo, v)
      else if (m[1].startsWith('<')) hi = Math.min(hi, v)
      else { lo = Math.max(lo, v); hi = Math.min(hi, v) }
    }
    return found ? [lo, hi] : null
  }

  protected scanTable(r: { table: string; alias: string }, _sql: string, where: string | null, hit: Set<any> | undefined, ev: ExecEvent[]): number | null {
    const h = this.hypers[r.table]
    if (!h) return null
    const all = this.chunks(r.table)
    const range = this.timeRange(where, h.timeColumn)
    const scanned = range ? all.filter(c => c.toMs > range[0] && c.fromMs <= range[1]) : all
    const excluded = all.length - scanned.length
    ev.push({
      type: 'step', label: `Custom Scan (ChunkAppend) on ${r.table}`, ms: 0.01 + 0.004 * all.length,
      detail: range ? `Chunks excluded: ${excluded} of ${all.length}  ·  only chunks that overlap the time filter are opened` : `No time filter, so all ${all.length} chunks are scanned`,
    })
    const pk = this.pk(r.table)
    let examined = 0
    for (const c of scanned) {
      const inChunk = this.rows(r.table).filter(x => dayOf(x[h.timeColumn]) === c.day)
      const n = inChunk.length
      const matched = hit ? inChunk.filter(x => hit.has(x[pk])).length : n
      if (c.compressed) {
        ev.push({ type: 'step', label: `Custom Scan (DecompressChunk) on chunk ${c.no} of ${r.table}`, ms: T.seq(n) * 1.6, detail: `Decompresses the column batches, then filters  ·  ${matched} of ${n} rows match` })
        examined += n
      } else if (range) {
        ev.push({ type: 'step', label: `Index Scan on chunk ${c.no} of ${r.table}`, ms: T.idx(n), detail: `using ${c.name}_${r.table}_${h.timeColumn}_idx  ·  ${matched} of ${n} rows match` })
        examined += matched
      } else {
        ev.push({ type: 'step', label: `Seq Scan on chunk ${c.no} of ${r.table}`, ms: T.seq(n), detail: `Reads all ${n} rows` })
        examined += n
      }
    }
    const scannedIds = this.rows(r.table).filter(x => scanned.some(c => c.day === dayOf(x[h.timeColumn]))).map(x => x[pk])
    ev.push({ type: 'touch', kind: 'scan', target: r.table, ids: scannedIds })
    if (hit) ev.push({ type: 'touch', kind: 'read', target: r.table, ids: [...hit] })
    this.lastScanned = scanned.map(c => c.name)
    return examined
  }

  protected afterSelect(_sql: string, _rows: any[], ev: ExecEvent[]) {
    if (this.lastScanned) ev.push({ type: 'data', data: this.snapshot() })
  }

  protected insert(sql: string, ev: ExecEvent[]): Res {
    const table = sql.match(/INSERT\s+INTO\s+(\w+)/i)?.[1] ?? ''
    const h = this.hypers[table]
    const before = h ? this.chunks(table).map(c => c.no) : []
    const start = ev.length
    const res = super.insert(sql, ev)
    if (h) {
      const created = this.chunks(table).filter(c => !before.includes(c.no))
      const at = ev.findIndex((e, i) => i >= start && e.type === 'step' && e.label === 'Parse and plan')
      const extra: ExecEvent[] = [{ type: 'step', label: `Route rows to chunks of ${table} by ${h.timeColumn}`, ms: 0.006, detail: 'Each row goes to the chunk that covers its timestamp' }]
      for (const c of created) extra.push({ type: 'step', label: `Create chunk ${c.no} of ${table}`, ms: 1.2, detail: `A new day (${c.day}) starts a new chunk table` })
      ev.splice(at + 1, 0, ...extra)
    }
    return res
  }

  protected special(text: string, ev: ExecEvent[]): Res | null {
    const t = text.trim()
    const older = (iv?: string) => (iv ? NOW_MS - intervalMs(iv) : Infinity)
    const chunkList = (table: string, iv?: string) => {
      if (!this.hypers[table]) throw new Error(`table "${table}" is not a hypertable`)
      return this.chunks(table).filter(c => c.toMs <= older(iv))
    }
    const result = (col: string, values: string[]) => ev.push({ type: 'result', columns: [col], rows: values.map(v => [v]) })
    const qual = (c: Chunk) => `_timescaledb_internal.${c.name}`
    const OLDER = `(?:\\s*,\\s*(?:older_than\\s*=>\\s*)?(?:INTERVAL\\s*)?'([^']+)')?`

    let m = t.match(/^SELECT\s+create_hypertable\s*\(\s*'(\w+)'\s*,\s*'(\w+)'/i)
    if (m) {
      const [, table, col] = m
      if (!this.has(table)) throw new Error(`relation "${table}" does not exist`)
      if (this.hypers[table]) throw new Error(`table "${table}" is already a hypertable`)
      if (!this.meta[table].columns.find(c => c.name === col)) throw new Error(`column "${col}" does not exist`)
      const hyperId = Math.max(0, ...Object.values(this.hypers).map(h => h.hyperId)) + 1
      this.hypers[table] = { timeColumn: col, hyperId, next: 1, chunkNo: {}, compressed: new Set() }
      const made = this.chunks(table)
      ev.push({ type: 'step', label: `Convert ${table} into a hypertable`, ms: 4.2, detail: `From now on rows are stored in 1-day chunks by ${col}` })
      for (const c of made) ev.push({ type: 'step', label: `Create chunk ${c.no} of ${table}`, ms: 1.2 })
      result('create_hypertable', [`(${hyperId},public,${table},t)`])
      ev.push({ type: 'data', data: this.snapshot() })
      return { examined: 0, out: 1, locks: `ACCESS EXCLUSIVE on ${table} while converting` }
    }

    m = t.match(new RegExp(`^SELECT\\s+compress_chunk\\s*\\([^)]*\\)\\s+FROM\\s+show_chunks\\s*\\(\\s*'(\\w+)'${OLDER}\\s*\\)`, 'i'))
    if (m) {
      const [, table, iv] = m
      const list = chunkList(table, iv).filter(c => !c.compressed)
      ev.push({ type: 'step', label: `Find chunks of ${table}${iv ? ` older than ${iv}` : ''}`, ms: 0.05, detail: `${list.length} chunk${list.length === 1 ? '' : 's'} to compress` })
      const pk = this.pk(table), h = this.hypers[table]
      for (const c of list) {
        ev.push({ type: 'step', label: `Compress chunk ${c.no} of ${table}`, ms: 2.5 + c.rows * 0.05, detail: `${c.rows} rows rewritten into column batches, usually about 90% smaller` })
        ev.push({ type: 'touch', kind: 'update', target: table, ids: this.rows(table).filter(x => dayOf(x[h.timeColumn]) === c.day).map(x => x[pk]) })
        h.compressed.add(c.no)
      }
      result('compress_chunk', list.map(qual))
      ev.push({ type: 'data', data: this.snapshot() })
      return { examined: list.reduce((a, c) => a + c.rows, 0), out: list.length, locks: 'EXCLUSIVE lock on each chunk while it is compressed', note: 'Compressed chunks still answer queries; they are decompressed on the fly.' }
    }

    m = t.match(new RegExp(`^SELECT\\s+show_chunks\\s*\\(\\s*'(\\w+)'${OLDER}\\s*\\)`, 'i'))
    if (m) {
      const list = chunkList(m[1], m[2])
      ev.push({ type: 'step', label: `List chunks of ${m[1]}`, ms: 0.04 })
      result('show_chunks', list.map(qual))
      return { examined: 0, out: list.length }
    }

    m = t.match(new RegExp(`^SELECT\\s+drop_chunks\\s*\\(\\s*'(\\w+)'${OLDER}\\s*\\)`, 'i'))
    if (m) {
      const [, table, iv] = m
      if (!iv) throw new Error('drop_chunks needs older_than or newer_than')
      const list = chunkList(table, iv)
      const h = this.hypers[table], pk = this.pk(table)
      ev.push({ type: 'step', label: `Find chunks of ${table} older than ${iv}`, ms: 0.05, detail: `${list.length} chunk${list.length === 1 ? '' : 's'} to drop` })
      const dropped: any[] = []
      for (const c of list) {
        const ids = this.rows(table).filter(x => dayOf(x[h.timeColumn]) === c.day).map(x => x[pk])
        ev.push({ type: 'touch', kind: 'delete', target: table, ids })
        ev.push({ type: 'step', label: `Drop chunk ${c.no} of ${table}`, ms: 0.6, detail: `${c.rows} rows gone at once: the whole chunk table is dropped, no row-by-row DELETE` })
        dropped.push(...ids)
        delete h.chunkNo[c.day]
        h.compressed.delete(c.no)
      }
      const before = this.rows(table)
      this.db.tables[table].data = before.filter(x => !dropped.includes(x[pk]))
      this.emit(before.filter(x => dropped.includes(x[pk])).map(b => ({ op: 'd', table, before: b, after: null, at: Date.now() })))
      result('drop_chunks', list.map(qual))
      ev.push({ type: 'data', data: this.snapshot() })
      return { examined: 0, out: dropped.length, locks: 'ACCESS EXCLUSIVE on each dropped chunk, briefly', note: 'Dropping a chunk is a metadata change, so it is far faster than DELETE.' }
    }

    m = t.match(/^SELECT\s+add_(retention|compression)_policy\s*\(\s*'(\w+)'\s*,\s*(?:(?:drop_after|compress_after)\s*=>\s*)?(?:INTERVAL\s*)?'([^']+)'/i)
    if (m) {
      const [, kind, table, iv] = m
      if (!this.hypers[table]) throw new Error(`table "${table}" is not a hypertable`)
      ev.push({ type: 'step', label: `Schedule a background ${kind} job for ${table}`, ms: 0.3, detail: `Runs regularly and ${kind === 'retention' ? 'drops' : 'compresses'} chunks older than ${iv}` })
      result(`add_${kind}_policy`, ['1000'])
      return { examined: 0, out: 1 }
    }

    m = t.match(/^ALTER\s+TABLE\s+(\w+)\s+SET\s*\(\s*timescaledb\.compress/i)
    if (m) {
      if (!this.hypers[m[1]]) throw new Error(`table "${m[1]}" is not a hypertable`)
      ev.push({ type: 'step', label: `Enable compression on ${m[1]}`, ms: 0.8, detail: 'Chunks can now be rewritten into column batches' })
      return { examined: 0, out: 0 }
    }
    return null
  }

  protected viz(): ChunksViz | undefined {
    const name = this.hypers.readings ? 'readings' : Object.keys(this.hypers)[0]
    const h = name ? this.hypers[name] : undefined
    if (!name || !h || !this.has(name)) return undefined
    const cols = this.meta[name].columns
    const pk = this.pk(name)
    const seriesColumn = cols.find(c => c.name !== h.timeColumn && c.name !== pk && /text|char/i.test(c.type))?.name ?? ''
    const valueColumn = cols.find(c => c.name !== pk && /int|numeric|real|double|float/i.test(c.type))?.name ?? ''
    return {
      kind: 'chunks', table: name, timeColumn: h.timeColumn, seriesColumn, valueColumn,
      chunks: this.chunks(name).map(c => ({ name: c.name, from: c.from, to: c.to, rows: c.rows, compressed: c.compressed })),
      series: this.rows(name).map(r => ({ id: r[pk], ts: r[h.timeColumn], key: seriesColumn ? String(r[seriesColumn]) : name, value: valueColumn ? +r[valueColumn] : 0 })),
      scanned: this.lastScanned,
    }
  }
}
