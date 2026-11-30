import { describe, expect, it } from 'vitest'
import { PNG } from 'pngjs'
import jsQR from 'jsqr'
import { createReopenGrant, encodeReopenGrant, generateDeveloperKey } from '../card/reopenAuthorization'
import { qrImageData } from './QrCode'

describe('reconciliation QR image', () => {
  it('renders the signed single-scan grant for the photo decoder', async () => {
    const developer = await generateDeveloperKey()
    const payload = encodeReopenGrant(await createReopenGrant(developer.privateKey, 100_000))
    const dataUrl = await qrImageData(payload)
    const png = PNG.sync.read(Buffer.from(dataUrl.split(',')[1], 'base64'))
    const decoded = jsQR(new Uint8ClampedArray(png.data), png.width, png.height, { inversionAttempts: 'dontInvert' })
    expect(decoded?.data).toBe(payload)
  })
})
