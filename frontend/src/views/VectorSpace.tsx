import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import type { VectorsViz } from '../types'
import { useStore } from '../store'
import { Icon, cssVars, cx } from '../ui'
import css from './VectorSpace.module.scss'

// A three.js picture of an embedding column. Up to 3 dimensions it is interactive:
// drag to rotate, scroll or pinch to zoom, double-click to reset, hover for details.
// Above 3 dimensions it shows the first three as a still picture you can't move.

const HOME = new THREE.Vector3(1.45, 1.05, 1.65)
const CENTER = new THREE.Vector3(0.5, 0.45, 0.5)

function cssColor(name: string, fallback: string) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return new THREE.Color(v || fallback)
}

/** A text label as a sprite that always faces the camera. */
function textSprite(text: string, color: string, size = 0.05) {
  const c = document.createElement('canvas')
  const ctx = c.getContext('2d')!
  const font = '500 44px "IBM Plex Mono", ui-monospace, monospace'
  ctx.font = font
  c.width = Math.ceil(ctx.measureText(text).width) + 16
  c.height = 60
  ctx.font = font
  ctx.fillStyle = color
  ctx.textBaseline = 'middle'
  ctx.fillText(text, 8, 31)
  const tex = new THREE.CanvasTexture(c)
  tex.colorSpace = THREE.SRGBColorSpace
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }))
  sprite.scale.set((size * c.width) / c.height, size, 1)
  return sprite
}

function disposeTree(obj: THREE.Object3D) {
  obj.traverse(o => {
    const m = o as THREE.Mesh
    m.geometry?.dispose?.()
    const mats = Array.isArray(m.material) ? m.material : m.material ? [m.material] : []
    for (const mat of mats) { (mat as any).map?.dispose?.(); mat.dispose() }
  })
}

export function VectorSpace({ viz }: { viz: VectorsViz }) {
  const host = useRef<HTMLDivElement>(null)
  const palette = useStore(s => s.palette)
  const interactive = viz.dims <= 3
  const [tip, setTip] = useState<{ x: number; y: number; label: string; vec: number[] } | null>(null)
  const api = useRef<{ reset(): void } | null>(null)

  useEffect(() => {
    const el = host.current
    if (!el) return
    const css3 = (n: string, fb: string) => cssColor(n, fb)
    const ink = getComputedStyle(document.documentElement).getPropertyValue('--muted').trim() || '#c2b8cf'
    const inkStrong = getComputedStyle(document.documentElement).getPropertyValue('--ink').trim() || '#f0f4f3'

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: !interactive })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.setSize(el.clientWidth, el.clientHeight)
    el.appendChild(renderer.domElement)

    const scene = new THREE.Scene()
    const camera = new THREE.PerspectiveCamera(42, el.clientWidth / el.clientHeight, 0.05, 50)
    camera.position.copy(HOME)
    camera.lookAt(CENTER)
    scene.add(new THREE.AmbientLight(0xffffff, 0.75))
    const sun = new THREE.DirectionalLight(0xffffff, 1.1)
    sun.position.set(2, 3, 2)
    scene.add(sun)

    // map each used dimension to 0..1 so any value range fits the cube
    const used = Math.min(3, Math.max(1, viz.dims))
    const all = [...viz.points.map(p => p.vec), ...(viz.query ? [viz.query] : [])]
    const lo = [0, 1, 2].map(i => Math.min(...all.map(v => v[i] ?? 0)))
    const hi = [0, 1, 2].map(i => Math.max(...all.map(v => v[i] ?? 0)))
    const norm = (v: number[]) => new THREE.Vector3(
      ...[0, 1, 2].map(i => (i >= used ? 0.5 : hi[i] - lo[i] < 1e-9 ? 0.5 : 0.05 + 0.9 * (((v[i] ?? 0) - lo[i]) / (hi[i] - lo[i])))) as [number, number, number],
    )

    const content = new THREE.Group()
    scene.add(content)

    // cube frame, floor grid and axes
    const frame = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)), new THREE.LineBasicMaterial({ color: css3('--line2', '#444'), transparent: true, opacity: 0.55 }))
    frame.position.set(0.5, 0.5, 0.5)
    content.add(frame)
    const grid = new THREE.GridHelper(1, 10, css3('--faint', '#666'), css3('--faint', '#666'))
    ;(grid.material as THREE.Material).transparent = true
    ;(grid.material as THREE.Material).opacity = 0.22
    grid.position.set(0.5, 0, 0.5)
    content.add(grid)
    const axisColors = [css3('--coral', '#ff735c'), css3('--mint', '#49c5aa'), css3('--sky', '#9bc1f0')]
    const axisEnds = [new THREE.Vector3(1.12, 0, 0), new THREE.Vector3(0, 1.12, 0), new THREE.Vector3(0, 0, 1.12)]
    axisEnds.forEach((end, i) => {
      if (i >= used) return
      content.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), end]), new THREE.LineBasicMaterial({ color: axisColors[i] })))
      const label = textSprite(`dim ${i + 1}`, `#${axisColors[i].getHexString()}`, 0.045)
      label.position.copy(end).multiplyScalar(1.04)
      content.add(label)
    })

    // points
    const near = new Map((viz.nearest ?? []).map((id, i) => [String(id), i + 1]))
    const sphere = new THREE.SphereGeometry(0.026, 24, 16)
    const base = new THREE.MeshStandardMaterial({ color: css3('--lilac', '#c19bff'), roughness: 0.4, metalness: 0.1 })
    const hot = new THREE.MeshStandardMaterial({ color: css3('--mint', '#49c5aa'), roughness: 0.35, metalness: 0.1, emissive: css3('--mint', '#49c5aa'), emissiveIntensity: 0.25 })
    const pickable: THREE.Mesh[] = []
    for (const p of viz.points) {
      const rank = near.get(String(p.id))
      const m = new THREE.Mesh(sphere, rank ? hot : base)
      m.position.copy(norm(p.vec))
      m.userData = { label: p.label, vec: p.vec }
      content.add(m)
      pickable.push(m)
      const s = textSprite(rank ? `${rank}  ${p.label}` : p.label, rank ? inkStrong : ink, 0.048)
      s.position.copy(m.position).add(new THREE.Vector3(0, 0.055, 0))
      content.add(s)
      // drop line to the floor, so depth is easier to read
      content.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([m.position.clone(), new THREE.Vector3(m.position.x, 0, m.position.z)]), new THREE.LineBasicMaterial({ color: css3('--line2', '#555'), transparent: true, opacity: 0.5 })))
    }

    // query vector and lines to its nearest neighbours
    let grow: { lines: THREE.Line[]; star: THREE.Mesh; start: number } | null = null
    if (viz.query) {
      const q = norm(viz.query)
      const star = new THREE.Mesh(new THREE.OctahedronGeometry(0.045), new THREE.MeshStandardMaterial({ color: css3('--coral', '#ff735c'), emissive: css3('--coral', '#ff735c'), emissiveIntensity: 0.35, roughness: 0.3 }))
      star.position.copy(q)
      star.userData = { label: 'query vector', vec: viz.query }
      content.add(star)
      pickable.push(star)
      const ql = textSprite('query', `#${css3('--coral', '#ff735c').getHexString()}`, 0.045)
      ql.position.copy(q).add(new THREE.Vector3(0, 0.07, 0))
      content.add(ql)
      const lines: THREE.Line[] = []
      for (const p of viz.points) {
        if (!near.has(String(p.id))) continue
        const g = new THREE.BufferGeometry().setFromPoints([q, norm(p.vec)])
        const line = new THREE.Line(g, new THREE.LineBasicMaterial({ color: css3('--mint', '#49c5aa'), transparent: true, opacity: 0.9 }))
        content.add(line)
        lines.push(line)
      }
      grow = { lines, star, start: performance.now() }
    }

    const controls = new OrbitControls(camera, renderer.domElement)
    controls.target.copy(CENTER)
    controls.enableDamping = true
    controls.enablePan = false
    controls.minDistance = 0.7
    controls.maxDistance = 5
    controls.enabled = interactive
    controls.update()

    const reset = () => { camera.position.copy(HOME); controls.target.copy(CENTER); controls.update() }
    api.current = { reset }

    const ray = new THREE.Raycaster()
    const mouse = new THREE.Vector2()
    const onMove = (e: PointerEvent) => {
      if (!interactive) return
      const r = renderer.domElement.getBoundingClientRect()
      mouse.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1)
      ray.setFromCamera(mouse, camera)
      const hit = ray.intersectObjects(pickable, false)[0]
      setTip(hit ? { x: e.clientX - r.left, y: e.clientY - r.top, label: hit.object.userData.label, vec: hit.object.userData.vec } : null)
      renderer.domElement.style.cursor = hit ? 'pointer' : 'grab'
    }
    const onLeave = () => setTip(null)
    renderer.domElement.addEventListener('pointermove', onMove)
    renderer.domElement.addEventListener('pointerleave', onLeave)
    renderer.domElement.addEventListener('dblclick', reset)

    let raf = 0
    const draw = () => {
      if (grow) {
        const t = Math.min(1, (performance.now() - grow.start) / 650)
        const e = 1 - (1 - t) ** 3
        grow.star.scale.setScalar(0.4 + 0.6 * e)
        grow.lines.forEach(l => { (l.material as THREE.LineBasicMaterial).opacity = 0.9 * e })
        if (t >= 1) grow = null
      }
      controls.update()
      renderer.render(scene, camera)
      if (interactive || grow) raf = requestAnimationFrame(draw)
    }
    draw()

    const ro = new ResizeObserver(() => {
      const w = el.clientWidth, h = el.clientHeight
      if (!w || !h) return
      renderer.setSize(w, h)
      camera.aspect = w / h
      camera.updateProjectionMatrix()
      if (!interactive) renderer.render(scene, camera)
    })
    ro.observe(el)

    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
      renderer.domElement.removeEventListener('pointermove', onMove)
      renderer.domElement.removeEventListener('pointerleave', onLeave)
      renderer.domElement.removeEventListener('dblclick', reset)
      controls.dispose()
      disposeTree(scene)
      sphere.dispose()
      renderer.dispose()
      renderer.domElement.remove()
      api.current = null
    }
  }, [viz, interactive, palette])

  return (
    <div className={css.wrap}>
      <div className={css.bar}>
        <span className={css.title}><Icon n="scatter_plot" size={16} tone="gold" /><b>{viz.table}.{viz.column}</b><span className="faint">{viz.points.length} vectors · {viz.dims} dimension{viz.dims === 1 ? '' : 's'}</span></span>
        <span className="grow" />
        {interactive
          ? <><span className={cx('faint', css.hint)}>Drag to rotate · scroll to zoom · double-click to reset</span><button type="button" className="ghost" onClick={() => api.current?.reset()}><Icon n="restart_alt" />Reset view</button></>
          : <span className={css.lock}><Icon n="lock" size={14} />Showing 3 of {viz.dims} dimensions. Rotate and zoom work up to 3 dimensions.</span>}
      </div>
      <div ref={host} className={cx(css.stage, !interactive && css.still)} />
      {tip && (
        <div className={css.tip} style={cssVars({ '--x': `${tip.x + 14}px`, '--y': `${tip.y + 58}px` })}>
          <div className={css.tipHead}>{tip.label}</div>
          <div>[{tip.vec.map(v => +v.toFixed(3)).join(', ')}]</div>
        </div>
      )}
      <div className={css.foot}>
        {viz.query
          ? <span><span className={css.swQuery} /> query vector  ·  <span className={css.swNear} /> {viz.nearest?.length ?? 0} nearest, numbered by rank  ·  <span className={css.swItem} /> other {viz.table}</span>
          : <span className="faint">Run a similarity search (ORDER BY {viz.column} {'<->'} '[...]' LIMIT k) to see the query vector and its nearest neighbours.</span>}
      </div>
    </div>
  )
}
