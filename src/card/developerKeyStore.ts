import { generateDeveloperKey } from './reopenAuthorization'

const DB_NAME = 'cj-developer-authorization'
const STORE = 'key'

export interface DeveloperKeyRecord { id: 'developer'; privateKey: CryptoKey; publicKey: string }

async function openStore(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' })
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function readDeveloperKey(): Promise<DeveloperKeyRecord | null> {
  const database = await openStore()
  try {
    return await new Promise((resolve, reject) => {
      const request = database.transaction(STORE, 'readonly').objectStore(STORE).get('developer')
      request.onsuccess = () => resolve((request.result as DeveloperKeyRecord | undefined) ?? null)
      request.onerror = () => reject(request.error)
    })
  } finally {
    database.close()
  }
}

/** Setup only: never replaces a previously generated private key. This database is not in CJ backups. */
export async function createDeveloperKey(): Promise<DeveloperKeyRecord> {
  const existing = await readDeveloperKey()
  if (existing) return existing
  const generated = await generateDeveloperKey()
  const record: DeveloperKeyRecord = { id: 'developer', ...generated }
  const database = await openStore()
  try {
    await new Promise<void>((resolve, reject) => {
      const request = database.transaction(STORE, 'readwrite').objectStore(STORE).add(record)
      request.onsuccess = () => resolve()
      request.onerror = () => reject(request.error)
    })
  } finally {
    database.close()
  }
  return record
}
