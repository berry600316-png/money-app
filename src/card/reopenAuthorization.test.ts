import { describe, expect, it } from 'vitest'
import {
  createReopenGrant, decodeReopenGrant, encodeReopenGrant, generateDeveloperKey, verifyReopenGrant,
} from './reopenAuthorization'

describe('single-scan developer authorization', () => {
  it('accepts a fresh signed grant without a statement request', async () => {
    const developer = await generateDeveloperKey()
    const other = await generateDeveloperKey()
    const grant = await createReopenGrant(developer.privateKey, 100_000)
    const scanned = decodeReopenGrant(encodeReopenGrant(grant))
    expect(await verifyReopenGrant(scanned, developer.publicKey, 101_000)).toBe(true)
    expect(await verifyReopenGrant(scanned, other.publicKey, 101_000)).toBe(false)
    expect(await verifyReopenGrant(scanned, developer.publicKey, 400_001)).toBe(false)
    expect(await verifyReopenGrant({ ...scanned, expiresAt: 900_000 }, developer.publicKey, 101_000)).toBe(false)
    expect(await verifyReopenGrant({ ...scanned, nonce: crypto.randomUUID() }, developer.publicKey, 101_000)).toBe(false)
    expect(await verifyReopenGrant(scanned, developer.publicKey, 69_999)).toBe(false)
    expect(scanned).not.toHaveProperty('statementId')
  })

  it('rejects unrelated and old two-scan QR codes', () => {
    expect(() => decodeReopenGrant('hello')).toThrow('不是 CJ 授權 QR')
    expect(() => decodeReopenGrant('CJ-AUTH1:old')).toThrow('不是 CJ 授權 QR')
    expect(() => decodeReopenGrant('CJ-REQ1:old')).toThrow('不是 CJ 授權 QR')
  })
})
