import type { CSSProperties, ReactNode } from 'react'

export const Icon = ({ n, style, title }: { n: string; style?: CSSProperties; title?: string }) => (
  <span className="ms-i" aria-hidden={title ? undefined : true} title={title} style={style}>{n}</span>
)

export const Panel = ({ title, kicker, right, children, glow, pad = true, style }: { title?: ReactNode; kicker?: string; right?: ReactNode; children: ReactNode; glow?: boolean; pad?: boolean; style?: CSSProperties }) => (
  <section className={'panel' + (glow ? ' glow' : '')} style={style}>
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

export function Tabs<T extends string>({
  items,
  value,
  onChange,
  right,
  style,
}: {
  items: TabItem<T>[]
  value: T
  onChange: (id: T) => void
  right?: ReactNode
  style?: CSSProperties
}) {
  return (
    <div className="subtabs" role="tablist" style={style}>
      <div className="subtabs-list">
        {items.map(it => {
          const active = it.id === value
          return (
            <button
              key={it.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={'subtab' + (active ? ' on' : '')}
              onClick={() => onChange(it.id)}
            >
              {it.icon && <Icon n={it.icon} style={{ fontSize: 17 }} />}
              <span>{it.label}</span>
              {it.badge !== undefined && it.badge !== null && <span className="subtab-badge">{it.badge}</span>}
            </button>
          )
        })}
      </div>
      {right && <div className="row">{right}</div>}
    </div>
  )
}

export const Metric = ({ label, value, small, keyM, icon }: { label: string; value: ReactNode; small?: boolean; keyM?: boolean; icon?: string }) => (
  <div className={'metric' + (keyM ? ' key' : '')}>
    <div className="l">{icon && <Icon n={icon} style={{ fontSize: 15 }} />}{label}</div>
    <div className={'v' + (small ? ' small' : '')}>{value}</div>
  </div>
)

export const Sim = ({ children = 'simulated' }: { children?: ReactNode }) => <span className="sim" title="The mockup simulates this. The real app reads it from the database.">{children}</span>

export const LiveBadge = ({ label = 'PostgreSQL live' }: { label?: string }) => (
  <span className="live-pill mono"><span className="live-dot" />{label}</span>
)

export const Legend = () => (
  <div className="legend">
    <span><i style={{ background: 'var(--hl-scan)', border: '1px solid var(--line2)' }} />scanned</span>
    <span><i style={{ background: 'var(--hl-read)' }} />read</span>
    <span><i style={{ background: 'var(--hl-write)' }} />inserted</span>
    <span><i style={{ background: 'var(--hl-update)' }} />updated</span>
    <span><i style={{ background: 'var(--hl-delete)' }} />deleted</span>
    <span><i style={{ background: 'var(--hl-lock)', boxShadow: 'inset 3px 0 0 var(--coral)' }} />locked</span>
    <span title="Enforced by the database"><svg width="18" height="8" aria-hidden="true"><line x1="1" y1="4" x2="17" y2="4" stroke="var(--sky)" strokeWidth="1.5" /></svg>foreign key</span>
    <span title="A stored value that names another record; your app follows it, the database doesn't enforce it"><svg width="18" height="8" aria-hidden="true"><line x1="1" y1="4" x2="17" y2="4" stroke="var(--sky)" strokeWidth="1.5" strokeDasharray="4 3" /></svg>reference</span>
  </div>
)

export const ResultTable = ({ columns, rows }: { columns: string[]; rows: any[][] }) => (
  <div className="result">
    <table className="grid">
      <thead><tr>{columns.map((c, i) => <th key={i}>{c}</th>)}</tr></thead>
      <tbody>{rows.map((r, i) => <tr key={i}>{r.map((v, j) => <td key={j} style={{ whiteSpace: String(v).length > 60 ? 'normal' : 'nowrap', wordBreak: 'break-word' }}>{v === null || v === undefined ? <span className="faint">null</span> : String(v)}</td>)}</tr>)}</tbody>
    </table>
  </div>
)
