import { useEffect, useRef } from 'react'
/** Paisaje propio tramado: la cordillera de noche y un andén con el tren. Se dibuja en la resolución de la pantalla. */
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(x => (x + 0.5) / 16)
const ridge = (x: number, seed: number, rough: number) => { let y = 0, a = 1, f = 1.300; for (let o = 0; o < 6; o++) { const p = x * f + seed * (o + 1.700), i = Math.floor(p), t = p - i, h = (n: number) => { const s = Math.sin(n * 127.100 + seed * 311.700) * 43758.545; return s - Math.floor(s) }; y += a * (h(i) + (h(i + 1) - h(i)) * t); a *= rough; f *= 2 } return y / 2 }
export function Art() {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const c = ref.current!, draw = () => {
      const cell = 4, w = Math.ceil(c.clientWidth / cell), h = Math.ceil(c.clientHeight / cell); if (!w || !h) return
      c.width = w * cell; c.height = h * cell
      const g = c.getContext('2d')!; g.fillStyle = '#13111c'; g.fillRect(0, 0, c.width, c.height)
      const far: number[] = [], near: number[] = []
      for (let x = 0; x < w; x++) { const u = x / w; far.push(h * (0.940 - 0.340 * ridge(u * 3, 4.200, 0.480) - 0.120 * Math.exp(-(((u - 0.240) / 0.090) ** 2)))); near.push(h * (0.980 - 0.200 * ridge(u * 4, 9.100, 0.420))) }
      const track = Math.floor(h * 0.930), start = Math.floor(w * 0.560)
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let v = 0.080 + 0.060 * (y / h)
        if (y > far[x]) v = 0.500 - 0.250 * Math.min(1, (y - far[x]) / (h * 0.250))
        if (y > near[x]) v = 0.700 - 0.300 * Math.min(1, (y - near[x]) / (h * 0.200))
        const car = (x - start) % 34, train = x >= start && y < track - 1 && y > track - 9 && car > 1
        if (train) v = y > track - 7 && y < track - 4 && car % 6 > 2 ? 0.950 : 0.050
        if (y === track) v = 0.900
        if (y > track && y < track + 3) v = x % 5 < 2 ? 0.600 : 0.150
        const on = v > BAYER[(y % 4) * 4 + (x % 4)]
        g.fillStyle = on ? '#211c38' : '#15131f'; g.fillRect(x * cell, y * cell, cell - 1, cell - 1)
      }
    }
    draw(); const o = new ResizeObserver(draw); o.observe(c); return () => o.disconnect()
  }, [])
  return <canvas ref={ref} className="art" aria-hidden />
}
