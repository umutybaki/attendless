import { test, expect, typeCode } from './fixtures.js'

// The same flows against the server protocol (worker/room.js). HTTP, the room
// WebSocket and WebRTC are faked: these tests check messages, signaling and UI,
// not real network traversal. worker.spec.js runs the real Worker.
const turn = [{ urls: 'stun:stun.cloudflare.com:3478' }, { urls: ['turn:turn.example:3478?transport=udp'], username: 'u', credential: 'c' }]

async function setup(page, { post = () => null, socket = () => {} } = {}, config = {}) {
  const calls = []
  const sockets = []
  await page.route('**/config.js', (route) => route.fulfill({ contentType: 'text/javascript', body: `window.ATTENDLESS_CONFIG = ${JSON.stringify({ apiUrl: '/api', ...config })};` }))
  const api = (url) => url.host === '127.0.0.1:3000' && url.pathname.startsWith('/api/')
  await page.route(api, async (route) => {
    const path = new URL(route.request().url()).pathname
    calls.push(path)
    const [status, json] = post(path) ?? [404, { error: 'Not found' }]
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(json) })
  })
  await page.routeWebSocket(/\/api\/rooms\/\d{6}\/socket$/, (ws) => {
    const line = { ws, url: ws.url(), received: [], send: (message) => ws.send(JSON.stringify(message)) }
    line.last = (type) => line.received.filter((m) => m.type === type).at(-1)
    sockets.push(line)
    ws.onMessage((data) => {
      if (data === 'ping') return ws.send('pong')
      const message = JSON.parse(data)
      line.received.push(message)
      socket(line, message)
    })
  })
  await page.addInitScript(() => {
    const rtc = (window.rtc = { channels: [], outgoing: [], senders: [], pcs: [] })
    window.RTCPeerConnection = class {
      iceGatheringState = 'complete'
      connectionState = 'new'
      remoteDescription = null
      constructor(config) {
        this.config = config
        rtc.pcs.push(this)
      }
      createDataChannel() {
        const channel = { readyState: 'open', close() {}, send() {} }
        rtc.channels.push(channel)
        return channel
      }
      addTransceiver() {}
      addEventListener() {}
      async createOffer() { return { type: 'offer', sdp: 'viewer-offer' } }
      async createAnswer() { return { type: 'answer', sdp: 'host-answer' } }
      async setLocalDescription(description) { this.localDescription = description }
      async setRemoteDescription(description) {
        this.remoteDescription = description
        if (!this.ondatachannel) return
        const channel = { readyState: 'open', bufferedAmount: 0, close() {}, send(data) { rtc.outgoing.push(JSON.parse(data)) } }
        this.ondatachannel({ channel })
        channel.onopen?.()
      }
      addTrack() {
        return { getParameters: () => ({ encodings: [{}] }), setParameters: async (params) => { rtc.senders.push(params) } }
      }
      close() {}
    }
  })
  return { calls, sockets }
}

const host = (token = 'h'.repeat(64), state = { live: false, paused: false, viewers: 0 }) => (line, message) => {
  if (message.type === 'hello' && message.token === token) line.send({ type: 'welcome', role: 'host', state, iceServers: turn })
}

test('the camera creates a room, goes live over its socket and answers viewers', async ({ page }) => {
  const { calls, sockets } = await setup(page, {
    post: (path) => (path === '/api/rooms' ? [200, { code: '482913', token: 'h'.repeat(64) }] : null),
    socket: host(),
  })
  await page.goto('/?demo')
  await page.getByRole('button', { name: 'New room' }).click()
  await expect(page.locator('#invite-code')).toHaveText('482 913')
  await page.getByRole('button', { name: 'Done' }).click()
  expect(calls).toEqual(['/api/rooms'])
  await expect.poll(() => sockets[0]?.last('live')).toMatchObject({ epoch: expect.stringMatching(/^[0-9a-f]{32}$/), paused: false })
  const line = sockets[0]
  expect(line.url).toBe('ws://127.0.0.1:3000/api/rooms/482913/socket')
  expect(line.received[0]).toEqual({ type: 'hello', token: 'h'.repeat(64) })

  line.send({ type: 'state', state: { live: true, paused: false, viewers: 2, epoch: line.last('live').epoch } })
  await expect(page.locator('#presence-text')).toHaveText('2 watching')

  const epoch = line.last('live').epoch
  line.send({ type: 'offer', peer: 'p1', epoch, sdp: 'viewer-offer' })
  await expect.poll(() => line.last('answer')).toEqual({ type: 'answer', peer: 'p1', epoch, sdp: 'host-answer' })
  expect(await page.evaluate(() => window.rtc.pcs[0].config.iceServers.at(-1).urls[0])).toBe('turn:turn.example:3478?transport=udp')
  // A small stream for viewers: the camera reads codes from its own full-resolution capture.
  expect(await page.evaluate(() => window.rtc.senders[0])).toMatchObject({ encodings: [{ maxBitrate: 400000, maxFramerate: 15, scaleResolutionDownBy: 1280 / 960 }], degradationPreference: 'maintain-resolution' })
  await expect.poll(() => page.evaluate(() => window.rtc.outgoing.at(-1)?.url), { timeout: 15000 }).toMatch(/^https:\/\/forms\.example\.com\/r\/[A-Z0-9]+$/)

  await page.getByRole('button', { name: 'Pause camera' }).click()
  await expect.poll(() => line.last('live')).toEqual({ type: 'live', epoch, paused: true })
  await page.getByRole('button', { name: 'Resume' }).first().click()
  await expect.poll(() => line.last('live')).toEqual({ type: 'live', epoch, paused: false })
  await page.getByRole('button', { name: 'End' }).click()
  await page.getByRole('button', { name: 'Tap to end' }).click()
  await expect(page.locator('#home')).toBeVisible()
  await expect.poll(() => line.last('end')).toEqual({ type: 'end' })
})

test('a camera that reconnects announces its stream again', async ({ page }) => {
  const { sockets } = await setup(page, {
    post: (path) => (path === '/api/rooms' ? [200, { code: '482913', token: 'h'.repeat(64) }] : null),
    socket: host(),
  })
  await page.goto('/?demo')
  await page.getByRole('button', { name: 'New room' }).click()
  await page.getByRole('button', { name: 'Done' }).click()
  await expect.poll(() => sockets[0]?.last('live')).toBeTruthy()
  const { epoch } = sockets[0].last('live')
  sockets[0].ws.close({ code: 1006, reason: '' })
  await expect.poll(() => sockets[1]?.last('live'), { timeout: 10000 }).toEqual({ type: 'live', epoch, paused: false })
})

test('a viewer joins, connects, survives a reload, and sees the room end', async ({ page }) => {
  let state = { live: true, paused: false, viewers: 3, epoch: 'e1' }
  const { calls, sockets } = await setup(page, {
    post: (path) => (path === '/api/rooms/482913/join' ? [200, { token: 'v'.repeat(64) }] : null),
    socket: (line, message) => {
      if (message.type === 'hello') line.send({ type: 'welcome', role: 'viewer', state, iceServers: turn })
      if (message.type === 'offer') line.send({ type: 'answer', epoch: message.epoch, sdp: 'host-answer' })
    },
  })
  await page.goto('/')
  await typeCode(page, '000000')
  await expect(page.locator('#home-status')).toHaveText('No room with code 000 000. Check the digits.')
  await typeCode(page, '482913')
  await expect(page.locator('#presence-text')).toHaveText('Live · 3')
  await expect.poll(() => sockets[0].last('offer')).toEqual({ type: 'offer', epoch: 'e1', sdp: 'viewer-offer' })
  await expect.poll(() => page.evaluate(() => window.rtc.pcs.at(-1).remoteDescription?.sdp)).toBe('host-answer')
  expect(await page.evaluate(() => window.rtc.pcs.at(-1).config.iceServers)).toEqual(turn)

  await page.evaluate(() => {
    const channel = window.rtc.channels.at(-1)
    const later = Date.now() + 60000
    for (const url of ['javascript:alert(1)', 'data:text/html,hi', 'https://user:pass@example.com/'])
      channel.onmessage({ data: JSON.stringify({ url, scannedAt: later }) })
    channel.onmessage({ data: 'not json' })
    channel.onmessage({ data: JSON.stringify({ url: 'https://forms.example.com/r/ABC123', scannedAt: Date.now() }) })
  })
  await expect(page.locator('#link-open')).toHaveAttribute('href', 'https://forms.example.com/r/ABC123')

  // Pause and resume arrive as pushed state; nobody polls.
  sockets[0].send({ type: 'state', state: { ...state, paused: true } })
  await expect(page.locator('#note-title')).toHaveText('Camera paused')

  await page.reload()
  await expect(page.locator('#presence-text')).toHaveText('Live · 3')
  expect(calls.filter((path) => path.endsWith('/join'))).toHaveLength(2)
  expect(sockets.at(-1).received[0]).toEqual({ type: 'hello', token: 'v'.repeat(64) })

  state = { live: false, paused: false, viewers: 3 }
  sockets.at(-1).send({ type: 'ended' })
  sockets.at(-1).ws.close({ code: 4410, reason: 'Room ended' })
  await expect(page.locator('#note-title')).toHaveText('Room ended')
})

test('a reload into a room that ended meanwhile returns to the keypad', async ({ page }) => {
  let ended = false
  await setup(page, {
    post: (path) => (path === '/api/rooms/482913/join' ? [200, { token: 'v'.repeat(64) }] : null),
    socket: (line, message) => {
      if (message.type !== 'hello') return
      if (ended) return line.ws.close({ code: 4410, reason: 'Room ended' })
      line.send({ type: 'welcome', role: 'viewer', state: { live: false, paused: false, viewers: 1 }, iceServers: turn })
    },
  })
  await page.goto('/')
  await typeCode(page, '482913')
  await expect(page.locator('#note-title')).toHaveText('Waiting for the camera')
  ended = true
  await page.reload()
  await expect(page.locator('#home-status')).toHaveText('No room with code 482 913. Check the digits.')
})

test('an unreachable server is reported, not mistaken for a wrong code', async ({ page }) => {
  await setup(page)
  await page.route((url) => url.host === '127.0.0.1:3000' && url.pathname.startsWith('/api/'), (route) => route.abort())
  await page.goto('/')
  await typeCode(page, '482913')
  await expect(page.locator('#home-status')).toHaveText('Couldn’t reach Attendless. Check your connection and try again.')
  await page.getByRole('button', { name: 'New room' }).click()
  await expect(page.locator('#home-status')).toHaveText('Couldn’t reach Attendless. Check your connection and try again.')
})

test('a viewer makes a new offer after its signaling socket reconnects', async ({ page }) => {
  const state = { live: true, paused: false, viewers: 1, epoch: 'e1' }
  const { sockets } = await setup(page, {
    post: () => [200, { token: 'v'.repeat(64) }],
    socket: (line, message) => {
      if (message.type === 'hello') line.send({ type: 'welcome', role: 'viewer', state, iceServers: turn })
    },
  })
  await page.goto('/?room=482913')
  await expect.poll(() => sockets[0]?.last('offer')).toBeTruthy()
  sockets[0].ws.close({ code: 1006, reason: '' })
  await expect.poll(() => sockets[1]?.last('offer'), { timeout: 10000 }).toEqual({ type: 'offer', epoch: 'e1', sdp: 'viewer-offer' })
  expect(await page.evaluate(() => window.rtc.pcs.length)).toBe(2)
})

test('a disconnected media connection retries even when signaling stays open', async ({ page }) => {
  const { sockets } = await setup(page, {
    post: () => [200, { token: 'v'.repeat(64) }],
    socket: (line, message) => {
      if (message.type === 'hello') line.send({ type: 'welcome', role: 'viewer', state: { live: true, epoch: 'e1', viewers: 1 }, iceServers: turn })
    },
  })
  await page.goto('/?room=482913')
  await expect.poll(() => sockets[0]?.last('offer')).toBeTruthy()
  await page.evaluate(() => {
    const pc = window.rtc.pcs[0]
    pc.connectionState = 'connected'
    pc.onconnectionstatechange()
    pc.connectionState = 'disconnected'
    pc.onconnectionstatechange()
  })
  await expect.poll(() => page.evaluate(() => window.rtc.pcs.length), { timeout: 10000 }).toBe(2)
})

test('room capacity and request throttling have distinct messages', async ({ page }) => {
  let status = 409
  await setup(page, { post: () => [status, { error: status === 409 ? 'Room full' : 'Too many requests' }] })
  await page.goto('/')
  await typeCode(page, '482913')
  await expect(page.locator('#home-status')).toHaveText('This room has 10 viewers. Try again when someone leaves.')
  status = 429
  await typeCode(page, '482913')
  await expect(page.locator('#home-status')).toHaveText('Too many attempts. Wait a minute and try again.')
})

test('a new invite takes precedence over a saved room, and old language parameters stay English', async ({ page }) => {
  const { calls } = await setup(page, {
    post: () => [200, { token: 'v'.repeat(64) }],
    socket: (line, message) => {
      if (message.type === 'hello') line.send({ type: 'welcome', role: 'viewer', state: { live: false, viewers: 1 }, iceServers: turn })
    },
  })
  await page.addInitScript(() => sessionStorage.setItem('attendless.room', JSON.stringify({ code: '111111', role: 'viewer', token: 'old-token' })))
  await page.goto('/?room=482913&lang=tr')
  await expect(page.locator('#room-code-text')).toHaveText('482 913')
  await expect(page.locator('#note-title')).toHaveText('Waiting for the camera')
  expect(calls).toEqual(['/api/rooms/482913/join'])
  expect(new URL(page.url()).search).toBe('')
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(page.locator('#language')).toHaveCount(0)
})

test('an expired camera restore returns home before asking for camera access', async ({ page }) => {
  await setup(page, { socket: (line) => line.ws.close({ code: 4410, reason: 'Room ended' }) })
  await page.addInitScript(() => sessionStorage.setItem('attendless.room', JSON.stringify({ code: '482913', role: 'camera', token: 'h'.repeat(64) })))
  await page.goto('/?demo')
  await expect(page.locator('#toast')).toHaveText('Room ended')
  await expect(page.locator('#home')).toBeVisible()
  expect(await page.evaluate(() => sessionStorage.getItem('attendless.room'))).toBeNull()
  expect(await page.evaluate(() => document.getElementById('feed').srcObject)).toBeNull()
})

test('a camera permission result from a previous room cannot publish into the new room', async ({ page }) => {
  let created = 0
  const { sockets } = await setup(page, {
    post: () => [200, { code: String(482913 + created++), token: 'h'.repeat(64) }],
    socket: host(),
  })
  await page.addInitScript(() => {
    window.cameras = []
    navigator.mediaDevices.getUserMedia = () => new Promise((resolve) => {
      const canvas = Object.assign(document.createElement('canvas'), { width: 32, height: 32 })
      const stream = canvas.captureStream(1)
      window.cameras.push({ stream, resolve: () => resolve(stream) })
    })
  })
  await page.goto('/')
  await page.getByRole('button', { name: 'New room' }).click()
  await expect.poll(() => page.evaluate(() => window.cameras.length)).toBe(1)
  await page.getByRole('button', { name: 'Done', exact: true }).click()
  await page.getByRole('button', { name: 'End', exact: true }).click()
  await page.getByRole('button', { name: 'Tap to end', exact: true }).click()
  await page.getByRole('button', { name: 'New room' }).click()
  await expect.poll(() => page.evaluate(() => window.cameras.length)).toBe(2)
  await page.evaluate(() => window.cameras[0].resolve())
  await expect.poll(() => page.evaluate(() => window.cameras[0].stream.getVideoTracks()[0].readyState)).toBe('ended')
  await expect(page.locator('#note-title')).toHaveText('Starting camera…')
  expect(sockets[1].last('live')).toBeUndefined()
  await page.evaluate(() => window.cameras[1].resolve())
  await expect.poll(() => sockets[1].last('live')?.epoch).toBeTruthy()
  await page.evaluate(() => window.cameras[1].stream.getVideoTracks()[0].dispatchEvent(new Event('ended')))
  await expect(page.locator('#note-title')).toHaveText('Camera stopped')
  await expect.poll(() => sockets[1].last('live')).toEqual({ type: 'live', epoch: '', paused: false })
})

// A stand-in for Umami's tracker at /_a/s.js: it records each window.umami.track call. The real tracker sends
// them to /_a/api/send, which the Worker forwards (tests/analytics.test.js, @frakta/analytics-proxy).
async function collectEvents(page) {
  const events = []
  await page.exposeBinding('recordEvent', (_source, event) => events.push(event))
  await page.route('**/_a/s.js', (route) => route.fulfill({
    contentType: 'text/javascript',
    body: 'window.umami = { track: (name, data) => window.recordEvent({ name, data }) }',
  }))
  return events
}
const names = (events) => events.map((event) => event.name)

test('analytics send one event per milestone per room, without codes, tokens or links', async ({ context }) => {
  const camera = await context.newPage()
  const cameraEvents = await collectEvents(camera)
  await setup(camera, {
    post: (path) => (path === '/api/rooms' ? [200, { code: '482913', token: 'h'.repeat(64) }] : null),
    socket: host(),
  })
  await camera.goto('/?demo')
  await camera.getByRole('button', { name: 'New room' }).click()
  await camera.locator('#invite-copy').click()
  await camera.locator('#invite-copy').click()
  await camera.getByRole('button', { name: 'Done' }).click()
  await expect(camera.locator('#link-host')).toHaveText('forms.example.com', { timeout: 15000 })
  await camera.getByRole('button', { name: 'End' }).click()
  await camera.getByRole('button', { name: 'Tap to end' }).click()
  await expect.poll(() => names(cameraEvents)).toContain('room_closed')

  const viewer = await context.newPage()
  const viewerEvents = await collectEvents(viewer)
  await setup(viewer, {
    post: (path) => (path === '/api/rooms/482913/join' ? [200, { token: 'v'.repeat(64) }] : null),
    socket: (line, message) => {
      if (message.type === 'hello') line.send({ type: 'welcome', role: 'viewer', state: { live: true, paused: false, viewers: 3, epoch: 'e1' }, iceServers: turn })
    },
  })
  await viewer.goto('/')
  await typeCode(viewer, '000000')
  await typeCode(viewer, '000001')
  await typeCode(viewer, '482913')
  await expect(viewer.locator('#presence-text')).toHaveText('Live · 3')
  await viewer.evaluate(() => window.rtc.channels.at(-1).onmessage({ data: JSON.stringify({ url: 'https://forms.example.com/r/ABC123', scannedAt: Date.now() }) }))
  await viewer.locator('#link-copy').click()
  await viewer.locator('#link-copy').click()
  await expect.poll(() => names(viewerEvents)).toContain('link_opened')
  await viewer.reload()
  await expect(viewer.locator('#presence-text')).toHaveText('Live · 3')
  await viewer.waitForTimeout(300)

  expect(names(cameraEvents)).toEqual(['room_created', 'invite_shared', 'room_closed'])
  // A second typo, a second copy and a reload send nothing more.
  expect(names(viewerEvents)).toEqual(['join_failed', 'room_joined', 'link_opened'])
  // The camera page ran with ?demo: its events are marked, the viewer's are not.
  expect(cameraEvents.every((event) => event.data.demo === true)).toBe(true)
  expect(viewerEvents.every((event) => !('demo' in event.data))).toBe(true)
  expect(cameraEvents[0].data).toEqual({ lang: 'en', demo: true })
  expect(cameraEvents[2].data).toEqual({ how: 'end', minutes: 0, links: expect.any(Number), peak_viewers: expect.any(Number), first_link_seconds: expect.any(Number), demo: true })
  expect(viewerEvents[0].data).toEqual({ via: 'code', reason: 'not_found' })
  expect(viewerEvents[1].data).toEqual({ via: 'code', lang: 'en' })
  const sent = JSON.stringify([...cameraEvents, ...viewerEvents])
  for (const secret of ['482913', '482 913', 'h'.repeat(64), 'v'.repeat(64), 'forms.example.com', 'ABC123', '/r/'])
    expect(sent).not.toContain(secret)
})

test('without a tracker, the app works and sends nothing', async ({ page }) => {
  // The local server answers /_a/s.js as the Worker does without the analytics secret: an empty script.
  await setup(page, { post: (path) => (path === '/api/rooms' ? [200, { code: '482913', token: 'h'.repeat(64) }] : null), socket: host() })
  const script = page.waitForResponse((response) => new URL(response.url()).pathname === '/_a/s.js')
  await page.goto('/?demo')
  expect((await script).status()).toBe(200)
  await page.getByRole('button', { name: 'New room' }).click()
  await expect(page.locator('#invite-copy')).toBeVisible()
  expect(await page.evaluate(() => typeof window.umami)).toBe('undefined')
})
