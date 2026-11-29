import { describe, expect, it } from 'vitest'
import {
  authorizeReopen, createReopenRequest, decodeReopenRequest, decodeReopenResponse, encodeReopenRequest,
  encodeReopenResponse, generateDeveloperKey, verifyReopenResponse,
} from './reopenAuthorization'

describe('developer authorization for a completed statement', () => {
  it('accepts only the selected statement, valid developer key and fresh one-time request', async () => {
    const developer = await generateDeveloperKey()
    const other = await generateDeveloperKey()
    const request = createReopenRequest('statement-1', '2026-10', '台新卡', 100_000)
    const scannedRequest = decodeReopenRequest(encodeReopenRequest(request))
    const response = await authorizeReopen(developer.privateKey, scannedRequest, 101_000)
    const scannedResponse = decodeReopenResponse(encodeReopenResponse(response))
    expect(await verifyReopenResponse(scannedResponse, request, developer.publicKey, 101_500)).toBe(true)
    expect(await verifyReopenResponse(scannedResponse, { ...request, statementId: 'statement-2' }, developer.publicKey, 101_500)).toBe(false)
    expect(await verifyReopenResponse(scannedResponse, { ...request, paymentName: '另一張卡' }, developer.publicKey, 101_500)).toBe(false)
    expect(await verifyReopenResponse(scannedResponse, { ...request, statementMonth: '2026-11' }, developer.publicKey, 101_500)).toBe(false)
    expect(await verifyReopenResponse(scannedResponse, request, other.publicKey, 101_500)).toBe(false)
    expect(await verifyReopenResponse(scannedResponse, request, developer.publicKey, 401_001)).toBe(false)
    expect(await verifyReopenResponse({ ...scannedResponse, expiresAt: 900_000 }, request, developer.publicKey, 101_500)).toBe(false)
  })

  it('rejects an expired request and unrelated QR text', async () => {
    const { privateKey } = await generateDeveloperKey()
    const request = createReopenRequest('statement-1', '2026-10', '台新卡', 100_000)
    await expect(authorizeReopen(privateKey, request, 1_000_001)).rejects.toThrow('請求已過期')
    expect(() => decodeReopenRequest('hello')).toThrow('不是 CJ')
    expect(() => decodeReopenResponse('hello')).toThrow('不是 CJ')
  })

  it('keeps the authorization valid for five minutes even when the request was signed near its deadline', async () => {
    const developer = await generateDeveloperKey()
    const request = createReopenRequest('statement-1', '2026-10', '台新卡', 100_000)
    const response = await authorizeReopen(developer.privateKey, request, 100_000 + 14 * 60_000)
    expect(await verifyReopenResponse(response, request, developer.publicKey, 100_000 + 18 * 60_000)).toBe(true)
  })
})
