import type { EngineId, MockEngine } from '../types'
import { PgEngine } from './mock/pg'
import { MongoEngine } from './mock/mongo'
import { RedisEngine } from './mock/redis'
import { NeoEngine } from './mock/neo'

export interface EngineInfo { id: EngineId; type: string; engine: string; color: string; mvp: boolean; phase?: string; blurb: string; preview?: string }

// Order and colours follow the "Database types" video.
export const ENGINES: EngineInfo[] = [
  { id: 'pg', type: 'Relational', engine: 'PostgreSQL', color: 'var(--mint)', mvp: true, blurb: 'Tables, joins, constraints and ACID transactions' },
  { id: 'mongo', type: 'Document', engine: 'MongoDB', color: 'var(--sky)', mvp: true, blurb: 'Flexible JSON documents with nested fields' },
  { id: 'redis', type: 'Key-value', engine: 'Redis', color: 'var(--gold)', mvp: true, blurb: 'In-memory keys with O(1) lookups and TTLs' },
  { id: 'neo', type: 'Graph', engine: 'Neo4j', color: 'var(--lilac)', mvp: true, blurb: 'Nodes and relationships you traverse directly' },
  { id: 'cass', type: 'Wide-column', engine: 'Cassandra', color: 'var(--mint)', mvp: false, phase: 'Phase 3', blurb: 'Partitioned rows on a ring of nodes', preview: 'Watch a write go to the coordinator node and replicate to two others, tune consistency levels (ONE, QUORUM, ALL), and see a read pick the fastest replica. Timings come from TRACING ON.' },
  { id: 'ts', type: 'Time-series', engine: 'TimescaleDB', color: 'var(--sky)', mvp: false, phase: 'Phase 2', blurb: 'Hypertables split into time chunks', preview: 'A sensor_readings hypertable. Inserts land in the newest chunk, and a time_bucket() query scans only the chunks it needs. Compression and retention policies are visible per chunk.' },
  { id: 'vec', type: 'Vector', engine: 'pgvector', color: 'var(--gold)', mvp: false, phase: 'Phase 2', blurb: 'Embeddings and nearest-neighbour search', preview: 'Product embeddings with an HNSW index. A similarity query hops down the graph layers toward the closest vectors, and you compare exact vs approximate recall and time.' },
  { id: 'es', type: 'Search engine', engine: 'Elasticsearch', color: 'var(--lilac)', mvp: false, phase: 'Phase 3', blurb: 'Inverted index and relevance scoring', preview: 'Product reviews in an inverted index. A match query looks up each term, scores documents with BM25 and merges results from shards. Timings come from the profile API.' },
  { id: 'crdb', type: 'NewSQL', engine: 'CockroachDB', color: 'var(--mint)', mvp: false, phase: 'Phase 3', blurb: 'Distributed SQL with Raft consensus', preview: 'The shop tables split into ranges across 3 nodes. A write waits for a Raft quorum before it commits, and contending transactions retry automatically.' },
  { id: 'gis', type: 'Spatial', engine: 'PostGIS', color: 'var(--sky)', mvp: false, phase: 'Phase 2', blurb: 'Geometries, distances and spatial indexes', preview: 'Stores and delivery zones on a map. ST_DWithin uses a GiST index to find stores near a point, and the map highlights the bounding boxes the index checked.' },
]
export const info = (id: EngineId) => ENGINES.find(e => e.id === id)!

export const pg = new PgEngine()
export const engines: Partial<Record<EngineId, MockEngine>> = {
  pg,
  mongo: new MongoEngine(),
  redis: new RedisEngine(),
  neo: new NeoEngine(),
}
