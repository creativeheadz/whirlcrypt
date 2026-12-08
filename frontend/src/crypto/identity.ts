import { ClientCrypto } from './rfc8188'

/**
 * Optional sender identity — a long-lived Ed25519 keypair used to sign an
 * attestation over each upload. In browsers with IndexedDB, the private key is
 * generated non-extractable and stored as a CryptoKey in IndexedDB so even XSS
 * cannot exfiltrate the raw private key material (any legacy localStorage JWK
 * is migrated automatically on first load, preserving the fingerprint).
 *
 * Recipients see the sender's public-key fingerprint when verification succeeds
 * and can build trust over time by associating the fingerprint with a name
 * out-of-band ("the box that always sends me builds is Andrei's box").
 */

const STORAGE_KEY = 'whirlcryptSenderIdentity'
const IDB_NAME = 'whirlcrypt-identity'
const IDB_STORE = 'keys'
const IDB_KEY = 'sender-ed25519'

export interface SenderIdentity {
  privateKey?: CryptoKey
  privateJwk?: JsonWebKey
  publicJwk?:  JsonWebKey
  pubkey:      Uint8Array  // raw 32-byte Ed25519 public key
}

export interface AttestationBinding {
  salt: Uint8Array
  keyOrWrapped: Uint8Array
}

interface StoredLegacyIdentity {
  privateJwk: JsonWebKey
  publicJwk:  JsonWebKey
  pubkeyB64u: string
  createdAt:  string
}

interface StoredIdbIdentity {
  privateKey: CryptoKey
  pubkey:     Uint8Array
  createdAt:  string
}

function hasIndexedDB(): boolean {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null
  } catch {
    return false
  }
}

function openIdentityDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1)
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) {
        req.result.createObjectStore(IDB_STORE)
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('Failed to open identity DB'))
  })
}

async function idbGet(): Promise<StoredIdbIdentity | null> {
  if (!hasIndexedDB()) return null
  try {
    const db = await openIdentityDb()
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly')
      const req = tx.objectStore(IDB_STORE).get(IDB_KEY)
      req.onsuccess = () => resolve((req.result as StoredIdbIdentity | undefined) ?? null)
      req.onerror = () => reject(req.error)
      tx.oncomplete = () => db.close()
    })
  } catch {
    return null
  }
}

async function idbPut(record: StoredIdbIdentity): Promise<boolean> {
  if (!hasIndexedDB()) return false
  try {
    const db = await openIdentityDb()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite')
      tx.objectStore(IDB_STORE).put(record, IDB_KEY)
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onerror = () => { db.close(); reject(tx.error) }
    })
    return true
  } catch {
    return false
  }
}

async function idbDelete(): Promise<void> {
  if (!hasIndexedDB()) return
  try {
    const db = await openIdentityDb()
    await new Promise<void>((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readwrite')
      tx.objectStore(IDB_STORE).delete(IDB_KEY)
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onerror = () => { db.close(); resolve() }
    })
  } catch {
    // ignore
  }
}

/**
 * Load the sender identity from IndexedDB (migrating any legacy localStorage
 * JWK into a non-extractable CryptoKey in IndexedDB), or `null` if none exists.
 */
export async function loadSenderIdentity(): Promise<SenderIdentity | null> {
  const fromIdb = await idbGet()
  if (fromIdb?.privateKey && fromIdb.pubkey instanceof Uint8Array && fromIdb.pubkey.length === 32) {
    return { privateKey: fromIdb.privateKey, pubkey: fromIdb.pubkey }
  }

  let raw: string | null = null
  try {
    raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null
  } catch {
    raw = null
  }
  if (!raw) return null

  try {
    const stored = JSON.parse(raw) as StoredLegacyIdentity
    const pubkey = ClientCrypto.fromBase64Url(stored.pubkeyB64u)
    // Upgrade legacy extractable JWK into non-extractable CryptoKey in IDB.
    if (hasIndexedDB() && stored.privateJwk) {
      try {
        const nonExtractable = await crypto.subtle.importKey(
          'jwk',
          stored.privateJwk,
          { name: 'Ed25519' } as any,
          false,
          ['sign'],
        )
        const saved = await idbPut({
          privateKey: nonExtractable,
          pubkey,
          createdAt: stored.createdAt || new Date().toISOString(),
        })
        if (saved) {
          localStorage.removeItem(STORAGE_KEY)
          return { privateKey: nonExtractable, pubkey }
        }
      } catch {
        // Fall through to legacy JWK if IDB migration fails.
      }
    }
    return {
      privateJwk: stored.privateJwk,
      publicJwk:  stored.publicJwk,
      pubkey,
    }
  } catch {
    return null
  }
}

/** Create and persist a fresh Ed25519 identity. */
export async function createSenderIdentity(): Promise<SenderIdentity> {
  // Prefer a non-extractable private key stored in IndexedDB when available.
  if (hasIndexedDB()) {
    try {
      const keypair = (await crypto.subtle.generateKey(
        { name: 'Ed25519' } as any,
        false,
        ['sign', 'verify'],
      )) as CryptoKeyPair
      const publicJwk = await crypto.subtle.exportKey('jwk', keypair.publicKey)
      if (!publicJwk.x) throw new Error('Ed25519 public JWK missing x')
      const pubkey = ClientCrypto.fromBase64Url(publicJwk.x)
      const saved = await idbPut({
        privateKey: keypair.privateKey,
        pubkey,
        createdAt: new Date().toISOString(),
      })
      if (saved) {
        return { privateKey: keypair.privateKey, publicJwk, pubkey }
      }
    } catch {
      // Fall back to localStorage JWK below.
    }
  }

  const keypair = (await crypto.subtle.generateKey(
    { name: 'Ed25519' } as any,
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair
  const privateJwk = await crypto.subtle.exportKey('jwk', keypair.privateKey)
  const publicJwk  = await crypto.subtle.exportKey('jwk', keypair.publicKey)
  if (!publicJwk.x) throw new Error('Ed25519 public JWK missing x')
  const pubkey = ClientCrypto.fromBase64Url(publicJwk.x)
  const stored: StoredLegacyIdentity = {
    privateJwk,
    publicJwk,
    pubkeyB64u: publicJwk.x,
    createdAt:  new Date().toISOString(),
  }
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(stored))
  }
  return { privateJwk, publicJwk, pubkey }
}

/** Get the existing identity, or create one if none exists. */
export async function loadOrCreateSenderIdentity(): Promise<SenderIdentity> {
  const existing = await loadSenderIdentity()
  if (existing) return existing
  return createSenderIdentity()
}

/** Permanently delete the local identity (e.g., for "rotate keys" UX). */
export function clearSenderIdentity(): void {
  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem(STORAGE_KEY)
  }
  void idbDelete()
}

/**
 * Legacy v2 attestation payload (fileId + pubkey only). Retained solely to
 * verify links created before payload-key binding was introduced.
 */
function legacyAttestationBytes(fileId: string, pubkey: Uint8Array): Uint8Array {
  const message = `whirlcrypt:v2|${fileId}|${ClientCrypto.toBase64Url(pubkey)}`
  return new TextEncoder().encode(message)
}

/**
 * Bound v2.1 attestation payload: commits the Ed25519 signature to
 * (fileId, pubkey, SHA-256(salt || keyOrWrapped)) so swapping the URL
 * fragment's key or salt invalidates the sender attestation.
 */
async function boundAttestationBytes(
  fileId: string,
  pubkey: Uint8Array,
  binding: AttestationBinding,
): Promise<Uint8Array> {
  const material = new Uint8Array(binding.salt.length + binding.keyOrWrapped.length)
  material.set(binding.salt, 0)
  material.set(binding.keyOrWrapped, binding.salt.length)
  const commitment = new Uint8Array(await crypto.subtle.digest('SHA-256', material as BufferSource))
  const message = `whirlcrypt:v2.1|${fileId}|${ClientCrypto.toBase64Url(pubkey)}|${ClientCrypto.toBase64Url(commitment)}`
  return new TextEncoder().encode(message)
}

/**
 * Sign an attestation over (fileId, pubkey) and — when provided — the
 * SHA-256(salt || keyOrWrapped) commitment binding the encrypted payload.
 */
export async function signAttestation(
  identity: SenderIdentity,
  fileId: string,
  binding?: AttestationBinding,
): Promise<Uint8Array> {
  const privateKey = identity.privateKey ?? await crypto.subtle.importKey(
    'jwk',
    identity.privateJwk!,
    { name: 'Ed25519' } as any,
    false,
    ['sign'],
  )
  const payload = binding
    ? await boundAttestationBytes(fileId, identity.pubkey, binding)
    : legacyAttestationBytes(fileId, identity.pubkey)
  const sig = await crypto.subtle.sign('Ed25519', privateKey, payload as BufferSource)
  return new Uint8Array(sig)
}

/**
 * Verify an attestation. When `binding` is provided, checks the bound v2.1
 * payload first and falls back to the legacy v2 format for links created
 * before payload binding shipped.
 */
export async function verifyAttestation(
  fileId: string,
  pubkey: Uint8Array,
  signature: Uint8Array,
  binding?: AttestationBinding,
): Promise<boolean> {
  if (pubkey.length !== 32) return false
  if (signature.length !== 64) return false
  try {
    const publicKey = await crypto.subtle.importKey(
      'jwk',
      { kty: 'OKP', crv: 'Ed25519', x: ClientCrypto.toBase64Url(pubkey) },
      { name: 'Ed25519' } as any,
      false,
      ['verify'],
    )
    if (binding) {
      const boundPayload = await boundAttestationBytes(fileId, pubkey, binding)
      const boundValid = await crypto.subtle.verify(
        'Ed25519',
        publicKey,
        signature as BufferSource,
        boundPayload as BufferSource,
      )
      if (boundValid) return true
    }
    const legacyPayload = legacyAttestationBytes(fileId, pubkey)
    return crypto.subtle.verify(
      'Ed25519',
      publicKey,
      signature as BufferSource,
      legacyPayload as BufferSource,
    )
  } catch {
    return false
  }
}

/**
 * Compute a stable display fingerprint for a pubkey: the first 8 bytes of
 * SHA-256, formatted as 4 groups of 4 hex characters separated by dashes
 * (e.g. `9b3e-4f12-a07c-d551`). 64 bits is enough for casual recognition.
 */
export async function fingerprint(pubkey: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', pubkey as BufferSource)
  const bytes = new Uint8Array(hash)
  let hex = ''
  for (let i = 0; i < 8; i++) hex += bytes[i].toString(16).padStart(2, '0')
  return hex.match(/.{4}/g)!.join('-')
}
