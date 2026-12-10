// A small multi-version, row-locking transaction engine modelled on PostgreSQL.
// It drives the Concurrency lab, the Isolation matrix and the MVCC screen.
// Visibility, row locks, EvalPlanQual re-checks in READ COMMITTED,
// "could not serialize access" in REPEATABLE READ and a simplified SSI check
// in SERIALIZABLE follow PostgreSQL's documented behaviour.

export type Level = 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE'
export type TxName = 'T1' | 'T2' | 'auto'
export type TxStatus = 'idle' | 'active' | 'waiting' | 'committed' | 'aborted'

export interface Version { ctid: string; xmin: number; xmax: number | null; data: Record<string, any> }
interface Row { key: any; versions: Version[] }
interface Table { name: string; pk: string; cols: string[]; rows: Row[]; page: number; slot: number }
interface Snap { xmax: number; active: Set<number> }
export interface TxState {
  name: TxName; level: Level; status: TxStatus; xid: number | null; snap: Snap | null
  reads: Set<string>; writes: Set<string>; begin: number; end: number
  pending?: string; waitingOn?: TxName; error?: string
}
export interface StepOut { tx: TxName; stmt: string; status: 'ok' | 'waiting' | 'error' | 'resumed'; message: string; columns?: string[]; rows?: any[][]; touched?: { table: string; keys: any[]; kind: 'read' | 'update' | 'write' | 'delete' | 'lock' }[] }

const seedTables = (): Table[] => {
  const t = (name: string, cols: string[], rows: any[][]): Table => ({
    name, pk: cols[0], cols, page: 0, slot: rows.length + 1,
    rows: rows.map((r, i) => ({ key: r[0], versions: [{ ctid: `(0,${i + 1})`, xmin: 731, xmax: null, data: Object.fromEntries(cols.map((c, j) => [c, r[j]])) }] })),
  })
  return [
    t('accounts', ['id', 'owner', 'balance'], [[1, 'Ana', 100], [2, 'Ben', 50]]),
    t('products', ['id', 'name', 'stock'], [[10, 'Keyboard', 1], [11, 'Mouse', 5]]),
    t('doctors', ['id', 'name', 'on_call'], [[1, 'Ana', true], [2, 'Ben', true]]),
    t('customers', ['id', 'name', 'city'], [[1, 'Ana', 'Lisbon'], [2, 'Ben', 'Austin']]),
  ]
}

const lit = (s: string) => {
  s = s.trim()
  if (/^'.*'$/.test(s)) return s.slice(1, -1)
  if (/^(true|false)$/i.test(s)) return s.toLowerCase() === 'true'
  if (/^-?\d+(\.\d+)?$/.test(s)) return +s
  throw new Error(`Can't read value ${s}`)
}
const cond = (where?: string) => {
  if (!where) return () => true
  const parts = where.split(/\s+AND\s+/i).map(p => {
    const m = p.match(/^\s*(\w+)\s*(=|<>|!=|>=|<=|>|<)\s*(.+?)\s*$/)
    if (!m) throw new Error(`The lab supports conditions like id = 1 joined with AND (got "${p.trim()}")`)
    return [m[1], m[2], lit(m[3])] as const
  })
  return (d: Record<string, any>) => parts.every(([c, op, v]) => {
    const x = d[c]
    return op === '=' ? x === v : op === '<>' || op === '!=' ? x !== v : op === '>' ? x > v : op === '<' ? x < v : op === '>=' ? x >= v : x <= v
  })
}

export class TxLab {
  tables = seedTables()
  clog = new Map<number, 'active' | 'committed' | 'aborted'>([[731, 'committed']])
  nextXid = 740
  seq = 0
  locks = new Map<string, TxName>()
  tx: Record<'T1' | 'T2', TxState> = { T1: this.newTx('T1'), T2: this.newTx('T2') }
  log: StepOut[] = []
  onUpdate?: () => void

  private newTx(name: TxName, level: Level = 'READ COMMITTED'): TxState {
    return { name, level, status: 'idle', xid: null, snap: null, reads: new Set(), writes: new Set(), begin: 0, end: 0 }
  }
  table(n: string) { const t = this.tables.find(t => t.name === n); if (!t) throw new Error(`relation "${n}" does not exist`); return t }
  state(x: number) { return this.clog.get(x) ?? 'aborted' }
  private takeSnap(): Snap { return { xmax: this.nextXid, active: new Set([...this.clog].filter(([, s]) => s === 'active').map(([x]) => x)) } }
  private sees(x: number, s: Snap, self: number | null) { return x === self || (this.state(x) === 'committed' && x < s.xmax && !s.active.has(x)) }
  visible(v: Version, s: Snap, self: number | null) {
    if (!this.sees(v.xmin, s, self)) return false
    if (v.xmax == null) return true
    if (v.xmax === self) return false
    return !this.sees(v.xmax, s, self)
  }
  /** Newest version that is not from an aborted transaction. */
  head(r: Row) { return [...r.versions].reverse().find(v => this.state(v.xmin) !== 'aborted')! }

  setLevel(name: 'T1' | 'T2', level: Level) { if (this.tx[name].status === 'idle' || this.tx[name].status === 'committed' || this.tx[name].status === 'aborted') this.tx[name].level = level }

  run(name: 'T1' | 'T2', stmt: string): StepOut {
    const t = this.tx[name]
    if (t.status === 'waiting') return this.push({ tx: name, stmt, status: 'error', message: `${name} is blocked. It continues when the lock is released.` })
    const out = this.exec(t, stmt.trim().replace(/;\s*$/, ''))
    return this.push(out)
  }

  private push(o: StepOut) { this.log.push(o); this.onUpdate?.(); return o }

  private exec(t: TxState, stmt: string): StepOut {
    const base = { tx: t.name, stmt }
    try {
      const up = stmt.toUpperCase()
      if (/^(BEGIN|START TRANSACTION)/.test(up)) {
        if (t.status === 'active') return { ...base, status: 'error', message: 'WARNING: there is already a transaction in progress' }
        const lv = up.match(/ISOLATION\s+LEVEL\s+(READ\s+COMMITTED|REPEATABLE\s+READ|SERIALIZABLE)/)
        const level = (lv ? lv[1].replace(/\s+/g, ' ') : t.level) as Level
        Object.assign(t, this.newTx(t.name, level), { status: 'active', xid: this.nextXid++, begin: ++this.seq })
        this.clog.set(t.xid!, 'active')
        return { ...base, status: 'ok', message: `BEGIN · xid ${t.xid} · ${level.toLowerCase()}` }
      }
      if (up === 'COMMIT' || up === 'END') return this.commit(t, base)
      if (up === 'ROLLBACK' || up === 'ABORT') {
        if (t.status === 'aborted' && t.error) { t.error = undefined; return { ...base, status: 'ok', message: 'ROLLBACK (the transaction had already been cancelled)' } }
        if (t.status !== 'active') return { ...base, status: 'error', message: 'WARNING: there is no transaction in progress' }
        this.finish(t, 'aborted')
        return { ...base, status: 'ok', message: 'ROLLBACK · its row versions are now invisible to everyone' }
      }
      if (t.status === 'aborted' && t.error) return { ...base, status: 'error', message: 'ERROR: current transaction is aborted, commands ignored until end of transaction block' }
      if (t.status !== 'active') {
        this.exec(t, 'BEGIN')
        const r = this.exec(t, stmt)
        if (r.status === 'ok' && (t.status as TxStatus) === 'active') { this.commit(t, base); r.message += ' · autocommit' }
        return r
      }
      if (t.level === 'READ COMMITTED' || !t.snap) t.snap = this.takeSnap()
      return this.statement(t, stmt, base)
    } catch (e: any) {
      if (t.status === 'active') { t.error = e.message; this.finish(t, 'aborted') }
      return { ...base, status: 'error', message: 'ERROR: ' + e.message }
    }
  }

  private statement(t: TxState, stmt: string, base: { tx: TxName; stmt: string }): StepOut {
    let m
    if ((m = stmt.match(/^SELECT\s+([\s\S]+?)\s+FROM\s+(\w+)(?:\s+WHERE\s+([\s\S]+?))?(\s+FOR\s+UPDATE)?$/i))) {
      const [, sel, tn, where, forUpd] = m
      const tb = this.table(tn), f = cond(where)
      const vis = tb.rows.map(r => ({ r, v: r.versions.find(v => this.visible(v, t.snap!, t.xid)) })).filter(x => x.v)
      vis.forEach(x => t.reads.add(`${tn}:${x.r.key}`))
      let hits = vis.filter(x => f(x.v!.data))
      if (forUpd) {
        for (const h of hits) {
          const blocked = this.lock(t, tn, h.r.key, stmt)
          if (blocked) return blocked
        }
        hits = hits.map(h => {
          const hd = this.head(h.r)
          if (hd !== h.v) {
            if (t.level !== 'READ COMMITTED') throw new Error('could not serialize access due to concurrent update')
            return { r: h.r, v: hd }
          }
          return h
        }).filter(h => h.v!.xmax == null || this.state(h.v!.xmax) !== 'committed')
      }
      const isCount = /^count\(\s*\*\s*\)$/i.test(sel.trim())
      const cols = isCount ? ['count'] : sel.trim() === '*' ? tb.cols : sel.split(',').map(s => s.trim())
      cols.forEach(c => { if (!isCount && !tb.cols.includes(c)) throw new Error(`column "${c}" does not exist`) })
      const rows = isCount ? [[hits.length]] : hits.map(h => cols.map(c => h.v!.data[c]))
      return { ...base, status: 'ok', message: isCount ? `count = ${hits.length}` : rows.length ? rows.map(r => cols.map((c, i) => `${c} = ${r[i]}`).join(', ')).join(' | ') : '(0 rows)', columns: cols, rows, touched: [{ table: tn, keys: hits.map(h => h.r.key), kind: forUpd ? 'lock' : 'read' }] }
    }
    if ((m = stmt.match(/^UPDATE\s+(\w+)\s+SET\s+([\s\S]+?)(?:\s+WHERE\s+([\s\S]+?))?$/i))) {
      const [, tn, sets, where] = m
      const tb = this.table(tn), f = cond(where)
      const assigns = sets.split(',').map(s => {
        const am = s.match(/^\s*(\w+)\s*=\s*(?:(\w+)\s*([+-])\s*(\d+(?:\.\d+)?)|(.+?))\s*$/)
        if (!am) throw new Error(`Can't read SET ${s.trim()}`)
        if (!tb.cols.includes(am[1])) throw new Error(`column "${am[1]}" of relation "${tn}" does not exist`)
        return (d: Record<string, any>) => { d[am[1]] = am[2] ? d[am[2]] + (am[3] === '+' ? 1 : -1) * +am[4] : lit(am[5]) }
      })
      const vis = tb.rows.map(r => ({ r, v: r.versions.find(v => this.visible(v, t.snap!, t.xid)) })).filter(x => x.v)
      vis.forEach(x => t.reads.add(`${tn}:${x.r.key}`))
      const hits = vis.filter(x => f(x.v!.data))
      const done: any[] = []
      for (const h of hits) {
        const blocked = this.lock(t, tn, h.r.key, stmt)
        if (blocked) return blocked
        let cur = this.head(h.r)
        if (cur !== h.v && cur.xmin !== t.xid) {
          if (t.level !== 'READ COMMITTED') throw new Error('could not serialize access due to concurrent update')
          if (!f(cur.data)) continue // EvalPlanQual: re-check the newest version
        }
        if (cur.xmax != null && this.state(cur.xmax) === 'committed') continue
        const data = { ...cur.data }
        assigns.forEach(a => a(data))
        if (tn === 'products' && data.stock < 0) throw new Error('new row for relation "products" violates check constraint "products_stock_check"')
        cur.xmax = t.xid
        h.r.versions.push({ ctid: `(${tb.page},${tb.slot++})`, xmin: t.xid!, xmax: null, data })
        t.writes.add(`${tn}:${h.r.key}`)
        done.push(h.r.key)
      }
      return { ...base, status: 'ok', message: `UPDATE ${done.length}`, touched: [{ table: tn, keys: done, kind: 'update' }] }
    }
    if ((m = stmt.match(/^INSERT\s+INTO\s+(\w+)\s*\(([^)]*)\)\s*VALUES\s*\(([\s\S]*)\)$/i))) {
      const [, tn, cs, vs] = m
      const tb = this.table(tn), cols = cs.split(',').map(s => s.trim()), vals = vs.split(',').map(lit)
      const data = Object.fromEntries(tb.cols.map(c => [c, vals[cols.indexOf(c)] ?? null]))
      const dup = tb.rows.find(r => r.key === data[tb.pk] && r.versions.some(v => this.state(v.xmin) !== 'aborted' && (v.xmax == null || this.state(v.xmax) !== 'committed')))
      if (dup) {
        const holder = [...this.locks].find(([k]) => k === `${tn}:${data[tb.pk]}`)
        if (holder && holder[1] !== t.name) return this.block(t, holder[1], stmt, `${tn}:${data[tb.pk]}`)
        throw new Error(`duplicate key value violates unique constraint "${tn}_pkey"`)
      }
      tb.rows.push({ key: data[tb.pk], versions: [{ ctid: `(${tb.page},${tb.slot++})`, xmin: t.xid!, xmax: null, data }] })
      this.locks.set(`${tn}:${data[tb.pk]}`, t.name)
      t.writes.add(`${tn}:${data[tb.pk]}`)
      return { ...base, status: 'ok', message: 'INSERT 0 1', touched: [{ table: tn, keys: [data[tb.pk]], kind: 'write' }] }
    }
    if ((m = stmt.match(/^DELETE\s+FROM\s+(\w+)(?:\s+WHERE\s+([\s\S]+?))?$/i))) {
      const [, tn, where] = m
      const tb = this.table(tn), f = cond(where)
      const hits = tb.rows.map(r => ({ r, v: r.versions.find(v => this.visible(v, t.snap!, t.xid)) })).filter(x => x.v && f(x.v.data))
      for (const h of hits) {
        const blocked = this.lock(t, tn, h.r.key, stmt)
        if (blocked) return blocked
        const cur = this.head(h.r)
        if (cur !== h.v && t.level !== 'READ COMMITTED') throw new Error('could not serialize access due to concurrent update')
        cur.xmax = t.xid
        t.writes.add(`${tn}:${h.r.key}`)
      }
      return { ...base, status: 'ok', message: `DELETE ${hits.length}`, touched: [{ table: tn, keys: hits.map(h => h.r.key), kind: 'delete' }] }
    }
    throw new Error('The lab supports BEGIN, SELECT … [FOR UPDATE], UPDATE, INSERT, DELETE, COMMIT and ROLLBACK on simple conditions.')
  }

  /** Try to take a row lock. Returns a waiting StepOut if another transaction holds it. */
  private lock(t: TxState, tn: string, key: any, stmt: string): StepOut | null {
    const k = `${tn}:${key}`
    const holder = this.locks.get(k)
    if (holder && holder !== t.name) return this.block(t, holder, stmt, k)
    this.locks.set(k, t.name)
    return null
  }

  private block(t: TxState, holder: TxName, stmt: string, key: string): StepOut {
    const other = this.tx[holder as 'T1' | 'T2']
    if (other?.status === 'waiting' && other.waitingOn === t.name) {
      const msg = `deadlock detected. Process ${t.name} waits for ShareLock on ${key}; blocked by ${holder}. Process ${holder} waits for ${t.name}.`
      t.error = msg
      this.finish(t, 'aborted')
      return { tx: t.name, stmt, status: 'error', message: 'ERROR: ' + msg + ' ' + t.name + ' was rolled back so the other can finish.' }
    }
    t.status = 'waiting'; t.pending = stmt; t.waitingOn = holder
    return { tx: t.name, stmt, status: 'waiting', message: `waiting for ${holder} to release the lock on ${key}`, touched: [{ table: key.split(':')[0], keys: [isNaN(+key.split(':')[1]) ? key.split(':')[1] : +key.split(':')[1]], kind: 'lock' }] }
  }

  private commit(t: TxState, base: { tx: TxName; stmt: string }): StepOut {
    if (t.status === 'aborted') { this.finish(t, 'aborted'); return { ...base, status: 'ok', message: 'ROLLBACK (the transaction had already failed)' } }
    if (t.status !== 'active') return { ...base, status: 'error', message: 'WARNING: there is no transaction in progress' }
    if (t.level === 'SERIALIZABLE') {
      const other = Object.values(this.tx).find(o => o !== t && o.status === 'committed' && o.end > t.begin && o.level === 'SERIALIZABLE')
      if (other && [...other.writes].some(w => t.reads.has(w)) && [...t.writes].some(w => other.reads.has(w))) {
        this.finish(t, 'aborted')
        return { ...base, status: 'error', message: 'ERROR: could not serialize access due to read/write dependencies among transactions. Retry the transaction.' }
      }
    }
    this.finish(t, 'committed')
    return { ...base, status: 'ok', message: `COMMIT · xid ${t.xid} is now visible to new snapshots` }
  }

  private finish(t: TxState, s: 'committed' | 'aborted') {
    if (t.xid != null) this.clog.set(t.xid, s)
    t.status = s; t.end = ++this.seq; t.pending = undefined; t.waitingOn = undefined
    for (const [k, h] of [...this.locks]) if (h === t.name) this.locks.delete(k)
    if (t.name === 'auto') return
    const w = Object.values(this.tx).find(o => o.status === 'waiting' && o.waitingOn === t.name)
    if (w) {
      const stmt = w.pending!
      w.status = 'active'; w.pending = undefined; w.waitingOn = undefined
      queueMicrotask(() => {
        if (w.level === 'READ COMMITTED') w.snap = this.takeSnap()
        let r: StepOut
        try { r = this.statement(w, stmt, { tx: w.name, stmt }) } catch (e: any) { w.error = e.message; this.finish(w, 'aborted'); r = { tx: w.name, stmt, status: 'error', message: 'ERROR: ' + e.message } }
        this.push({ ...r, status: r.status === 'ok' ? 'resumed' : r.status, message: (r.status === 'ok' ? 'lock granted, continued: ' : '') + r.message })
      })
    }
  }

  /** Autocommit statement (MVCC screen). */
  auto(stmt: string) {
    const t = this.newTx('auto')
    this.exec(t, 'BEGIN')
    const r = this.exec(t, stmt)
    if (t.status === 'active') this.commit(t, { tx: 'auto', stmt })
    return { ...r, xid: t.xid }
  }

  vacuum(tn: string) {
    const tb = this.table(tn)
    const active = Object.values(this.tx).filter(t => t.status === 'active' || t.status === 'waiting')
    let removed = 0, kept = 0
    for (const r of tb.rows) {
      r.versions = r.versions.filter(v => {
        const dead = this.state(v.xmin) === 'aborted' || (v.xmax != null && this.state(v.xmax) === 'committed')
        if (!dead) return true
        const needed = this.state(v.xmin) !== 'aborted' && active.some(t => t.snap && this.visible(v, t.snap, t.xid))
        if (needed) { kept++; return true }
        removed++
        return false
      })
    }
    tb.rows = tb.rows.filter(r => r.versions.length)
    this.onUpdate?.()
    return { removed, kept }
  }

  /** Rows as the outside world sees them now (latest committed). */
  committedRows(tn: string) {
    const s = this.takeSnap()
    return this.table(tn).rows.map(r => r.versions.find(v => this.visible(v, s, null))?.data).filter(Boolean) as Record<string, any>[]
  }
  versionState(v: Version): { label: string; tone: 'live' | 'dead' | 'pending' | 'aborted' } {
    if (this.state(v.xmin) === 'aborted') return { label: `aborted (xid ${v.xmin} rolled back)`, tone: 'aborted' }
    if (this.state(v.xmin) === 'active') return { label: `uncommitted (xid ${v.xmin})`, tone: 'pending' }
    if (v.xmax == null || this.state(v.xmax) === 'aborted') return { label: 'live', tone: 'live' }
    if (this.state(v.xmax) === 'active') return { label: `being replaced by xid ${v.xmax}`, tone: 'pending' }
    return { label: `dead since xid ${v.xmax}`, tone: 'dead' }
  }
}
