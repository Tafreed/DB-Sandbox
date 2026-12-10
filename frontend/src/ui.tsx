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

export const Metric = ({ label, value, small, keyM, icon }: { label: string; value: ReactNode; small?: boolean; keyM?: boolean; icon?: string }) => (
  <div className={'metric' + (keyM ? ' key' : '')}>
    <div className="l">{icon && <Icon n={icon} style={{ fontSize: 15 }} />}{label}</div>
    <div className={'v' + (small ? ' small' : '')}>{value}</div>
  </div>
)

export const Sim = ({ children = 'simulated' }: { children?: ReactNode }) => <span className="sim" title="The mockup simulates this. The real app reads it from the database.">{children}</span>

export const Legend = () => (
  <div className="legend">
    <span><i style={{ background: 'var(--hl-scan)', border: '1px solid var(--line2)' }} />scanned</span>
    <span><i style={{ background: 'var(--hl-read)' }} />read</span>
    <span><i style={{ background: 'var(--hl-write)' }} />inserted</span>
    <span><i style={{ background: 'var(--hl-update)' }} />updated</span>
    <span><i style={{ background: 'var(--hl-delete)' }} />deleted</span>
    <span><i style={{ background: 'var(--hl-lock)', boxShadow: 'inset 3px 0 0 var(--coral)' }} />locked</span>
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
