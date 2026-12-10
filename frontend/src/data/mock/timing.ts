// Timing model for the simulated engines. Shapes follow real behaviour
// (sequential scans grow with rows, index lookups grow with log n, durable
// commits are dominated by fsync) but the numbers are not measurements.
export const jitter = (ms: number, p = 0.15) => +(ms * (1 + (Math.random() * 2 - 1) * p)).toFixed(3)

export const T = {
  plan: () => jitter(0.08),
  seq: (n: number) => jitter(0.012 + n * 0.00018),
  idx: (n: number) => jitter(0.015 + Math.log2(n + 2) * 0.002),
  join: (n: number) => jitter(0.01 + n * 0.0004),
  sort: (n: number) => jitter(0.01 + n * 0.0003),
  agg: (n: number) => jitter(0.01 + n * 0.0002),
  heapWrite: () => jitter(0.03),
  idxWrite: () => jitter(0.012),
  fk: () => jitter(0.02),
  lock: () => jitter(0.008),
  wal: () => jitter(1.1, 0.3),
  build: (n: number) => jitter(0.2 + n * 0.0006),
  journal: () => jitter(0.85, 0.3),
  redis: () => jitter(0.006, 0.4),
  hop: (n: number) => jitter(0.01 + n * 0.004),
}

export const fmtMs = (ms: number) => (ms < 1 ? ms.toFixed(3) : ms < 100 ? ms.toFixed(2) : ms.toFixed(0)) + ' ms'
