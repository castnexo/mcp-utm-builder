#!/usr/bin/env node
/**
 * MCP server for Castnexo UTM Builder.
 *
 * Exposes read and create operations over UTM links, short links, clients and campaigns.
 * Authentication uses a personal API key created in the UTM Builder web app.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const API_URL = (process.env.CASTNEXO_API_URL || 'https://api.castnexo.com.br').replace(/\/+$/, '')
const API_KEY = process.env.CASTNEXO_API_KEY || ''

/**
 * Key shape is validated locally so a typo fails immediately with a clear message instead of
 * turning into an opaque 401 on the first tool call.
 */
const KEY_RE = /^cnx_live_[0-9a-f]{64}$/

/** Requests give up rather than hanging a tool call forever. */
const TIMEOUT_MS = 15_000

class ApiError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ApiError'
  }
}

/**
 * Turns a failed response into a message the user can act on.
 *
 * The API key is never included, not even indirectly: this string reaches agent transcripts and
 * logs, and a credential that shows up there has to be treated as leaked.
 */
async function describeFailure(res: Response): Promise<string> {
  let code = ''
  let detail = ''
  try {
    const body = (await res.json()) as { code?: string; error?: string }
    code = body?.code ?? ''
    detail = body?.error ?? ''
  } catch {
    // Body was not JSON. Status alone still tells the user enough to act.
  }

  if (res.status === 401) {
    if (code === 'key_expired') return 'Your API key expired. Renew it in UTM Builder under Settings, API keys.'
    if (code === 'key_revoked') return 'Your API key was revoked. Create a new one in UTM Builder under Settings, API keys.'
    return 'Your API key was not accepted. Check CASTNEXO_API_KEY, or create a new key in UTM Builder.'
  }
  if (res.status === 403) {
    if (code === 'method_not_allowed_for_key') {
      return 'This operation is not available to API keys. It has to be done in the UTM Builder web app.'
    }
    if (code === 'scope_missing') return 'This key does not have access to UTM Builder.'
    return detail || 'This operation was refused.'
  }
  if (res.status === 404) return 'Not found. Check the id you passed.'
  if (res.status === 429) return 'Too many requests. Wait a moment and try again.'
  if (res.status >= 500) return 'The Castnexo API is unavailable right now. Try again shortly.'
  return detail || `Request failed with status ${res.status}.`
}

async function call(
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  opts: { query?: Record<string, string | undefined>; body?: unknown } = {},
): Promise<unknown> {
  const url = new URL(API_URL + path)
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v))
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  let res: Response
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: controller.signal,
    })
  } catch (err) {
    // The thrown error can carry the request URL, and the URL is safe, but the cause chain is
    // not worth forwarding verbatim. Report the condition, not the internals.
    if ((err as { name?: string })?.name === 'AbortError') {
      throw new ApiError(`Request timed out after ${TIMEOUT_MS / 1000}s.`)
    }
    throw new ApiError('Could not reach the Castnexo API. Check your connection.')
  } finally {
    clearTimeout(timer)
  }

  if (!res.ok) throw new ApiError(await describeFailure(res))
  if (res.status === 204) return { ok: true }
  return res.json()
}

// ─── Tool definitions ────────────────────────────────────────────────────────

const str = (description: string) => ({ type: 'string' as const, description })

const TOOLS = [
  {
    name: 'listar_clientes',
    description: 'List the clients in your UTM Builder account.',
    inputSchema: { type: 'object' as const, properties: {}, additionalProperties: false },
    run: () => call('GET', '/api/utm-builder/clients'),
  },
  {
    name: 'listar_campanhas',
    description: 'List campaigns. Pass client_id to list only the campaigns of one client.',
    inputSchema: {
      type: 'object' as const,
      properties: { client_id: str('Optional client id to filter by.') },
      additionalProperties: false,
    },
    run: (a: Record<string, string>) =>
      call('GET', '/api/utm-builder/campaigns', { query: { client_id: a.client_id } }),
  },
  {
    name: 'listar_links',
    description:
      'List saved links. Pass campaign_id to filter by campaign, or link_type ("utm" or "short") to filter by kind.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        campaign_id: str('Optional campaign id to filter by.'),
        link_type: { type: 'string' as const, enum: ['utm', 'short'], description: 'Optional kind of link.' },
      },
      additionalProperties: false,
    },
    run: (a: Record<string, string>) =>
      call('GET', '/api/utm-builder/links', { query: { campaign_id: a.campaign_id, link_type: a.link_type } }),
  },
  {
    name: 'ver_stats',
    description: 'Show click counts. Pass link_id for one link, or campaign_id for a whole campaign.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        link_id: str('Optional link id.'),
        campaign_id: str('Optional campaign id.'),
      },
      additionalProperties: false,
    },
    run: (a: Record<string, string>) =>
      call('GET', '/api/utm-builder/stats', { query: { link_id: a.link_id, campaign_id: a.campaign_id } }),
  },
  {
    name: 'criar_cliente',
    description: 'Create a client, which groups campaigns and links.',
    inputSchema: {
      type: 'object' as const,
      properties: { name: str('Client name.'), website: str('Optional website.') },
      required: ['name'],
      additionalProperties: false,
    },
    run: (a: Record<string, string>) =>
      call('POST', '/api/utm-builder/clients', { body: { name: a.name, website: a.website } }),
  },
  {
    name: 'criar_campanha',
    description: 'Create a campaign inside a client.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        client_id: str('Id of the client this campaign belongs to.'),
        name: str('Campaign name.'),
        description: str('Optional description.'),
      },
      required: ['client_id', 'name'],
      additionalProperties: false,
    },
    run: (a: Record<string, string>) =>
      call('POST', '/api/utm-builder/campaigns', {
        body: { client_id: a.client_id, name: a.name, description: a.description },
      }),
  },
  {
    name: 'criar_link_utm',
    description:
      'Create a tracked link with UTM parameters. UTM values are normalized server-side (lowercased, accents removed, spaces turned into hyphens) so reports do not split the same source into several rows.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        destination_url: str('The page the link should open.'),
        utm_source: str('The canonical platform the traffic comes from, for example "facebook" or "google". Keep one platform to one value so reports do not split.'),
        utm_medium: str('The kind of traffic, for example "cpc" or "email".'),
        utm_campaign: str('Campaign name for reporting.'),
        utm_term: str('Optional term, often the keyword.'),
        utm_content: str('Optional content identifier, useful to tell two creatives apart.'),
        campaign_id: str('Optional campaign id to file this link under.'),
      },
      required: ['destination_url'],
      additionalProperties: false,
    },
    run: (a: Record<string, string>) =>
      call('POST', '/api/utm-builder/links', {
        body: {
          destination_url: a.destination_url,
          utm_source: a.utm_source,
          utm_medium: a.utm_medium,
          utm_campaign: a.utm_campaign,
          utm_term: a.utm_term,
          utm_content: a.utm_content,
          campaign_id: a.campaign_id,
        },
      }),
  },
  {
    name: 'criar_short_link',
    description: 'Create a short link with no UTM parameters.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        destination_url: str('The page the short link should open.'),
        label: str('Optional label to recognize it later.'),
      },
      required: ['destination_url'],
      additionalProperties: false,
    },
    run: (a: Record<string, string>) =>
      call('POST', '/api/utm-builder/short-links', {
        body: { destination_url: a.destination_url, label: a.label },
      }),
  },
  {
    name: 'atualizar_link',
    // 🔴 A description diz REPLACE porque a API é REPLACE. Ela já disse "only fields you pass are
    // changed", o que era falso e destrutivo: o handler trata ausência de campaign_id como
    // desvínculo e grava NULL nas UTMs que não vierem. Um agente corrigindo só o destino apagaria
    // a campanha e todas as UTMs do link, sem erro. A tool de maior dano por chamada tem de
    // descrever o dano.
    description:
      'Replace an existing link, keeping the same short code. Use it to fix the destination of a link that is already published. ' +
      'IMPORTANT: this REPLACES the link, it does not patch it. Any UTM field you leave out is CLEARED, and leaving out campaign_id unfiles the link from its campaign. ' +
      'Call listar_links first, then send back every field you want to keep, changing only what should change. ' +
      'Custom query parameters that are not UTMs cannot be preserved through this tool, so a link that has them should be edited in the web app instead.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: str('Id of the link to replace.'),
        destination_url: str('The destination. Required: the API rejects the call without it.'),
        utm_source: str('utm_source to keep or change. Left out means cleared.'),
        utm_medium: str('utm_medium to keep or change. Left out means cleared.'),
        utm_campaign: str('utm_campaign to keep or change. Left out means cleared.'),
        utm_term: str('utm_term to keep or change. Left out means cleared.'),
        utm_content: str('utm_content to keep or change. Left out means cleared.'),
        campaign_id: str('Campaign id to keep or change. Left out unfiles the link.'),
      },
      // `destination_url` é obrigatório aqui porque o backend o exige (`validateDestinationUrl`
      // roda antes de tudo e devolve 400 sem ele). Declarar no schema faz o agente perguntar em
      // vez de descobrir com um erro.
      required: ['id', 'destination_url'],
      additionalProperties: false,
    },
    run: (a: Record<string, string>) => {
      const { id, ...campos } = a
      return call('PUT', `/api/utm-builder/links/${encodeURIComponent(id)}`, { body: campos })
    },
  },
] as const

// ─── Server ──────────────────────────────────────────────────────────────────

const server = new Server(
  { name: '@castnexo/mcp-utm-builder', version: '0.1.0' },
  { capabilities: { tools: {} } },
)

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
}))

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const tool = TOOLS.find((t) => t.name === request.params.name)
  if (!tool) {
    return { content: [{ type: 'text', text: `Unknown tool: ${request.params.name}` }], isError: true }
  }
  try {
    const args = (request.params.arguments ?? {}) as Record<string, string>
    const data = await tool.run(args)
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }
  } catch (err) {
    // Only our own message is surfaced. An unexpected error is reported as a generic failure so
    // nothing from the request internals reaches the transcript.
    const text = err instanceof ApiError ? err.message : 'Unexpected error while calling the Castnexo API.'
    return { content: [{ type: 'text', text }], isError: true }
  }
})

async function main() {
  if (!API_KEY) {
    console.error('CASTNEXO_API_KEY is not set. Create a key in UTM Builder under Settings, API keys.')
    process.exit(1)
  }
  if (!KEY_RE.test(API_KEY)) {
    // The value itself is never printed: this message ends up in logs the user may share.
    console.error('CASTNEXO_API_KEY does not look like a Castnexo key. It should start with cnx_live_.')
    process.exit(1)
  }
  await server.connect(new StdioServerTransport())
}

main().catch((err) => {
  console.error('Failed to start:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
