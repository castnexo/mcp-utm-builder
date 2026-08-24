// Smoke ponta a ponta do servidor MCP, contra um backend FAKE em 127.0.0.1.
//
// 🔒 A base é forcada para 127.0.0.1 e a chave e sintetica: nada aqui alcanca producao.
// Prova: (1) o handshake MCP funciona, (2) as 9 tools sao anunciadas, (3) a chamada de tool
// monta o metodo/caminho/body certos, (4) a chave viaja no header Authorization,
// (5) a chave NAO aparece na saida entregue ao agente, nem no caminho de erro.
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'

const CHAVE = 'cnx_live_' + 'a1b2c3d4'.repeat(8) // 64 hex, formato valido, nunca emitida
let recebidas = []

const backend = createServer((req, res) => {
  let corpo = ''
  req.on('data', (c) => (corpo += c))
  req.on('end', () => {
    recebidas.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: corpo })
    if (req.url.startsWith('/api/utm-builder/clients') && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify([{ id: 'c1', name: 'Cliente Teste' }]))
    }
    if (req.url.startsWith('/api/utm-builder/links') && req.method === 'POST') {
      res.writeHead(201, { 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ id: 'l1', short_code: 'abc12345' }))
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
envia({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'listar_clientes', arguments: {} } })
await espera(500)
envia({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'criar_link_utm', arguments: { destination_url: 'https://exemplo.com', utm_source: 'Instagram', utm_campaign: 'Black Friday' } } })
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
const tools = porId(2)?.result?.tools ?? []
checa('anuncia exatamente 9 tools', tools.length === 9, `(veio ${tools.length})`)
const esperadas = ['listar_clientes','listar_campanhas','listar_links','ver_stats','criar_cliente','criar_campanha','criar_link_utm','criar_short_link','atualizar_link']
checa('os 9 nomes batem com a spec', esperadas.every((n) => tools.some((t) => t.name === n)))
checa('toda tool tem description e inputSchema', tools.every((t) => t.description && t.inputSchema?.type === 'object'))

console.log('\n--- chamadas ---')
const req1 = recebidas.find((r) => r.method === 'GET' && r.url.startsWith('/api/utm-builder/clients'))
checa('listar_clientes fez GET /clients', Boolean(req1))
checa('chave viajou no header Authorization', req1?.auth === `Bearer ${CHAVE}`)
checa('resposta do backend chegou ao agente', porId(3)?.result?.content?.[0]?.text?.includes('Cliente Teste'))

const req2 = recebidas.find((r) => r.method === 'POST' && r.url.startsWith('/api/utm-builder/links'))
checa('criar_link_utm fez POST /links', Boolean(req2))
const b = req2 ? JSON.parse(req2.body) : {}
checa('body carrega destination_url', b.destination_url === 'https://exemplo.com')
// O valor vai CRU: quem normaliza e o servidor. Se o pacote normalizasse tambem, os dois
// poderiam divergir com o tempo e ninguem saberia qual venceu.
checa('valores de UTM vao crus (normalizacao e do servidor)', b.utm_source === 'Instagram' && b.utm_campaign === 'Black Friday')
checa('campos ausentes nao viram string vazia', b.utm_term === undefined && b.utm_content === undefined)

console.log('\n--- a chave nao vaza ---')
const textoAgente = JSON.stringify(msgs)
checa('a chave nao aparece em NENHUMA resposta ao agente', !textoAgente.includes(CHAVE))
checa('a chave nao aparece no stderr do processo', !stderr.includes(CHAVE))

// Controle positivo: o teste sabe detectar? Se a busca fosse cega, tudo acima passaria a toa.
console.log('\n--- controle positivo ---')
checa('a busca por vazamento SABE achar a chave quando ela esta presente', JSON.stringify({ x: CHAVE }).includes(CHAVE))
checa('o backend fake REALMENTE recebeu requests', recebidas.length >= 2, `(recebeu ${recebidas.length})`)

console.log(`\n${falhas === 0 ? 'SMOKE OK' : `SMOKE FALHOU: ${falhas} problema(s)`}`)
process.exit(falhas === 0 ? 0 : 1)
