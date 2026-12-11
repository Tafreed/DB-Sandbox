// Turns engine plan steps and transaction events into everyday language.
import type { StepOut } from '../data/mock/txlab'
import { fmtMs } from '../data/mock/timing'

export type Acid = 'Atomicity' | 'Consistency' | 'Isolation' | 'Durability'
export interface Plain { text: string; acid?: Acid[] }

const REDIS_WORDS: Record<string, string> = {
  GET: 'looked up the key in memory and returned its value',
  SET: 'stored the value in memory under that key',
  DEL: 'removed the key from memory',
  EXISTS: 'checked whether the key exists',
  TYPE: 'checked what kind of value the key holds',
  INCR: 'added 1 to the counter in a single step, so no other client could slip in between the read and the write',
  INCRBY: 'added to the counter in a single step',
  DECR: 'subtracted 1 from the counter in a single step',
  EXPIRE: 'set a timer: the key will delete itself when it runs out',
  TTL: 'checked how many seconds the key has left before it expires',
  HGET: 'read one field from the hash (a small dictionary stored under one key)',
  HSET: 'wrote fields into the hash (a small dictionary stored under one key)',
  HGETALL: 'read every field of the hash, which is like reading a whole small record',
  LPUSH: 'added items to the front of the list',
  RPUSH: 'added items to the end of the list',
  LRANGE: 'read a slice of the list',
  ZADD: 'put the member into the sorted set with its score; the set keeps itself in order',
  ZRANGE: 'read members of the sorted set from the lowest score up',
  ZREVRANGE: 'read members of the sorted set from the highest score down, which is how a leaderboard works',
  KEYS: 'checked every single key against the pattern, and nobody else could run anything until it finished',
  SCAN: 'walked through keys a few at a time, letting other clients run in between',
}

/** One plan step, in plain words. */
export function plainStep(label: string, detail?: string, repeat = false): Plain {
  let m: RegExpMatchArray | null
  if (label === 'Parse and plan') return { text: 'The database read your query, checked that it makes sense, and worked out the cheapest way to run it.' }
  // TimescaleDB
  if ((m = label.match(/^(?:Custom Scan \(ChunkAppend\) on|Append chunks of|Chunk exclusion on) (\w+)/))) {
    const c = detail?.match(/Chunks excluded: (\d+) of (\d+)/)
    const [ex, total] = c ? [+c[1], +c[2]] : [0, 0]
    const planning = label.startsWith('Chunk exclusion') ? ' while planning' : ''
    if (c && ex > 0) return { text: `${m[1]} is split into ${total} chunks, one per day. Your time filter only overlaps ${total - ex} of them, so it skipped the other ${ex}${planning} without opening them. This is chunk exclusion: it keeps time-series queries fast however much old data piles up.` }
    return { text: `${m[1]} is split into ${total || 'several'} chunks, one per day. Nothing in your query rules any of them out, so it opened all of them.` }
  }
  if ((m = label.match(/^Index Scan on chunk (\d+) of (\w+)/))) {
    const rows = detail?.match(/(\d+) of (\d+) rows/)
    if (repeat) return { text: `Same in chunk ${m[1]}${rows ? `: ${rows[1]} of ${rows[2]} rows` : ''}.` }
    return { text: `In chunk ${m[1]}, it used the chunk's own time index to jump straight to the matching rows${rows ? `, reading ${rows[1]} of ${rows[2]}` : ''}.` }
  }
  if ((m = label.match(/^Seq Scan on chunk (\d+) of (\w+)/))) return { text: repeat ? `Then it read every row of chunk ${m[1]} too.` : `It read every row of chunk ${m[1]}, one by one.` }
  if ((m = label.match(/^Custom Scan \(DecompressChunk\) on chunk (\d+)/))) return { text: `Chunk ${m[1]} is compressed, so it unpacked the column batches on the fly before checking the rows.` }
  if ((m = label.match(/^Route rows to chunks of (\w+) by (\w+)/))) return { text: `It looked at each new row's ${m[2]} and sent it to the chunk that covers that day.` }
  if ((m = label.match(/^Create chunk (\d+) of (\w+)/))) return { text: `No chunk covered that day yet, so it created chunk ${m[1]} for it.` }
  if ((m = label.match(/^Compress chunk (\d+) of (\w+)/))) return { text: `It rewrote chunk ${m[1]} into compressed column batches. Old data takes a fraction of the space and can still be queried.` }
  if ((m = label.match(/^Decompress chunk (\d+) of (\w+)/))) return { text: `It unpacked chunk ${m[1]} back into plain rows.` }
  if ((m = label.match(/^Drop chunk (\d+) of (\w+)/))) return { text: `It dropped chunk ${m[1]} whole: all its rows vanished at once, which is far faster than deleting them one by one.` }
  if ((m = label.match(/^(drop_chunks|compress_chunk|decompress_chunk)\(\) on (\w+)/))) return { text: `That was the time for the whole ${m[1]}() call, covering the chunk steps above.` }
  if ((m = label.match(/^Find chunks of (\w+)/))) return { text: `It listed the chunks of ${m[1]} that end before the cut-off.` }
  if ((m = label.match(/^List chunks of (\w+)/))) return { text: `It listed the chunks of ${m[1]}.` }
  if ((m = label.match(/^Convert (\w+) into a hypertable/))) return { text: `It turned ${m[1]} into a hypertable: from now on its rows are split into time chunks automatically.` }
  if ((m = label.match(/^Enable compression on (\w+)/))) return { text: `It switched on compression for ${m[1]}, so old chunks can be packed into column batches.` }
  if (/^Schedule a background (retention|compression) job|^(add|remove)_(retention|compression)_policy\(\)/.test(label)) return { text: 'It scheduled a background job that keeps old chunks in check automatically, so you never have to remember to clean up.' }
  // pgvector
  if ((m = label.match(/^Index Scan using (\S+) on (\w+)/)) && /^(HNSW|IVFFLAT) search/i.test(detail ?? '')) {
    const ivf = /^IVFFLAT/i.test(detail ?? '')
    return { text: ivf
      ? `It used the IVFFlat index ${m[1]}: it only checked the few lists of vectors closest to your query, instead of every row. Fast, and usually right.`
      : `It used the HNSW index ${m[1]}, a layered map of the vectors. It started at the top layer and hopped toward closer and closer vectors, checking only a handful instead of all of them. The answer is approximate, but usually exactly right.` }
  }
  if ((m = label.match(/^Seq Scan on (\w+)/)) && /^Computes the distance/.test(detail ?? '')) return { text: `It compared your query vector with the embedding of every row in ${m[1]} and worked out how far apart each one is. Without a vector index for this kind of distance, it has to check them all.` }
  if (label === 'Sort' && /heapsort/i.test(detail ?? '')) return { text: 'While going through the distances it kept only the closest few (a top-N heapsort), instead of sorting everything.' }
  if ((m = label.match(/^Build HNSW graph (\S+)/))) return { text: `It built the HNSW index ${m[1]}: every vector is linked to its nearest neighbours in several layers, like a road map with motorways on top and local streets below. It takes longer to build than a B-tree, but similarity searches become fast.` }
  if ((m = label.match(/^Build IVFFlat lists (\S+)/))) return { text: `It built the IVFFlat index ${m[1]} by grouping similar vectors into lists. A search then only looks inside the closest lists.` }
  if ((m = label.match(/^Index Scan using (\S+) on (\w+)/))) {
    const rows = detail?.match(/(\d+) of (\d+) rows/)
    if (repeat) return { text: `Same trick for ${m[2]}: the index ${m[1]} took it straight to the rows it needed${rows ? ` (${rows[1]} of ${rows[2]})` : ''}.` }
    return { text: `It used the index ${m[1]} like the index at the back of a book: it jumped straight to the matching rows in ${m[2]}${rows ? `, reading ${rows[1]} of ${rows[2]} rows` : ''} instead of all of them.` }
  }
  if ((m = label.match(/^Seq Scan on (\w+)/))) return { text: `It read every row of ${m[1]}, one by one, and kept the ones that match. There is no index that could take it straight to them. That's fine for a small table, but slow on a big one.` }
  if (label.startsWith('Hash Join')) return { text: 'It paired up rows from the tables, such as each order with its customer. It built a quick lookup list in memory for one side and checked the other side against it.' }
  if (label.startsWith('Nested Loop')) return { text: 'For each row on one side, it looked up the matching rows on the other side, which is fast when an index is available.' }
  if (label.startsWith('Merge Join')) return { text: 'It walked through two sorted lists of rows side by side and paired up the matches.' }
  if (label === 'HashAggregate') return { text: 'It put the rows into groups and calculated the totals for each group (COUNT, SUM and so on).' }
  if (label === 'Sort' || label.startsWith('SORT')) return { text: 'It put the results in the order you asked for.' }
  if (label.startsWith('LIMIT')) return { text: 'It kept only the first few results and dropped the rest.' }
  if ((m = label.match(/^Return (\d+)/))) return { text: `It sent ${m[1]} row${m[1] === '1' ? '' : 's'} back to you.` }
  if (label.startsWith('Explain only')) return { text: 'Because you asked for an explanation only, it stopped here. It planned the work but never touched the data.' }
  if ((m = label.match(/^Foreign key check: (\w+) → (\w+)\.(\w+)/))) return { text: `It checked that the ${m[1]} you gave really exists in ${m[2]}. A row can't point at something that isn't there.`, acid: ['Consistency'] }
  if ((m = label.match(/^Foreign key check from (\w+)\.(\w+)/))) return { text: `It checked whether any rows in ${m[1]} still point at the row you want to remove.`, acid: ['Consistency'] }
  if ((m = label.match(/^Insert (\d+) rows? into heap/))) return { text: `It wrote the new row${m[1] === '1' ? '' : 's'} into the table's storage. Until the commit, only your transaction can see ${m[1] === '1' ? 'it' : 'them'}.` }
  if ((m = label.match(/^Insert into index (\S+)/))) return { text: `It added the new row to the index ${m[1]}, so future lookups can find it quickly.` }
  if (label.startsWith('Write WAL record')) return { text: 'Before saying "done", it wrote the change to its write-ahead log on disk and waited for the disk to confirm. If the power goes out a moment later, the change is still there. This is usually the slowest step.', acid: ['Durability'] }
  if ((m = label.match(/^Lock (\d+) rows?/))) return { text: `It locked ${m[1] === '1' ? 'the row' : `${m[1]} rows`} so nobody else can change ${m[1] === '1' ? 'it' : 'them'} at the same moment. Anyone else who tries will wait in line until this finishes. Readers aren't blocked.`, acid: ['Isolation'] }
  if (label.startsWith('Write new row versions')) return { text: 'It wrote a new copy of the row with the new values instead of overwriting the old one. Anyone already reading keeps seeing the old copy until this commits.', acid: ['Isolation'] }
  if (label.startsWith('Check constraint failed')) return { text: 'The new values broke one of the table\'s rules (stock can\'t go below zero). So the database threw the whole change away: either all of it happens or none of it does.', acid: ['Atomicity', 'Consistency'] }
  if (label.startsWith('Mark rows deleted')) return { text: 'It marked the rows as deleted. Other transactions that started earlier can still see them for now, and the space is cleaned up later by VACUUM.' }
  if (label.startsWith('No rows matched')) return { text: 'No rows matched your condition, so there was nothing to change.' }
  if ((m = label.match(/^Scan (\w+) to collect keys/))) return { text: `It read every row of ${m[1]} to collect the values for the new index.` }
  if ((m = label.match(/^Sort keys and build B-tree (\S+)/))) return { text: `It sorted those values and built ${m[1]}, a tree that lets future searches skip straight to a value. While building, writes to the table had to wait.` }
  if (label.startsWith('Drop index')) return { text: 'It removed the index. Lookups on that column will now read the whole table again.' }
  if (label.startsWith('Create table')) return { text: 'It created a new, empty table and recorded its columns in the database catalog.' }
  if (label.startsWith('Drop table')) return { text: 'It deleted the table and all its rows.' }
  if (label === 'BEGIN transaction') return { text: 'It opened a multi-statement transaction, keeping changes private until COMMIT.' }
  if (label === 'ROLLBACK transaction') return { text: 'It rolled back the transaction and undid every change made since BEGIN.', acid: ['Atomicity'] }
  if (/^(BEGIN|COMMIT|ROLLBACK|START)/.test(label)) return { text: 'The sandbox runs each statement as its own little transaction. To hold a transaction open across several statements, use the Concurrency lab.' }
  // MongoDB
  if (label === 'Round trip to the server') {
    const what = detail?.match(/^Measured by the client: (.+), including the server work above/)?.[1]
    return { text: what ? `The client sent the request to MongoDB and received the reply (${what}). This end-to-end time includes the server steps above.` : 'The client sent the request to MongoDB and received the reply back across the connection, including the server steps above.' }
  }
  if (label.startsWith('SKIP ')) return { text: 'It skipped past the first results as you asked before keeping the rest.' }
  if (label === 'EOF') return { text: 'There was nothing to scan, such as a collection that does not exist yet, so it finished right away.' }
  if ((m = label.match(/^IXSCAN (\S+)/))) return { text: `It used the index on ${m[1].replace(/_1$/, '')} to find the matching documents directly.` }
  if (label === 'FETCH documents') return { text: 'It loaded the full documents that the index pointed to.' }
  if ((m = label.match(/^COLLSCAN (\w+)/))) return { text: `It opened every document in ${m[1]} and checked each one, because no index covers the field you filtered on.` }
  if (label.startsWith('Validate documents')) return { text: 'It checked the new documents. This collection has no fixed shape, so new or missing fields are fine.' }
  if ((m = label.match(/^Write (\d+) documents?/))) return { text: `It saved ${m[1] === '1' ? 'the document' : `${m[1]} documents`}.` }
  if (label.startsWith('Update indexes')) return { text: 'It updated the indexes so the new documents can be found by them.' }
  if (label.startsWith('Take document lock')) return { text: 'It locked just this document, not the whole collection, so others can keep writing other documents.', acid: ['Isolation'] }
  if ((m = label.match(/^Apply (.+)/))) return { text: `It applied ${m[1]} inside the document in one step. Even changes to nested lists happen all at once or not at all.`, acid: ['Atomicity'] }
  if (label.startsWith('Write journal')) return { text: 'It wrote the change to its journal on disk before replying, so it survives a crash.', acid: ['Durability'] }
  if ((m = label.match(/^Delete (\d+) documents?/))) return { text: `It removed ${m[1] === '1' ? 'the document' : `${m[1]} documents`}.` }
  if ((m = label.match(/^Scan (\w+) and build index (\S+)/))) return { text: `It read every document in ${m[1]} and built the index ${m[2]}.` }
  if ((m = label.match(/^(MATCH|GROUP|UNWIND|SORT|LIMIT|PROJECT) stage/))) return { text: ({ MATCH: 'It kept only the documents that match the filter.', GROUP: 'It put documents into groups and calculated a total for each group, like GROUP BY in SQL.', UNWIND: 'It split each document\'s list into separate documents, one per item, so the items can be counted or grouped.', SORT: 'It sorted the documents.', LIMIT: 'It kept only the first few documents.', PROJECT: 'It picked out just the fields you asked for.' } as Record<string, string>)[m[1]] + (detail ? ` ${detail.charAt(0).toUpperCase() + detail.slice(1)}.` : '') }
  if (label.startsWith('Create collection')) return { text: 'The collection didn\'t exist, so MongoDB created it on the spot.' }
  // Redis Lua
  if (label.startsWith('Compile Lua script')) return { text: 'Redis compiled your Lua script and remembered it by a fingerprint (its SHA1 hash), so it can be run again later using only that hash.' }
  if (label.startsWith('Find cached script')) return { text: 'Instead of sending the whole script again, you sent only its fingerprint, and Redis found the script it had remembered.' }
  if (label === 'Run script atomically') return { text: 'Redis started the script. Until it finishes, no other client can run anything, so the whole script behaves like one single command.', acid: ['Isolation'] }
  if ((m = label.match(/^redis\.call\('(\w+)'/))) return { text: `The script ran ${m[1]}: Redis ${REDIS_WORDS[m[1]] ?? 'ran the command'}${detail?.startsWith('→') ? `, and got back ${detail.slice(2)}` : ''}.` }
  if ((m = label.match(/^Script returned (.*)/))) return { text: `The script finished and sent back "${m[1]}" to you.` }
  // Redis
  if (label.includes('clients send the same command')) return { text: 'Several clients sent the same command at the same moment. Redis lines them up and runs them one at a time, so they can never interfere.', acid: ['Isolation'] }
  if ((m = label.match(/^(?:Client ([A-Z]): )?(\w+)/)) && REDIS_WORDS[m[2].toUpperCase()]) return { text: `${m[1] ? `Client ${m[1]}'s command` : 'Redis'} ${REDIS_WORDS[m[2].toUpperCase()]}.` }
  // Neo4j
  if ((m = label.match(/^NodeIndexSeek :(\w+)/))) return { text: `It found the starting ${m[1]} directly, using an index on name.` }
  if ((m = label.match(/^NodeByLabelScan :(\w+)/))) return { text: `It looked at every ${m[1]} node to find the starting point.` }
  if (label === 'AllNodesScan') return { text: 'It looked at every node in the graph to find the starting point.' }
  if ((m = label.match(/^Expand .*\[:(\w+|\*)\]/)) && repeat) return { text: `Then it followed the ${m[1] === '*' ? '' : m[1] + ' '}connections one hop further.` }
  if ((m = label.match(/^Expand .*\[:(\w+|\*)\]/))) return { text: `It followed the ${m[1] === '*' ? '' : m[1] + ' '}connections out from the nodes it already had, like clicking links from one page to the next. No table join is needed: each node knows its neighbours.` }
  if (label === 'Filter') return { text: 'It dropped the paths that don\'t match your WHERE condition.' }
  if ((m = label.match(/^Produce (\d+)/))) return { text: `It sent ${m[1]} result row${m[1] === '1' ? '' : 's'} back to you.` }
  if (label.startsWith('Lock') && label.includes('node')) return { text: 'It locked the existing nodes it is about to connect, so two people can\'t change them in conflicting ways.', acid: ['Isolation'] }
  if ((m = label.match(/^Create (\d+) nodes?, (\d+) relationships?/))) return { text: `It created ${m[1]} new node${m[1] === '1' ? '' : 's'} and ${m[2]} new connection${m[2] === '1' ? '' : 's'}.` }
  if (label.startsWith('Commit to the transaction log')) return { text: 'It saved the change to its transaction log on disk, so it is permanent.', acid: ['Durability'] }
  if (label.startsWith('Set ')) return { text: 'It changed the property on the matching nodes.' }
  if (label.startsWith('Check for relationships')) return { text: 'It noticed the node still has connections. Deleting it would leave dangling links, so it stopped.', acid: ['Consistency'] }
  if ((m = label.match(/^Delete (\d+) nodes?/))) return { text: 'It removed the node together with its connections.' }
  return { text: label.charAt(0).toUpperCase() + label.slice(1) + '.' }
}

/** Friendly version of an error message. */
export function plainError(msg: string): Plain {
  if (/foreign key/i.test(msg) && /is not present/i.test(msg)) return { text: 'You pointed at something that doesn\'t exist, like an order for a customer id that isn\'t in the customers table. The database refused, so nothing was saved.', acid: ['Consistency', 'Atomicity'] }
  if (/foreign key/i.test(msg)) return { text: 'Other rows still depend on this one, such as orders that belong to this customer. Deleting it would leave them pointing at nothing, so the database refused.', acid: ['Consistency'] }
  if (/check constraint/i.test(msg)) return { text: 'The result would break one of the table\'s rules, so the database undid the whole change. Nothing was saved.', acid: ['Consistency', 'Atomicity'] }
  if (/duplicate key|E11000/i.test(msg)) return { text: 'A row with that id already exists, and ids must be unique. Nothing was saved.', acid: ['Consistency'] }
  if (/does not exist/i.test(msg) && /relation|table|Collection/i.test(msg)) return { text: 'There is no table or collection with that name. Check the spelling: the editor underlines it and suggests the closest match.' }
  if (/column .* does not exist/i.test(msg)) return { text: 'One of the column names isn\'t in that table. Hover over the red underline for the closest match.' }
  if (/syntax|Parse error|Expecting/i.test(msg)) return { text: 'The query isn\'t written in a way the database understands. Look for the red underline in the editor.' }
  if (/Error compiling script/.test(msg)) return { text: 'The Lua code isn\'t valid, so Redis didn\'t run any of it. Hover over the red underline to see where.' }
  if (/user_script/.test(msg)) return { text: 'Your Lua script hit an error partway through. Careful: anything it already changed stays changed. Unlike SQL transactions, Redis does not roll a script back.' }
  if (/NOSCRIPT/.test(msg)) return { text: 'Redis doesn\'t have a script with that hash in its cache. Load it with SCRIPT LOAD first, or send the whole script with EVAL.' }
  if (/WRONGTYPE/.test(msg)) return { text: 'That key holds a different kind of value than this command works on, like asking for list items from a plain string.' }
  if (/unknown command/i.test(msg)) return { text: 'Redis doesn\'t know that command. Press Ctrl+Space in the editor to see the ones it does.' }
  if (/still has relationships/i.test(msg)) return { text: 'The node is still connected to others. Use DETACH DELETE to remove it together with its connections.', acid: ['Consistency'] }
  return { text: 'The database couldn\'t run this, so nothing changed. The exact message is in the Execution panel.' }
}

/** A short wrap-up of the whole run. */
export function plainSummary(o: { engine: string; query: string; total: number; examined: number; out: number; locks: string; error: string | null; labels: string[] }): Plain {
  const q = o.query.trim()
  const unit = (n: number) => { const u = o.engine === 'MongoDB' ? 'document' : o.engine === 'Redis' ? 'key' : o.engine === 'Neo4j' ? 'path' : 'row'; return `${n} ${u}${n === 1 ? '' : 's'}` }
  const ms = fmtMs(o.total) + (o.total < 1 ? ', which is less than a thousandth of a second' : '')
  if (o.error) return plainError(o.error)
  const read = /^(SELECT|WITH|EXPLAIN)\b/i.test(q) || /\.(find|findOne|countDocuments)\(/.test(q) || (/\bRETURN\b/i.test(q) && !/\b(CREATE|SET|DELETE)\b/i.test(q)) || /^(GET|HGET|HGETALL|LRANGE|Z(REV)?RANGE|TTL|EXISTS|TYPE|KEYS|SCAN)\b/i.test(q)
  const acid = new Set<Acid>()
  o.labels.forEach(l => plainStep(l).acid?.forEach(a => acid.add(a)))
  const parts: string[] = []
  const luaCalls = o.labels.filter(l => l.startsWith('redis.call(')).length
  if (/\bEVAL(SHA)?\b/i.test(q)) parts.push(`You ran a Lua script on Redis. It made ${luaCalls} redis.call()${luaCalls === 1 ? '' : 's'} in ${ms}, all as one step that nothing else could interrupt. That's why scripts are the safe way to do "check, then change" in Redis.`)
  else if (o.labels.some(l => l.startsWith('Explain only'))) parts.push(`${o.engine} planned the query without running it. It expects to look at about ${unit(o.examined)}.`)
  else if (read) {
    parts.push(`You asked ${o.engine} to read data. It looked at ${unit(o.examined)} to give you ${o.out}, in ${ms}.`)
    if (o.out > 0 && o.examined >= o.out * 4 && o.examined > 5) parts.push('It had to look at many more rows than it returned. On a big table, an index on the column you filter by would make this much faster.')
    else if (o.examined <= o.out + 2 && o.out > 0) parts.push('It went almost straight to the answer, so this stays fast even when the data grows.')
    if (o.engine === 'Redis' && o.labels.length > 1) parts.push('Each step was its own command: Redis never follows a reference for you, so your app makes one round trip per hop.')
    parts.push(o.locks.startsWith('none') || o.locks.includes('table level only') ? 'Nothing was locked, so everyone else could keep reading and writing at the same time.' : `Locks: ${o.locks}.`)
  } else {
    parts.push(`You asked ${o.engine} to change data. It changed ${o.out} item${o.out === 1 ? '' : 's'} in ${ms}.`)
    if (o.labels.some(l => /^Lock|lock/i.test(l))) parts.push('While it worked, it locked what it was changing, and anyone else trying to change the same thing had to wait.')
    parts.push(o.engine === 'Redis' ? 'Everyone sees the change right away. Redis keeps data in memory and writes it to disk in the background, so a crash can lose the last moment of writes.' : 'The change is now saved and visible to everyone.')
  }
  return { text: parts.join(' '), acid: [...acid] }
}

/** One transaction event from the Concurrency or Isolation lab. */
export function plainTx(l: StepOut): Plain {
  const tx = l.tx === 'auto' ? 'The statement' : l.tx
  const s = l.stmt.toUpperCase()
  const other = l.tx === 'T1' ? 'T2' : 'T1'
  if (l.status === 'waiting') return { text: `${tx} wants a row that ${other} has locked, so it has to wait in line until ${other} commits or cancels.`, acid: ['Isolation'] }
  if (l.status === 'error') {
    if (/deadlock/i.test(l.message)) return { text: `Both transactions were waiting for each other, so neither could ever finish (a deadlock). The database broke the tie by cancelling ${tx}. The other one can now continue.`, acid: ['Isolation', 'Atomicity'] }
    if (/concurrent update/i.test(l.message)) return { text: `${tx} tried to change a row that someone else changed after ${tx} took its snapshot. Allowing it would silently overwrite their work, so the database refused. The app should retry the transaction.`, acid: ['Isolation'] }
    if (/read\/write dependencies/i.test(l.message)) return { text: `If both transactions were allowed, together they would break a rule that each one checked on its own (no doctor left on call). The database spotted this and cancelled ${tx}. The app should retry.`, acid: ['Isolation', 'Consistency'] }
    if (/aborted, commands ignored/i.test(l.message)) return { text: `${tx} already failed, so the database ignores everything until it ends with ROLLBACK.` }
    if (/check constraint/i.test(l.message)) return { text: `${tx}'s change would break a table rule, so the database refused it.`, acid: ['Consistency'] }
    return { text: `${tx} hit an error: ${l.message.replace(/^ERROR: /, '')}` }
  }
  if (l.status === 'resumed') {
    const r = l.message.replace('lock granted, continued: ', '')
    return { text: `The lock ${tx} was waiting for is free now, so ${tx} carried on. ${/^UPDATE|^DELETE|^INSERT/.test(r) ? 'It made its change on the latest saved version of the row.' : `It re-read the latest saved data and saw ${r}.`}`, acid: ['Isolation'] }
  }
  if (s.startsWith('BEGIN')) {
    const lv = (l.message.split('·')[2] || '').trim()
    return { text: `${tx} started a transaction${lv ? ` at ${lv}` : ''}. Anything it changes stays private until it commits.` }
  }
  if (s === 'COMMIT') {
    if (l.message.startsWith('ROLLBACK')) return { text: `${tx} had already failed, so COMMIT turned into a ROLLBACK. Nothing it did was saved.`, acid: ['Atomicity'] }
    return { text: `${tx} committed. Its changes are now permanent and visible to everyone, and its locks are released.`, acid: ['Durability'] }
  }
  if (s === 'ROLLBACK' && /already/.test(l.message)) return { text: `${tx} ends its transaction. The database had already cancelled it, so nothing it did is saved.`, acid: ['Atomicity'] }
  if (s === 'ROLLBACK') return { text: `${tx} cancelled. Everything it changed is thrown away, as if it never happened.`, acid: ['Atomicity'] }
  if (s.startsWith('SELECT') && s.includes('FOR UPDATE')) return { text: `${tx} read ${l.message} and locked the row, so nobody else can change it until ${tx} finishes.`, acid: ['Isolation'] }
  if (s.startsWith('SELECT')) return { text: `${tx} read ${l.message}. Plain reads take no locks; they see the latest data that was already saved.` }
  if (s.startsWith('UPDATE')) { const n = l.message.match(/UPDATE (\d+)/)?.[1]; return { text: `${tx} changed ${n === '1' ? 'a row' : `${n} rows`} and locked ${n === '1' ? 'it' : 'them'}. Nobody else sees the new value until ${tx} commits.`, acid: ['Isolation'] } }
  if (s.startsWith('INSERT')) return { text: `${tx} added a row. Others won't see it until ${tx} commits.` }
  if (s.startsWith('DELETE')) return { text: `${tx} marked rows as deleted. Others still see them until ${tx} commits.` }
  return { text: l.message }
}
