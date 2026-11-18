#!/usr/bin/env node
/**
 * MCP server for Castnexo UTM Builder.
 *
 * Exposes read and create operations over UTM links, short links, clients and campaigns.
 * Authentication uses a personal API key created in the UTM Builder web app.
 */
import { readFileSync } from 'node:fs'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

/**
 * Identity comes from package.json, never from a literal here.
 *
 * The server announces this on every result, so a hardcoded copy would drift silently on the
 * first release where someone bumps one and forgets the other. Nothing tests a version string.
 */
const pkg = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { name: string; version: string }

const API_URL = (process.env.CASTNEXO_API_URL || 'https://api.castnexo.com.br').replace(/\/+$/, '')
const API_KEY = process.env.CASTNEXO_API_KEY || ''

/**
 * Key shape is validated locally so a typo fails immediately with a clear message instead of
 * turning into an opaque 401 on the first tool call.
 */
const KEY_RE = /^cnx_live_[0-9a-f]{64}$/

/** Requests give up rather than hanging a tool call forever. */
const TIMEOUT_MS = 15_000

/**
 * Listing caps.
 *
 * The list endpoints return the full table, and `get_stats` with no filter returns up to 200
 * links. Without a cap the whole payload lands in the agent's
 * context, which costs tokens on every turn and can outlive the timeout on a large account.
 *
 * The cut is client-side and ALWAYS announced — a silent truncation would make the agent reason
 * over a partial set believing it is complete, which is worse than no cap at all.
 */
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200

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
async function describeFailure(res: Response, notFoundHint?: string): Promise<string> {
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
  // The hint turns a dead end into a next step: the caller says which tool lists valid ids.
  if (res.status === 404) return `Not found. Check the id you passed.${notFoundHint ? ` ${notFoundHint}` : ''}`
  if (res.status === 429) return 'Too many requests. Wait a moment and try again.'
  if (res.status >= 500) return 'The Castnexo API is unavailable right now. Try again shortly.'
  return detail || `Request failed with status ${res.status}.`
}

async function call(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH',
  path: string,
  opts: { query?: Record<string, string | undefined>; body?: unknown; notFoundHint?: string } = {},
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

  if (!res.ok) throw new ApiError(await describeFailure(res, opts.notFoundHint))
  if (res.status === 204) return { ok: true }
  return res.json()
}

/** Reads and removes `limit`, which is a client-side concern the API knows nothing about. */
function takeLimit(a: Record<string, string>): number {
  const raw = Number(a.limit)
  if (!Number.isFinite(raw)) return DEFAULT_LIMIT
  return Math.min(Math.max(Math.trunc(raw), 1), MAX_LIMIT)
}

/** Caps a list result and says so. Silence here would let the agent treat a slice as the whole. */
function capList(data: unknown, limit: number): { data: unknown; note?: string } {
  if (Array.isArray(data) && data.length > limit) {
    return {
      data: data.slice(0, limit),
      note: `Showing ${limit} of ${data.length} results. Narrow the filters, or raise limit (max ${MAX_LIMIT}).`,
    }
  }
  return { data }
}

/** The API's own cap on `get_stats` with no filter. */
const API_STATS_CAP = 200

interface StatsTotals {
  total_links: number
  total_clicks: number
  truncated: boolean
}

/**
 * Separates the rows of `get_stats` from what can be said about the whole account.
 *
 * With `totals=1` the API answers `{ rows, total_links, total_clicks, truncated }`. A backend that
 * predates the parameter ignores it and answers a bare array, and then the only honest statement
 * at the cap is that the list may be incomplete: adding up those rows gives a floor, not a total.
 * The cap exists only on the unfiltered call, so a filtered list is always whole.
 */
function readStats(raw: unknown, filtered: boolean): { rows: unknown; totals?: StatsTotals; note?: string } {
  if (Array.isArray(raw)) {
    if (filtered || raw.length < API_STATS_CAP) return { rows: raw }
    return {
      rows: raw,
      note: `The API returned ${raw.length} links, its maximum, so the account may have more. Do not report the sum of these rows as the account total.`,
    }
  }
  const body = raw as { rows?: unknown; total_links?: unknown; total_clicks?: unknown; truncated?: unknown } | null
  if (!Array.isArray(body?.rows)) throw new ApiError('The Castnexo API returned an unexpected response.')
  const totalLinks = typeof body.total_links === 'number' ? body.total_links : NaN
  const totalClicks = typeof body.total_clicks === 'number' ? body.total_clicks : NaN
  if (!Number.isFinite(totalLinks) || !Number.isFinite(totalClicks)) return readStats(body.rows, filtered)

  const totals = { total_links: totalLinks, total_clicks: totalClicks, truncated: body.truncated === true }
  const summary = `Totals for ${totalLinks} ${totalLinks === 1 ? 'link' : 'links'}: ${totalClicks} ${totalClicks === 1 ? 'click' : 'clicks'}.`
  return {
    rows: body.rows,
    totals,
    note: totals.truncated
      ? `${summary} The API lists only the ${body.rows.length} most-clicked links, so use these totals and do not add up the rows.`
      : summary,
  }
}

// ─── Tool definitions ────────────────────────────────────────────────────────

const str =(description: string) => ({ type: 'string' as const, description })
const limitProp = {
  type: 'integer' as const,
  minimum: 1,
  maximum: MAX_LIMIT,
  default: DEFAULT_LIMIT,
  description: `Max results to return. Defaults to ${DEFAULT_LIMIT}, hard cap ${MAX_LIMIT}.`,
}

/** Every tool talks to a remote API, so `openWorldHint` is true across the board. */
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
const CREATE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }

const TOOLS = [
  {
    name: 'list_clients',
    title: 'List clients',
    annotations: READ,
    description: 'List the clients in your UTM Builder account.',
    inputSchema: {
      type: 'object' as const,
      properties: { limit: limitProp },
      additionalProperties: false,
    },
    run: () => call('GET', '/api/utm-builder/clients'),
    list: true,
  },
  {
    name: 'list_campaigns',
    title: 'List campaigns',
    annotations: READ,
    description: 'List campaigns. Pass client_id to list only the campaigns of one client.',
    inputSchema: {
      type: 'object' as const,
      properties: { client_id: str('Optional client id to filter by.'), limit: limitProp },
      additionalProperties: false,
    },
    run: (a: Record<string, string>) =>
      call('GET', '/api/utm-builder/campaigns', {
        query: { client_id: a.client_id },
        notFoundHint: 'Use list_clients to see valid client ids.',
      }),
    list: true,
  },
  {
    name: 'list_links',
    title: 'List links',
    annotations: READ,
    description:
      'List saved links. Pass campaign_id to filter by campaign, or link_type ("utm" or "short") to filter by kind.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        campaign_id: str('Optional campaign id to filter by.'),
        link_type: { type: 'string' as const, enum: ['utm', 'short'], description: 'Optional kind of link.' },
        limit: limitProp,
      },
      additionalProperties: false,
    },
    run: (a: Record<string, string>) =>
      call('GET', '/api/utm-builder/links', {
        query: { campaign_id: a.campaign_id, link_type: a.link_type },
        notFoundHint: 'Use list_campaigns to see valid campaign ids.',
      }),
    list: true,
  },
  {
    name: 'get_stats',
    title: 'Get click stats',
    annotations: READ,
    description:
      'Show click counts. Pass link_id for one link, or campaign_id for a whole campaign. ' +
      'With neither, it covers the whole account, listing at most the 200 most-clicked links. ' +
      'Use the totals in the result for account or campaign figures instead of adding up the rows, because the list can be cut.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        link_id: str('Optional link id.'),
        campaign_id: str('Optional campaign id.'),
        limit: limitProp,
      },
      additionalProperties: false,
    },
    run: (a: Record<string, string>) =>
      call('GET', '/api/utm-builder/stats', {
        query: { link_id: a.link_id, campaign_id: a.campaign_id, totals: '1' },
        notFoundHint: 'Use list_links to see valid link ids.',
      }),
    list: true,
    stats: true,
  },
  {
    name: 'create_client',
    title: 'Create client',
    annotations: CREATE,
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
    name: 'create_campaign',
    title: 'Create campaign',
    annotations: CREATE,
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
        notFoundHint: 'Use list_clients to see valid client ids.',
      }),
  },
  {
    name: 'create_utm_link',
    title: 'Create UTM link',
    annotations: CREATE,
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
    name: 'create_short_link',
    title: 'Create short link',
    annotations: CREATE,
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
    name: 'update_link',
    title: 'Replace UTM link',
    // 🔴 A description diz REPLACE porque a API é REPLACE. Ela já disse "only fields you pass are
    // changed", o que era falso e destrutivo: o handler trata ausência de campaign_id como
    // desvínculo e grava NULL nas UTMs que não vierem. Um agente corrigindo só o destino apagaria
    // a campanha e todas as UTMs do link, sem erro. A tool de maior dano por chamada tem de
    // descrever o dano.
    //
    // 🔒 E tem de descrevê-lo à MÁQUINA também: `destructiveHint` é o canal que o host lê para
    // decidir se pede confirmação ao usuário. Até 2026-08-28 só a description dizia, o que
    // protegia o leitor humano e ninguém mais.
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    description:
      'Replace an existing UTM link, keeping the same short code. Use it to fix the destination of a link that is already published. ' +
      'IMPORTANT: this REPLACES the link, it does not patch it. Any UTM field you leave out is CLEARED, and leaving out campaign_id unfiles the link from its campaign. ' +
      'Call list_links first, then send back every field you want to keep, changing only what should change. ' +
      'Custom query parameters that are not UTMs cannot be preserved through this tool, so a link that has them should be edited in the web app instead. ' +
      'For short links use update_short_link, which patches instead of replacing.',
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
      return call('PUT', `/api/utm-builder/links/${encodeURIComponent(id)}`, {
        body: campos,
        notFoundHint: 'Use list_links to see valid link ids.',
      })
    },
  },
  {
    name: 'update_short_link',
    title: 'Update short link',
    // Esta é PATCH de verdade: o backend só toca as colunas que vierem no body
    // (`utmBuilderLinks.ts:417`). Por isso NÃO leva `destructiveHint` — ao contrário de
    // `update_link`, omitir um campo aqui não apaga nada.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description:
      'Update a short link, keeping the same short code. Unlike update_link, this only changes the fields you pass: anything you leave out stays as it is. ' +
      'The short code does not change, so anyone holding the old link will land on the new destination.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        id: str('Id of the short link to update.'),
        destination_url: str('Optional new destination.'),
        label: str('Optional new label.'),
      },
      required: ['id'],
      additionalProperties: false,
    },
    run: (a: Record<string, string>) => {
      const { id, ...campos } = a
      return call('PATCH', `/api/utm-builder/short-links/${encodeURIComponent(id)}`, {
        body: campos,
        notFoundHint: 'Use list_links with link_type "short" to see valid ids.',
      })
    },
  },
] as const

// ─── Server ──────────────────────────────────────────────────────────────────

const server = new Server({ name: pkg.name, version: pkg.version }, { capabilities: { tools: {} } })

// 🔒 Este map é a fronteira real do que o host enxerga. Enquanto ele listava só
// `{name, description, inputSchema}`, qualquer campo novo em TOOLS — `annotations` inclusive —
// existia no código e NUNCA chegava ao cliente. Um teste sobre a constante passaria com o defeito
// de pé: a asserção tem de ser sobre a resposta de `tools/list`. Ver review-task12.md B1.
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({
    name,
    title,
    description,
    inputSchema,
    annotations,
  })),
}))

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const tool = TOOLS.find((t) => t.name === request.params.name)
  if (!tool) {
    return {
      content: [
        {
          type: 'text',
          text: `Unknown tool: ${request.params.name}. Available: ${TOOLS.map((t) => t.name).join(', ')}.`,
        },
      ],
      isError: true,
    }
  }
  try {
    const args = (request.params.arguments ?? {}) as Record<string, string>
    const raw = await tool.run(args)
    const stats = 'stats' in tool && tool.stats ? readStats(raw, Boolean(args.link_id || args.campaign_id)) : undefined
    const listed = stats ? stats.rows : raw
    const { data, note: capNote } =
      'list' in tool && tool.list ? capList(listed, takeLimit(args)) : { data: listed, note: undefined }
    const note = [stats?.note, capNote].filter(Boolean).join(' ') || undefined
    const text = note ? `${note}\n\n${JSON.stringify(data, null, 2)}` : JSON.stringify(data, null, 2)
    // The text block stays the primary payload: not every host reads `structuredContent` yet.
    return {
      content: [{ type: 'text', text }],
      structuredContent: {
        result: data,
        ...(stats?.totals ? { totals: stats.totals } : {}),
        ...(note ? { note } : {}),
      },
    }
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
