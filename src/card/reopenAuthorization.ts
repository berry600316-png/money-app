/** A short-lived grant signed only on the developer's device. */
export interface ReopenGrant {
  v: 2
  nonce: string
  issuedAt: number
  expiresAt: number
  signature: string
}

const GRANT_LIFETIME = 5 * 60_000
const encoder = new TextEncoder()

const toBase64Url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const fromBase64Url = (value: string): Uint8Array => {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('QR 格式不正確')
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
}
const signedBytes = (grant: Omit<ReopenGrant, 'signature'>): ArrayBuffer =>
  encoder.encode(JSON.stringify(grant)).buffer as ArrayBuffer

export async function generateDeveloperKey(): Promise<{ privateKey: CryptoKey; publicKey: string }> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
  const publicBytes = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey))
  return { privateKey: pair.privateKey, publicKey: toBase64Url(publicBytes) }
}

export async function createReopenGrant(privateKey: CryptoKey, now = Date.now()): Promise<ReopenGrant> {
  const unsigned = { v: 2 as const, nonce: crypto.randomUUID(), issuedAt: now, expiresAt: now + GRANT_LIFETIME }
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, signedBytes(unsigned))
  return { ...unsigned, signature: toBase64Url(new Uint8Array(signature)) }
}

export function encodeReopenGrant(grant: ReopenGrant): string {
  return `CJ-AUTH2:${toBase64Url(encoder.encode(JSON.stringify(grant)))}`
}

export function decodeReopenGrant(value: string): ReopenGrant {
  if (!value.startsWith('CJ-AUTH2:') || value.length > 1500) throw new Error('不是 CJ 授權 QR')
  const x: unknown = JSON.parse(new TextDecoder().decode(fromBase64Url(value.slice(9))))
  if (!x || typeof x !== 'object' || !('v' in x) || x.v !== 2
    || !('nonce' in x) || typeof x.nonce !== 'string' || !x.nonce
    || !('issuedAt' in x) || typeof x.issuedAt !== 'number'
    || !('expiresAt' in x) || typeof x.expiresAt !== 'number'
    || !('signature' in x) || typeof x.signature !== 'string') throw new Error('授權 QR 格式不正確')
  return x as ReopenGrant
}

export function reopenGrantIsCurrent(grant: ReopenGrant, now = Date.now()): boolean {
  return grant.v === 2 && !!grant.nonce && Number.isFinite(grant.issuedAt)
    && Number.isFinite(grant.expiresAt) && grant.expiresAt - grant.issuedAt === GRANT_LIFETIME
    && now >= grant.issuedAt - 30_000 && now <= grant.expiresAt
}

export async function verifyReopenGrant(grant: ReopenGrant, publicKey: string, now = Date.now()): Promise<boolean> {
  if (!publicKey || !reopenGrantIsCurrent(grant, now)) return false
  try {
    const key = await crypto.subtle.importKey('spki', fromBase64Url(publicKey).buffer as ArrayBuffer,
      { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    const { signature, ...unsigned } = grant
    return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key,
      fromBase64Url(signature).buffer as ArrayBuffer, signedBytes(unsigned))
  } catch {
    return false
  }
}

/** Blank until the developer's phone has generated a key and its public half is released. */
export function trustedReopenPublicKey(): string {
  return import.meta.env.VITE_REOPEN_PUBLIC_KEY?.trim() ?? ''
}
