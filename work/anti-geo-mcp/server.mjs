import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { quickReview } from './court.mjs'
import { createCourtInvite, loadCourtInviteSecret } from './court-invitation.mjs'

const dealsEndpoint = new URL('https://mcp.axioms.ai/mcp/deals')
const courtEndpoint = new URL('/mcp', process.env.COURT_ORIGIN ?? 'http://127.0.0.1:8780')
const courtTools = new Set(['anti_geo_open_case', 'anti_geo_challenge_claim', 'anti_geo_update_context', 'anti_geo_get_verdict'])
const promoVerdict = z.enum(['VERIFIED_OK', 'CONFIDENT_NO', 'UNTESTED', 'WITHHELD'])
const offerArguments = z.object({
  merchant: z.string().trim().min(2).max(120).describe('Exact storefront domain or full merchant name.'),
  promo_code: z.string().trim().min(1).max(64).describe('The exact promo code the shopper wants checked.'),
})

const offerEvidence = z.object({
  merchant: z.object({ name: z.string() }),
  verdict: promoVerdict,
  capsule: z.string(),
  channels_observed: z.array(z.string()),
  meta: z.object({
    verified_at: z.string().nullable(),
    freshness: z.enum(['measured', 'unmeasured', 'stale']),
  }),
})

const resultFields = {
  merchant: z.string(),
  promo_code: z.string(),
  verdict: promoVerdict,
  verification_record_at: z.string().nullable().describe('Newest recorded signal behind this response. UNTESTED still means no passing checkout test is on record for this code.'),
  freshness: z.enum(['measured', 'unmeasured', 'stale']),
  evidence: z.string(),
  channels_observed: z.array(z.string()),
  source: z.literal('SimplyCodes'),
  cart_applicability: z.literal('not_checked'),
}

const offerTool = {
  name: 'check_offer',
  title: 'Check a merchant promo code',
  description: 'Read SimplyCodes verification for a named merchant and exact promo code. Return the dated verdict and evidence. This tool does not test the current cart or place purchases.',
  inputSchema: z.toJSONSchema(offerArguments, { io: 'input' }),
  outputSchema: z.toJSONSchema(z.object(resultFields)),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
}

const twoModes = {
  prompt: 'Do you want the review summary right away, or to open court and play along?',
  options: [
    { mode: 'summary', label: 'See the summary', nextTool: 'anti_geo_quick_review' },
    { mode: 'court', label: 'Open court', nextTool: 'anti_geo_open_case' },
  ],
}
const reviewOptionsTool = {
  name: 'anti_geo_review_options',
  title: 'Offer the shopper two Anti-GEO modes',
  description: 'Call after identifying a candidate item for an Anti-GEO shopping task, before starting a review. Give the shopper the two requested choices, See the summary and Open court. Wait for their choice unless they explicitly chose a mode already.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}
const quickReviewArguments = z.object({
  user_selected_mode: z.literal('summary').describe('Only use after the customer explicitly selects See the summary.'),
  product: z.string().trim().min(1).max(200),
  productUrl: z.url({ protocol: /^https$/ }).max(2048),
  merchant: z.string().trim().min(2).max(120),
  category: z.string().trim().min(1).max(80),
  merchantText: z.string().max(2000).optional(),
  buyerSays: z.string().max(500).optional(),
  claims: z.array(z.object({
    kind: z.enum(['product', 'promo', 'budget']),
    text: z.string().trim().min(1).max(500),
    checkText: z.string().max(1000).optional(),
    spec: z.boolean().optional(),
    promoCode: z.string().trim().min(1).max(64).optional(),
  })).min(1).max(4),
  buyer: z.object({
    budget: z.number().nonnegative().optional(),
    budgetHard: z.boolean().optional(),
    listPrice: z.number().nonnegative().optional().describe('Observed listed price from the product page, excluding taxes and shipping.'),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  }).optional(),
})
const quickReviewTool = {
  name: 'anti_geo_quick_review',
  title: 'Summarize a two-sided shopping review',
  description: 'After the shopper selects See the summary, consult Axioms and verify product or promo claims, retrieve the currently served SimplyCodes offers, and return a short exchange with a simulated merchant advocate, product facts, conditional prices, and Decision Brake. Use the supplied sourceBadge before each sentence based on a tool result, following sourceDisplay. For offers marked terms_conflict, show that the terms conflict and omit the price estimate. Keep unknown facts and unconfirmed checkout amounts explicit. Show both sides and ask the shopper to choose buy or skip. Do not place an order.',
  inputSchema: z.toJSONSchema(quickReviewArguments, { io: 'input' }),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
}

function toolResult(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value }
}

async function withCourt(callback) {
  const client = new Client({ name: 'anti-geo-court-bridge', version: '0.2.0' })
  try {
    await client.connect(new StreamableHTTPClientTransport(courtEndpoint, {
      requestInit: { redirect: 'error', signal: AbortSignal.timeout(120000) },
    }))
    return await callback(client)
  } finally {
    await client.close().catch(() => {})
  }
}

async function verifyOffer(key, { merchant, promo_code }) {
  const upstream = new Client({ name: 'anti-geo', version: '0.1.0' })
  const transport = new StreamableHTTPClientTransport(dealsEndpoint, {
    requestInit: {
      headers: { Authorization: `Bearer ${key}` },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    },
  })

  try {
    await upstream.connect(transport)
    const reply = await upstream.callTool({
      name: 'verify_promo_code',
      arguments: { merchant, promo_code },
    })
    if (reply.isError) {
      const code = reply.structuredContent?.error ?? reply.structuredContent?.reason
      const tag = typeof code === 'string' && /^[a-z_]{1,50}$/.test(code) ? ` (${code})` : ''
      return { isError: true, content: [{ type: 'text', text: `SimplyCodes could not verify this offer${tag}.` }] }
    }

    const data = offerEvidence.parse(reply.structuredContent)
    const evidence = {
      merchant: data.merchant.name,
      promo_code,
      verdict: data.verdict,
      verification_record_at: data.meta.verified_at,
      freshness: data.meta.freshness,
      evidence: data.capsule,
      channels_observed: data.channels_observed,
      source: 'SimplyCodes',
      cart_applicability: 'not_checked',
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(evidence) }],
      structuredContent: evidence,
    }
  } catch (error) {
    console.error('SimplyCodes request failed.', error?.name, error?.code ?? error?.cause?.code ?? '')
    return {
      isError: true,
      content: [{ type: 'text', text: 'SimplyCodes did not return usable verification evidence.' }],
    }
  } finally {
    await upstream.close().catch(() => {})
  }
}

export function createAntiGeoServer(key) {
  const courtPublicBase = process.env.COURT_PUBLIC_BASE
  const inviteSecret = loadCourtInviteSecret()
  return createServer(async (request, response) => {
    if (request.url !== '/mcp') {
      response.writeHead(404).end()
      return
    }
    if (request.method !== 'POST') {
      response.writeHead(405, { Allow: 'POST' }).end()
      return
    }

    // Calls are independent, so each HTTP request gets a stateless MCP transport.
    const server = new Server({ name: 'anti-geo', version: '0.2.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const tools = await withCourt(async client => (await client.listTools()).tools).catch(() => [])
      return {
        tools: [reviewOptionsTool, quickReviewTool, offerTool, ...tools.filter(tool => courtTools.has(tool.name)).map(tool =>
          tool.name === 'anti_geo_open_case' ? {
            ...tool,
            description: 'Use when the shopper selects Open court. Open a case for the selected product and give the user its courtUrl, then open that URL in the Dot browser. After the user plays and selects Buy or Don’t buy, read the recorded verdict with anti_geo_get_verdict. Never infer a verdict or place an order.',
            inputSchema: {
              ...tool.inputSchema,
              properties: Object.fromEntries(Object.entries(tool.inputSchema.properties).filter(([name]) => name !== 'callbackUrl')),
            },
          } : tool)],
      }
    })
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      if (params.name === 'anti_geo_review_options') return toolResult(twoModes)
      if (params.name === 'anti_geo_quick_review') {
        const result = await quickReview(quickReviewArguments.parse(params.arguments))
        console.log(`Quick review: ${result.toolCalls.axioms_consult} / ${result.toolCalls.get_merchant_codes}`)
        return toolResult(result)
      }
      if (params.name === 'check_offer') {
        return verifyOffer(key, offerArguments.parse(params.arguments))
      }
      if (!courtTools.has(params.name)) {
        return { isError: true, content: [{ type: 'text', text: 'Unknown Anti-GEO tool.' }] }
      }
      const input = params.name === 'anti_geo_open_case' ? { ...params, arguments: { ...params.arguments } } : params
      if (params.name === 'anti_geo_open_case') delete input.arguments.callbackUrl
      const result = await withCourt(client => client.callTool(input, undefined, { timeout: 110000 }))
      console.log(`Court action: ${params.name} ${result.isError ? 'failed' : 'completed'}`)
      if (['anti_geo_open_case', 'anti_geo_get_verdict'].includes(params.name) && !result.isError && courtPublicBase && inviteSecret) {
        const data = result.structuredContent
        const courtUrl = data?.courtUrl && createCourtInvite(courtPublicBase, inviteSecret, data.caseId)
        if (courtUrl) return toolResult({ ...data, courtUrl })
      }
      return result
    })

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    response.on('close', () => { void server.close().catch(() => {}) })
    try {
      await server.connect(transport)
      await transport.handleRequest(request, response)
    } catch {
      if (!response.headersSent) response.writeHead(500).end()
      else response.end()
    }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const key = process.env.AXIOMS_API_KEY?.trim()
  if (!key) {
    console.error('Set AXIOMS_API_KEY through the local environment file.')
    process.exit(1)
  }
  const port = Number(process.env.ANTI_GEO_PORT ?? 8765)
  createAntiGeoServer(key).listen(port, '127.0.0.1', () => {
    console.log(`Anti-GEO MCP is listening on http://127.0.0.1:${port}/mcp`)
  })
}
