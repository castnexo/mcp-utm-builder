#!/usr/bin/env node
/**
 * Measures whether this server's runtime (stdio transport + installed
 * @modelcontextprotocol/sdk) implements the `server/discover` method that the
 * 2026-07-28 revision of the MCP specification is said to require, and whether
 * the SDK's own protocol-version negotiation still expects the old
 * `initialize` handshake.
 *
 * Every server process below is spawned with a fake API key matching the
 * server's local regex and an .invalid API host, so nothing here ever
 * reaches a real network or a real credential.
 *
 * Usage: node mcp-discover-probe.mjs <path-to-dist/index.js> <out-dir>
 */
import { spawn } from 'node:child_process'
import { writeFileSync, mkdirSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

const [, , serverPath, outDir] = process.argv
if (!serverPath || !outDir) {
  console.error('usage: node mcp-discover-probe.mjs <path-to-dist/index.js> <out-dir>')
  process.exit(1)
}
mkdirSync(outDir, { recursive: true })

const FAKE_ENV = {
  ...process.env,
  CASTNEXO_API_KEY: 'cnx_live_' + '0'.repeat(64),
  CASTNEXO_API_URL: 'https://api.invalid',
}

/**
 * Spawns a fresh server process, sends a fixed list of JSON-RPC messages
 * (one per line, per the stdio transport framing), and collects every
 * response line the server writes to stdout within the wait window.
 */
function runSession(messages, { waitMs = 1500 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverPath], {
      env: FAKE_ENV,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    let stdoutBuf = ''
    let stderrBuf = ''
    const responses = []

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8')
      let idx
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx)
        stdoutBuf = stdoutBuf.slice(idx + 1)
        if (line.trim().length === 0) continue
        try {
          responses.push(JSON.parse(line))
        } catch {
          responses.push({ _unparsed: line })
        }
      }
    })
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8')
    })
    child.on('error', reject)

    ;(async () => {
      for (const msg of messages) {
        child.stdin.write(JSON.stringify(msg) + '\n')
        await sleep(200)
      }
      await sleep(waitMs)
      child.kill('SIGTERM')
      resolve({ responses, stderr: stderrBuf })
    })()
  })
}

const results = {}

// (a) initialize with an old protocolVersion, followed by tools/list.
results.initializeOldVersionThenToolsList = await runSession([
  {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'mcp-discover-probe', version: '0.0.0' },
    },
  },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
  { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
])

// (b) server/discover sent cold, with NO prior initialize handshake.
results.discoverWithoutInitialize = await runSession([
  { jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} },
])

// Positive control: an unknown method, also sent cold, must yield -32601
// (Method not found). This proves the harness can tell "unsupported method"
// apart from "supported but errored for another reason".
results.unknownMethodControl = await runSession([
  { jsonrpc: '2.0', id: 1, method: 'foo/bar', params: {} },
])

writeFileSync(`${outDir}/results.json`, JSON.stringify(results, null, 2))
console.log(JSON.stringify(results, null, 2))
