import { describe, expect, it } from 'vitest'
import { PNG } from 'pngjs'
import jsQR from 'jsqr'
import { encodeReopenRequest, encodeReopenResponse } from '../card/reopenAuthorization'
import { qrImageData } from './QrCode'

describe('reconciliation QR image', () => {
  it('renders both a long request and a signed response for the photo decoder', async () => {
    const payloads = [
      encodeReopenRequest({ v: 1, statementId: 'bcb4a5ac-1111-2222-3333-444444444444',
        statementMonth: '2026-10', paymentName: '台新金融卡', nonce: '12345678-1234-1234-1234-123456789012', issuedAt: 1795881600000 }),
      encodeReopenResponse({ v: 1, statementId: 'bcb4a5ac-1111-2222-3333-444444444444',
        nonce: '12345678-1234-1234-1234-123456789012', requestHash: 'A'.repeat(43), expiresAt: 1795881900000,
        signature: 'B'.repeat(86) }),
    ]
    for (const payload of payloads) {
      const dataUrl = await qrImageData(payload)
      const png = PNG.sync.read(Buffer.from(dataUrl.split(',')[1], 'base64'))
      const decoded = jsQR(new Uint8ClampedArray(png.data), png.width, png.height, { inversionAttempts: 'dontInvert' })
      expect(decoded?.data).toBe(payload)
    }
  })
})
