import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import {
  base64url,
  randomVerifier,
  challengeFor,
  buildAuthUrl,
  needsRefresh,
} from '../dropboxauth'

describe('base64url', () => {
  it('encodes without +, / or = padding', () => {
    // 0xfb 0xff produces "+/8=" in standard base64 — all three special cases.
    const out = base64url(new Uint8Array([0xfb, 0xff, 0xfe]))
    expect(out).not.toMatch(/[+/=]/)
    expect(out).toBe('-__-')
  })
})

describe('PKCE code challenge', () => {
  it('matches the RFC 7636 appendix B reference vector', async () => {
    // If this breaks, Dropbox will reject every authorization exchange.
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
    expect(await challengeFor(verifier)).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
  })

  it('generates verifiers within the RFC length bounds and charset', () => {
    const v = randomVerifier()
    expect(v.length).toBeGreaterThanOrEqual(43)
    expect(v.length).toBeLessThanOrEqual(128)
    expect(v).toMatch(/^[A-Za-z0-9\-._~]+$/)
  })

  it('generates a different verifier each time', () => {
    expect(randomVerifier()).not.toBe(randomVerifier())
  })
})

describe('buildAuthUrl', () => {
  const url = () => new URL(buildAuthUrl('KEY123', 'CHAL', 'https://example.com/'))

  it('requests offline access so Dropbox returns a refresh token', () => {
    // Without this the app dies at the ~4h access-token expiry.
    expect(url().searchParams.get('token_access_type')).toBe('offline')
  })

  it('uses the S256 code flow with the app key and redirect', () => {
    const p = url().searchParams
    expect(p.get('response_type')).toBe('code')
    expect(p.get('code_challenge_method')).toBe('S256')
    expect(p.get('code_challenge')).toBe('CHAL')
    expect(p.get('client_id')).toBe('KEY123')
    expect(p.get('redirect_uri')).toBe('https://example.com/')
  })

  it('never includes an app secret', () => {
    expect(url().searchParams.has('client_secret')).toBe(false)
  })
})

describe('needsRefresh', () => {
  const auth = (expiresAt: number) => ({ refreshToken: 'r', accessToken: 'a', expiresAt })

  it('is false for a token with plenty of life left', () => {
    expect(needsRefresh(auth(10_000_000), 5_000_000)).toBe(false)
  })

  it('is true once expired', () => {
    expect(needsRefresh(auth(1_000), 5_000)).toBe(true)
  })

  it('refreshes early, before the token actually expires', () => {
    // 30s from expiry is inside the skew — refresh rather than race the clock.
    const now = 1_000_000
    expect(needsRefresh(auth(now + 30_000), now)).toBe(true)
    expect(needsRefresh(auth(now + 120_000), now)).toBe(false)
  })
})

describe('getAccessToken when the access token has expired', () => {
  const KEY = 'bartleby-dropbox-auth'
  let kv: Map<string, string>
  let auth: typeof import('../dropboxauth')

  beforeEach(async () => {
    kv = new Map()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => kv.get(k) ?? null,
      setItem: (k: string, v: string) => void kv.set(k, v),
      removeItem: (k: string) => void kv.delete(k),
    })
    vi.stubEnv('VITE_DROPBOX_APP_KEY', 'KEY')
    vi.resetModules()
    // Sign in through the real storage path, with an already-expired token.
    const src = await import('../storage')
    await src.kvSet(KEY, JSON.stringify({ refreshToken: 'R', accessToken: 'old', expiresAt: 1 }))
    auth = await import('../dropboxauth')
    await auth.initAuth()
    expect(auth.isConnected()).toBe(true)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  const stillWorksLater = async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ access_token: 'new', expires_in: 14400 })))
    expect(await auth.getAccessToken()).toBe('new')
  }

  it('stays signed in while offline, and recovers once back online', async () => {
    vi.stubGlobal('fetch', async () => { throw new TypeError('Failed to fetch') })
    await expect(auth.getAccessToken()).rejects.toThrow(/still signed in/)
    expect(auth.isConnected()).toBe(true)
    await stillWorksLater()
  })

  it('stays signed in behind a wifi login page or a Dropbox outage', async () => {
    for (const r of [
      () => new Response('<html>Welcome aboard</html>'),
      () => new Response('{"ok":true}'),
      () => new Response('oops', { status: 503 }),
    ]) {
      vi.stubGlobal('fetch', async () => r())
      await expect(auth.getAccessToken()).rejects.toThrow(/still signed in/)
      expect(auth.isConnected()).toBe(true)
    }
    await stillWorksLater()
  })

  it('signs out when Dropbox says access was revoked', async () => {
    vi.stubGlobal('fetch', async () => new Response('{"error":"invalid_grant"}', { status: 400 }))
    await expect(auth.getAccessToken()).rejects.toThrow(/connect again/)
    expect(auth.isConnected()).toBe(false)
  })
})
