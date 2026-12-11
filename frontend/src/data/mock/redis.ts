import type { Diagnostic, EngineData, ExecEvent, HlKind, KeyData, MockEngine } from '../../types'
import { T } from './timing'
import { runLua, sha1 } from './lua'

const seed = (): KeyData[] => [
  { key: 'session:ana', type: 'hash', value: { user: 'user:1', theme: 'dark' }, ttl: 1800 },
  { key: 'user:1', type: 'hash', value: { name: 'Ana', city: 'Lisbon', cart: 'cart:ana' }, ttl: null },
  { key: 'user:2', type: 'hash', value: { name: 'Ben', city: 'Austin', cart: 'cart:ben' }, ttl: null },
  { key: 'cart:ana', type: 'list', value: ['mouse', 'monitor'], ttl: null },
  { key: 'cart:ben', type: 'list', value: ['mouse', 'cable'], ttl: null },
  { key: 'views:product:10', type: 'string', value: '1204', ttl: null },
  { key: 'top:buyers', type: 'zset', value: { ana: 403, ben: 238, dee: 54 }, ttl: null },
  { key: 'stock:keyboard', type: 'string', value: '1', ttl: null },
  { key: 'rate:ip:10.0.0.7', type: 'string', value: '14', ttl: 42 },
]

// [signature, summary, min args, kind]
export const REDIS_CMDS: Record<string, [string, string, number, 'read' | 'write']> = {
  GET: ['GET key', 'Get the value of a string key', 1, 'read'],
  SET: ['SET key value [EX seconds] [NX]', 'Set a string value, with optional expiry', 2, 'write'],
  DEL: ['DEL key [key ...]', 'Delete keys', 1, 'write'],
  EXISTS: ['EXISTS key', 'Check if a key exists', 1, 'read'],
  INCR: ['INCR key', 'Atomically add 1 to a counter', 1, 'write'],
  INCRBY: ['INCRBY key increment', 'Atomically add n to a counter', 2, 'write'],
  DECR: ['DECR key', 'Atomically subtract 1', 1, 'write'],
  EXPIRE: ['EXPIRE key seconds', 'Set a time to live', 2, 'write'],
  TTL: ['TTL key', 'Seconds until the key expires', 1, 'read'],
  HGET: ['HGET key field', 'Get one field of a hash', 2, 'read'],
  HSET: ['HSET key field value [field value ...]', 'Set hash fields', 3, 'write'],
  HGETALL: ['HGETALL key', 'Get all fields of a hash', 1, 'read'],
  LPUSH: ['LPUSH key element [element ...]', 'Push to the head of a list', 2, 'write'],
  RPUSH: ['RPUSH key element [element ...]', 'Push to the tail of a list', 2, 'write'],
  LRANGE: ['LRANGE key start stop', 'Read a range of a list', 3, 'read'],
  ZADD: ['ZADD key score member', 'Add to a sorted set', 3, 'write'],
  ZRANGE: ['ZRANGE key start stop [WITHSCORES]', 'Read a sorted set by rank (low to high)', 3, 'read'],
  ZREVRANGE: ['ZREVRANGE key start stop [WITHSCORES]', 'Read a sorted set by rank (high to low)', 3, 'read'],
  KEYS: ['KEYS pattern', 'List keys matching a pattern (blocks the server, avoid in production)', 1, 'read'],
  SCAN: ['SCAN cursor [MATCH pattern]', 'Iterate keys without blocking', 1, 'read'],
  TYPE: ['TYPE key', 'Type of the value at key', 1, 'read'],
  EVAL: ['EVAL "script" numkeys [key ...] [arg ...]', 'Run a Lua script atomically. Inside it, KEYS[1..n] and ARGV[1..n] hold the arguments and redis.call() runs commands', 2, 'write'],
  EVALSHA: ['EVALSHA sha1 numkeys [key ...] [arg ...]', 'Run a script cached by SCRIPT LOAD, by its SHA1', 2, 'write'],
  SCRIPT: ['SCRIPT LOAD "script" | SCRIPT EXISTS sha1 | SCRIPT FLUSH', 'Manage the script cache', 1, 'read'],
}

export type Reply = string | number | null | Reply[]
interface Touch { kind: HlKind; keys: string[] }
class RedisError extends Error {}

/** Split the editor text into commands. A quoted string may span lines (for Lua). */
export function splitCommands(text: string): { tokens: string[]; line: number; raw: string }[] {
  const out: { tokens: string[]; line: number; raw: string }[] = []
  let tokens: string[] = [], cur = '', q: string | null = null, has = false, line = 1, startLine = 1, raw = ''
  const endTok = () => { if (has) { tokens.push(cur); cur = ''; has = false } }
  const endCmd = () => { endTok(); if (tokens.length) out.push({ tokens, line: startLine, raw: raw.trim() }); tokens = []; raw = '' }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (q) {
      raw += c
      if (c === '\\' && i + 1 < text.length && (text[i + 1] === q || text[i + 1] === '\\')) { cur += text[++i]; raw += text[i]; continue }
      if (c === q) { q = null; continue }
      if (c === '\n') line++
      cur += c
      continue
    }
    if (c === '\n') { line++; endCmd(); startLine = line; continue }
    if (!tokens.length && !has && c === '#') { while (i < text.length && text[i] !== '\n') i++; i--; continue }
    raw += c
    if (c === '"' || c === "'") { q = c; has = true; if (!tokens.length && !cur) startLine = line; continue }
    if (/\s/.test(c)) { endTok(); continue }
    if (!tokens.length && !has) startLine = line
    cur += c; has = true
  }
  if (q) throw new RedisError('ERR unbalanced quotes in request')
  endCmd()
  return out
}
const glob = (p: string) => new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$')
const show = (r: Reply): string => (r === null ? '(nil)' : Array.isArray(r) ? (r.length ? r.map(show).join('  ') : '(empty array)') : typeof r === 'number' ? `(integer) ${r}` : String(r))

export class RedisEngine implements MockEngine {
  id = 'redis' as const
  lang = 'redis' as const
  label = 'Redis'
  keys: KeyData[] = seed()
  scripts = new Map<string, string>()
  reset() { this.keys = seed(); this.scripts.clear() }
  empty() { this.keys = []; this.scripts.clear() }
  snapshot(): EngineData { return { kind: 'kv', keys: structuredClone(this.keys) } }
  find = (k: string) => this.keys.find(x => x.key === k)

  presets = [
    { name: 'Read a session', blurb: 'O(1) hash lookup in memory', query: 'HGETALL session:ana' },
    { name: 'Follow references', blurb: 'Session → user → cart: one lookup per hop, Redis does not join', query: 'HGETALL session:ana\nHGETALL user:1\nLRANGE cart:ana 0 -1' },
    { name: 'Atomic counter', blurb: 'Two clients, no lost update', query: 'INCR views:product:10\nINCR views:product:10' },
    { name: 'Key with expiry', blurb: 'Deletes itself after 30 seconds', query: 'SET otp:chen 481920 EX 30\nTTL otp:chen' },
    { name: 'Leaderboard', blurb: 'Sorted set, highest first', query: 'ZADD top:buyers 512 chen\nZREVRANGE top:buyers 0 2 WITHSCORES' },
    { name: 'Last item race', blurb: 'DECR is atomic: the second buyer gets -1 and knows they lost', query: 'DECR stock:keyboard\nDECR stock:keyboard' },
    {
      name: 'Lua: buy if in stock', blurb: 'Check and decrement in one atomic script',
      query: `SET stock:keyboard 1\nEVAL "local stock = tonumber(redis.call('GET', KEYS[1]))\nif stock and stock > 0 then\n  redis.call('DECR', KEYS[1])\n  return 'bought'\nend\nreturn 'sold out'" 1 stock:keyboard\nEVAL "local stock = tonumber(redis.call('GET', KEYS[1]))\nif stock and stock > 0 then\n  redis.call('DECR', KEYS[1])\n  return 'bought'\nend\nreturn 'sold out'" 1 stock:keyboard`,
    },
    {
      name: 'Lua: rate limiter', blurb: 'Count requests per window with INCR + EXPIRE',
      query: `EVAL "local n = redis.call('INCR', KEYS[1])\nif n == 1 then\n  redis.call('EXPIRE', KEYS[1], ARGV[1])\nend\nif n > tonumber(ARGV[2]) then\n  return 'blocked'\nend\nreturn 'allowed ' .. n .. '/' .. ARGV[2]" 1 rate:ip:10.0.0.9 60 3`,
    },
    {
      name: 'Lua: cache a script', blurb: 'SCRIPT LOAD once, then EVALSHA by hash',
      query: `SCRIPT LOAD "return redis.call('ZREVRANGE', KEYS[1], 0, tonumber(ARGV[1]) - 1, 'WITHSCORES')"\nEVALSHA ${sha1("return redis.call('ZREVRANGE', KEYS[1], 0, tonumber(ARGV[1]) - 1, 'WITHSCORES')")} 1 top:buyers 2`,
    },
  ]

  /** Run one command against the keyspace. Used directly and by redis.call() from Lua. */
  run(cmd: string, a: string[], touches: Touch[], fromLua = false): Reply {
    const C = cmd.toUpperCase()
    const spec = REDIS_CMDS[C]
    if (!spec) throw new RedisError(`ERR unknown command '${cmd}'`)
    if (a.length < spec[2]) throw new RedisError(`ERR wrong number of arguments for '${cmd.toLowerCase()}' command`)
    if (fromLua && (C === 'EVAL' || C === 'EVALSHA' || C === 'SCRIPT')) throw new RedisError(`ERR This Redis command is not allowed from script`)
    const key = a[0]
    let k = this.find(key)
    const wrongType = (t: string) => { if (k && k.type !== t) throw new RedisError('WRONGTYPE Operation against a key holding the wrong kind of value') }
    const mk = (type: string, value: any) => { k = { key, type, value, ttl: null }; this.keys.push(k); touches.push({ kind: 'write', keys: [key] }); return k }
    const read = () => touches.push({ kind: 'read', keys: [key] })
    const upd = () => touches.push({ kind: 'update', keys: [key] })
    switch (C) {
      case 'GET': wrongType('string'); read(); return k ? k.value : null
      case 'SET': {
        const ex = a.findIndex(x => x.toUpperCase() === 'EX'), nx = a.some(x => x.toUpperCase() === 'NX')
        if (nx && k) return null
        if (k) { k.type = 'string'; k.value = a[1]; upd() } else mk('string', a[1])
        k!.ttl = ex >= 0 ? +a[ex + 1] : null
        return 'OK'
      }
      case 'DEL': { const n = a.filter(x => this.find(x)).length; touches.push({ kind: 'delete', keys: a }); this.keys = this.keys.filter(x => !a.includes(x.key)); return n }
      case 'EXISTS': read(); return k ? 1 : 0
      case 'TYPE': read(); return k ? k.type : 'none'
      case 'INCR': case 'INCRBY': case 'DECR': {
        wrongType('string')
        const by = C === 'INCRBY' ? +a[1] : C === 'DECR' ? -1 : 1
        if (k && isNaN(+k.value)) throw new RedisError('ERR value is not an integer or out of range')
        if (!k) mk('string', '0'); else upd()
        k!.value = String(+k!.value + by)
        return +k!.value
      }
      case 'EXPIRE': if (k) { k.ttl = +a[1]; upd(); return 1 } return 0
      case 'TTL': read(); return !k ? -2 : k.ttl ?? -1
      case 'HGET': wrongType('hash'); read(); return k?.value[a[1]] ?? null
      case 'HGETALL': wrongType('hash'); read(); return k ? Object.entries(k.value).flat() as string[] : []
      case 'HSET': { wrongType('hash'); if (!k) mk('hash', {}); else upd(); let n = 0; for (let j = 1; j + 1 < a.length; j += 2) { if (!(a[j] in k!.value)) n++; k!.value[a[j]] = a[j + 1] } return n }
      case 'LPUSH': case 'RPUSH': { wrongType('list'); if (!k) mk('list', []); else upd(); const items = a.slice(1); C === 'LPUSH' ? k!.value.unshift(...items.reverse()) : k!.value.push(...items); return k!.value.length }
      case 'LRANGE': { wrongType('list'); read(); const l = k?.value || []; const s = +a[1], e = +a[2]; return l.slice(s, e < 0 ? l.length + e + 1 : e + 1) }
      case 'ZADD': { wrongType('zset'); if (!k) mk('zset', {}); else upd(); const isNew = !(a[2] in k!.value); k!.value[a[2]] = +a[1]; return isNew ? 1 : 0 }
      case 'ZRANGE': case 'ZREVRANGE': {
        wrongType('zset'); read()
        const ent = Object.entries(k?.value || {}).sort((x: any, y: any) => (C === 'ZRANGE' ? x[1] - y[1] : y[1] - x[1]))
        const s = +a[1], e = +a[2], sl = ent.slice(s, e < 0 ? ent.length + e + 1 : e + 1)
        return a.some(x => x.toUpperCase() === 'WITHSCORES') ? sl.flat().map(String) : sl.map(x => x[0])
      }
      case 'KEYS': case 'SCAN': {
        const pat = C === 'KEYS' ? a[0] : (a[a.findIndex(x => x.toUpperCase() === 'MATCH') + 1] || '*')
        const hit = this.keys.filter(x => glob(pat).test(x.key)).map(x => x.key)
        touches.push({ kind: 'scan', keys: this.keys.map(x => x.key) }, { kind: 'read', keys: hit })
        return C === 'SCAN' ? ['0', hit] : hit
      }
      case 'SCRIPT': {
        const sub = a[0].toUpperCase()
        if (sub === 'LOAD') { const sha = sha1(a[1] ?? ''); this.scripts.set(sha, a[1] ?? ''); return sha }
        if (sub === 'EXISTS') return a.slice(1).map(s => (this.scripts.has(s) ? 1 : 0))
        if (sub === 'FLUSH') { this.scripts.clear(); return 'OK' }
        throw new RedisError(`ERR unknown subcommand '${a[0]}'`)
      }
    }
    throw new RedisError(`ERR unknown command '${cmd}'`)
  }

  execute(q: string): ExecEvent[] {
    const ev: ExecEvent[] = []
    let cmds: ReturnType<typeof splitCommands>
    try { cmds = splitCommands(q) } catch (e: any) { return [{ type: 'error', message: e.message }] }
    if (!cmds.length) return [{ type: 'error', message: 'Type a command, for example GET views:product:10' }]
    const same = cmds.length > 1 && new Set(cmds.map(c => c.raw)).size === 1
    const results: any[][] = []
    let examined = 0, scripted = false
    if (same) ev.push({ type: 'step', label: `${cmds.length} clients send the same command at once`, ms: 0.002, detail: 'Redis runs one command at a time, so each one is atomic' })
    const emitTouches = (ts: Touch[]) => ts.forEach(t => { if (t.keys.length) ev.push({ type: 'touch', kind: t.kind, target: 'kv', ids: t.keys }) })
    for (const [i, c] of cmds.entries()) {
      const [raw, ...a] = c.tokens
      const C = raw.toUpperCase()
      const short = c.raw.length > 60 ? c.raw.slice(0, 57).replace(/\s+/g, ' ') + '…' : c.raw
      const label = same ? `Client ${String.fromCharCode(65 + i)}: ${short}` : short
      try {
        if (C === 'EVAL' || C === 'EVALSHA') {
          scripted = true
          let script = a[0]
          if (C === 'EVALSHA') {
            script = this.scripts.get(a[0]) as string
            if (script === undefined) throw new RedisError('NOSCRIPT No matching script. Please use EVAL.')
          }
          const nk = +a[1]
          if (isNaN(nk) || nk < 0 || nk > a.length - 2) throw new RedisError('ERR Number of keys can\'t be greater than number of args')
          const keys = a.slice(2, 2 + nk), argv = a.slice(2 + nk)
          const sha = C === 'EVAL' ? sha1(script) : a[0]
          const compiled = runLua(script, [], [], null)
          if (compiled.error) throw new RedisError(compiled.error)
          if (C === 'EVAL') this.scripts.set(sha, script)
          ev.push({ type: 'step', label: C === 'EVAL' ? `Compile Lua script (sha ${sha.slice(0, 7)})` : `Find cached script ${sha.slice(0, 7)}`, ms: C === 'EVAL' ? 0.03 : 0.004, detail: C === 'EVAL' ? 'Cached by its SHA1 so EVALSHA can run it again without resending the code' : 'Only the 40-character hash was sent, not the script' })
          ev.push({ type: 'step', label: 'Run script atomically', ms: 0.004, detail: `KEYS = [${keys.join(', ')}]  ARGV = [${argv.join(', ')}]. No other client runs anything until it returns` })
          const calls: { cmd: string; args: string[]; reply?: Reply; error?: string; touches: Touch[] }[] = []
          const ret = runLua(script, keys, argv, (cmd, args) => {
            const touches: Touch[] = []
            const call = { cmd, args, touches } as (typeof calls)[number]
            calls.push(call)
            try { call.reply = this.run(cmd, args, touches, true); return call.reply } catch (e: any) { call.error = e.message; throw e }
          })
          for (const cl of calls) {
            examined++
            ev.push({ type: 'step', label: `redis.call('${cl.cmd.toUpperCase()}'${cl.args.map(x => `, '${x}'`).join('')})`, ms: T.redis(), detail: cl.error ? cl.error : `→ ${show(cl.reply ?? null)}` })
            if (cl.touches.some(t => t.kind !== 'read' && t.kind !== 'scan')) ev.push({ type: 'data', data: this.snapshot() })
            emitTouches(cl.touches)
          }
          if (ret.error) throw new RedisError(ret.error)
          ev.push({ type: 'step', label: `Script returned ${show(ret.value)}`, ms: 0.002 })
          results.push([short.replace(/\n/g, ' '), show(ret.value)])
          continue
        }
        const touches: Touch[] = []
        const reply = this.run(raw, a, touches)
        examined += touches.some(t => t.kind === 'scan') ? this.keys.length : 1
        const spec = REDIS_CMDS[C]
        ev.push({ type: 'step', label, ms: T.redis() + (C === 'KEYS' || C === 'SCAN' ? this.keys.length * 0.002 : 0), detail: C === 'KEYS' ? `Walks all ${this.keys.length} keys while blocking every other client` : C === 'SCAN' ? 'Walks keys in small batches between other commands' : C === 'SCRIPT' ? 'Stored in the script cache under its SHA1' : spec[3] === 'write' ? 'Applied in memory; appended to the AOF in the background' : 'Hash table lookup, O(1)' })
        if (touches.some(t => t.kind !== 'read' && t.kind !== 'scan')) ev.push({ type: 'data', data: this.snapshot() })
        emitTouches(touches)
        results.push([short, show(reply)])
      } catch (e: any) {
        return [...ev, { type: 'data', data: this.snapshot() }, { type: 'error', message: e.message }]
      }
    }
    ev.push({ type: 'result', columns: ['command', 'reply'], rows: results })
    ev.push({ type: 'done', rowsExamined: examined, rowsOut: results.length, locks: scripted ? 'none: the whole script ran without interruption' : 'none: commands run one at a time', note: scripted ? 'A Lua script is atomic: no other command can run between its redis.call()s, so check-then-act logic is safe.' : same ? 'No lost update: each command finished before the next one started.' : 'Everything lives in memory, so commands take microseconds.' })
    return ev
  }

  validate(q: string): Diagnostic[] {
    const out: Diagnostic[] = []
    let cmds: ReturnType<typeof splitCommands>
    try { cmds = splitCommands(q) } catch (e: any) { const n = q.split('\n').length; return [{ message: 'Unbalanced quotes: a string is never closed', line: n, col: 1, endCol: (q.split('\n')[n - 1] || '').length + 1, severity: 'error' }] }
    const lines = q.split('\n')
    for (const c of cmds) {
      const [raw, ...a] = c.tokens
      const l = lines[c.line - 1] || ''
      const col = Math.max(1, l.indexOf(raw) + 1)
      const spec = REDIS_CMDS[raw.toUpperCase()]
      if (!spec) out.push({ message: `Unknown command '${raw}'`, line: c.line, col, endCol: col + raw.length, severity: 'error' })
      else if (a.length < spec[2]) out.push({ message: `Wrong number of arguments. Usage: ${spec[0]}`, line: c.line, col, endCol: l.length + 1, severity: 'error' })
      else if (raw.toUpperCase() === 'EVAL') {
        const nk = +a[1]
        if (isNaN(nk)) out.push({ message: 'numkeys must be a number: EVAL "script" numkeys key… arg…', line: c.line, col, endCol: l.length + 1, severity: 'error' })
        else { const err = runLua(a[0], [], [], null).compileError; if (err) out.push({ message: 'Lua: ' + err, line: c.line, col, endCol: l.length + 1, severity: 'error' }) }
      }
    }
    return out
  }
}
