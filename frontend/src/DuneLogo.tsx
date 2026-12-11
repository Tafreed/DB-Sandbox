import { useId } from 'react'
import css from './DuneLogo.module.scss'

// The "Data dune" logo: a sand dune built from data cells, with the top grain
// lifted off because it's being queried. One geometry, two outputs:
//  - <DuneLogo/> draws it inline, colored by the theme's CSS variables.
//  - duneFaviconSvg() writes it as an SVG string with the current colors, for the tab icon.
// public/favicon.svg is the same drawing in the default (Violet night) colors,
// used before the app starts and as the fallback.

type Cell = { x: number; y: number; size: number; rot?: [number, number, number]; tone: 'r1' | 'r2' | 'r3' | 'grain' | 'dust' }
const C = 40
const row = (y: number, x0: number, n: number, tone: Cell['tone']): Cell[] => Array.from({ length: n }, (_, i) => ({ x: x0 + i * 46, y, size: C, tone }))
const CELLS: Cell[] = [
  ...row(360, 80, 8, 'r1'),
  ...row(314, 172, 5, 'r2'),
  ...row(268, 264, 2, 'r3'),
  { x: 310, y: 222, size: C, tone: 'r3' },
  { x: 276, y: 140, size: C, rot: [18, 296, 160], tone: 'grain' },
  { x: 214, y: 104, size: 24, rot: [-12, 226, 116], tone: 'dust' },
]
const rx = (c: Cell) => (c.size === C ? 9 : 6)
const tf = (c: Cell) => (c.rot ? `rotate(${c.rot.join(' ')})` : undefined)

export function DuneLogo({ className, title }: { className?: string; title?: string }) {
  const id = useId().replace(/:/g, '')
  return (
    <svg className={className} viewBox="0 0 512 512" role={title ? 'img' : undefined} aria-hidden={title ? undefined : true} aria-label={title}>
      <defs>
        <linearGradient id={`dune-bg-${id}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" className={css.bgFrom} /><stop offset="1" className={css.bgTo} />
        </linearGradient>
      </defs>
      <rect width="512" height="512" rx="112" fill={`url(#dune-bg-${id})`} />
      {CELLS.map((c, i) => <rect key={i} x={c.x} y={c.y} width={c.size} height={c.size} rx={rx(c)} transform={tf(c)} className={css[c.tone]} />)}
    </svg>
  )
}

// ---- tab icon ---------------------------------------------------------------

const hex = (v: string) => { const m = /^#([0-9a-f]{6})$/i.exec(v.trim()); return m ? [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16)) : null }
/** Mix two #rrggbb colors like CSS color-mix(in srgb, a p%, b). */
const mix = (a: string, b: string, p: number) => {
  const x = hex(a), y = hex(b)
  if (!x || !y) return a
  return '#' + x.map((v, i) => Math.round(v * p + y[i] * (1 - p)).toString(16).padStart(2, '0')).join('')
}

/** The logo as an SVG string in the theme currently applied to <html>. */
export function duneFaviconSvg(): string {
  const cs = getComputedStyle(document.documentElement)
  const v = (n: string, fb: string) => cs.getPropertyValue(n).trim() || fb
  const bg0 = v('--bg0', '#07060B'), bg2 = v('--bg2', '#1B0D25'), violet = v('--violet', '#A76AFF'), lilac = v('--lilac', '#C19BFF'), mint = v('--mint', '#49C5AA')
  const fill: Record<Cell['tone'], string> = { r1: mix(violet, bg0, 0.65), r2: violet, r3: lilac, grain: mint, dust: mint }
  const cells = CELLS.map(c => `<rect x="${c.x}" y="${c.y}" width="${c.size}" height="${c.size}" rx="${rx(c)}" fill="${fill[c.tone]}"${c.tone === 'dust' ? ' fill-opacity=".55"' : ''}${c.rot ? ` transform="rotate(${c.rot.join(' ')})"` : ''}/>`).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${bg2}"/><stop offset="1" stop-color="${bg0}"/></linearGradient></defs><rect width="512" height="512" rx="112" fill="url(#bg)"/>${cells}</svg>`
}

/** Point the tab icon at the logo in the current theme's colors. */
export function applyThemedFavicon() {
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
  if (link) link.href = 'data:image/svg+xml,' + encodeURIComponent(duneFaviconSvg())
}
