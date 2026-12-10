import { useEffect, useRef, useState } from 'react'
import type { Chapter } from './content'
import { Icon } from '../ui'

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`

export function VideoPlayer({ src, poster, chapters = [], title, onChapter }: { src: string; poster?: string; chapters?: Chapter[]; title: string; onChapter?(i: number): void }) {
  const v = useRef<HTMLVideoElement>(null)
  const [t, setT] = useState(0)
  const [rate, setRate] = useState(1)
  const cur = chapters.reduce((a, c, i) => (t >= c.t ? i : a), 0)
  useEffect(() => { setT(0) }, [src])
  useEffect(() => { if (v.current) v.current.playbackRate = rate }, [rate, src])
  useEffect(() => { onChapter?.(cur) }, [cur])
  const seek = (s: number) => { const el = v.current; if (!el) return; el.currentTime = s + 0.05; el.play().catch(() => {}) }
  return (
    <div className="player">
      <video ref={v} key={src} src={src} poster={poster} controls preload="metadata" playsInline aria-label={title} onTimeUpdate={e => setT((e.target as HTMLVideoElement).currentTime)} />
      <div className="player-bar">
        <div className="row" style={{ gap: 6, flex: 1, minWidth: 0 }}>
          {chapters.map((c, i) => (
            <button key={i} className={'chap' + (i === cur ? ' on' : '')} onClick={() => seek(c.t)} title={`Jump to ${c.label}`}>
              <span className="mono faint">{fmt(c.t)}</span>{c.label}
            </button>
          ))}
        </div>
        <div className="seg" aria-label="Playback speed">{[0.75, 1, 1.25, 1.5].map(r => <button key={r} className={rate === r ? 'on' : ''} onClick={() => setRate(r)}>{r}×</button>)}</div>
      </div>
    </div>
  )
}

export function VideoPlaceholder({ title, chapters }: { title: string; chapters: string[] }) {
  return (
    <div className="player placeholder">
      <div className="ph-screen">
        <Icon n="movie" style={{ fontSize: 40, color: 'var(--lilac)' }} />
        <div style={{ fontSize: 18, fontWeight: 600 }}>{title}</div>
        <div className="muted" style={{ fontSize: 13, maxWidth: 460, textAlign: 'center' }}>A video for this language is planned. It will walk through every query type below, with a chapter for each. Until then, run the examples to see each one in action.</div>
      </div>
      <div className="player-bar"><div className="row" style={{ gap: 6 }}>{chapters.map(c => <span key={c} className="chap" style={{ cursor: 'default' }}>{c}</span>)}</div></div>
    </div>
  )
}
