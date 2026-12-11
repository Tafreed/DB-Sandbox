import alasql from 'alasql'
import type { Column, Diagnostic, EngineData, EngineId, ExecEvent, MockEngine, Preset, TableData, Viz } from '../../types'
import { T } from './timing'
import { aliasMap, clause, closest, eqColumns, posAt, splitStatements, tableRefs } from './sqlutil'

export interface Meta { columns: Column[]; indexes: { name: string; column: string }[]; checks?: { col: string; min: number; name: string }[] }
export type Seed = Record<string, { meta: Meta; rows: Record<string, any>[] }>
/** What a statement handler reports back to execute(). */
export type Res = { examined: number; out: number; locks?: string; note?: string }

const SEED: Seed = {
  customers: {
    meta: {
      columns: [{ name: 'id', type: 'integer', pk: true }, { name: 'name', type: 'text' }, { name: 'city', type: 'text' }],
      indexes: [{ name: 'customers_pkey', column: 'id' }],
    },
    rows: [
      [1, 'Ana', 'Lisbon'], [2, 'Ben', 'Austin'], [3, 'Chen', 'Osaka'], [4, 'Dee', 'Austin'],
      [5, 'Eli', 'Berlin'], [6, 'Fay', 'Lisbon'], [7, 'Gus', 'Toronto'], [8, 'Hana', 'Osaka'],
    ].map(([id, name, city]) => ({ id, name, city })),
  },
  products: {
    meta: {
      columns: [{ name: 'id', type: 'integer', pk: true }, { name: 'name', type: 'text' }, { name: 'price', type: 'numeric(8,2)' }, { name: 'stock', type: 'integer', note: 'check stock >= 0' }],
      indexes: [{ name: 'products_pkey', column: 'id' }],
      checks: [{ col: 'stock', min: 0, name: 'products_stock_check' }],
    },
    rows: [
      [10, 'Keyboard', 49, 1], [11, 'Mouse', 25, 8], [12, 'Monitor', 189, 3],
      [13, 'Webcam', 59, 5], [14, 'Headset', 79, 0], [15, 'USB cable', 9, 40],
    ].map(([id, name, price, stock]) => ({ id, name, price, stock })),
  },
  orders: {
    meta: {
      columns: [
        { name: 'id', type: 'integer', pk: true },
        { name: 'cust_id', type: 'integer', fk: 'customers.id' },
        { name: 'prod_id', type: 'integer', fk: 'products.id' },
        { name: 'qty', type: 'integer' },
        { name: 'created_at', type: 'date' },
      ],
      indexes: [{ name: 'orders_pkey', column: 'id' }, { name: 'orders_cust_id_idx', column: 'cust_id' }],
    },
    rows: [
      [100, 1, 11, 1, '2026-11-02'], [101, 2, 12, 1, '2026-11-03'], [102, 2, 10, 1, '2026-11-05'],
      [103, 1, 12, 1, '2026-11-08'], [104, 4, 15, 3, '2026-11-09'], [105, 5, 13, 1, '2026-11-12'],
      [106, 4, 11, 2, '2026-11-15'], [107, 6, 15, 1, '2026-11-18'], [108, 2, 15, 2, '2026-11-21'],
      [109, 7, 12, 1, '2026-11-25'], [110, 1, 13, 1, '2026-11-28'], [111, 5, 11, 1, '2026-12-01'],
    ].map(([id, cust_id, prod_id, qty, created_at]) => ({ id, cust_id, prod_id, qty, created_at })),
  },
}

export const ALA_TYPE = (t: string) => (/int|numeric|real|float|double/i.test(t) ? 'NUMBER' : 'STRING')

export type Change = { op: 'c' | 'u' | 'd'; table: string; before: any; after: any; at: number }

/**
 * The in-browser PostgreSQL. Extensions (TimescaleDB, pgvector) subclass it with their own
 * seed and presets, and plug in through the protected hooks below (rewrite, special,
 * scanTable, orderSteps, afterSelect, indexBuild, viz).
 */
export class PgEngine implements MockEngine {
  id: EngineId = 'pg'
  lang = 'sql' as const
  label = 'PostgreSQL'
  db: any
  meta: Record<string, Meta> = {}
  listeners = new Set<(c: Change[]) => void>()
  protected seed: Seed
  constructor(opts: { id?: EngineId; label?: string; seed?: Seed; presets?: Preset[] } = {}) {
    if (opts.id) this.id = opts.id
    if (opts.label) this.label = opts.label
    if (opts.presets) this.presets = opts.presets
    this.seed = opts.seed ?? SEED
    this.reset()
  }

  // ---- extension hooks (no-ops for plain PostgreSQL) ----
  /** Rewrite syntax alasql can't parse (operators, casts) before anything else sees the statement. */
  protected rewrite(sql: string): string { return sql }
  /** Handle extension statements (e.g. SELECT drop_chunks(...)). Return null to fall through. */
  protected special(_text: string, _ev: ExecEvent[]): Res | null { return null }
  /** Emit the scan steps for one table of a SELECT. Return rows examined, or null for the default scan. */
  protected scanTable(_r: { table: string; alias: string }, _sql: string, _where: string | null, _hit: Set<any> | undefined, _ev: ExecEvent[]): number | null { return null }
  /** Emit ORDER BY / LIMIT steps. Return false to use the default Sort step. */
  protected orderSteps(_sql: string, _examined: number, _ev: ExecEvent[]): boolean { return false }
  /** Runs after a SELECT returns rows (e.g. to update the visual). */
  protected afterSelect(_sql: string, _rows: any[], _ev: ExecEvent[]): void {}
  /** Label and detail for building an index, given its access method (btree, hnsw, ...). */
  protected indexBuild(using: string, name: string, _table: string, _n: number): { label: string; detail?: string } {
    return { label: `Sort keys and build ${using === 'btree' ? 'B-tree' : using} ${name}`, detail: 'Takes a SHARE lock: reads continue, writes wait' }
  }
  /** The engine-specific visual shown above the tables. */
  protected viz(): Viz | undefined { return undefined }

  reset() {
    this.db = new (alasql as any).Database()
    this.meta = {}
    for (const [name, { meta, rows }] of Object.entries(this.seed)) {
      this.meta[name] = JSON.parse(JSON.stringify(meta))
      this.db.exec(`CREATE TABLE ${name} (${meta.columns.map(c => `${c.name} ${ALA_TYPE(c.type)}`).join(', ')})`)
      this.db.tables[name].data = rows.map(r => ({ ...r }))
    }
  }

  empty() { this.db = new (alasql as any).Database(); this.meta = {} }

  onChange(fn: (c: Change[]) => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn) } }
  protected emit(c: Change[]) { if (c.length) this.listeners.forEach(l => l(c)) }

  has = (t: string) => !!this.meta[t]
  pk = (t: string) => this.meta[t]?.columns.find(c => c.pk)?.name ?? this.meta[t]?.columns[0]?.name ?? 'id'
  rows = (t: string): any[] => this.db.tables[t]?.data ?? []

  snapshot(): EngineData {
    const tables: TableData[] = Object.entries(this.meta).map(([name, m]) => ({
      name,
      columns: m.columns.map(c => ({ ...c, indexed: m.indexes.find(i => i.column === c.name)?.name })),
      rows: this.rows(name).map(r => ({ ...r })),
      indexes: m.indexes,
    }))
    const viz = this.viz()
    return viz ? { kind: 'tables', tables, viz } : { kind: 'tables', tables }
  }

  /** Run raw SQL with no events (for challenge checks and compare). */
  query(sql: string): any[] { return this.db.exec(this.rewrite(sql)) }

  presets: Preset[] = [
    { name: 'Read with join', blurb: 'Index scan on orders, then join two tables', query: `SELECT c.name, p.name AS product, o.qty\nFROM orders o\nJOIN customers c ON c.id = o.cust_id\nJOIN products p ON p.id = o.prod_id\nWHERE o.cust_id = 2;` },
    { name: 'Full table scan', blurb: 'No index on city, so every row is read', query: `SELECT name, city\nFROM customers\nWHERE city = 'Osaka';` },
    { name: 'Insert an order', blurb: 'Foreign key checks, heap write, WAL flush', query: `INSERT INTO orders (cust_id, prod_id, qty, created_at)\nVALUES (3, 11, 2, '2026-12-10');` },
    { name: 'Update stock', blurb: 'Row lock, new row version, commit', query: `UPDATE products\nSET stock = stock - 1\nWHERE id = 11;` },
    { name: 'Break a constraint', blurb: 'Stock cannot go below zero, so it rolls back', query: `UPDATE products\nSET stock = stock - 1\nWHERE id = 14;` },
    { name: 'Revenue by city', blurb: 'Join, group, sort', query: `SELECT c.city, SUM(p.price * o.qty) AS revenue\nFROM orders o\nJOIN customers c ON c.id = o.cust_id\nJOIN products p ON p.id = o.prod_id\nGROUP BY c.city\nORDER BY revenue DESC;` },
    { name: 'Delete a customer', blurb: 'Blocked by the foreign key from orders', query: `DELETE FROM customers\nWHERE id = 1;` },
    { name: 'Create an index', blurb: 'Then rerun "Full table scan"', query: `CREATE INDEX customers_city_idx ON customers (city);` },
  ]

  execute(q: string, opts: { explainOnly?: boolean } = {}): ExecEvent[] {
    const ev: ExecEvent[] = []
    const stmts = splitStatements(q)
    if (!stmts.length) return [{ type: 'error', message: 'Nothing to run. Type a query first.' }]
    let examined = 0, out = 0, locks = 'none', note: string | undefined
    for (const s of stmts) {
      let text = s.text
      let explain = opts.explainOnly
      if (/^EXPLAIN\b/i.test(text)) { explain = true; text = text.replace(/^EXPLAIN(\s+ANALYZE)?\s*/i, '') }
      const kw = text.split(/\s+/)[0].toUpperCase()
      try {
        let r: Res
        const sp = explain ? null : this.special(text, ev)
        text = this.rewrite(text)
        if (sp) r = sp
        else if (kw === 'SELECT' || kw === 'WITH') r = this.select(text, ev, !!explain)
        else if (explain) { ev.push({ type: 'error', message: 'Explain only works for SELECT in this mockup.' }); break }
        else if (kw === 'INSERT') r = this.insert(text, ev)
        else if (kw === 'UPDATE') r = this.update(text, ev)
        else if (kw === 'DELETE') r = this.del(text, ev)
        else if (kw === 'CREATE' && /\bINDEX\b/i.test(text)) r = this.createIndex(text, ev)
        else if (kw === 'DROP' && /\bINDEX\b/i.test(text)) r = this.dropIndex(text, ev)
        else if (kw === 'CREATE' && /\bTABLE\b/i.test(text)) r = this.createTable(text, ev)
        else if (kw === 'DROP' && /\bTABLE\b/i.test(text)) r = this.dropTable(text, ev)
        else if (['BEGIN', 'COMMIT', 'ROLLBACK', 'START'].includes(kw)) {
          ev.push({ type: 'step', label: `${kw}: the sandbox runs each statement in its own transaction`, ms: 0.005, detail: 'Use the Concurrency lab to hold a transaction open across statements.' })
          r = { examined: 0, out: 0 }
        } else throw new Error(`Statement type ${kw} isn't simulated in the mockup. It runs for real once the backend is connected.`)
        examined += r.examined; out += r.out
        if (r.locks) locks = r.locks
        if (r.note) note = r.note
      } catch (e: any) {
        ev.push({ type: 'error', message: cleanErr(e) })
        ev.push({ type: 'data', data: this.snapshot() })
        return ev
      }
    }
    ev.push({ type: 'done', rowsExamined: examined, rowsOut: out, locks, note })
    return ev
  }

  protected select(sql: string, ev: ExecEvent[], explain: boolean): Res {
    const refs = tableRefs(sql).filter(r => this.has(r.table))
    for (const r of tableRefs(sql)) if (!this.has(r.table)) throw new Error(`relation "${r.table}" does not exist`)
    ev.push({ type: 'step', label: 'Parse and plan', ms: T.plan(), detail: refs.length > 1 ? `Planner chose join order: ${refs.map(r => r.table).join(' → ')}` : undefined })
    const where = clause(sql, 'WHERE')
    let ids: Map<string, Set<any>> | null = null
    if (refs.length) {
      try {
        const from = sql.slice(sql.search(/\bFROM\b/i))
        const fromRest = from.slice(0, from.length - (from.length - cutAt(from)))
        const sel = refs.map((r, i) => `${r.alias}.${this.pk(r.table)} AS __${i}`).join(', ')
        const rows: any[] = this.db.exec(`SELECT ${sel} ${fromRest}`)
        ids = new Map(refs.map((r, i) => [r.alias, new Set(rows.map(x => x['__' + i]).filter(v => v !== undefined && v !== null))]))
      } catch { ids = null }
    }
    let examined = 0
    for (const r of refs) {
      const n = this.rows(r.table).length
      const cols = eqColumns(where, r.alias, refs.length === 1)
      const joinCol = refs.length > 1 && refs[0] !== r ? this.pk(r.table) : null
      const idx = this.meta[r.table].indexes.find(i => cols.includes(i.column)) || (joinCol ? this.meta[r.table].indexes.find(i => i.column === joinCol) : undefined)
      const hit = ids?.get(r.alias)
      const custom = this.scanTable(r, sql, where, hit, ev)
      if (custom !== null) { examined += custom; continue }
      const all = this.rows(r.table).map(x => x[this.pk(r.table)])
      if (idx) {
        const m = hit ? hit.size : 1
        ev.push({ type: 'step', label: `Index Scan using ${idx.name} on ${r.table}`, ms: T.idx(n), detail: `Index Cond: ${idx.column} = …  ·  ${m} of ${n} rows read` })
        ev.push({ type: 'touch', kind: 'read', target: r.table, ids: hit ? [...hit] : [] })
        examined += m
      } else {
        ev.push({ type: 'step', label: `Seq Scan on ${r.table}`, ms: T.seq(n), detail: where && eqColumns(where, r.alias, refs.length === 1).length ? `No index on the filter column, so all ${n} rows are checked` : `Reads all ${n} rows` })
        ev.push({ type: 'touch', kind: 'scan', target: r.table, ids: all })
        if (hit) ev.push({ type: 'touch', kind: 'read', target: r.table, ids: [...hit] })
        examined += n
      }
    }
    if (refs.length > 1) ev.push({ type: 'step', label: refs.length > 2 ? `Hash Join × ${refs.length - 1}` : 'Hash Join', ms: T.join(examined), detail: 'Builds a hash table on the smaller side and probes it' })
    if (/\bGROUP\s+BY\b|\b(COUNT|SUM|AVG|MIN|MAX)\s*\(/i.test(sql)) ev.push({ type: 'step', label: 'HashAggregate', ms: T.agg(examined) })
    if (!this.orderSteps(sql, examined, ev) && /\bORDER\s+BY\b/i.test(sql)) ev.push({ type: 'step', label: 'Sort', ms: T.sort(examined), detail: 'quicksort in memory' })
    if (explain) {
      ev.push({ type: 'step', label: 'Explain only: not executed', ms: 0 })
      return { examined, out: 0, note: 'EXPLAIN shows the plan without running it.' }
    }
    const rows: any[] = this.db.exec(sql)
    const columns = rows.length ? Object.keys(rows[0]) : selectList(sql)
    ev.push({ type: 'step', label: `Return ${rows.length} row${rows.length === 1 ? '' : 's'}`, ms: 0.004 + rows.length * 0.0004 })
    ev.push({ type: 'result', columns, rows: rows.slice(0, 500).map(r => columns.map(c => r[c])) })
    this.afterSelect(sql, rows, ev)
    return { examined, out: rows.length, locks: 'AccessShareLock (table level only)', note: 'Plain reads take no row locks. MVCC gives them a snapshot instead.' }
  }

  protected insert(sql: string, ev: ExecEvent[]): Res {
    const m = sql.match(/INSERT\s+INTO\s+(\w+)\s*(?:\(([^)]*)\))?\s*VALUES\s*([\s\S]+?)\s*(?:RETURNING[\s\S]*)?$/i)
    if (!m) throw new Error('Only INSERT INTO table (cols) VALUES (...) is simulated in the mockup.')
    const table = m[1]
    if (!this.has(table)) throw new Error(`relation "${table}" does not exist`)
    const meta = this.meta[table], pk = this.pk(table)
    let cols = m[2] ? m[2].split(',').map(s => s.trim()) : meta.columns.map(c => c.name)
    for (const c of cols) if (!meta.columns.find(x => x.name === c)) throw new Error(`column "${c}" of relation "${table}" does not exist`)
    let tuples = splitTuples(m[3])
    if (!cols.includes(pk)) {
      let next = Math.max(0, ...this.rows(table).map(r => +r[pk] || 0)) + 1
      tuples = tuples.map(t => `${next++}, ${t}`)
      cols = [pk, ...cols]
    }
    ev.push({ type: 'step', label: 'Parse and plan', ms: T.plan() })
    const before = new Set(this.rows(table).map(r => r[pk]))
    this.db.exec(`INSERT INTO ${table} (${cols.join(', ')}) VALUES ${tuples.map(t => `(${t})`).join(', ')}`)
    const all = this.rows(table)
    const added = all.slice(before.size)
    const dup = added.find(r => before.has(r[pk]) || added.filter(x => x[pk] === r[pk]).length > 1)
    if (dup) {
      this.db.tables[table].data = all.slice(0, before.size)
      throw new Error(`duplicate key value violates unique constraint "${table}_pkey". Key (${pk})=(${dup[pk]}) already exists.`)
    }
    for (const c of meta.columns.filter(c => c.fk)) {
      const [rt, rc] = c.fk!.split('.')
      const refIds = added.map(r => r[c.name])
      const found = this.rows(rt).filter(r => refIds.includes(r[rc]))
      ev.push({ type: 'step', label: `Foreign key check: ${c.name} → ${rt}.${rc}`, ms: T.fk(), detail: `Index lookup on ${rt}_pkey` })
      ev.push({ type: 'touch', kind: 'read', target: rt, ids: found.map(r => r[this.pk(rt)]) })
      const missing = refIds.filter(v => !found.find(r => r[rc] === v))
      if (missing.length) {
        this.db.tables[table].data = this.rows(table).slice(0, before.size)
        throw new Error(`insert or update on table "${table}" violates foreign key constraint "${table}_${c.name}_fkey". Key (${c.name})=(${missing[0]}) is not present in table "${rt}".`)
      }
    }
    this.checkConstraints(table, added)
    ev.push({ type: 'step', label: `Insert ${added.length} row${added.length === 1 ? '' : 's'} into heap`, ms: T.heapWrite(), detail: 'New tuple with xmin = this transaction' })
    ev.push({ type: 'data', data: this.snapshot() })
    ev.push({ type: 'touch', kind: 'write', target: table, ids: added.map(r => r[pk]) })
    for (const i of meta.indexes) ev.push({ type: 'step', label: `Insert into index ${i.name}`, ms: T.idxWrite() })
    ev.push({ type: 'step', label: 'Write WAL record, fsync, commit', ms: T.wal(), detail: 'Most of the time is the disk flush that makes the commit durable' })
    this.emit(added.map(r => ({ op: 'c', table, before: null, after: { ...r }, at: Date.now() })))
    return { examined: 0, out: added.length, locks: 'RowExclusiveLock on table, row lock on the new rows until commit', note: 'Durability costs the most here: commit waits for the WAL flush.' }
  }

  protected targetIds(table: string, where: string | null) {
    const pk = this.pk(table)
    const rows: any[] = this.db.exec(`SELECT ${pk} FROM ${table}${where ? ' WHERE ' + where : ''}`)
    return rows.map(r => r[pk])
  }

  protected scanStep(table: string, where: string | null, ids: any[], ev: ExecEvent[]) {
    const n = this.rows(table).length
    const cols = eqColumns(where, table, true)
    const idx = this.meta[table].indexes.find(i => cols.includes(i.column))
    if (idx) {
      ev.push({ type: 'step', label: `Index Scan using ${idx.name} on ${table}`, ms: T.idx(n), detail: `${ids.length} of ${n} rows match` })
      ev.push({ type: 'touch', kind: 'read', target: table, ids })
      return ids.length
    }
    ev.push({ type: 'step', label: `Seq Scan on ${table}`, ms: T.seq(n), detail: `Checks all ${n} rows` })
    ev.push({ type: 'touch', kind: 'scan', target: table, ids: this.rows(table).map(r => r[this.pk(table)]) })
    ev.push({ type: 'touch', kind: 'read', target: table, ids })
    return n
  }

  protected checkConstraints(table: string, rows: any[]) {
    for (const ch of this.meta[table].checks || []) {
      const bad = rows.find(r => r[ch.col] < ch.min)
      if (bad) throw Object.assign(new Error(`new row for relation "${table}" violates check constraint "${ch.name}"`), { bad })
    }
  }

  protected update(sql: string, ev: ExecEvent[]): Res {
    const m = sql.match(/UPDATE\s+(\w+)\s+SET\s+([\s\S]+?)(?:\s+WHERE\s+([\s\S]+?))?\s*(?:RETURNING[\s\S]*)?$/i)
    if (!m) throw new Error('Could not read this UPDATE.')
    const [, table, , where] = m
    if (!this.has(table)) throw new Error(`relation "${table}" does not exist`)
    const pk = this.pk(table)
    ev.push({ type: 'step', label: 'Parse and plan', ms: T.plan() })
    const ids = this.targetIds(table, where || null)
    const examined = this.scanStep(table, where || null, ids, ev)
    if (!ids.length) {
      ev.push({ type: 'step', label: 'No rows matched, nothing to update', ms: 0.003 })
      return { examined, out: 0 }
    }
    ev.push({ type: 'step', label: `Lock ${ids.length} row${ids.length === 1 ? '' : 's'} (FOR NO KEY UPDATE)`, ms: T.lock(), detail: 'Other writers to these rows now wait until this commits' })
    ev.push({ type: 'touch', kind: 'lock', target: table, ids, by: 'you' })
    const beforeRows = this.rows(table).filter(r => ids.includes(r[pk])).map(r => ({ ...r }))
    this.db.exec(sql)
    const after = this.rows(table).filter(r => ids.includes(r[pk]))
    try { this.checkConstraints(table, after) } catch (e) {
      this.db.tables[table].data = this.rows(table).map(r => beforeRows.find(b => b[pk] === r[pk]) ?? r)
      ev.push({ type: 'step', label: 'Check constraint failed, roll back', ms: 0.01, detail: 'The new row versions are discarded and the locks released' })
      ev.push({ type: 'release', target: table, ids })
      throw e
    }
    ev.push({ type: 'step', label: 'Write new row versions (MVCC)', ms: T.heapWrite() * ids.length, detail: 'Old version gets xmax set; readers keep seeing it until commit' })
    ev.push({ type: 'data', data: this.snapshot() })
    ev.push({ type: 'touch', kind: 'update', target: table, ids })
    ev.push({ type: 'step', label: 'Write WAL record, fsync, commit', ms: T.wal() })
    ev.push({ type: 'release', target: table, ids })
    this.emit(after.map(a => ({ op: 'u', table, before: beforeRows.find(b => b[pk] === a[pk]), after: { ...a }, at: Date.now() })))
    return { examined, out: ids.length, locks: `${ids.length} row lock${ids.length === 1 ? '' : 's'}, held until commit`, note: 'UPDATE never overwrites in place: it writes a new row version.' }
  }

  protected del(sql: string, ev: ExecEvent[]): Res {
    const m = sql.match(/DELETE\s+FROM\s+(\w+)(?:\s+WHERE\s+([\s\S]+?))?\s*$/i)
    if (!m) throw new Error('Could not read this DELETE.')
    const [, table, where] = m
    if (!this.has(table)) throw new Error(`relation "${table}" does not exist`)
    const pk = this.pk(table)
    ev.push({ type: 'step', label: 'Parse and plan', ms: T.plan() })
    const ids = this.targetIds(table, where || null)
    const examined = this.scanStep(table, where || null, ids, ev)
    if (!ids.length) { ev.push({ type: 'step', label: 'No rows matched', ms: 0.003 }); return { examined, out: 0 } }
    ev.push({ type: 'step', label: `Lock ${ids.length} row${ids.length === 1 ? '' : 's'} (FOR UPDATE)`, ms: T.lock() })
    ev.push({ type: 'touch', kind: 'lock', target: table, ids, by: 'you' })
    for (const [t, meta] of Object.entries(this.meta)) for (const c of meta.columns.filter(c => c.fk?.startsWith(table + '.'))) {
      const refs = this.rows(t).filter(r => ids.includes(r[c.name]))
      ev.push({ type: 'step', label: `Foreign key check from ${t}.${c.name}`, ms: T.fk() })
      ev.push({ type: 'touch', kind: 'read', target: t, ids: refs.map(r => r[this.pk(t)]) })
      if (refs.length) {
        ev.push({ type: 'release', target: table, ids })
        throw new Error(`update or delete on table "${table}" violates foreign key constraint "${t}_${c.name}_fkey" on table "${t}". Key (id)=(${refs[0][c.name]}) is still referenced from table "${t}".`)
      }
    }
    const beforeRows = this.rows(table).filter(r => ids.includes(r[pk])).map(r => ({ ...r }))
    ev.push({ type: 'step', label: 'Mark rows deleted (set xmax)', ms: T.heapWrite(), detail: 'The space is reclaimed later by VACUUM' })
    ev.push({ type: 'touch', kind: 'delete', target: table, ids })
    this.db.exec(sql)
    ev.push({ type: 'step', label: 'Write WAL record, fsync, commit', ms: T.wal() })
    ev.push({ type: 'data', data: this.snapshot() })
    this.emit(beforeRows.map(b => ({ op: 'd', table, before: b, after: null, at: Date.now() })))
    return { examined, out: ids.length, locks: `${ids.length} row lock${ids.length === 1 ? '' : 's'} until commit` }
  }

  protected createIndex(sql: string, ev: ExecEvent[]): Res {
    const m = sql.match(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)?\s*ON\s+(\w+)\s*(?:USING\s+(\w+)\s*)?\(\s*(\w+)[^)]*\)/i)
    if (!m) throw new Error('Use CREATE INDEX name ON table (column).')
    const [, name0, table, using0, col] = m
    const using = (using0 || 'btree').toLowerCase()
    if (!this.has(table)) throw new Error(`relation "${table}" does not exist`)
    if (!this.meta[table].columns.find(c => c.name === col)) throw new Error(`column "${col}" does not exist`)
    const name = name0 || `${table}_${col}_idx`
    if (this.meta[table].indexes.find(i => i.name === name)) throw new Error(`relation "${name}" already exists`)
    const n = this.rows(table).length
    ev.push({ type: 'step', label: `Scan ${table} to collect keys`, ms: T.seq(n) })
    ev.push({ type: 'touch', kind: 'scan', target: table, ids: this.rows(table).map(r => r[this.pk(table)]) })
    const b = this.indexBuild(using, name, table, n)
    ev.push({ type: 'step', label: b.label, ms: T.build(n), detail: b.detail })
    this.meta[table].indexes.push({ name, column: col })
    ev.push({ type: 'data', data: this.snapshot() })
    return { examined: n, out: 0, locks: 'SHARE lock on the table while building', note: 'Use CREATE INDEX CONCURRENTLY in production to avoid blocking writes.' }
  }

  protected dropIndex(sql: string, ev: ExecEvent[]): Res {
    const name = sql.match(/DROP\s+INDEX\s+(?:IF\s+EXISTS\s+)?(\w+)/i)?.[1]
    const t = Object.keys(this.meta).find(t => this.meta[t].indexes.find(i => i.name === name))
    if (!t) throw new Error(`index "${name}" does not exist`)
    if (name!.endsWith('_pkey')) throw new Error(`cannot drop index ${name} because constraint ${name} on table ${t} requires it`)
    this.meta[t].indexes = this.meta[t].indexes.filter(i => i.name !== name)
    ev.push({ type: 'step', label: `Drop index ${name}`, ms: 0.4 })
    ev.push({ type: 'data', data: this.snapshot() })
    return { examined: 0, out: 0, locks: 'ACCESS EXCLUSIVE lock on the table, briefly' }
  }

  protected createTable(sql: string, ev: ExecEvent[]): Res {
    const m = sql.match(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)\s*\(([\s\S]+)\)\s*$/i)
    if (!m) throw new Error('Use CREATE TABLE name (col type, ...).')
    const [, name, body] = m
    if (this.has(name)) throw new Error(`relation "${name}" already exists`)
    const columns: Column[] = []
    for (const part of splitTop(body)) {
      const cm = part.trim().match(/^(\w+)\s+([\w]+(?:\s*\([^)]*\))?)([\s\S]*)$/)
      if (!cm || /^(PRIMARY|FOREIGN|CONSTRAINT|UNIQUE|CHECK)$/i.test(cm[1])) continue
      const ref = cm[3].match(/REFERENCES\s+(\w+)\s*(?:\((\w+)\))?/i)
      columns.push({ name: cm[1], type: cm[2].toLowerCase().replace('serial', 'integer'), pk: /PRIMARY\s+KEY/i.test(cm[3]) || undefined, fk: ref ? `${ref[1]}.${ref[2] || 'id'}` : undefined })
    }
    if (!columns.length) throw new Error('A table needs at least one column.')
    this.db.exec(`CREATE TABLE ${name} (${columns.map(c => `${c.name} ${ALA_TYPE(c.type)}`).join(', ')})`)
    const pk = columns.find(c => c.pk)
    this.meta[name] = { columns, indexes: pk ? [{ name: `${name}_pkey`, column: pk.name }] : [] }
    ev.push({ type: 'step', label: `Create table ${name}`, ms: 1.8, detail: 'Writes catalog rows and a new empty heap file' })
    ev.push({ type: 'data', data: this.snapshot() })
    return { examined: 0, out: 0, locks: 'none' }
  }

  protected dropTable(sql: string, ev: ExecEvent[]): Res {
    const name = sql.match(/DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(\w+)/i)?.[1]
    if (!name || !this.has(name)) throw new Error(`table "${name}" does not exist`)
    const dep = Object.entries(this.meta).find(([t, m]) => t !== name && m.columns.some(c => c.fk?.startsWith(name + '.')))
    if (dep) throw new Error(`cannot drop table ${name} because other objects depend on it (${dep[0]})`)
    this.db.exec(`DROP TABLE ${name}`)
    delete this.meta[name]
    ev.push({ type: 'step', label: `Drop table ${name}`, ms: 1.2 })
    ev.push({ type: 'data', data: this.snapshot() })
    return { examined: 0, out: 0, locks: 'ACCESS EXCLUSIVE on the table' }
  }

  validate(q: string): Diagnostic[] {
    const out: Diagnostic[] = []
    for (const s of splitStatements(q)) {
      const A = aliasMap(s.text, this.has)
      const at = (i: number, len: number, message: string, severity: 'error' | 'warning' = 'error') => {
        const p = posAt(q, s.offset + i)
        out.push({ message, line: p.line, col: p.col, endCol: p.col + len, severity })
      }
      const isCreate = /^\s*CREATE\s+TABLE/i.test(s.text)
      if (!isCreate) for (const r of tableRefs(s.text)) if (!this.has(r.table)) {
        const sug = closest(r.table, Object.keys(this.meta))
        at(r.index, r.table.length, `relation "${r.table}" does not exist${sug ? `. Did you mean "${sug}"?` : ''}`)
      }
      const unknownAliases = new Set(tableRefs(s.text).filter(r => !this.has(r.table)).map(r => r.alias))
      for (const m of s.text.matchAll(/\b([a-zA-Z_]\w*)\.([a-zA-Z_]\w*)\b/g)) {
        if (/^\d/.test(m[1]) || unknownAliases.has(m[1])) continue
        const t = A[m[1]]
        if (!t) { if (!isCreate) at(m.index!, m[1].length, `missing FROM-clause entry for table "${m[1]}"`); continue }
        const cols = this.meta[t].columns.map(c => c.name)
        if (!cols.includes(m[2])) {
          const sug = closest(m[2], cols)
          at(m.index! + m[1].length + 1, m[2].length, `column ${m[0]} does not exist${sug ? `. Did you mean ${m[1]}.${sug}?` : ''}`)
        }
      }
      if (!out.length && !isCreate) {
        try { (alasql as any).parse(this.rewrite(s.text).replace(/\bFOR\s+(UPDATE|SHARE)\b/gi, '').replace(/^EXPLAIN(\s+ANALYZE)?\s*/i, '')) } catch (e: any) {
          const lm = String(e.message).match(/line (\d+)/)
          const line = posAt(q, s.offset).line + (lm ? +lm[1] - 1 : 0)
          const len = (q.split('\n')[line - 1] || '').length
          out.push({ message: 'Syntax error: ' + String(e.message).split('\n').slice(-1)[0].slice(0, 160), line, col: 1, endCol: len + 1, severity: 'error' })
        }
      }
    }
    return out
  }
}

function cutAt(from: string) {
  let end = from.length
  for (const s of ['GROUP\\s+BY', 'ORDER\\s+BY', 'LIMIT', 'HAVING', 'FOR\\s+UPDATE', 'FOR\\s+SHARE']) {
    const m = from.match(new RegExp(`\\b${s}\\b`, 'i'))
    if (m && m.index! < end) end = m.index!
  }
  return end
}
function selectList(sql: string) {
  const m = sql.match(/SELECT\s+([\s\S]*?)\s+FROM/i)
  return m ? m[1].split(',').map(s => s.trim().split(/\s+AS\s+/i).pop()!.replace(/^\w+\./, '')) : ['?column?']
}
function splitTop(s: string) {
  const out: string[] = []; let d = 0, cur = ''
  for (const c of s) { if (c === '(') d++; if (c === ')') d--; if (c === ',' && d === 0) { out.push(cur); cur = '' } else cur += c }
  if (cur.trim()) out.push(cur)
  return out
}
function splitTuples(v: string) {
  const out: string[] = []; let d = 0, cur = '', q = false
  for (const c of v) {
    if (c === "'") q = !q
    if (!q && c === '(') { d++; if (d === 1) { cur = ''; continue } }
    if (!q && c === ')') { d--; if (d === 0) { out.push(cur.trim()); continue } }
    if (d >= 1) cur += c
  }
  return out
}
function cleanErr(e: any) {
  const msg = String(e?.message ?? e)
  if (/Parse error/i.test(msg)) return 'Syntax error: ' + msg.split('\n').slice(-1)[0]
  if (/Table .* does not exist/i.test(msg)) return msg.replace(/Table "?(\w+)"? does not exist/i, 'relation "$1" does not exist')
  return msg
}
