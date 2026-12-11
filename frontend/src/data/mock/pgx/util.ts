// Helpers shared by the PostgreSQL-extension mocks (TimescaleDB, pgvector).

/** Split on commas that are not inside parentheses or quotes. */
export function splitTopLevel(s: string): string[] {
  const out: string[] = []
  let depth = 0, cur = '', quote = false
  for (const c of s) {
    if (c === "'") quote = !quote
    if (!quote && c === '(') depth++
    if (!quote && c === ')') depth--
    if (!quote && c === ',' && depth === 0) { out.push(cur); cur = '' } else cur += c
  }
  if (cur.trim()) out.push(cur)
  return out
}

/** Drop PostgreSQL casts (::numeric, ::vector(3), ::timestamptz) that alasql can't parse. */
export const stripCasts = (sql: string) => sql.replace(/::\s*[a-z_]+(?:\s*\(\s*\d+\s*\))?/gi, '')

/**
 * PostgreSQL lets GROUP BY name a SELECT-list alias (GROUP BY bucket); alasql needs the
 * expression itself, so put it back in.
 */
export function expandGroupAliases(sql: string): string {
  const sel = sql.match(/^\s*SELECT\s+([\s\S]+?)\s+FROM\s/i)
  const grp = sql.match(/\bGROUP\s+BY\s+([\s\S]+?)(?=\s+(?:HAVING|ORDER\s+BY|LIMIT)\b|;?\s*$)/i)
  if (!sel || !grp) return sql
  const alias: Record<string, string> = {}
  for (const part of splitTopLevel(sel[1])) {
    const m = part.trim().match(/^([\s\S]+?)\s+AS\s+(\w+)$/i)
    if (m) alias[m[2].toLowerCase()] = m[1].trim()
  }
  const items = splitTopLevel(grp[1]).map(g => alias[g.trim().toLowerCase()] ?? g.trim())
  return sql.slice(0, grp.index!) + 'GROUP BY ' + items.join(', ') + sql.slice(grp.index! + grp[0].length)
}

/** A tiny deterministic pseudo-random generator, so seeds look natural but never change. */
export function rng(seed: number) {
  let x = seed >>> 0
  return () => { x = (x * 1664525 + 1013904223) >>> 0; return x / 2 ** 32 }
}
