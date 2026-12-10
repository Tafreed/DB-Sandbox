import { AnimatePresence, motion } from 'framer-motion'
import { useStore } from '../store'
import { info } from '../data/engines'
import { plainStep, plainSummary, type Acid, type Plain } from './narrate'
import { Icon, Panel } from '../ui'

const ACID_TIP: Record<Acid, string> = {
  Atomicity: 'All or nothing: a change happens completely or not at all.',
  Consistency: 'The data always follows the rules: keys, constraints, references.',
  Isolation: 'Transactions running at the same time don\'t trip over each other.',
  Durability: 'Once it says "committed", the change survives a crash.',
}

export const AcidChips = ({ acid }: { acid?: Acid[] }) =>
  acid?.length ? (
    <div className="row" style={{ gap: 6, marginTop: 8 }}>
      {acid.map(a => <span key={a} className="acid" title={ACID_TIP[a]}><b>{a[0]}</b>{a.slice(1)}</span>)}
    </div>
  ) : null

/** A list of plain-language lines, newest highlighted. */
export function PlainList({ items, empty, now }: { items: Plain[]; empty: string; now?: number }) {
  if (!items.length) return <div className="empty" style={{ padding: 14 }}>{empty}</div>
  return (
    <ol className="plain">
      <AnimatePresence initial={false}>
        {items.map((p, i) => (
          <motion.li key={i} className={i === (now ?? items.length - 1) ? 'cur' : ''} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }}>
            <span className="n">{i + 1}</span>
            <div>{p.text}<AcidChips acid={p.acid} /></div>
          </motion.li>
        ))}
      </AnimatePresence>
    </ol>
  )
}

export function PlainWords({ bare = false }: { bare?: boolean }) {
  const { steps, metrics, error, running, engine, history } = useStore()
  const kind = (l: string) => (l.startsWith('Index Scan') ? 'ix' : l.startsWith('Expand') ? 'ex' : '')
  const items = steps.map((s, i) => plainStep(s.label, s.detail, !!kind(s.label) && steps.slice(0, i).some(x => kind(x.label) === kind(s.label))))
  const cur = steps.findIndex(s => s.state === 'cur')
  const finished = !running && (metrics || error) && steps.length > 0
  const summary = finished ? plainSummary({
    engine: info(engine).engine,
    query: history[0]?.query ?? '',
    total: steps.reduce((a, s) => a + s.ms, 0),
    examined: metrics?.examined ?? 0,
    out: metrics?.out ?? 0,
    locks: metrics?.locks ?? '',
    error,
    labels: steps.map(s => s.label),
  }) : null

  const body = (
    <>
      {summary && (
        <motion.div className={'inshort' + (error ? ' bad' : '')} initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
          <div className="kicker" style={{ marginBottom: 4 }}>{error ? 'What went wrong' : 'In short'}</div>
          {summary.text}
          <AcidChips acid={summary.acid} />
        </motion.div>
      )}
      <PlainList items={items} now={cur >= 0 ? cur : undefined} empty="Run a query and each step is explained here in everyday language, as it happens." />
    </>
  )
  if (bare) return body
  return (
    <Panel kicker="explained" title="In plain words" right={<Icon n="record_voice_over" style={{ color: 'var(--lilac)' }} />}>
      {body}
    </Panel>
  )
}
