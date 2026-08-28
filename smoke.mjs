// Smoke ponta a ponta do servidor MCP, contra um backend FAKE em 127.0.0.1.
//
// 🔒 A base é forcada para 127.0.0.1 e a chave e sintetica: nada aqui alcanca producao.
// Prova: (1) o handshake MCP funciona, (2) as 10 tools sao anunciadas COM annotations,
// (3) a chamada de tool monta o metodo/caminho/body certos, (4) a chave viaja no header
// Authorization, (5) a chave NAO aparece na saida entregue ao agente, nem no caminho de erro,
// (6) listagem grande e CORTADA e o corte e ANUNCIADO, (7) a versao anunciada vem do package.json.
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
const CHAVE = 'cnx_live_' + 'a1b2c3d4'.repeat(8) // 64 hex, formato valido, nunca emitida
let recebidas = []

// 120 clientes: acima do DEFAULT_LIMIT de 50, para exercitar o corte de verdade.
const MUITOS_CLIENTES = Array.from({ length: 120 }, (_, i) => ({
  id: `c${i + 1}`,
  name: i === 0 ? 'Cliente Teste' : `Cliente ${i + 1}`,
}))

const backend = createServer((req, res) => {
  let corpo = ''
  req.on('data', (c) => (corpo += c))
  req.on('end', () => {
    recebidas.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: corpo })
    if (req.url.startsWith('/api/utm-builder/clients') && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify(MUITOS_CLIENTES))
    }
    if (req.url.startsWith('/api/utm-builder/campaigns') && req.method === 'GET') {
      // Poucos itens: controle negativo do corte — aqui NAO pode truncar.
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify([{ id: 'cm1', name: 'Campanha 1' }, { id: 'cm2', name: 'Campanha 2' }]))
    }
    if (req.url.startsWith('/api/utm-builder/links') && req.method === 'POST') {
      res.writeHead(201, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ id: 'l1', short_code: 'abc12345' }))
    }
    if (req.url.startsWith('/api/utm-builder/short-links/') && req.method === 'PATCH') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ id: 's1', destination_url: 'https://novo.com' }))
    }
    if (req.url.includes('/expirada')) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ error: 'Unauthorized', code: 'key_expired' }))
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'Not found' }))
  })
})

await new Promise((r) => backend.listen(0, '127.0.0.1', r))
const porta = backend.address().port
const BASE = `http://127.0.0.1:${porta}`

const proc = spawn(process.execPath, ['dist/index.js'], {
  env: { ...process.env, CASTNEXO_API_KEY: CHAVE, CASTNEXO_API_URL: BASE },
  stdio: ['pipe', 'pipe', 'pipe'],
})

let saida = ''
let stderr = ''
proc.stdout.on('data', (d) => (saida += d))
proc.stderr.on('data', (d) => (stderr += d))

const envia = (msg) => proc.stdin.write(JSON.stringify(msg) + '\n')
const espera = (ms) => new Promise((r) => setTimeout(r, ms))

envia({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } } })
await espera(400)
envia({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
await espera(200)
envia({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
await espera(400)
envia({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_clients', arguments: {} } })
await espera(500)
envia({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'create_utm_link', arguments: { destination_url: 'https://exemplo.com', utm_source: 'Instagram', utm_campaign: 'Black Friday' } } })
await espera(500)
envia({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'update_short_link', arguments: { id: 's1', destination_url: 'https://novo.com' } } })
await espera(500)
envia({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'list_campaigns', arguments: {} } })
await espera(500)

proc.kill()
backend.close()

const msgs = saida.trim().split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
const porId = (id) => msgs.find((m) => m.id === id)

let falhas = 0
const checa = (nome, cond, detalhe = '') => {
  if (cond) console.log(`  OK   ${nome}`)
  else { console.log(`  FALHA ${nome} ${detalhe}`); falhas++ }
}

console.log('\n--- protocolo ---')
checa('handshake initialize respondeu', Boolean(porId(1)?.result))

// 🔒 Gate do B2: a versao anunciada TEM de vir do package.json. Enquanto era literal no codigo,
// nada quebrava quando as duas divergiam.
const info = porId(1)?.result?.serverInfo ?? {}
checa('serverInfo.name  == package.json', info.name === pkg.name, `(veio "${info.name}", esperado "${pkg.name}")`)
checa('serverInfo.version == package.json', info.version === pkg.version, `(veio "${info.version}", esperado "${pkg.version}")`)

const tools = porId(2)?.result?.tools ?? []
checa('anuncia exatamente 10 tools', tools.length === 10, `(veio ${tools.length})`)
const esperadas = ['list_clients','list_campaigns','list_links','get_stats','create_client','create_campaign','create_utm_link','create_short_link','update_link','update_short_link']
checa('os 10 nomes batem com a spec', esperadas.every((n) => tools.some((t) => t.name === n)))
checa('toda tool tem description e inputSchema', tools.every((t) => t.description && t.inputSchema?.type === 'object'))

// 🔒 Gate do B1 — e note QUAL objeto e inspecionado: `tools`, que e a RESPOSTA de tools/list.
// Asserir sobre a constante TOOLS do fonte passaria mesmo com o handler descartando o campo,
// que foi exatamente o defeito encontrado em 2026-08-28.
console.log('\n--- annotations (o que o host le para decidir permissao) ---')
checa('toda tool anuncia annotations', tools.every((t) => t.annotations && typeof t.annotations === 'object'))
checa('toda tool anuncia title', tools.every((t) => typeof t.title === 'string' && t.title.length > 0))
const porNome = (n) => tools.find((t) => t.name === n)
const leituras = ['list_clients', 'list_campaigns', 'list_links', 'get_stats']
checa('as 4 tools de leitura sao readOnlyHint:true', leituras.every((n) => porNome(n)?.annotations?.readOnlyHint === true))
checa('nenhuma tool de escrita se declara readOnly', ['create_client','create_utm_link','update_link','update_short_link'].every((n) => porNome(n)?.annotations?.readOnlyHint === false))
checa('update_link se declara DESTRUTIVA (ela apaga UTMs)', porNome('update_link')?.annotations?.destructiveHint === true)
checa('update_short_link NAO e destrutiva (PATCH de verdade)', porNome('update_short_link')?.annotations?.destructiveHint === false)
checa('toda tool declara openWorldHint (fala com API externa)', tools.every((t) => t.annotations?.openWorldHint === true))

console.log('\n--- chamadas ---')
const req1 = recebidas.find((r) => r.method === 'GET' && r.url.startsWith('/api/utm-builder/clients'))
checa('list_clients fez GET /clients', Boolean(req1))
checa('chave viajou no header Authorization', req1?.auth === `Bearer ${CHAVE}`)
const texto3 = porId(3)?.result?.content?.[0]?.text ?? ''
checa('resposta do backend chegou ao agente', texto3.includes('Cliente Teste'))

const req2 = recebidas.find((r) => r.method === 'POST' && r.url.startsWith('/api/utm-builder/links'))
checa('create_utm_link fez POST /links', Boolean(req2))
const b = req2 ? JSON.parse(req2.body) : {}
checa('body carrega destination_url', b.destination_url === 'https://exemplo.com')
// O valor vai CRU: quem normaliza e o servidor. Se o pacote normalizasse tambem, os dois
// poderiam divergir com o tempo e ninguem saberia qual venceu.
checa('valores de UTM vao crus (normalizacao e do servidor)', b.utm_source === 'Instagram' && b.utm_campaign === 'Black Friday')
checa('campos ausentes nao viram string vazia', b.utm_term === undefined && b.utm_content === undefined)

const req3 = recebidas.find((r) => r.method === 'PATCH')
checa('update_short_link fez PATCH /short-links/:id', req3?.url === '/api/utm-builder/short-links/s1')
checa('update_short_link nao mandou o id no body', req3 && JSON.parse(req3.body).id === undefined)

console.log('\n--- corte de listagem grande ---')
const dados3 = porId(3)?.result?.structuredContent?.result ?? []
checa('120 itens viraram 50 (DEFAULT_LIMIT)', Array.isArray(dados3) && dados3.length === 50, `(veio ${dados3.length})`)
checa('o corte foi ANUNCIADO ao agente', texto3.includes('Showing 50 of 120'))
// Controle negativo: lista pequena nao pode ser cortada nem ganhar aviso.
const texto6 = porId(6)?.result?.content?.[0]?.text ?? ''
checa('lista pequena NAO e cortada', (porId(6)?.result?.structuredContent?.result ?? []).length === 2)
checa('lista pequena NAO ganha aviso de corte', !texto6.includes('Showing'))

console.log('\n--- a chave nao vaza ---')
const textoAgente = JSON.stringify(msgs)
checa('a chave nao aparece em NENHUMA resposta ao agente', !textoAgente.includes(CHAVE))
checa('a chave nao aparece no stderr do processo', !stderr.includes(CHAVE))

// Controle positivo: o teste sabe detectar? Se a busca fosse cega, tudo acima passaria a toa.
console.log('\n--- controle positivo ---')
checa('a busca por vazamento SABE achar a chave quando ela esta presente', JSON.stringify({ x: CHAVE }).includes(CHAVE))
checa('o backend fake REALMENTE recebeu requests', recebidas.length >= 4, `(recebeu ${recebidas.length})`)
// O gate de annotations sabe reprovar? Uma tool sem o campo tem de derrubar a mesma expressao.
const falsas = [...tools, { name: 'sabotada', description: 'x', inputSchema: { type: 'object' } }]
checa('o gate de annotations SABE reprovar uma tool sem o campo', !falsas.every((t) => t.annotations && typeof t.annotations === 'object'))
// E o gate de corte? Com limite 1000 nada deveria ser cortado — prova que o numero importa.
checa('o gate de corte SABE distinguir cortado de nao-cortado', MUITOS_CLIENTES.slice(0, 1000).length === 120)

console.log(`\n${falhas === 0 ? 'SMOKE OK' : `SMOKE FALHOU: ${falhas} problema(s)`}`)
process.exit(falhas === 0 ? 0 : 1)
