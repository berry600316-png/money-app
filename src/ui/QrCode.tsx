import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import jsQR from 'jsqr'
import QRCode from 'qrcode'

export function qrImageData(value: string): Promise<string> {
  return QRCode.toDataURL(value, { width: 512, margin: 2, errorCorrectionLevel: 'M' })
}

export function QrCodeImage({ value, label }: { value: string; label: string }) {
  const [url, setUrl] = useState('')
  useEffect(() => {
    let active = true
    setUrl('')
    void qrImageData(value)
      .then((next) => { if (active) setUrl(next) })
      .catch(() => { if (active) setUrl('') })
    return () => { active = false }
  }, [value])
  return url ? <img className="unlock-qr" src={url} alt={label} /> : <p>正在產生 QR…</p>
}

export function QrScanner({ onScan }: { onScan: (value: string) => void }) {
  const video = useRef<HTMLVideoElement>(null)
  const stream = useRef<MediaStream | null>(null)
  const frame = useRef<number | null>(null)
  const [active, setActive] = useState(false)
  const [error, setError] = useState('')

  const stop = () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    frame.current = null
    stream.current?.getTracks().forEach((track) => track.stop())
    stream.current = null
    setActive(false)
  }
  useEffect(() => () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    stream.current?.getTracks().forEach((track) => track.stop())
  }, [])

  const readCanvas = (canvas: HTMLCanvasElement): string | null => {
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context || !canvas.width || !canvas.height) return null
    const image = context.getImageData(0, 0, canvas.width, canvas.height)
    return jsQR(image.data, image.width, image.height, { inversionAttempts: 'dontInvert' })?.data ?? null
  }

  const start = async () => {
    setError('')
    try {
      const media = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 800 } }, audio: false })
      stream.current = media
      if (!video.current) { stop(); return }
      video.current.srcObject = media
      await video.current.play()
      setActive(true)
      const canvas = document.createElement('canvas')
      let lastRead = 0
      const tick = (now: number) => {
        const element = video.current
        if (!element || !stream.current) return
        if (now - lastRead >= 150 && element.videoWidth) {
          lastRead = now
          const scale = Math.min(1, 800 / element.videoWidth)
          canvas.width = Math.round(element.videoWidth * scale)
          canvas.height = Math.round(element.videoHeight * scale)
          canvas.getContext('2d', { willReadFrequently: true })?.drawImage(element, 0, 0)
          const result = readCanvas(canvas)
          if (result) { stop(); onScan(result); return }
        }
        frame.current = requestAnimationFrame(tick)
      }
      frame.current = requestAnimationFrame(tick)
    } catch {
      stop()
      setError('無法開啟相機。請允許相機權限，或選擇 QR 圖片。')
    }
  }

  const fromImage = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    stop()
    const url = URL.createObjectURL(file)
    const image = new Image()
    image.onload = () => {
      const canvas = document.createElement('canvas')
      const context = canvas.getContext('2d', { willReadFrequently: true })
      const longestSide = Math.max(image.naturalWidth, image.naturalHeight)
      let result: string | null = null
      let lastSize = ''
      // Keep the original screenshot detail first. Shrinking a dense QR before
      // decoding can merge its modules on iPhone Safari.
      for (const maxSide of [2800, 1600, 1200]) {
        if (!context || result) break
        const scale = Math.min(1, maxSide / longestSide)
        const width = Math.round(image.naturalWidth * scale)
        const height = Math.round(image.naturalHeight * scale)
        const size = `${width}x${height}`
        if (size === lastSize) continue
        lastSize = size
        canvas.width = width
        canvas.height = height
        context.drawImage(image, 0, 0, width, height)
        result = readCanvas(canvas)
      }
      URL.revokeObjectURL(url)
      if (result) onScan(result)
      else setError('圖片中找不到 QR，請重新拍攝。')
    }
    image.onerror = () => { URL.revokeObjectURL(url); setError('無法讀取這張圖片') }
    image.src = url
  }

  return <div className="unlock-scanner">
    <video ref={video} playsInline muted className={active ? 'active' : ''} />
    <button type="button" className="btn-secondary" onClick={active ? stop : () => void start()}>{active ? '關閉相機' : '開啟相機掃 QR'}</button>
    <label className="unlock-image-input">從照片選擇 QR<input type="file" accept="image/*" onChange={fromImage} /></label>
    {error && <p className="range-note" role="alert">{error}</p>}
  </div>
}
