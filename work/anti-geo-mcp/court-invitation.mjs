import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'

const casePattern = /^case_[a-f0-9]{8}$/
const lifetime = 3 * 60 * 60

function signature(secret, caseId, expires) {
  return createHmac('sha256', secret).update(`court-invite-v1:${caseId}:${expires}`).digest('base64url')
}

export function loadCourtInviteSecret() {
  const path = process.env.COURT_INVITE_SECRET_FILE
  if (!path) return null
  const secret = readFileSync(path, 'utf8').trim()
  if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error('Invalid court invitation secret.')
  return secret
}

export function createCourtInvite(base, secret, caseId) {
  if (!casePattern.test(caseId ?? '')) return null
  const url = new URL('/', base)
  if (url.protocol !== 'https:') throw new Error('Court invitations require HTTPS.')
  const expires = Math.floor(Date.now() / 1000) + lifetime
  url.searchParams.set('case', caseId)
  url.searchParams.set('share', '1')
  url.searchParams.set('invite', `${expires}.${signature(secret, caseId, expires)}`)
  return url.href
}

export function validCourtInvite(secret, caseId, token) {
  if (!secret || !casePattern.test(caseId ?? '') || typeof token !== 'string') return false
  const match = /^(\d{10})\.([a-zA-Z0-9_-]{43})$/.exec(token)
  if (!match || Number(match[1]) <= Math.floor(Date.now() / 1000)) return false
  return timingSafeEqual(Buffer.from(match[2]), Buffer.from(signature(secret, caseId, match[1])))
}
