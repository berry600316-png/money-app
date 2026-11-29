import { afterEach, describe, expect, it } from 'vitest'
import { indexedDB as fakeIndexedDB } from 'fake-indexeddb'
import { createDeveloperKey, readDeveloperKey } from './developerKeyStore'

describe('developer key stays on its own browser device', () => {
  afterEach(async () => {
    const request = fakeIndexedDB.deleteDatabase('cj-developer-authorization')
    await new Promise<void>((resolve) => { request.onsuccess = () => resolve(); request.onerror = () => resolve() })
  })

  it('persists one non-exportable private key outside the money database', async () => {
    const before = globalThis.indexedDB
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: fakeIndexedDB })
    try {
      const first = await createDeveloperKey()
      expect(first.privateKey.extractable).toBe(false)
      expect((await readDeveloperKey())?.publicKey).toBe(first.publicKey)
      expect((await createDeveloperKey()).publicKey).toBe(first.publicKey)
    } finally {
      Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: before })
    }
  })
})
