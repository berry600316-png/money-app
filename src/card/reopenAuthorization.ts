/** A short-lived, statement-specific authorization signed only on the developer's device. */
export interface ReopenRequest {
  v: 1
  statementId: string
  statementMonth: string
  paymentName: string
  nonce: string
  issuedAt: number
}

export interface ReopenResponse {
  v: 1
  statementId: string
  nonce: string
  requestHash: string
  expiresAt: number
  signature: string
}

const REQUEST_LIFETIME = 15 * 60_000
const RESPONSE_LIFETIME = 5 * 60_000
const encoder = new TextEncoder()

const toBase64Url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const fromBase64Url = (value: string): Uint8Array => {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('QR 格式不正確')
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
}
const signedBytes = (response: Omit<ReopenResponse, 'signature'>): ArrayBuffer =>
  encoder.encode(JSON.stringify(response)).buffer as ArrayBuffer
const requestHash = async (request: ReopenRequest): Promise<string> =>
  toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(request)).buffer as ArrayBuffer)))

export function createReopenRequest(statementId: string, statementMonth: string, paymentName: string, now = Date.now()): ReopenRequest {
  return { v: 1, statementId, statementMonth, paymentName, nonce: crypto.randomUUID(), issuedAt: now }
}

export function encodeReopenRequest(request: ReopenRequest): string {
  return `CJ-REQ1:${toBase64Url(encoder.encode(JSON.stringify(request)))}`
}

export function decodeReopenRequest(value: string): ReopenRequest {
  if (!value.startsWith('CJ-REQ1:') || value.length > 1500) throw new Error('不是 CJ 解鎖請求')
  const x: unknown = JSON.parse(new TextDecoder().decode(fromBase64Url(value.slice(8))))
  if (!x || typeof x !== 'object' || !('v' in x) || x.v !== 1 || !('statementId' in x) || typeof x.statementId !== 'string'
    || !('statementMonth' in x) || typeof x.statementMonth !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(x.statementMonth)
    || !('paymentName' in x) || typeof x.paymentName !== 'string' || x.paymentName.length > 80
    || !('nonce' in x) || typeof x.nonce !== 'string'
    || !('issuedAt' in x) || typeof x.issuedAt !== 'number') throw new Error('解鎖請求格式不正確')
  return x as ReopenRequest
}

export function requestIsCurrent(request: ReopenRequest, now = Date.now()): boolean {
  return Number.isFinite(request.issuedAt) && now >= request.issuedAt - 30_000 && now - request.issuedAt < REQUEST_LIFETIME
}

export async function generateDeveloperKey(): Promise<{ privateKey: CryptoKey; publicKey: string }> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
  const publicBytes = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey))
  return { privateKey: pair.privateKey, publicKey: toBase64Url(publicBytes) }
}

export async function authorizeReopen(privateKey: CryptoKey, request: ReopenRequest, now = Date.now()): Promise<ReopenResponse> {
  if (!requestIsCurrent(request, now)) throw new Error('請求已過期，請在帳單頁重新產生')
  const unsigned = { v: 1 as const, statementId: request.statementId, nonce: request.nonce,
    requestHash: await requestHash(request), expiresAt: now + RESPONSE_LIFETIME }
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, signedBytes(unsigned))
  return { ...unsigned, signature: toBase64Url(new Uint8Array(signature)) }
}

export function encodeReopenResponse(response: ReopenResponse): string {
  return `CJ-AUTH1:${toBase64Url(encoder.encode(JSON.stringify(response)))}`
}

export function decodeReopenResponse(value: string): ReopenResponse {
  if (!value.startsWith('CJ-AUTH1:') || value.length > 2000) throw new Error('不是 CJ 授權 QR')
  const x: unknown = JSON.parse(new TextDecoder().decode(fromBase64Url(value.slice(9))))
  if (!x || typeof x !== 'object' || !('v' in x) || x.v !== 1 || !('statementId' in x) || typeof x.statementId !== 'string'
    || !('nonce' in x) || typeof x.nonce !== 'string' || !('requestHash' in x) || typeof x.requestHash !== 'string'
    || !('expiresAt' in x) || typeof x.expiresAt !== 'number'
    || !('signature' in x) || typeof x.signature !== 'string') throw new Error('授權 QR 格式不正確')
  return x as ReopenResponse
}

export async function verifyReopenResponse(response: ReopenResponse, request: ReopenRequest, publicKey: string, now = Date.now()): Promise<boolean> {
  if (!publicKey || response.v !== 1 || response.statementId !== request.statementId || response.nonce !== request.nonce
    || !Number.isFinite(response.expiresAt) || now > response.expiresAt
    || response.expiresAt - now > RESPONSE_LIFETIME + 30_000) return false
  try {
    if (response.requestHash !== await requestHash(request)) return false
    const key = await crypto.subtle.importKey('spki', fromBase64Url(publicKey).buffer as ArrayBuffer,
      { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    const { signature: _signature, ...unsigned } = response
    return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key,
      fromBase64Url(response.signature).buffer as ArrayBuffer, signedBytes(unsigned))
  } catch {
    return false
  }
}

/** Blank until the developer's phone has generated a key and its public half is released. */
export function trustedReopenPublicKey(): string {
  return import.meta.env.VITE_REOPEN_PUBLIC_KEY?.trim() ?? ''
}
