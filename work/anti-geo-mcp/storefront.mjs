import { lookup } from 'node:dns'
import { get } from 'node:https'
import { isIP } from 'node:net'
import { parseDocument, DomUtils } from 'htmlparser2'
import ipaddr from 'ipaddr.js'

const storefront = host => host.toLowerCase().replace(/^www\./, '')
const visibleTags = new Set(['p', 'li', 'dt', 'dd', 'td', 'figcaption'])
const ignoredTags = new Set(['script', 'style', 'template', 'noscript', 'svg', 'nav', 'footer', 'header'])
const policyLink = /\b(returns?|refunds?|warranty|shipping|delivery|trial)\b/i
const maxBytes = 2_500_000

function publicLookup(host, options, callback) {
  lookup(host, { all: true }, (error, addresses) => {
    if (error) return callback(error)
    const publicAddresses = addresses.filter(({ address }) => {
      const ip = ipaddr.process(address)
      return ip.range() === 'unicast' && (ip.kind() === 'ipv4' || ip.parts[0] >= 0x2000 && ip.parts[0] < 0x4000)
    })
    if (!publicAddresses.length) return callback(new Error('The storefront did not resolve to a public address.'))
    if (options.all) return callback(null, publicAddresses)
    callback(null, publicAddresses[0].address, publicAddresses[0].family)
  })
}

function readPage(url, host, signal, format = 'html', redirects = 3) {
  if (url.protocol !== 'https:' || url.port || url.username || url.password
    || isIP(url.hostname) || !url.hostname.includes('.') || storefront(url.hostname) !== host) {
    return Promise.reject(new Error('A public HTTPS page on the same storefront is required.'))
  }
  const accept = format === 'json' ? 'application/json' : 'text/html,application/xhtml+xml'
  const contentType = format === 'json' ? /^application\/json\b/i : /^(text\/html|application\/xhtml\+xml)\b/i
  return new Promise((resolve, reject) => {
    const request = get(url, {
      lookup: publicLookup, agent: false, signal,
      headers: { Accept: accept, 'User-Agent': 'Anti-GEO-Court/0.2' },
    }, response => {
      if (redirects && [301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
        response.destroy()
        try { resolve(readPage(new URL(response.headers.location, url), host, signal, format, redirects - 1)) }
        catch (error) { reject(error) }
        return
      }
      if (response.statusCode !== 200 || !contentType.test(response.headers['content-type'] ?? '')) {
        response.destroy()
        reject(new Error(`Storefront content unavailable (HTTP ${response.statusCode}).`))
        return
      }
      const buffers = []
      let total = 0
      response.on('data', chunk => {
        total += chunk.length
        if (total > maxBytes) response.destroy(new Error('The storefront response is too large.'))
        else buffers.push(chunk)
      })
      response.once('error', reject)
      response.once('end', () => resolve({ url: url.href, body: Buffer.concat(buffers).toString('utf8') }))
    })
    request.once('error', reject)
  })
}

const clean = text => String(text ?? '').replace(/\s+/g, ' ').trim()

export function extractStorefrontPage({ url, html }, kind = 'product') {
  const dom = parseDocument(html)
  const all = DomUtils.findAll(() => true, dom.children)
  const main = all.find(node => node.name === 'main' || node.attribs.role === 'main')
  const ogTitle = all.find(node => node.name === 'meta' && node.attribs.property === 'og:title')
  const titleNode = all.find(node => node.name === 'title')
  const title = clean(ogTitle?.attribs.content || (titleNode && DomUtils.textContent(titleNode))).slice(0, 200)
  const passages = new Set()
  function add(value) {
    if (typeof value !== 'string') return
    const text = clean(value)
    for (const part of text.split(/(?<=[.!?])\s+|(?<=[。！？])/)) {
      const sentence = part.trim()
      if (sentence.length >= 18 && passages.size < 140) passages.add(sentence.slice(0, 420))
    }
  }

  function productData(value) {
    if (Array.isArray(value)) return value.forEach(productData)
    if (!value || typeof value !== 'object') return
    if ([value['@type']].flat().includes('Product')) add(value.description)
    productData(value['@graph'])
  }
  if (kind === 'product') {
    for (const script of all.filter(node => node.name === 'script' && node.attribs.type === 'application/ld+json')) {
      try { productData(JSON.parse(DomUtils.textContent(script))) } catch { /* malformed structured metadata */ }
    }
  }
  const walk = (nodes, insideBlock = false) => {
    for (const node of nodes) {
      if (!node.attribs || ignoredTags.has(node.name) || 'hidden' in node.attribs || node.attribs['aria-hidden'] === 'true') continue
      const block = visibleTags.has(node.name)
      if (block && !insideBlock) add(DomUtils.textContent(node))
      if (node.children) walk(node.children, insideBlock || block)
    }
  }
  walk(main?.children ?? all.find(node => node.name === 'body')?.children ?? dom.children)

  const links = new Map()
  for (const node of all.filter(node => node.name === 'a' && node.attribs.href)) {
    const label = clean(DomUtils.textContent(node))
    if (!policyLink.test(label)) continue
    try {
      const target = new URL(node.attribs.href, url)
      const page = new URL(url)
      if (target.protocol !== 'https:' || storefront(target.hostname) !== storefront(page.hostname) || target.pathname === page.pathname) continue
      links.set(target.origin + target.pathname, label)
    } catch { /* malformed links are skipped */ }
  }
  return { title, url, kind, passages: [...passages], policyPages: [...links.keys()].slice(0, 2) }
}

export async function readStorefront(productUrl, merchant) {
  const url = new URL(productUrl)
  const host = storefront(url.hostname)
  const merchantHost = /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(merchant) ? storefront(merchant) : null
  if (merchantHost && merchantHost !== host) throw new Error('The product URL does not match the merchant domain.')
  url.hash = ''
  const signal = AbortSignal.timeout(8500)
  let product
  try {
    const page = await readPage(url, host, signal)
    product = extractStorefrontPage({ url: page.url, html: page.body })
  } catch (error) {
    if (!/^\/products\/[^/]+\/?$/.test(url.pathname)) throw error
  }
  if (!product?.passages.length && /^\/products\/[^/]+\/?$/.test(url.pathname)) {
    const dataUrl = new URL(url)
    dataUrl.pathname = dataUrl.pathname.replace(/\/$/, '') + '.json'
    const page = await readPage(dataUrl, host, signal, 'json')
    const item = JSON.parse(page.body)?.product
    if (item?.title && typeof item.body_html === 'string') {
      const { passages } = extractStorefrontPage({ url: url.href, html: item.body_html })
      product = { title: clean(item.title).slice(0, 200), url: url.href, kind: 'product', passages, policyPages: product?.policyPages ?? [] }
    }
  }
  if (!product) throw new Error('No product content was available.')
  const extra = await Promise.allSettled(product.policyPages.map(async link => {
    const page = await readPage(new URL(link), host, signal)
    return extractStorefrontPage({ url: page.url, html: page.body }, 'policy')
  }))
  return [product, ...extra.flatMap(page => page.status === 'fulfilled' && page.value.passages.length ? [page.value] : [])]
}

const stop = new Set('is are the who what where when why which with does that this from have there about just under for and but your can tell how you their they product merchant'.split(' '))
const keywords = text => new Set((String(text).toLowerCase().match(/\p{L}[\p{L}\p{N}]{2,}/gu) ?? [])
  .filter(token => !stop.has(token)).map(token => token.replace(/(?:ing|ed|s)$/, '')))

export function retrieveStorefront(pages, query, limit = 3) {
  const terms = keywords(query)
  const aboutPolicy = policyLink.test(query)
  const ranked = pages.flatMap(page => page.passages.map(text => {
    const score = [...keywords(text)].filter(word => terms.has(word)).length
    const policyWeight = score > 0 && aboutPolicy && page.kind === 'policy' ? 1 : 0
    return { text, url: page.url, title: page.title, kind: page.kind, score: score + policyWeight }
  }))
  const seen = new Set()
  return ranked.filter(item => item.score > 0).sort((a, b) => b.score - a.score).filter(item => {
    if (seen.has(item.text)) return false
    seen.add(item.text)
    return true
  }).slice(0, limit).map(({ score, ...source }) => source)
}
