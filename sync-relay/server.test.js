import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { WebSocket } from 'ws'

function nextMessage(socket, expectedType) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off('message', onMessage)
      socket.off('error', onError)
    }

    const onMessage = (data) => {
      try {
        const message = JSON.parse(data.toString())
        if (expectedType && message.type !== expectedType) return
        cleanup()
        resolve(message)
      } catch (error) {
        cleanup()
        reject(error)
      }
    }

    const onError = (error) => {
      cleanup()
      reject(error)
    }

    socket.on('message', onMessage)
    socket.once('error', onError)
  })
}

test('relays pairing signals only between the two peers in a room', async () => {
  const port = 18_787
  const server = spawn(process.execPath, ['server.js'], {
    cwd: new URL('.', import.meta.url),
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  })

  let output = ''
  const ready = new Promise((resolve, reject) => {
    server.stdout.on('data', (chunk) => {
      output += chunk.toString()
      if (output.includes('listening on port')) resolve()
    })
    server.once('error', reject)
    server.once('exit', code => reject(new Error('Relay exited early: ' + code)))
  })

  let host
  let guest

  try {
    await Promise.race([
      ready,
      delay(10_000).then(() => { throw new Error('Relay startup timed out: ' + output) })
    ])

    host = new WebSocket('ws://127.0.0.1:' + port)
    guest = new WebSocket('ws://127.0.0.1:' + port)
    await Promise.all([once(host, 'open'), once(guest, 'open')])

    const hostJoined = nextMessage(host, 'joined')
    host.send(JSON.stringify({ type: 'join', roomId: '12345678901234567890abCD', role: 'host' }))
    assert.equal((await hostJoined).type, 'joined')

    const hostPeerJoined = nextMessage(host, 'peer-joined')
    const guestJoined = nextMessage(guest, 'joined')
    const guestPeerReady = nextMessage(guest, 'peer-ready')
    guest.send(JSON.stringify({ type: 'join', roomId: '12345678901234567890abCD', role: 'guest' }))

    assert.equal((await guestJoined).type, 'joined')
    assert.equal((await guestPeerReady).type, 'peer-ready')
    assert.equal((await hostPeerJoined).type, 'peer-joined')

    const forwardedSignal = nextMessage(guest, 'signal')
    host.send(JSON.stringify({
      type: 'signal',
      payload: { description: { type: 'offer', sdp: 'test-sdp' } }
    }))
    assert.deepEqual((await forwardedSignal).payload, {
      description: { type: 'offer', sdp: 'test-sdp' }
    })
  } finally {
    host?.close()
    guest?.close()
    server.kill()
  }
})
