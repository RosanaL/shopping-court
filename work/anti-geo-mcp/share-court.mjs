import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { loadCourtInviteSecret, validCourtInvite } from './court-invitation.mjs'

const inviteSecret = loadCourtInviteSecret()
if (!inviteSecret) throw new Error('An invitation secret is required.')
const origin = process.env.COURT_ORIGIN ?? 'http://127.0.0.1:8780'
const casePath = id => `/api/case?id=${encodeURIComponent(id)}`
const page = new URL('./public/index.html', import.meta.url)
const challenges = new Map()

function reply(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(value))
}

async function forward(path, options) {
  const r = await fetch(origin + path, { ...options, signal: AbortSignal.timeout(90000) })
  return { status: r.status, result: await r.json() }
}

function credential(request) {
  return request.headers.authorization?.match(/^Bearer ([^ ]+)$/)?.[1]
}

function permittedAction(input) {
  switch (input.action) {
    case 'close_case':
      return input.verdict === 'buy' || input.verdict === 'skip'
        ? { caseId: input.caseId, action: input.action, verdict: input.verdict } : null
    case 'challenge_claim':
      return typeof input.claimId === 'string' && input.claimId.length <= 60
        ? { caseId: input.caseId, action: input.action, claimId: input.claimId } : null
    case 'say':
      return typeof input.text === 'string' && input.text.trim() && input.text.length <= 500
        ? { caseId: input.caseId, action: input.action, text: input.text } : null
    case 'update_context':
      if (!input.contextUpdate || typeof input.contextUpdate !== 'object') return null
      return { caseId: input.caseId, action: input.action, contextUpdate: {
        checkoutPrice: input.contextUpdate.checkoutPrice,
        budgetHard: input.contextUpdate.budgetHard,
        codeApplies: input.contextUpdate.codeApplies,
      } }
    default:
      return null
  }
}

createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost')
    if (request.method === 'GET' && url.pathname === '/') {
      const id = url.searchParams.get('case')
      if (url.searchParams.get('share') !== '1' || !validCourtInvite(inviteSecret, id, url.searchParams.get('invite'))) {
        return reply(response, 403, { error: 'Open the current court invitation sent by Dot.' })
      }
      const html = await readFile(page)
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow' })
      response.end(html)
      return
    }
    if (request.method === 'GET' && url.pathname === '/api/case') {
      const id = url.searchParams.get('id')
      if (!validCourtInvite(inviteSecret, id, credential(request))) return reply(response, 403, { error: 'Invitation is invalid or expired.' })
      const { status, result } = await forward(casePath(id))
      reply(response, status, result)
      return
    }
    if (request.method === 'POST' && url.pathname === '/api/assess') {
      let raw = ''
      for await (const chunk of request) {
        raw += chunk.toString()
        if (raw.length > 4096) return reply(response, 413, { error: 'Request is too large.' })
      }
      let input
      try { input = JSON.parse(raw) } catch { return reply(response, 400, { error: 'Invalid JSON.' }) }
      if (!validCourtInvite(inviteSecret, input?.caseId, credential(request))) return reply(response, 403, { error: 'Invitation is invalid or expired.' })
      const action = permittedAction(input)
      if (!action) return reply(response, 403, { error: 'This action is not available from the court invitation.' })
      const options = {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Anti-Geo-Via': 'reviewer' },
        body: JSON.stringify(action),
      }
      if (action.action !== 'challenge_claim') {
        const { status, result } = await forward('/api/assess', options)
        return reply(response, status, result)
      }
      const dedupeKey = `${action.caseId}:${action.claimId}`
      if (!challenges.has(dedupeKey)) {
        challenges.set(dedupeKey, forward('/api/assess', options).then(result => {
          if (result.status >= 400) challenges.delete(dedupeKey)
          else setTimeout(() => challenges.delete(dedupeKey), 15000).unref()
          return result
        }).catch(error => {
          challenges.delete(dedupeKey)
          throw error
        }))
      }
      const { status, result } = await challenges.get(dedupeKey)
      reply(response, status, result)
      return
    }
    reply(response, 404, { error: 'Not found.' })
  } catch {
    reply(response, 502, { error: 'The court is not responding right now; please try again later.' })
  }
}).listen(18780, '127.0.0.1', () => console.log('Scoped court preview is ready on port 18780.'))
