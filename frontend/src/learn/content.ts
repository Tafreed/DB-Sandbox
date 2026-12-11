// Learn tab content. The query-language videos are generated from this same
// data, so the examples on screen and in the videos always match.
import type { EngineId } from '../types'

export type QueryKind = 'read' | 'filter' | 'insert' | 'update' | 'delete' | 'join' | 'aggregate' | 'index' | 'transaction' | 'script' | 'schema' | 'special'
export const KIND_LABEL: Record<QueryKind, string> = {
  read: 'Read', filter: 'Filter and sort', insert: 'Insert', update: 'Update', delete: 'Delete', join: 'Relationships',
  aggregate: 'Aggregate', index: 'Index', transaction: 'Transactions', script: 'Scripting', schema: 'Define the shape', special: 'Signature move',
}

export interface Example { kind: QueryKind; title: string; code: string; explain: string; runnable?: boolean }
export interface Lang {
  id: string; name: string; short: string; engine: EngineId; highlight: 'sql' | 'mongo' | 'redis' | 'cypher'
  style: string; summary: string; ideas: string[]; examples: Example[]
}
export interface DbType {
  id: EngineId; type: string; tagline: string; clip: string; poster: string; lang: string
  shape: string; queryWith: string; strength: string; tradeoff: string; what: string; useFor: string[]; avoid: string; engines: string
}
export interface Chapter { t: number; label: string }

// Chapters inside each 26 s database-type clip (from the video's SPEC).
export const TYPE_CHAPTERS: Chapter[] = [{ t: 0, label: 'At a glance' }, { t: 9.6, label: 'Use cases' }, { t: 17.8, label: 'Real-world examples' }]
export const EXTRA_CLIPS = {
  intro: { title: 'Ten database types in five minutes', clip: 'videos/types/intro.mp4', poster: 'videos/types/intro.jpg' },
  choose: { title: 'How to choose a database', clip: 'videos/types/choose.mp4', poster: 'videos/types/choose.jpg' },
}

export const TYPES: DbType[] = [
  { id: 'pg', type: 'Relational', tagline: 'Tables, rows and relationships', lang: 'sql', shape: 'Tables of rows', queryWith: 'SQL', strength: 'Integrity and joins', tradeoff: 'Harder to scale out', engines: 'PostgreSQL · MySQL', what: 'Data lives in tables with fixed columns. Rows point at each other with keys, and the database enforces the rules: types, unique ids, foreign keys and transactions.', useFor: ['Orders, payments and accounts', 'Anything with many relationships', 'Reports that join several tables'], avoid: 'Data whose shape changes all the time, or write volumes beyond one big machine.' },
  { id: 'mongo', type: 'Document', tagline: 'Flexible JSON documents', lang: 'mql', shape: 'JSON documents', queryWith: 'MongoDB Query API', strength: 'Flexible, nested data', tradeoff: 'Joins are awkward', engines: 'MongoDB · Couchbase', what: 'Each record is a JSON-like document that can hold nested objects and lists. Related data is often stored together in one document, so one read gets everything.', useFor: ['Product catalogs with varied fields', 'User profiles and settings', 'Content and event data'], avoid: 'Heavily connected data you need to join many ways.' },
  { id: 'redis', type: 'Key-value', tagline: 'A giant, fast dictionary', lang: 'redis', shape: 'Keys and values', queryWith: 'Commands by key', strength: 'Microsecond reads', tradeoff: 'Lookup only by key', engines: 'Redis · DynamoDB', what: 'Every value sits under a unique key, usually in memory. You read and write by key, and values can be strings, counters, lists, hashes or sorted sets.', useFor: ['Caching', 'Sessions and rate limits', 'Counters and leaderboards'], avoid: 'Searching by value, or data bigger than memory.' },
  { id: 'neo', type: 'Graph', tagline: 'Things and how they connect', lang: 'cypher', shape: 'Nodes and edges', queryWith: 'Cypher', strength: 'Deep relationships', tradeoff: 'Niche for simple data', engines: 'Neo4j · Neptune', what: 'Data is nodes (people, products) joined by named relationships (FRIEND, BOUGHT). Queries walk the connections directly instead of joining tables.', useFor: ['Social networks', 'Recommendations', 'Fraud rings and dependency maps'], avoid: 'Simple lists or heavy aggregate reporting.' },
  { id: 'cass', type: 'Wide-column', tagline: 'Rows spread across many machines', lang: 'cql', shape: 'Partitioned rows', queryWith: 'CQL', strength: 'Massive write volume', tradeoff: 'Model around queries', engines: 'Cassandra · HBase', what: 'Rows are grouped into partitions by a key and spread across a ring of nodes. You design one table per query, so each read hits a single partition.', useFor: ['IoT and event logs', 'Messaging inboxes', 'Huge write-heavy workloads'], avoid: 'Ad-hoc queries, joins, or strong transactions.' },
  { id: 'ts', type: 'Time-series', tagline: 'Measurements over time', lang: 'tsql', shape: 'Timestamped points', queryWith: 'SQL + time functions', strength: 'Fast time windows', tradeoff: 'Narrow use case', engines: 'TimescaleDB · InfluxDB', what: 'Data is a stream of timestamped measurements. Storage is split into time chunks, so queries over a time window only touch the chunks they need.', useFor: ['Metrics and monitoring', 'Sensor readings', 'Prices and trading data'], avoid: 'Data that is updated in place a lot.' },
  { id: 'vec', type: 'Vector', tagline: 'Search by meaning', lang: 'vecsql', shape: 'Embeddings', queryWith: 'Similarity search', strength: 'Find similar things', tradeoff: 'Approximate results', engines: 'pgvector · Pinecone', what: 'Each item is stored as a list of numbers (an embedding) that captures its meaning. Queries find the nearest vectors, which means the most similar items.', useFor: ['Semantic search', 'AI chat over your documents (RAG)', 'Recommendations'], avoid: 'Exact lookups and transactional data.' },
  { id: 'es', type: 'Search engine', tagline: 'Full-text search and relevance', lang: 'esdsl', shape: 'Inverted index', queryWith: 'Query DSL (JSON)', strength: 'Relevance ranking', tradeoff: 'Not a source of truth', engines: 'Elasticsearch · OpenSearch', what: 'Text is broken into words and stored in an inverted index: word → documents. Searches score documents by relevance and can filter and count at the same time.', useFor: ['Site and product search', 'Log search', 'Autocomplete'], avoid: 'Being your only copy of the data, or transactions.' },
  { id: 'crdb', type: 'NewSQL', tagline: 'SQL that scales out', lang: 'crdbsql', shape: 'Distributed tables', queryWith: 'SQL', strength: 'Scale plus ACID', tradeoff: 'More latency per write', engines: 'CockroachDB · Spanner', what: 'Looks like a relational database, but tables are split into ranges spread over many nodes. Each write waits for a majority of replicas to agree (consensus).', useFor: ['Global apps that need SQL', 'Financial systems that must not lose data', 'Survive a whole region failing'], avoid: 'Small apps where one Postgres is plenty.' },
  { id: 'gis', type: 'Spatial', tagline: 'Places, shapes and distance', lang: 'gissql', shape: 'Points, lines, polygons', queryWith: 'Spatial SQL functions', strength: 'Distance and containment', tradeoff: 'Needs spatial indexes', engines: 'PostGIS · SpatiaLite', what: 'Columns hold geometry: points, lines and polygons. Functions answer questions like "what is within 2 km" or "which zone contains this point", using a spatial index.', useFor: ['Store finders and delivery zones', 'Ride-sharing and maps', 'Geofencing'], avoid: 'Data with no location.' },
].map(t => ({ ...t, clip: `videos/types/${t.id}.mp4`, poster: `videos/types/${t.id}.jpg` })) as DbType[]

const R = true
export const LANGS: Lang[] = [
  {
    id: 'sql', name: 'SQL', short: 'SQL', engine: 'pg', highlight: 'sql', style: 'Declarative: you describe the result, the planner decides how to get it.',
    summary: 'SQL reads like English sentences about tables: SELECT what you want, FROM which tables, WHERE some condition holds. The database works out the fastest way to answer.',
    ideas: ['SELECT … FROM … WHERE reads data', 'JOIN combines tables through keys', 'GROUP BY turns rows into totals', 'BEGIN … COMMIT makes several changes all-or-nothing'],
    examples: [
      { kind: 'read', title: 'Read every row', code: 'SELECT name, city\nFROM customers;', explain: 'Pick two columns from every row of the customers table.', runnable: R },
      { kind: 'filter', title: 'Filter and sort', code: 'SELECT name, price\nFROM products\nWHERE price < 60\nORDER BY price;', explain: 'Keep only cheap products, then sort them from cheapest up.', runnable: R },
      { kind: 'insert', title: 'Add a row', code: "INSERT INTO customers (name, city)\nVALUES ('Ivy', 'Dublin');", explain: 'Add a new customer. The id is filled in automatically.', runnable: R },
      { kind: 'update', title: 'Change rows', code: 'UPDATE products\nSET price = price * 0.9\nWHERE id = 12;', explain: 'Give the Monitor a 10% discount. Only rows matching WHERE change.', runnable: R },
      { kind: 'delete', title: 'Remove rows', code: 'DELETE FROM orders\nWHERE id = 107;', explain: 'Delete one order. Without WHERE, every row would go.', runnable: R },
      { kind: 'join', title: 'Join tables', code: 'SELECT c.name, p.name AS product, o.qty\nFROM orders o\nJOIN customers c ON c.id = o.cust_id\nJOIN products p ON p.id = o.prod_id;', explain: 'Each order only stores ids. JOIN follows them to show the customer and product names.', runnable: R },
      { kind: 'aggregate', title: 'Group and count', code: 'SELECT c.city, COUNT(*) AS orders\nFROM orders o\nJOIN customers c ON c.id = o.cust_id\nGROUP BY c.city\nORDER BY orders DESC;', explain: 'Turn many order rows into one row per city with a count.', runnable: R },
      { kind: 'index', title: 'Create an index', code: 'CREATE INDEX products_price_idx\nON products (price);', explain: 'Build a sorted lookup on price so filters on price stop reading the whole table.', runnable: R },
      { kind: 'transaction', title: 'All or nothing', code: 'BEGIN;\nUPDATE products SET stock = stock - 1 WHERE id = 10;\nINSERT INTO orders (cust_id, prod_id, qty)\nVALUES (3, 10, 1);\nCOMMIT;', explain: 'Take stock and record the order together. If anything fails, neither change is kept.', runnable: R },
    ],
  },
  {
    id: 'mql', name: 'MongoDB Query API', short: 'MQL', engine: 'mongo', highlight: 'mongo', style: 'Method calls with JSON filters: the query is itself a document.',
    summary: 'You call methods on a collection and describe what you want as a JSON object. { status: "pending" } means "status equals pending"; operators like $gt start with a dollar sign.',
    ideas: ['find(filter) reads documents', 'Dot paths like "customer.city" reach into nested fields', 'Operators: $gt, $in, $set, $inc, $push', 'aggregate([...]) runs a pipeline of stages'],
    examples: [
      { kind: 'read', title: 'Read every document', code: 'db.products.find({})', explain: 'An empty filter matches every document in the collection.', runnable: R },
      { kind: 'filter', title: 'Filter and sort', code: 'db.orders.find({ total: { $gte: 50 } })\n  .sort({ total: -1 })', explain: 'Orders worth 50 or more, biggest first. -1 means descending.', runnable: R },
      { kind: 'insert', title: 'Add a document', code: 'db.products.insertOne({\n  sku: "webcam", name: "Webcam",\n  price: 59, stock: 5, tags: ["video"]\n})', explain: 'No table definition needed: the document can have any fields.', runnable: R },
      { kind: 'update', title: 'Change a field', code: 'db.products.updateOne(\n  { sku: "mouse" },\n  { $inc: { stock: -1 } }\n)', explain: '$inc changes the number in place, safely, even with many users at once.', runnable: R },
      { kind: 'delete', title: 'Remove a document', code: 'db.orders.deleteOne({ _id: "o6" })', explain: 'Delete the first document that matches the filter.', runnable: R },
      { kind: 'join', title: 'Nested data instead of joins', code: 'db.orders.find({ "customer.name": "Ben" })', explain: 'The customer is stored inside each order, so a dot path finds Ben\'s orders without a join.', runnable: R },
      { kind: 'aggregate', title: 'Aggregation pipeline', code: 'db.orders.aggregate([\n  { $match: { status: { $ne: "cancelled" } } },\n  { $group: { _id: "$customer.city", revenue: { $sum: "$total" } } },\n  { $sort: { revenue: -1 } }\n])', explain: 'Documents flow through stages: filter, group into totals per city, then sort.', runnable: R },
      { kind: 'index', title: 'Create an index', code: 'db.orders.createIndex({ status: 1 })', explain: 'Index the status field so finding orders by status stops scanning every document.', runnable: R },
      { kind: 'transaction', title: 'Multi-document transaction', code: 'session.withTransaction(async () => {\n  await db.products.updateOne({ sku: "mouse" }, { $inc: { stock: -1 } }, { session })\n  await db.orders.insertOne({ sku: "mouse", qty: 1 }, { session })\n})', explain: 'One document is always updated atomically. Changing several together needs a transaction (on a replica set).' },
    ],
  },
  {
    id: 'redis', name: 'Redis commands and Lua', short: 'Redis + Lua', engine: 'redis', highlight: 'redis', style: 'One command per line: verb, key, arguments. Lua scripts bundle several into one atomic step.',
    summary: 'Every command names what to do and which key: GET a key, INCR a counter, ZADD to a sorted set. For logic that must not be interrupted, send a small Lua script with EVAL.',
    ideas: ['Commands work on one key at a time, in microseconds', 'The value type decides the commands: strings, hashes, lists, sorted sets', 'EX sets an expiry; the key deletes itself', 'EVAL runs a Lua script as one uninterruptible step'],
    examples: [
      { kind: 'read', title: 'Read by key', code: 'GET views:product:10', explain: 'Fetch the value stored under the key. There is no WHERE: you must know the key.', runnable: R },
      { kind: 'filter', title: 'Find keys by pattern', code: 'SCAN 0 MATCH session:*', explain: 'Walk the keys a few at a time and keep those that match the pattern.', runnable: R },
      { kind: 'insert', title: 'Store a record', code: 'HSET user:9 name Ivy city Dublin\nHGETALL user:9', explain: 'A hash is a small dictionary under one key, like one row.', runnable: R },
      { kind: 'update', title: 'Atomic counter', code: 'INCR views:product:10', explain: 'Add 1 in a single step. Two clients doing this at once can never lose a count.', runnable: R },
      { kind: 'delete', title: 'Delete and expire', code: 'SET otp:ivy 481920 EX 30\nDEL cart:ben', explain: 'EX 30 makes the key delete itself after 30 seconds; DEL removes a key now.', runnable: R },
      { kind: 'aggregate', title: 'Leaderboard', code: 'ZADD top:buyers 512 chen\nZREVRANGE top:buyers 0 2 WITHSCORES', explain: 'A sorted set keeps members ordered by score, so the top 3 is one quick read.', runnable: R },
      { kind: 'script', title: 'Lua: check, then buy', code: `EVAL "local stock = tonumber(redis.call('GET', KEYS[1]))\nif stock and stock > 0 then\n  redis.call('DECR', KEYS[1])\n  return 'bought'\nend\nreturn 'sold out'" 1 stock:keyboard`, explain: 'Read the stock and decrement it in one script. Nothing can sneak in between the check and the change.', runnable: R },
      { kind: 'script', title: 'Lua: rate limiter', code: `EVAL "local n = redis.call('INCR', KEYS[1])\nif n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end\nif n > tonumber(ARGV[2]) then return 'blocked' end\nreturn 'allowed'" 1 rate:ip:10.0.0.9 60 3`, explain: 'Allow 3 requests per 60 seconds per IP. KEYS holds key names, ARGV holds the other arguments.', runnable: R },
      { kind: 'transaction', title: 'MULTI and EXEC', code: 'MULTI\nDECR stock:keyboard\nRPUSH orders:ivy keyboard\nEXEC', explain: 'Queue several commands and run them back to back. Unlike SQL there is no rollback; Lua is often simpler.' },
    ],
  },
  {
    id: 'cypher', name: 'Cypher', short: 'Cypher', engine: 'neo', highlight: 'cypher', style: 'Pattern matching with ASCII art: (node)-[:RELATIONSHIP]->(node).',
    summary: 'You draw the shape you\'re looking for. (a:Person)-[:FRIEND]-(b) means "a person a who is friends with b". The database finds every place in the graph that fits the drawing.',
    ideas: ['Round brackets are nodes, square brackets are relationships', ':Label and :TYPE name what kind', 'MATCH finds, CREATE adds, SET changes, DELETE removes', 'More hops cost more paths, not bigger joins'],
    examples: [
      { kind: 'read', title: 'Read nodes', code: 'MATCH (p:Person)\nRETURN p.name, p.city', explain: 'Find every node labelled Person and return two properties.', runnable: R },
      { kind: 'filter', title: 'Filter with WHERE', code: 'MATCH (p:Product)\nWHERE p.price < 60\nRETURN p.name, p.price', explain: 'Keep only the cheaper products.', runnable: R },
      { kind: 'insert', title: 'Create a node', code: 'CREATE (n:Person {name: "Ivy", city: "Dublin"})', explain: 'Add a new person with two properties.', runnable: R },
      { kind: 'update', title: 'Change a property', code: 'MATCH (p:Person {name: "Ana"})\nSET p.city = "Porto"', explain: 'Find Ana and change her city.', runnable: R },
      { kind: 'delete', title: 'Delete a node', code: 'MATCH (e:Person {name: "Eli"})\nDETACH DELETE e', explain: 'DETACH removes Eli\'s relationships too, so nothing is left dangling.', runnable: R },
      { kind: 'join', title: 'Follow relationships', code: 'MATCH (a:Person {name: "Ana"})-[:FRIEND]-(f)-[:BOUGHT]->(p:Product)\nRETURN f.name AS friend, p.name AS product', explain: 'Two hops: from Ana to her friends, then to what they bought.', runnable: R },
      { kind: 'insert', title: 'Connect two nodes', code: 'MATCH (c:Person {name: "Chen"}), (m:Product {name: "Mouse"})\nCREATE (c)-[:BOUGHT]->(m)', explain: 'Find both ends, then draw the new relationship between them.', runnable: R },
      { kind: 'aggregate', title: 'Count paths', code: 'MATCH (p:Person)-[:BOUGHT]->(m:Product)\nRETURN count(*)', explain: 'How many purchases exist in the whole graph.', runnable: R },
      { kind: 'index', title: 'Create an index', code: 'CREATE INDEX person_name\nFOR (p:Person) ON (p.name)', explain: 'Lets MATCH (p:Person {name: …}) jump straight to the starting node.' },
    ],
  },
  {
    id: 'cql', name: 'Cassandra Query Language', short: 'CQL', engine: 'cass', highlight: 'sql', style: 'Looks like SQL, but every query must name the partition key.',
    summary: 'CQL borrows SQL\'s words, but the rules are different: no joins, and you design each table around one query. The partition key decides which nodes hold the data.',
    ideas: ['PRIMARY KEY ((partition), clustering) decides placement and order', 'Queries must filter by the partition key', 'Writes are upserts: INSERT and UPDATE do the same thing', 'CONSISTENCY ONE / QUORUM / ALL trades speed for safety'],
    examples: [
      { kind: 'schema', title: 'A table per query', code: 'CREATE TABLE readings_by_sensor (\n  sensor_id text, ts timestamp, value double,\n  PRIMARY KEY ((sensor_id), ts)\n) WITH CLUSTERING ORDER BY (ts DESC);', explain: 'All readings of one sensor live together, newest first.' },
      { kind: 'insert', title: 'Write with a TTL', code: "INSERT INTO readings_by_sensor (sensor_id, ts, value)\nVALUES ('s1', toTimestamp(now()), 21.5)\nUSING TTL 86400;", explain: 'The row expires on its own after one day.' },
      { kind: 'read', title: 'Read one partition', code: "SELECT ts, value FROM readings_by_sensor\nWHERE sensor_id = 's1' LIMIT 10;", explain: 'Goes straight to the nodes that own sensor s1.' },
      { kind: 'filter', title: 'Range inside a partition', code: "SELECT * FROM readings_by_sensor\nWHERE sensor_id = 's1'\n  AND ts > '2026-12-01';", explain: 'Clustering columns allow ranges, but only inside one partition.' },
      { kind: 'update', title: 'Update is an upsert', code: "UPDATE readings_by_sensor SET value = 22.0\nWHERE sensor_id = 's1' AND ts = '2026-12-10 10:00';", explain: 'If the row doesn\'t exist, this creates it.' },
      { kind: 'delete', title: 'Delete writes a tombstone', code: "DELETE FROM readings_by_sensor\nWHERE sensor_id = 's1' AND ts < '2026-11-01';", explain: 'Deletes are markers cleaned up later during compaction.' },
      { kind: 'special', title: 'Tune consistency', code: 'CONSISTENCY QUORUM;\nSELECT * FROM readings_by_sensor WHERE sensor_id = \'s1\';', explain: 'Wait for a majority of replicas to answer, not just one.' },
    ],
  },
  {
    id: 'tsql', name: 'SQL with time functions', short: 'Timescale SQL', engine: 'ts', highlight: 'sql', style: 'Plain PostgreSQL SQL plus functions for time buckets and data lifecycle.',
    summary: 'It\'s normal SQL, with extras for time: a hypertable splits data into time chunks, time_bucket() groups by minute, hour or day, and policies compress or drop old data automatically.',
    ideas: ['create_hypertable() turns a table into time chunks', 'time_bucket() groups readings into fixed windows', 'Continuous aggregates keep rollups up to date', 'Compression and retention policies manage old data'],
    examples: [
      { kind: 'schema', title: 'Make a hypertable', code: "CREATE TABLE metrics (ts timestamptz NOT NULL, sensor text, temp_c double precision);\nSELECT create_hypertable('metrics', 'ts');", explain: 'From now on, rows are stored in chunks by time.', runnable: R },
      { kind: 'insert', title: 'Insert readings', code: "INSERT INTO readings (ts, sensor, temp_c) VALUES\n  (now(), 'freezer', -18.2), (now(), 'lisbon-store', 19.4);", explain: 'Each row lands in the chunk for its timestamp.', runnable: R },
      { kind: 'read', title: 'Latest readings', code: "SELECT * FROM readings\nWHERE ts > now() - interval '1 hour'\nORDER BY ts DESC;", explain: 'Only the newest chunk is scanned.', runnable: R },
      { kind: 'aggregate', title: 'Group by time window', code: "SELECT time_bucket('6 hours', ts) AS bucket, sensor, round(avg(temp_c)::numeric, 1) AS avg_c\nFROM readings\nGROUP BY bucket, sensor\nORDER BY bucket;", explain: 'Average per 6-hour window and sensor, ready for a chart.', runnable: R },
      { kind: 'special', title: 'Continuous aggregate', code: "CREATE MATERIALIZED VIEW hourly WITH (timescaledb.continuous) AS\nSELECT time_bucket('1 hour', ts) AS h, sensor, avg(temp_c)\nFROM readings GROUP BY h, sensor;", explain: 'A rollup that refreshes itself as data arrives.' },
      { kind: 'delete', title: 'Drop old data', code: "SELECT drop_chunks('readings', older_than => INTERVAL '2 days');", explain: 'Whole old chunks are dropped, far faster than DELETE.', runnable: R },
      { kind: 'special', title: 'Keep 90 days', code: "SELECT add_retention_policy('readings', INTERVAL '90 days');", explain: 'A background job drops chunks once they are older than 90 days.', runnable: R },
    ],
  },
  {
    id: 'vecsql', name: 'SQL with vector operators', short: 'pgvector SQL', engine: 'vec', highlight: 'sql', style: 'SQL with a vector column type and distance operators.',
    summary: 'pgvector adds a vector type and distance operators to PostgreSQL. ORDER BY embedding <-> query LIMIT 5 means "the five most similar items".',
    ideas: ['vector(n) stores an embedding with n numbers', '<-> is distance, <=> is cosine distance', 'ORDER BY distance LIMIT k gives the k nearest', 'HNSW indexes make it fast, approximately'],
    examples: [
      { kind: 'schema', title: 'A vector column', code: 'CREATE TABLE docs (id serial PRIMARY KEY, title text, embedding vector(3));', explain: 'Real embeddings have hundreds of numbers; 3 keeps it readable, and lets you rotate them in 3D. The vector extension is already installed here.', runnable: R },
      { kind: 'insert', title: 'Store embeddings', code: "INSERT INTO items (name, price, embedding) VALUES\n  ('Trackball', 59, '[0.82,0.20,0.08]'), ('Earbuds', 49, '[0.15,0.10,0.88]');", explain: 'Similar things get similar numbers, so they land close together.', runnable: R },
      { kind: 'read', title: 'Nearest neighbours', code: "SELECT name FROM items\nORDER BY embedding <-> '[0.85,0.15,0.10]'\nLIMIT 3;", explain: 'The 3 items closest in meaning to the query vector.', runnable: R },
      { kind: 'filter', title: 'Filter plus similarity', code: "SELECT name, price FROM items\nWHERE price < 60\nORDER BY embedding <=> '[0.85,0.15,0.10]'\nLIMIT 5;", explain: 'Combine a normal filter with semantic ranking.', runnable: R },
      { kind: 'index', title: 'HNSW index', code: 'CREATE INDEX ON items\nUSING hnsw (embedding vector_cosine_ops);', explain: 'A layered graph of vectors that makes search fast, at a small cost in accuracy. It only helps queries that use the same distance (<=> here).', runnable: R },
    ],
  },
  {
    id: 'esdsl', name: 'Elasticsearch Query DSL', short: 'Query DSL', engine: 'es', highlight: 'mongo', style: 'JSON over HTTP: the query is a nested JSON object.',
    summary: 'You send JSON to REST endpoints. A match query searches analysed text and ranks results by relevance; bool combines must, should and filter clauses; aggs count things alongside the search.',
    ideas: ['match searches text, term matches exact values', 'bool combines clauses: must, should, filter', 'filter clauses skip scoring and are cached', 'aggs compute counts and stats with the search'],
    examples: [
      { kind: 'schema', title: 'Define a mapping', code: 'PUT /reviews\n{ "mappings": { "properties": {\n  "product": { "type": "keyword" },\n  "text": { "type": "text" }, "stars": { "type": "integer" } } } }', explain: 'text fields are split into words; keyword fields are matched exactly.' },
      { kind: 'insert', title: 'Index a document', code: 'POST /reviews/_doc\n{ "product": "mouse", "text": "quiet clicks, great battery", "stars": 5 }', explain: 'The text is broken into terms and added to the inverted index.' },
      { kind: 'read', title: 'Full-text search', code: 'GET /reviews/_search\n{ "query": { "match": { "text": "quiet battery" } } }', explain: 'Documents with both words score highest.' },
      { kind: 'filter', title: 'Search plus filters', code: 'GET /reviews/_search\n{ "query": { "bool": {\n  "must": { "match": { "text": "battery" } },\n  "filter": { "range": { "stars": { "gte": 4 } } } } } }', explain: 'Must affects the score; filter only narrows results.' },
      { kind: 'aggregate', title: 'Count by product', code: 'GET /reviews/_search\n{ "size": 0, "aggs": { "by_product": { "terms": { "field": "product" } } } }', explain: 'A bucket per product with how many reviews it has.' },
      { kind: 'update', title: 'Update by id', code: 'POST /reviews/_update/1\n{ "doc": { "stars": 4 } }', explain: 'Re-indexes the document with the new value.' },
    ],
  },
  {
    id: 'crdbsql', name: 'Distributed SQL', short: 'CockroachDB SQL', engine: 'crdb', highlight: 'sql', style: 'PostgreSQL-compatible SQL, with extras for ranges, regions and retries.',
    summary: 'You write ordinary SQL. Behind it, tables are split into ranges replicated across nodes, so a few extra commands let you see and control where data lives.',
    ideas: ['Random UUID keys spread writes across nodes', 'SHOW RANGES reveals how a table is split', 'AS OF SYSTEM TIME reads a slightly old, cheaper snapshot', 'Busy transactions may need a retry'],
    examples: [
      { kind: 'schema', title: 'Spread-out keys', code: 'CREATE TABLE orders (\n  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),\n  customer text, total decimal\n);', explain: 'Random ids avoid one node getting every new insert.' },
      { kind: 'insert', title: 'Upsert', code: "UPSERT INTO orders (id, customer, total)\nVALUES ('5f1c…', 'Ana', 25);", explain: 'Insert, or overwrite if the id already exists.' },
      { kind: 'read', title: 'Where data lives', code: 'SHOW RANGES FROM TABLE orders;', explain: 'Lists the ranges of the table and which nodes hold each one.' },
      { kind: 'special', title: 'Read an older snapshot', code: "SELECT count(*) FROM orders\nAS OF SYSTEM TIME '-10s';", explain: 'Reading 10 seconds in the past avoids waiting on current writers.' },
      { kind: 'transaction', title: 'Retry loop', code: 'BEGIN;\nSAVEPOINT cockroach_restart;\nUPDATE accounts SET balance = balance - 10 WHERE id = 1;\nRELEASE SAVEPOINT cockroach_restart;\nCOMMIT;', explain: 'If two transactions collide, the client rolls back to the savepoint and tries again.' },
    ],
  },
  {
    id: 'gissql', name: 'Spatial SQL', short: 'PostGIS SQL', engine: 'gis', highlight: 'sql', style: 'SQL with geometry types and ST_ functions.',
    summary: 'PostGIS adds geometry and geography types to PostgreSQL, plus hundreds of ST_ functions: distance, within, contains, intersects. A GiST index keeps these fast.',
    ideas: ['geography(Point) stores places on the earth', 'ST_DWithin finds things within a distance', 'ST_Contains tests if a shape holds a point', 'GiST indexes check bounding boxes first'],
    examples: [
      { kind: 'schema', title: 'A location column', code: 'CREATE TABLE stores (\n  id serial PRIMARY KEY, name text,\n  geom geography(Point, 4326)\n);', explain: 'Points are longitude and latitude on the globe.' },
      { kind: 'insert', title: 'Add a place', code: "INSERT INTO stores (name, geom)\nVALUES ('Baixa', ST_MakePoint(-9.14, 38.71));", explain: 'Longitude first, then latitude.' },
      { kind: 'filter', title: 'Within 2 km', code: 'SELECT name FROM stores\nWHERE ST_DWithin(geom, ST_MakePoint(-9.15, 38.72), 2000);', explain: 'Every store within 2,000 metres of a point.' },
      { kind: 'read', title: 'Nearest first', code: 'SELECT name, ST_Distance(geom, ST_MakePoint(-9.15, 38.72)) AS metres\nFROM stores ORDER BY metres LIMIT 3;', explain: 'The three closest stores and how far they are.' },
      { kind: 'special', title: 'Which zone?', code: 'SELECT z.name FROM delivery_zones z\nWHERE ST_Contains(z.area, ST_MakePoint(-9.15, 38.72)::geometry);', explain: 'Find the delivery zone polygon that contains the customer.' },
      { kind: 'index', title: 'Spatial index', code: 'CREATE INDEX stores_geom_idx\nON stores USING gist (geom);', explain: 'Lets distance and containment queries skip far-away rows.' },
    ],
  },
]

export const langOf = (id: string) => LANGS.find(l => l.id === id)!

/** Query-language videos, one per language with a chapter per query type. Added as they are rendered. */
export const LANG_VIDEOS: Partial<Record<string, { src: string; poster?: string; chapters: Chapter[] }>> = {}
