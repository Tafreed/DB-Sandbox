export const NOT_ALIAS = new Set(['ON', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS', 'GROUP', 'ORDER', 'LIMIT', 'SET', 'VALUES', 'AS', 'USING', 'HAVING', 'UNION', 'FOR'])

export function splitStatements(sql: string): { text: string; offset: number }[] {
  const out: { text: string; offset: number }[] = []
  let start = 0, q: string | null = null
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]
    if (q) { if (c === q) q = null; continue }
    if (c === "'" || c === '"') { q = c; continue }
    if (c === '-' && sql[i + 1] === '-') { while (i < sql.length && sql[i] !== '\n') i++; continue }
    if (c === ';') { push(start, i); start = i + 1 }
  }
  push(start, sql.length)
  function push(a: number, b: number) {
    const raw = sql.slice(a, b)
    const stripped = raw.replace(/--[^\n]*/g, '')
    if (stripped.trim()) {
      const lead = raw.length - raw.trimStart().length
      out.push({ text: raw.trim(), offset: a + lead })
    }
  }
  return out
}

export interface TableRef { table: string; alias: string; index: number }

export function tableRefs(sql: string): TableRef[] {
  const out: TableRef[] = []
  for (const m of sql.matchAll(/\b(?:FROM|JOIN|UPDATE|INTO)\s+([a-zA-Z_]\w*)(?:\s+(?:AS\s+)?([a-zA-Z_]\w*))?/gi)) {
    const alias = m[2] && !NOT_ALIAS.has(m[2].toUpperCase()) ? m[2] : m[1]
    out.push({ table: m[1], alias, index: m.index! + m[0].indexOf(m[1]) })
  }
  return out
}

export function aliasMap(sql: string, known: (t: string) => boolean): Record<string, string> {
  const a: Record<string, string> = {}
  for (const r of tableRefs(sql)) if (known(r.table)) { a[r.table] = r.table; a[r.alias] = r.table }
  return a
}

export function clause(sql: string, kw: string, stops = ['GROUP BY', 'ORDER BY', 'LIMIT', 'HAVING', 'FOR UPDATE', 'FOR SHARE', 'RETURNING']) {
  const re = new RegExp(`\\b${kw}\\b`, 'i')
  const m = sql.match(re)
  if (!m) return null
  let rest = sql.slice(m.index! + m[0].length)
  let end = rest.length
  for (const s of stops) {
    const sm = rest.match(new RegExp(`\\b${s.replace(' ', '\\s+')}\\b`, 'i'))
    if (sm && sm.index! < end) end = sm.index!
  }
  return rest.slice(0, end).trim()
}

/** Columns compared with = (or IN) in a WHERE clause, for one table alias. */
export function eqColumns(where: string | null, alias: string, single: boolean): string[] {
  if (!where) return []
  const cols = new Set<string>()
  for (const m of where.matchAll(/\b(?:([a-zA-Z_]\w*)\.)?([a-zA-Z_]\w*)\s*(?:=|\bIN\b)\s*(?!\s*[a-zA-Z_]\w*\.)/gi)) {
    if (m[1] ? m[1] === alias : single) cols.add(m[2])
  }
  return [...cols]
}

export function lev(a: string, b: string) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
  return d[a.length][b.length]
}

export function posAt(text: string, index: number) {
  const before = text.slice(0, index)
  const line = before.split('\n').length
  const col = index - before.lastIndexOf('\n')
  return { line, col }
}

export const closest = (word: string, options: string[]) => {
  const best = options.map(o => [o, lev(o, word)] as const).sort((a, b) => a[1] - b[1])[0]
  return best && best[1] <= 3 ? best[0] : null
}
