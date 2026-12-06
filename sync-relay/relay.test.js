import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import net from 'node:net'
import test from 'node:test'
import { WebSocket } from 'ws'

async function getFreePort() {
  const server = net.createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

async function connect(url) {
  const socket = new WebSocket(url)
  await once(socket, 'open')
  return socket
}

function nextMessage(socket) {
  return new Promise((resolve, reject) => {
    const onMessage = data => {
      cleanup()
      try {
        resolve(JSON.parse(data.toString()))
      } catch (error) {
        reject(error)
      }
    }
    const onError = error => {
      cleanup()
      reject(error)
    }
    const cleanup = () => {
      socket.off('message', onMessage)
      socket.off('error', onError)
    }
    socket.once('message', onMessage)
    socket.once('error', onError)
  })
}

test('relay pairs devices and forwards signalling only', async t => {
  const port = await getFreePort()
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('.', import.meta.url),
    env: { ...process.env, PORT: String(port) },
    stdio: 'ignore'
  })
  t.after(() => child.kill('SIGTERM'))

  const url = `ws://127.0.0.1:${port}`
  const health = await fetch(`http://127.0.0.1:${port}/healthz`)
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { status: 'ok', service: 'tubora-sync-relay' })
  let host
  let guest
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      host = await connect(url)
      break
    } catch {
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }
  assert.ok(host, 'relay should accept a WebSocket connection')

  guest = await connect(url)
  t.after(() => {
    host?.close()
    guest?.close()
  })

  const hostMessages = nextMessage(host)
  host.send(JSON.stringify({ type: 'join', roomId: 'A'.repeat(24), role: 'host' }))
  assert.deepEqual(await hostMessages, { type: 'joined' })

  const hostPeerJoined = nextMessage(host)
  guest.send(JSON.stringify({ type: 'join', roomId: 'A'.repeat(24), role: 'guest' }))
  assert.deepEqual(await nextMessage(guest), { type: 'joined' })
  assert.deepEqual(await hostPeerJoined, { type: 'peer-joined' })
  assert.deepEqual(await nextMessage(guest), { type: 'peer-ready' })

  const forwardedSignal = nextMessage(guest)
  host.send(JSON.stringify({
    type: 'signal',
    payload: { candidate: { candidate: 'test-candidate' } }
  }))
  assert.deepEqual(await forwardedSignal, {
    type: 'signal',
    payload: { candidate: { candidate: 'test-candidate' } }
  })

  const closed = once(host, 'close')
  host.send(JSON.stringify({ type: 'snapshot', payload: { library: 'must-not-be-relayed' } }))
  const [code] = await closed
  assert.equal(code, 1008)
})
