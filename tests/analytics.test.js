import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import worker from '../worker/index.js'
import { ANALYTICS_DOMAINS, ANALYTICS_WEBSITE_ID } from '../worker/analytics.js'

// The Worker's /_a/* routes: @frakta/analytics-proxy has its own tests; these check how attendless wires it.
const SECRET = 'a'.repeat(64)
const configured = {
  ANALYTICS_ORIGIN: 'https://analytics.example.com',
  FRAKTA_ANALYTICS_SECRET: { get: async () => SECRET },
}
const ctx = { waitUntil() {} }
globalThis.caches ??= { default: { match: async () => undefined, put: async () => {} } }

function call(path, env, init) {
  const assets = { fetch: async () => new Response('asset') }
  return worker.fetch(new Request(`https://attendless.app${path}`, init), { ASSETS: assets, ...env }, ctx)
}

function event(website) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7' },
    body: JSON.stringify({ type: 'event', payload: { website, hostname: 'attendless.app', url: '/', name: 'room_created' } }),
  }
}

test('a per-Worker secret alone leaves the tracker empty and events disabled', async () => {
  const oldEnv = { ANALYTICS_ORIGIN: configured.ANALYTICS_ORIGIN, ANALYTICS_PROXY_SECRET: SECRET }
  const script = await call('/_a/s.js', oldEnv)
  assert.equal(script.status, 200)
  assert.equal(await script.text(), '')
  assert.equal((await call('/_a/api/send', oldEnv, event(ANALYTICS_WEBSITE_ID))).status, 404)
})

test('with the secret, only events for attendless.app go to Umami', async (t) => {
  const sent = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    sent.push({ url, init })
    return Response.json({ cache: 'token' })
  })
  assert.equal((await call('/_a/api/send', configured, event('00000000-0000-0000-0000-000000000000'))).status, 400)
  assert.equal(sent.length, 0)

  const accepted = await call('/_a/api/send', configured, event(ANALYTICS_WEBSITE_ID))
  assert.equal(accepted.status, 200)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].url, 'https://analytics.example.com/api/send')
  assert.equal(new Headers(sent[0].init.headers).get('x-frakta-proxy-secret'), SECRET)
  assert.equal(new Headers(sent[0].init.headers).get('x-frakta-client-ip'), '203.0.113.7')
})

test('other paths still reach the static site and the room API', async () => {
  assert.equal(await (await call('/', {})).text(), 'asset')
  assert.equal(await (await call('/_about', {})).text(), 'asset')
})

test('the build writes the website ID and domains into the tracker tag', async () => {
  const out = await mkdtemp(join(tmpdir(), 'attendless-build-'))
  try {
    await promisify(execFile)(process.execPath, ['scripts/build.mjs'], { env: { ...process.env, ATTENDLESS_OUT: out } })
    const html = await readFile(join(out, 'index.html'), 'utf8')
    const tag = html.match(/<script src="\/_a\/s\.js"[^>]*>/)?.[0]
    assert.ok(tag, 'no tracker tag')
    assert.match(tag, new RegExp(`data-website-id="${ANALYTICS_WEBSITE_ID}"`))
    assert.match(tag, new RegExp(`data-domains="${ANALYTICS_DOMAINS.join(',')}"`))
    // Room links carry the code in the query string.
    assert.match(tag, /data-exclude-search="true"/)
    assert.match(tag, /data-exclude-hash="true"/)
    assert.doesNotMatch(html, /\{\{ANALYTICS_/)
  } finally {
    await rm(out, { recursive: true, force: true })
  }
})
