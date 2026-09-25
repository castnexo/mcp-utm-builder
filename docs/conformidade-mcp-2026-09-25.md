# Conformidade com a revisão MCP 2026-07-28 (`server/discover`)

Medição feita em 2026-09-25 rodando o servidor buildado (`dist/index.js`) via
stdio, com credencial falsa (`CASTNEXO_API_KEY=cnx_live_000...0`) e
`CASTNEXO_API_URL=https://api.invalid` — nenhuma chamada chega à API real do
UTM Builder. Script de medição: [`scripts/mcp-discover-probe.mjs`](../scripts/mcp-discover-probe.mjs).

## 1. Versão do SDK e revisões de protocolo que ele declara suportar

- `package.json` deste repositório declara `@modelcontextprotocol/sdk: ^1.0.0`.
- Versão **realmente instalada** (conforme `package-lock.json` e
  `node_modules/@modelcontextprotocol/sdk/package.json`): **1.30.0**.
- Constantes exportadas por `dist/esm/types.js` (as que o `Server` do SDK usa
  de fato, em `server/index.js`, para negociar `initialize`):

  ```js
  export const LATEST_PROTOCOL_VERSION = '2025-11-25';
  export const DEFAULT_NEGOTIATED_PROTOCOL_VERSION = '2025-03-26';
  export const SUPPORTED_PROTOCOL_VERSIONS = [
    '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07',
  ];
  ```

  Ou seja, o SDK 1.30.0 suporta até a revisão **2025-11-25** — nenhuma
  revisão `2026-*` consta nessa lista.

- Existe também um arquivo separado, `dist/esm/spec.types.js` /
  `dist/esm/spec.types.d.ts`, que define `LATEST_PROTOCOL_VERSION =
  "DRAFT-2026-v1"`. O cabeçalho do arquivo diz que ele é **gerado
  automaticamente a partir do schema `draft` do repositório
  `modelcontextprotocol/modelcontextprotocol`**, e cada export ali é marcado
  `@internal`. Confirmei que **nada no `Server`/`Client` do SDK importa esse
  arquivo** (`grep` por `spec.types` só encontra o próprio arquivo se
  referenciando) — ele não é usado pela negociação de `initialize` nem por
  nenhum handler exposto ao transporte stdio. É um snapshot de trabalho do
  schema em rascunho, não uma revisão suportada em runtime.
- Não há `CHANGELOG`/`HISTORY` empacotado dentro de
  `node_modules/@modelcontextprotocol/sdk` nesta instalação (build de
  publicação do pacote não inclui o changelog do monorepo), então a conclusão
  acima vem de ler o código-fonte da versão instalada, não de um changelog.

**Conclusão da parte 1:** a versão instalada do SDK (1.30.0) não declara,
em nenhuma constante que o `Server` realmente consulta, suporte a uma
revisão `2026-07-28` (ou `2026-09-25`). A única referência a `2026` no
pacote é um schema de rascunho interno e não utilizado pelo servidor.

## 2. Medição contra o servidor rodando (stdio)

### (a) `initialize` com `protocolVersion` antigo + `tools/list`

Requisição de `initialize` enviada com `protocolVersion: "2024-11-05"`
(revisão antiga, ainda listada em `SUPPORTED_PROTOCOL_VERSIONS`), seguida de
`notifications/initialized` e `tools/list`.

Resposta ao `initialize` (bem-sucedida, ecoa a versão antiga pedida):

```json
{
  "result": {
    "protocolVersion": "2024-11-05",
    "capabilities": { "tools": {} },
    "serverInfo": { "name": "@castnexo/mcp-utm-builder", "version": "0.1.1" }
  },
  "jsonrpc": "2.0",
  "id": 1
}
```

`tools/list` em seguida respondeu normalmente com as 10 tools do servidor
(`list_clients`, `list_campaigns`, `list_links`, `get_stats`,
`create_client`, `create_campaign`, `create_utm_link`, `create_short_link`,
`update_link`, `update_short_link`) — comportamento clássico de handshake
`initialize` → `initialized` → chamadas, exatamente o fluxo que a revisão
2026-07-28 diz ter eliminado.

### (b) `server/discover` SEM `initialize` antes

Processo novo do servidor, primeira e única mensagem enviada — sem
`initialize` prévio:

```json
{ "jsonrpc": "2.0", "id": 1, "method": "server/discover", "params": {} }
```

Resposta crua:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "error": { "code": -32601, "message": "Method not found" }
}
```

O servidor **não implementa `server/discover`**: o SDK 1.30.0 só registra
handlers para `initialize` (interno) e o que a aplicação registra
explicitamente (`tools/list`, `tools/call`, em `src/index.ts`). Não existe
nenhum handler para `server/discover` em nenhum lugar do pacote instalado
(`grep -r "server/discover"` em `node_modules/@modelcontextprotocol/sdk`
não retorna nada).

### Controle positivo: método inexistente (`foo/bar`)

Mesma condição (processo novo, sem `initialize`), método garantidamente
inexistente:

```json
{ "jsonrpc": "2.0", "id": 1, "method": "foo/bar", "params": {} }
```

Resposta crua:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "error": { "code": -32601, "message": "Method not found" }
}
```

**Erro idêntico** ao de `server/discover` (`-32601`, mesma mensagem). Isso
prova que a medição distingue corretamente "método não suportado" de
qualquer outro tipo de erro (validação, autenticação, etc.): se
`server/discover` existisse mas falhasse por outro motivo (parâmetros
inválidos, por exemplo), o código/mensagem seriam diferentes do controle. Aqui
são iguais, então a leitura correta é "método não implementado", não "erro ao
processar o método".

## 3. Conclusão

**Não conforme** com a revisão 2026-07-28 da especificação MCP, nos dois
pontos verificados:

1. O protocolo aqui **ainda depende do handshake `initialize`** — o servidor
   aceita e responde a `initialize` com uma `protocolVersion` antiga
   (`2024-11-05`) e só serve `tools/list` dentro desse fluxo stateful. Não há
   nada que torne o servidor stateless por conta própria: isso vem do SDK
   (`@modelcontextprotocol/sdk` 1.30.0), que ainda modela o protocolo em
   torno de `initialize`/`initialized`.
2. **`server/discover` não existe** nesta instalação: chamá-lo sem
   `initialize` prévio retorna `-32601 Method not found`, o mesmo erro de um
   método inventado (`foo/bar`), confirmado pelo controle positivo acima.

## 4. O que precisaria mudar

- O código deste repositório (`src/index.ts`) não implementa `server/discover`
  nem decide sozinho o ciclo de vida do protocolo — ele delega isso
  inteiramente ao `Server` do `@modelcontextprotocol/sdk` (via
  `setRequestHandler` só para `tools/list`/`tools/call`; `initialize` é
  tratado internamente pelo SDK em `server/index.js`). Portanto a peça que
  precisaria mudar para suportar a revisão 2026-07-28 é o **próprio SDK**, não
  este projeto: seria necessário uma versão do `@modelcontextprotocol/sdk`
  que (a) declare `2026-07-28` (ou posterior) em suas constantes de versão
  suportada, (b) registre um handler para `server/discover` no `Server`, e
  (c) permita operar sem o handshake `initialize` quando o cliente já sabe a
  revisão do servidor via `server/discover`.
- Nesta instalação **não existe** essa versão do SDK disponível para
  conferir (a mais recente instalável era 1.30.0, cujas constantes vão até
  `2025-11-25`, e o único artefato relacionado a `2026` no pacote é o schema
  de rascunho interno `spec.types.js`, não conectado a nenhum handler). Por
  isso, conforme instruído, **este PR não altera a dependência** — só
  documenta o estado atual. Quando uma versão do SDK que implemente
  `server/discover` e declare `2026-07-28`/posterior for publicada, o bump de
  `@modelcontextprotocol/sdk` deve ser tratado como uma decisão separada
  (checar breaking changes no fluxo de `initialize` que este servidor ainda
  não usa explicitamente, e então reexecutar
  `scripts/mcp-discover-probe.mjs` contra a nova versão para confirmar).
- **Conferido no registro do npm em 25/09/2026 (revisão local):** o `latest`
  é **1.30.1**, publicado em 23/09/2026, mais novo que o 1.30.0 do lockfile.
  O tarball da 1.30.1 também **não** contém `server/discover` em `dist/esm`, e
  `SUPPORTED_PROTOCOL_VERSIONS` segue `[LATEST_PROTOCOL_VERSION, '2025-06-18',
  '2025-03-26', '2024-11-05', '2024-10-07']`. A conclusão acima vale até a
  versão mais recente publicada nesta data.

## Como reexecutar

```bash
npm run build
node scripts/mcp-discover-probe.mjs dist/index.js /tmp/mcp-discover-probe-out
```

O script sobe o servidor em processos stdio isolados com uma API key falsa
(`cnx_live_` + 64 zeros) e `CASTNEXO_API_URL=https://api.invalid`, nunca
toca a API real, e imprime/grava (`results.json` no diretório de saída) as
respostas cruas dos três casos acima.
