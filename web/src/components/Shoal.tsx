import { useEffect, useRef } from 'react'

/// The picture behind the headline: scattered fish that fall into one shoal
/// and swim on together. Drawn only while it is on screen.
export function ShoalCanvas() {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    let w = 0
    let h = 0
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const N = 110
    type Fish = { x: number; y: number; vx: number; vy: number; s: number; tone: number }
    let fish: Fish[] = []
    let seed = 7
    const rnd = () => {
      seed = (seed * 16807) % 2147483647
      return seed / 2147483647
    }
    const reset = () => {
      const box = canvas.getBoundingClientRect()
      w = box.width
      h = box.height
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      fish = Array.from({ length: N }, () => ({ x: rnd() * w, y: rnd() * h, vx: 0.4 + rnd() * 0.6, vy: (rnd() - 0.5) * 0.6, s: 2.2 + rnd() * 2.6, tone: rnd() }))
    }
    reset()

    let t = 0
    const step = () => {
      t += 0.006
      // The shoal's centre drifts along a slow curve on the right of the picture.
      const cx = w * (0.78 + 0.07 * Math.sin(t * 0.9))
      const cy = h * (0.5 + 0.22 * Math.sin(t * 1.3))
      for (const f of fish) {
        const dx = cx - f.x
        const dy = cy - f.y
        const d = Math.hypot(dx, dy) || 1
        // Pulled towards the centre, turned around it, and kept moving.
        f.vx += (dx / d) * 0.03 + (-dy / d) * 0.02
        f.vy += (dy / d) * 0.03 + (dx / d) * 0.02
        const v = Math.hypot(f.vx, f.vy) || 1
        const want = 1.05 + f.tone * 0.5
        f.vx = (f.vx / v) * (v * 0.94 + want * 0.06)
        f.vy = (f.vy / v) * (v * 0.94 + want * 0.06)
        f.x += f.vx
        f.y += f.vy
      }
    }
    const draw = () => {
      ctx.clearRect(0, 0, w, h)
      for (const f of fish) {
        const a = Math.atan2(f.vy, f.vx)
        ctx.save()
        ctx.translate(f.x, f.y)
        ctx.rotate(a)
        ctx.globalAlpha = 0.28 + f.tone * 0.5
        ctx.fillStyle = f.tone > 0.5 ? '#5eead4' : '#38bdf8'
        ctx.beginPath()
        ctx.ellipse(0, 0, f.s * 2.1, f.s * 0.75, 0, 0, Math.PI * 2)
        ctx.fill()
        ctx.beginPath()
        ctx.moveTo(-f.s * 1.8, 0)
        ctx.lineTo(-f.s * 3.2, -f.s * 0.9)
        ctx.lineTo(-f.s * 3.2, f.s * 0.9)
        ctx.closePath()
        ctx.fill()
        ctx.restore()
      }
    }

    let frame = 0
    let visible = true
    const loop = () => {
      if (visible) {
        step()
        draw()
      }
      frame = requestAnimationFrame(loop)
    }
    if (still) {
      for (let i = 0; i < 500; i++) step()
      draw()
    } else {
      for (let i = 0; i < 160; i++) step()
      frame = requestAnimationFrame(loop)
    }
    const io = new IntersectionObserver((e) => (visible = e[0]?.isIntersecting ?? true))
    io.observe(canvas)
    const onResize = () => {
      reset()
      if (still) {
        for (let i = 0; i < 500; i++) step()
        draw()
      }
    }
    window.addEventListener('resize', onResize)
    return () => {
      cancelAnimationFrame(frame)
      io.disconnect()
      window.removeEventListener('resize', onResize)
    }
  }, [])

  return <canvas ref={ref} aria-hidden="true" />
}
