// Schema-aware completion, hover and signature help for the four query languages.
// Everything reads the current data snapshot in the store (schema.ts), so new tables,
// fields, keys and labels show up as soon as a run returns them, in mock and live mode.
import type * as Monaco from 'monaco-editor/esm/vs/editor/editor.api'
import { MONGO_METHODS, MONGO_OPS, fieldPaths } from '../data/mock/mongo'
import { REDIS_CMDS } from '../data/mock/redis'
import { NOT_ALIAS, aliasMap } from '../data/mock/sqlutil'
import { useStore } from '../store'
import { graph, mongoColls, redisKeys, sqlTables } from './schema'

const SQL_KW = ['SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT JOIN', 'INNER JOIN', 'ON', 'GROUP BY', 'ORDER BY', 'HAVING', 'LIMIT', 'DISTINCT', 'AS', 'AND', 'OR', 'NOT', 'IN', 'IS NULL', 'IS NOT NULL', 'LIKE', 'ASC', 'DESC', 'INSERT INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE FROM', 'CREATE TABLE', 'CREATE INDEX', 'DROP INDEX', 'DROP TABLE', 'BEGIN', 'COMMIT', 'ROLLBACK', 'EXPLAIN', 'FOR UPDATE']
const SQL_FN: Record<string, [string, string]> = {
  COUNT: ['COUNT(expression | *) → bigint', 'Number of input rows. COUNT(*) counts rows, COUNT(col) skips NULLs.'],
  SUM: ['SUM(expression) → numeric', 'Sum of non-null input values.'],
  AVG: ['AVG(expression) → numeric', 'Average of non-null input values.'],
  MIN: ['MIN(expression) → same type', 'Smallest input value.'],
  MAX: ['MAX(expression) → same type', 'Largest input value.'],
  COALESCE: ['COALESCE(value, value, ...) → first non-null', 'Returns the first argument that is not NULL.'],
  LOWER: ['LOWER(text) → text', 'Converts to lower case.'],
  UPPER: ['UPPER(text) → text', 'Converts to upper case.'],
}
/** Functions from PostgreSQL extensions, offered when that engine is selected (lower case, as they are usually written). */
const EXT_FN: Record<string, { engine: string; sig: string; doc: string; snippet: string }> = {
  time_bucket: { engine: 'ts', sig: "time_bucket(width interval, ts timestamptz) → timestamptz", doc: 'Rounds each timestamp down to a fixed window (5 minutes, 1 hour, 1 day) so you can GROUP BY it.', snippet: "time_bucket('${1:1 hour}', ${2:ts})" },
  create_hypertable: { engine: 'ts', sig: "create_hypertable(table regclass, time_column name) → record", doc: 'Turns a table into a hypertable, stored in time chunks (7 days by default; this sandbox uses 1 day for readings).', snippet: "create_hypertable('${1:table}', '${2:ts}')" },
  show_chunks: { engine: 'ts', sig: "show_chunks(hypertable, older_than => interval) → setof regclass", doc: 'Lists the chunks of a hypertable, optionally only those older than a cut-off.', snippet: "show_chunks('${1:readings}')" },
  drop_chunks: { engine: 'ts', sig: "drop_chunks(hypertable, older_than => interval) → setof text", doc: 'Drops whole chunks older than the cut-off: instant retention, no row-by-row DELETE.', snippet: "drop_chunks('${1:readings}', older_than => INTERVAL '${2:7 days}')" },
  compress_chunk: { engine: 'ts', sig: "compress_chunk(chunk regclass, if_not_compressed => bool) → regclass", doc: 'Rewrites a chunk into compressed column batches. Usually used with show_chunks(...).', snippet: 'compress_chunk(${1:c}, if_not_compressed => true)' },
  add_retention_policy: { engine: 'ts', sig: "add_retention_policy(hypertable, drop_after interval) → integer", doc: 'Schedules a background job that drops chunks older than the given age.', snippet: "add_retention_policy('${1:readings}', INTERVAL '${2:90 days}')" },
  add_compression_policy: { engine: 'ts', sig: "add_compression_policy(hypertable, compress_after interval) → integer", doc: 'Schedules a background job that compresses chunks older than the given age.', snippet: "add_compression_policy('${1:readings}', INTERVAL '${2:7 days}')" },
  vector_l2_ops: { engine: 'vec', sig: 'operator class for <-> (Euclidean distance)', doc: 'Build an HNSW or IVFFlat index with this to speed up ORDER BY col <-> query.', snippet: 'vector_l2_ops' },
  vector_cosine_ops: { engine: 'vec', sig: 'operator class for <=> (cosine distance)', doc: 'Build an HNSW or IVFFlat index with this to speed up ORDER BY col <=> query.', snippet: 'vector_cosine_ops' },
  vector_ip_ops: { engine: 'vec', sig: 'operator class for <#> (negative inner product)', doc: 'Build an HNSW or IVFFlat index with this to speed up ORDER BY col <#> query.', snippet: 'vector_ip_ops' },
  hnsw: { engine: 'vec', sig: 'USING hnsw (column opclass)', doc: 'A layered graph of vectors: fast approximate nearest-neighbour search. Use the operator class that matches your distance.', snippet: 'hnsw (${1:embedding} ${2:vector_l2_ops})' },
  vector: { engine: 'vec', sig: 'vector(n)', doc: 'A column type holding an embedding of n numbers, written like [0.1,0.2,0.3]. Distances: <-> Euclidean, <=> cosine, <#> negative inner product.', snippet: 'vector(${1:3})' },
}

const SQL_DOCS: Record<string, string> = {
  SELECT: 'Reads rows. Plain SELECTs take no row locks: MVCC gives them a consistent snapshot.',
  JOIN: 'Combines rows from two tables. PostgreSQL picks nested loop, hash or merge join from its cost estimates.',
  WHERE: 'Filters rows. An index on the filtered column lets the planner skip a full scan.',
  INDEX: 'A B-tree index turns a full scan (O(n)) into a lookup (O(log n)) at the cost of slower writes.',
  UPDATE: 'Writes a new row version and locks the row until commit. Concurrent writers to the same row wait.',
  DELETE: 'Marks row versions dead (sets xmax). VACUUM reclaims the space later.',
  INSERT: 'Adds a row, checks constraints and foreign keys, and writes a WAL record before commit.',
  EXPLAIN: 'Shows the plan without running it. EXPLAIN ANALYZE runs it and reports real timings.',
  COMMIT: 'Makes the transaction durable (WAL flushed) and visible to new snapshots.',
}

const wordRange = (model: Monaco.editor.ITextModel, pos: Monaco.Position) => {
  const w = model.getWordUntilPosition(pos)
  return { startLineNumber: pos.lineNumber, endLineNumber: pos.lineNumber, startColumn: w.startColumn, endColumn: w.endColumn }
}
const before = (model: Monaco.editor.ITextModel, pos: Monaco.Position) => model.getValueInRange({ startLineNumber: 1, startColumn: 1, endLineNumber: pos.lineNumber, endColumn: pos.column })

export function registerIntellisense(monaco: typeof Monaco) {
  const K = monaco.languages.CompletionItemKind
  const Snip = monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet

  /* ---------------- SQL ---------------- */
  monaco.languages.registerCompletionItemProvider('sql', {
    triggerCharacters: ['.', ' ', '('],
    provideCompletionItems(model, pos) {
      const range = wordRange(model, pos)
      const t = before(model, pos)
      const full = model.getValue()
      const meta = sqlTables()
      const A = aliasMap(full, t => !!meta[t])
      const tables = Object.keys(meta)
      const colItem = (tb: string, c: any, prefix = '') => ({
        label: prefix + c.name, kind: K.Field, range, insertText: prefix + c.name,
        detail: `${c.type}${c.pk ? ' · primary key' : ''}${c.fk ? ' · → ' + c.fk : ''}${meta[tb].indexes.find(i => i.column === c.name && !c.pk) ? ' · indexed' : ''}`,
        documentation: `${tb}.${c.name}`, sortText: '0' + c.name,
      })
      const dot = t.match(/([A-Za-z_]\w*)\.(\w*)$/)
      if (dot) {
        const tb = A[dot[1]]
        return { suggestions: tb ? meta[tb].columns.map(c => colItem(tb, c)) : [] }
      }
      const tail = t.replace(/\w*$/, '').trimEnd()
      if (/CREATE\s+(UNIQUE\s+)?INDEX\s+\w*\s*ON$/i.test(tail) || /\b(FROM|JOIN|INTO|UPDATE|TABLE)$/i.test(tail)) {
        return { suggestions: tables.map(n => ({ label: n, kind: K.Class, range, insertText: n, detail: `table · ${meta[n].rows} rows · ${meta[n].columns.length} columns`, documentation: meta[n].columns.map(c => `${c.name} ${c.type}`).join('\n') })) }
      }
      const idxCol = tail.match(/ON\s+(\w+)\s*\($/i) || t.match(/ON\s+(\w+)\s*\(\s*\w*$/i)
      if (idxCol && meta[idxCol[1]]) return { suggestions: meta[idxCol[1]].columns.map(c => colItem(idxCol[1], c)) }
      if (/\bON$/i.test(tail)) {
        const jm = [...t.matchAll(/\bJOIN\s+(\w+)(?:\s+(?:AS\s+)?(\w+))?/gi)].pop()
        const out: Monaco.languages.CompletionItem[] = []
        if (jm && meta[jm[1]]) {
          const jt = jm[1], ja = jm[2] && !NOT_ALIAS.has(jm[2].toUpperCase()) ? jm[2] : jt
          const pairs = new Map<string, string>()
          Object.entries(A).forEach(([al, tb]) => { if (!pairs.has(tb) || pairs.get(tb) === tb) pairs.set(tb, al) })
          for (const [tb, al] of pairs) {
            if (tb === jt) continue
            for (const c of meta[tb].columns) if (c.fk?.startsWith(jt + '.')) out.push({ label: `${ja}.${c.fk.split('.')[1]} = ${al}.${c.name}`, kind: K.Reference, range, insertText: `${ja}.${c.fk.split('.')[1]} = ${al}.${c.name}`, detail: 'join on foreign key', sortText: '0' })
            for (const c of meta[jt].columns) if (c.fk?.startsWith(tb + '.')) out.push({ label: `${ja}.${c.name} = ${al}.${c.fk.split('.')[1]}`, kind: K.Reference, range, insertText: `${ja}.${c.name} = ${al}.${c.fk.split('.')[1]}`, detail: 'join on foreign key', sortText: '0' })
          }
        }
        return { suggestions: out }
      }
      const refTables = [...new Set(Object.values(A))]
      const suggestions: Monaco.languages.CompletionItem[] = [
        ...SQL_KW.map(k => ({ label: k, kind: K.Keyword, range, insertText: k + ' ', sortText: '3' + k })),
        ...Object.entries(SQL_FN).map(([f, [sig, doc]]) => ({ label: f, kind: K.Function, range, insertText: `${f}($1)`, insertTextRules: Snip, detail: sig, documentation: doc, sortText: '2' + f })),
        ...Object.entries(EXT_FN).filter(([, f]) => f.engine === useStore.getState().engine).map(([f, x]) => ({ label: f, kind: K.Function, range, insertText: x.snippet, insertTextRules: Snip, detail: x.sig, documentation: x.doc, sortText: '1' + f })),
        ...(useStore.getState().engine === 'vec' ? [{ label: 'nearest', kind: K.Snippet, range, insertText: "ORDER BY ${1:embedding} <-> '${2:[0.85,0.15,0.10]}'\nLIMIT ${3:3}", insertTextRules: Snip, detail: 'ORDER BY distance LIMIT k: the k nearest vectors', documentation: '<-> Euclidean distance, <=> cosine distance, <#> negative inner product', sortText: '4' }] : []),
        ...tables.map(n => ({ label: n, kind: K.Class, range, insertText: n, detail: 'table', sortText: '2' + n })),
        ...Object.entries(A).filter(([a, tb]) => a !== tb).map(([a, tb]) => ({ label: a, kind: K.Variable, range, insertText: a, detail: `alias of ${tb}`, sortText: '1' + a })),
        ...refTables.flatMap(tb => meta[tb].columns.map(c => colItem(tb, c))),
        { label: 'sel', kind: K.Snippet, range, insertText: 'SELECT ${1:*}\nFROM ${2:table}\nWHERE ${3:condition};', insertTextRules: Snip, detail: 'SELECT … FROM … WHERE', sortText: '4' },
        { label: 'ins', kind: K.Snippet, range, insertText: 'INSERT INTO ${1:table} (${2:columns})\nVALUES (${3:values});', insertTextRules: Snip, detail: 'INSERT INTO … VALUES', sortText: '4' },
        { label: 'upd', kind: K.Snippet, range, insertText: 'UPDATE ${1:table}\nSET ${2:column} = ${3:value}\nWHERE ${4:condition};', insertTextRules: Snip, detail: 'UPDATE … SET … WHERE', sortText: '4' },
      ]
      return { suggestions }
    },
  })
  monaco.languages.registerHoverProvider('sql', {
    provideHover(model, pos) {
      const w = model.getWordAtPosition(pos)
      if (!w) return null
      const line = model.getLineContent(pos.lineNumber)
      const range = new monaco.Range(pos.lineNumber, w.startColumn, pos.lineNumber, w.endColumn)
      const meta = sqlTables()
      const A = aliasMap(model.getValue(), t => !!meta[t])
      const q = line.slice(0, w.startColumn - 1).match(/([A-Za-z_]\w*)\.$/)
      if (q && A[q[1]]) {
        const tb = A[q[1]], c = meta[tb].columns.find(c => c.name === w.word)
        if (c) {
          const idx = meta[tb].indexes.filter(i => i.column === c.name).map(i => i.name)
          return { range, contents: [{ value: `**${tb}.${c.name}** \`${c.type}\`` }, { value: [c.pk && 'Primary key', c.fk && `Foreign key → \`${c.fk}\``, idx.length && `Indexed by \`${idx.join(', ')}\``, c.note].filter(Boolean).join('  \n') || 'No index on this column.' }] }
        }
      }
      if (meta[w.word]) {
        const m = meta[w.word]
        return { range, contents: [{ value: `**table ${w.word}** · ${m.rows} rows` }, { value: '```\n' + m.columns.map(c => `${c.name.padEnd(11)} ${c.type}${c.pk ? '  PK' : ''}${c.fk ? '  → ' + c.fk : ''}`).join('\n') + '\n```' }, { value: 'Indexes: ' + m.indexes.map(i => `\`${i.name}\``).join(', ') }] }
      }
      if (A[w.word] && A[w.word] !== w.word) return { range, contents: [{ value: `alias for table **${A[w.word]}**` }] }
      const up = w.word.toUpperCase()
      if (SQL_FN[up]) return { range, contents: [{ value: '`' + SQL_FN[up][0] + '`' }, { value: SQL_FN[up][1] }] }
      const ext = EXT_FN[w.word.toLowerCase()]
      if (ext) return { range, contents: [{ value: '`' + ext.sig + '`' }, { value: ext.doc }] }
      if (SQL_DOCS[up]) return { range, contents: [{ value: `**${up}**` }, { value: SQL_DOCS[up] }] }
      return null
    },
  })
  monaco.languages.registerSignatureHelpProvider('sql', {
    signatureHelpTriggerCharacters: ['(', ','],
    provideSignatureHelp(model, pos) {
      const t = before(model, pos)
      const m = t.match(/(\w+)\s*\(([^()]*)$/)
      if (!m || !SQL_FN[m[1].toUpperCase()]) return null
      const [sig, doc] = SQL_FN[m[1].toUpperCase()]
      const params = sig.slice(sig.indexOf('(') + 1, sig.indexOf(')')).split(',').map(s => ({ label: s.trim() }))
      return { value: { signatures: [{ label: sig, documentation: doc, parameters: params }], activeSignature: 0, activeParameter: Math.min(params.length - 1, (m[2].match(/,/g) || []).length) }, dispose() {} }
    },
  })

  /* ---------------- MongoDB ---------------- */
  monaco.languages.registerCompletionItemProvider('mongo', {
    triggerCharacters: ['.', '$', '"', '{', ' '],
    provideCompletionItems(model, pos) {
      const range = wordRange(model, pos)
      const t = before(model, pos)
      const colls = mongoColls()
      if (/(^|[^\w.])db\.\w*$/.test(t)) return { suggestions: Object.entries(colls).map(([n, c]) => ({ label: n, kind: K.Class, range, insertText: n, detail: `collection · ${c.docs.length} documents`, documentation: 'Indexes: ' + c.indexes.join(', ') })) }
      if (/db\.\w+\.\w*$/.test(t)) return {
        suggestions: Object.entries(MONGO_METHODS).map(([m, sig]) => ({
          label: m, kind: K.Method, range, detail: sig, insertTextRules: Snip,
          insertText: m.startsWith('insertOne') ? `${m}({ $1 })` : m.startsWith('insertMany') ? `${m}([{ $1 }])` : m.startsWith('update') ? `${m}({ $1 }, { \\$set: { $2 } })` : m === 'createIndex' ? `${m}({ \${1:field}: 1 })` : `${m}({ $1 })`,
        })),
      }
      const coll = (model.getValue().match(/db\.(\w+)\./) || [])[1]
      const typed = t.match(/[$\w."]*$/)![0]
      if (typed.startsWith('$')) return { suggestions: MONGO_OPS.map(o => ({ label: o, kind: K.Operator, range: { ...range, startColumn: pos.column - typed.length }, insertText: o, detail: 'operator' })) }
      if (coll && colls[coll] && /[{,]\s*["']?[\w.]*$/.test(t)) {
        const paths = fieldPaths(colls[coll].docs)
        const quoted = /["']$/.test(t.replace(/[\w.]*$/, ''))
        return { suggestions: paths.map(p => ({ label: p, kind: K.Field, range: { ...range, startColumn: pos.column - typed.replace(/^["']/, '').length }, insertText: p.includes('.') && !quoted ? `"${p}"` : p, detail: colls[coll].indexes.includes(p) ? 'field · indexed' : 'field', sortText: colls[coll].indexes.includes(p) ? '0' + p : '1' + p })) }
      }
      return { suggestions: [{ label: 'db', kind: K.Variable, range, insertText: 'db.', detail: 'the current database' }] }
    },
  })
  monaco.languages.registerHoverProvider('mongo', {
    provideHover(model, pos) {
      const w = model.getWordAtPosition(pos)
      if (!w) return null
      const range = new monaco.Range(pos.lineNumber, w.startColumn, pos.lineNumber, w.endColumn)
      if (MONGO_METHODS[w.word]) return { range, contents: [{ value: '`' + MONGO_METHODS[w.word] + '`' }] }
      const c = mongoColls()[w.word]
      if (c) return { range, contents: [{ value: `**collection ${w.word}** · ${c.docs.length} documents` }, { value: 'Fields: ' + fieldPaths(c.docs).map(f => `\`${f}\``).join(', ') }, { value: 'Indexes: ' + c.indexes.map(i => `\`${i}_1\``).join(', ') }] }
      return null
    },
  })

  /* ---------------- Redis ---------------- */
  const LUA_ITEMS: [string, string, string][] = [
    ["redis.call", "redis.call('${1:GET}', ${2:KEYS[1]})", 'Run a Redis command; errors stop the script'],
    ["redis.pcall", "redis.pcall('${1:GET}', ${2:KEYS[1]})", 'Run a command; errors come back as a value'],
    ['KEYS[1]', 'KEYS[${1:1}]', 'Key names passed after numkeys'],
    ['ARGV[1]', 'ARGV[${1:1}]', 'Extra arguments after the keys'],
    ['local', 'local ${1:name} = ${2:value}', 'Declare a local variable'],
    ['if … then', 'if ${1:condition} then\n  ${2}\nend', 'Conditional block'],
    ['for … do', 'for i = 1, ${1:n} do\n  ${2}\nend', 'Numeric loop'],
    ['return', 'return ${1:value}', 'Send a value back to the client'],
    ['tonumber', 'tonumber(${1:x})', 'Convert a Redis string reply to a number'],
    ['tostring', 'tostring(${1:x})', 'Convert a value to a string'],
    ['redis.status_reply', "redis.status_reply('${1:OK}')", 'Return a status reply'],
    ['redis.error_reply', "redis.error_reply('${1:message}')", 'Return an error reply'],
  ]
  monaco.languages.registerCompletionItemProvider('redis', {
    triggerCharacters: [' '],
    provideCompletionItems(model, pos) {
      const range = wordRange(model, pos)
      const all = before(model, pos)
      if (((all.match(/(?<!\\)"/g) || []).length % 2) === 1) return { suggestions: LUA_ITEMS.map(([label, insert, detail]) => ({ label, kind: K.Snippet, range, insertText: insert, insertTextRules: Snip, detail })) }
      const line = model.getLineContent(pos.lineNumber).slice(0, pos.column - 1)
      const toks = line.trimStart().split(/\s+/)
      if (toks.length <= 1) return { suggestions: Object.entries(REDIS_CMDS).map(([c, [sig, doc, , kind]]) => ({ label: c, kind: K.Function, range, insertText: c + ' ', detail: sig, documentation: `${doc}${kind === 'write' ? ' (write)' : ''}`, command: { id: 'editor.action.triggerSuggest', title: '' } })) }
      if (toks.length === 2) return { suggestions: redisKeys().map(k => ({ label: k.key, kind: K.Value, range, insertText: k.key + ' ', detail: `${k.type}${k.ttl != null ? ` · ttl ${k.ttl}s` : ''}` })) }
      const cmd = REDIS_CMDS[toks[0].toUpperCase()]
      return { suggestions: cmd ? [{ label: cmd[0], kind: K.Text, range, insertText: '', detail: 'usage' }] : [] }
    },
  })
  monaco.languages.registerHoverProvider('redis', {
    provideHover(model, pos) {
      const w = model.getWordAtPosition(pos)
      if (!w) return null
      const range = new monaco.Range(pos.lineNumber, w.startColumn, pos.lineNumber, w.endColumn)
      const c = REDIS_CMDS[w.word.toUpperCase()]
      if (c) return { range, contents: [{ value: '`' + c[0] + '`' }, { value: c[1] }] }
      return null
    },
  })

  /* ---------------- Cypher ---------------- */
  const CY_KW = ['MATCH', 'WHERE', 'RETURN', 'CREATE', 'SET', 'DELETE', 'DETACH DELETE', 'DISTINCT', 'LIMIT', 'AS', 'AND', 'count(*)']
  monaco.languages.registerCompletionItemProvider('cypher', {
    triggerCharacters: [':', '.', '{', '(', '['],
    provideCompletionItems(model, pos) {
      const range = wordRange(model, pos)
      const t = before(model, pos)
      const g = graph()
      if (/\(\s*\w*\s*:\s*\w*$/.test(t)) return { suggestions: g.labels().map(l => ({ label: l, kind: K.Class, range, insertText: l, detail: `label · ${g.g.nodes.filter(n => n.label === l).length} nodes` })) }
      if (/\[\s*\w*\s*:\s*\w*$/.test(t)) return { suggestions: g.relTypes().map(r => ({ label: r, kind: K.Interface, range, insertText: r, detail: `relationship · ${g.g.edges.filter(e => e.type === r).length}` })) }
      if (/\w\.\w*$/.test(t) || /\{\s*(\w+\s*:\s*[^,}]+,\s*)*\w*$/.test(t)) return { suggestions: g.propKeys().map(p => ({ label: p, kind: K.Field, range, insertText: p, detail: 'property' })) }
      return {
        suggestions: [
          ...CY_KW.map(k => ({ label: k, kind: K.Keyword, range, insertText: k + (k.endsWith(')') ? '' : ' ') })),
          { label: 'match-return', kind: K.Snippet, range, insertText: 'MATCH (${1:n}:${2:Person})\nRETURN ${1:n}', insertTextRules: Snip, detail: 'MATCH … RETURN' },
          { label: 'match-path', kind: K.Snippet, range, insertText: 'MATCH (${1:a}:${2:Person} {name: "${3:Ana}"})-[:${4:FRIEND}]-(${5:f})\nRETURN ${5:f}.name', insertTextRules: Snip, detail: 'one-hop traversal' },
        ],
      }
    },
  })
  monaco.languages.registerHoverProvider('cypher', {
    provideHover(model, pos) {
      const w = model.getWordAtPosition(pos)
      if (!w) return null
      const range = new monaco.Range(pos.lineNumber, w.startColumn, pos.lineNumber, w.endColumn)
      const g = graph()
      if (g.labels().includes(w.word)) return { range, contents: [{ value: `**:${w.word}** · ${g.g.nodes.filter(n => n.label === w.word).length} nodes` }, { value: 'Properties: ' + [...new Set(g.g.nodes.filter(n => n.label === w.word).flatMap(n => Object.keys(n.props)))].map(p => `\`${p}\``).join(', ') }] }
      if (g.relTypes().includes(w.word)) return { range, contents: [{ value: `**[:${w.word}]** · ${g.g.edges.filter(e => e.type === w.word).length} relationships` }] }
      return null
    },
  })
}
