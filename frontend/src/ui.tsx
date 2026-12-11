import type { CSSProperties, ReactNode } from 'react'
import s from './ui.module.scss'

/** Join class names, skipping falsy ones. */
export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ')

/** Pass data-driven values (a colour from data, a measured width) as CSS custom properties. */
export const cssVars = (v: Record<string, string | number>) => v as CSSProperties

export type IconSize = 13 | 14 | 15 | 16 | 17 | 18 | 20 | 22 | 24 | 40
export type Tone = 'lilac' | 'violet' | 'mint' | 'coral' | 'gold' | 'sky' | 'faint' | 'muted'
const toneClass: Record<Tone, string> = { lilac: s.tLilac, violet: s.tViolet, mint: s.tMint, coral: s.tCoral, gold: s.tGold, sky: s.tSky, faint: s.tFaint, muted: s.tMuted }

export const Icon = ({ n, size, tone, className, title }: { n: string; size?: IconSize; tone?: Tone; className?: string; title?: string }) => (
  <span className={cx('ms-i', size && s[`s${size}`], tone && toneClass[tone], className)} aria-hidden={title ? undefined : true} title={title}>{n}</span>
)

export const Panel = ({ title, kicker, right, children, glow, pad = true, className }: { title?: ReactNode; kicker?: string; right?: ReactNode; children: ReactNode; glow?: boolean; pad?: boolean; className?: string }) => (
  <section className={cx('panel', glow && 'glow', className)}>
    {(title || right || kicker) && (
      <div className="ph">
        {kicker && <span className="kicker">{kicker}</span>}
        {title && <h3>{title}</h3>}
        <span className="grow" />
        {right}
      </div>
    )}
    {pad ? <div className="pb">{children}</div> : children}
  </section>
)

export interface TabItem<T extends string = string> {
  id: T
  label: ReactNode
  icon?: string
  badge?: ReactNode
}

export function Tabs<T extends string>({ items, value, onChange, right, className }: {
  items: TabItem<T>[]
  value: T
  onChange: (id: T) => void
  right?: ReactNode
  className?: string
}) {
  return (
    <div className={cx(s.subtabs, className)} role="tablist">
      <div className={s.subtabsList}>
        {items.map(it => {
          const active = it.id === value
          return (
            <button key={it.id} type="button" role="tab" aria-selected={active} className={cx(s.subtab, active && 'on')} onClick={() => onChange(it.id)}>
              {it.icon && <Icon n={it.icon} size={17} />}
              <span>{it.label}</span>
              {it.badge !== undefined && it.badge !== null && <span className={s.subtabBadge}>{it.badge}</span>}
            </button>
          )
        })}
      </div>
      {right && <div className="row">{right}</div>}
    </div>
  )
}

export const Metric = ({ label, value, small, keyM, icon }: { label: string; value: ReactNode; small?: boolean; keyM?: boolean; icon?: string }) => (
  <div className={cx('metric', keyM && 'key')}>
    <div className="l">{icon && <Icon n={icon} size={15} />}{label}</div>
    <div className={cx('v', small && 'small')}>{value}</div>
  </div>
)

export const Sim = ({ children = 'simulated' }: { children?: ReactNode }) => <span className={s.sim} title="The mockup simulates this. The real app reads it from the database.">{children}</span>

export const LiveBadge = ({ label = 'PostgreSQL live' }: { label?: string }) => (
  <span className={s.livePill}><span className={s.liveDot} />{label}</span>
)

export const Legend = () => (
  <div className="legend">
    <span><i className={s.swScan} />scanned</span>
    <span><i className={s.swRead} />read</span>
    <span><i className={s.swWrite} />inserted</span>
    <span><i className={s.swUpdate} />updated</span>
    <span><i className={s.swDelete} />deleted</span>
    <span><i className={s.swLock} />locked</span>
    <span title="Enforced by the database"><svg width="18" height="8" aria-hidden="true"><line x1="1" y1="4" x2="17" y2="4" className={s.line} /></svg>foreign key</span>
    <span title="A stored value that names another record; your app follows it, the database doesn't enforce it"><svg width="18" height="8" aria-hidden="true"><line x1="1" y1="4" x2="17" y2="4" className={cx(s.line, s.dashed)} /></svg>reference</span>
  </div>
)

export const ResultTable = ({ columns, rows }: { columns: string[]; rows: any[][] }) => (
  <div className="result">
    <table className="grid">
      <thead><tr>{columns.map((c, i) => <th key={i}>{c}</th>)}</tr></thead>
      <tbody>{rows.map((r, i) => <tr key={i}>{r.map((v, j) => <td key={j} className={String(v).length > 60 ? 'wrap' : undefined}>{v === null || v === undefined ? <span className="faint">null</span> : String(v)}</td>)}</tr>)}</tbody>
    </table>
  </div>
)
