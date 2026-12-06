import { createServer } from 'node:http'
import { WebSocketServer, WebSocket } from 'ws'
import { randomUUID } from 'node:crypto'

const MAX_PAYLOAD = 16 * 1024
const ROOM_TTL_SECONDS = 120
const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN

const server = createServer()
const sockets = new WebSocketServer({
  server,
  path: '/api/ws',
  maxPayload: MAX_PAYLOAD,
  perMessageDeflate: false,
})

function send(socket, message) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message))
  }
}

async function redis(...command) {
  if (!REDIS_URL || !REDIS_TOKEN) {
    throw new Error('The relay is missing its Upstash Redis configuration.')
  }

  const response = await fetch(REDIS_URL, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + REDIS_TOKEN,
      'content-type': 'application/json',
    },
    body: JSON.stringify(command),
  })

  if (!response.ok) {
    throw new Error('The relay state store returned HTTP ' + response.status)
  }

  const result = await response.json()
  if (result.error) throw new Error('The relay state store rejected a command.')
  return result.result
}

function roomKey(roomId, suffix) {
  return 'tubora:relay:' + roomId + ':' + suffix
}

async function enqueue(roomId, role, message) {
  await redis('RPUSH', roomKey(roomId, 'queue:' + role), JSON.stringify(message))
}

async function poll(socket) {
  if (!socket.roomId || socket.readyState !== WebSocket.OPEN || socket.polling) return
  socket.polling = true
  try {
    for (let count = 0; count < 20; count += 1) {
      const item = await redis('LPOP', roomKey(socket.roomId, 'queue:' + socket.role))
      if (!item) break
      let message
      try {
        message = JSON.parse(item)
      } catch {
        continue
      }
      send(socket, message)
    }
  } catch {
    socket.close(1011, 'Relay state store unavailable')
  } finally {
    socket.polling = false
  }
}

async function cleanup(socket) {
  if (!socket.roomId || socket.cleaned) return
  socket.cleaned = true
  clearInterval(socket.pollTimer)
  clearInterval(socket.heartbeatTimer)

  try {
    const ownKey = roomKey(socket.roomId, socket.role)
    const currentToken = await redis('GET', ownKey)
    if (currentToken === socket.peerToken) {
      await redis('DEL', ownKey)
      const otherRole = socket.role === 'host' ? 'guest' : 'host'
      const otherToken = await redis('GET', roomKey(socket.roomId, otherRole))
      if (otherToken) await enqueue(socket.roomId, otherRole, { type: 'peer-left' })
    }
  } catch {
    // Room keys expire automatically if cleanup cannot reach Redis.
  }
}

sockets.on('connection', socket => {
  socket.peerToken = randomUUID()
  socket.messageWindowStart = Date.now()
  socket.messageCount = 0
  socket.polling = false
  socket.cleaned = false

  socket.on('message', async raw => {
    let message
    try {
      message = JSON.parse(raw.toString())
    } catch {
      socket.close(1003, 'Invalid message')
      return
    }

    try {
      if (!socket.roomId) {
        if (message.type !== 'join' ||
            typeof message.roomId !== 'string' ||
            !/^[A-Za-z0-9_-]{20,32}$/.test(message.roomId) ||
            !['host', 'guest'].includes(message.role)) {
          socket.close(1008, 'Invalid pairing request')
          return
        }

        socket.roomId = message.roomId
        socket.role = message.role
        const ownKey = roomKey(socket.roomId, socket.role)
        const registered = await redis('SET', ownKey, socket.peerToken, 'EX', String(ROOM_TTL_SECONDS), 'NX')
        if (registered !== 'OK') {
          socket.close(1008, 'That pairing code is already in use')
          return
        }

        await redis('DEL', roomKey(socket.roomId, 'queue:' + socket.role))
        send(socket, { type: 'joined' })

        const otherRole = socket.role === 'host' ? 'guest' : 'host'
        const otherToken = await redis('GET', roomKey(socket.roomId, otherRole))
        if (otherToken) {
          await enqueue(socket.roomId, otherRole, { type: 'peer-joined' })
          send(socket, { type: 'peer-ready' })
        }

        socket.pollTimer = setInterval(() => { void poll(socket) }, 200)
        socket.heartbeatTimer = setInterval(() => {
          void redis('EXPIRE', ownKey, String(ROOM_TTL_SECONDS)).catch(() => {
            socket.close(1011, 'Relay state store unavailable')
          })
        }, 30_000)
        return
      }

      const now = Date.now()
      if (now - socket.messageWindowStart > 60_000) {
        socket.messageWindowStart = now
        socket.messageCount = 0
      }
      socket.messageCount += 1
      if (socket.messageCount > 180) {
        socket.close(1008, 'Pairing rate limit exceeded')
        return
      }

      if (message.type === 'leave') {
        socket.close(1000, 'Pairing ended')
        return
      }

      if (message.type !== 'signal' || !message.payload || typeof message.payload !== 'object') {
        socket.close(1008, 'Unsupported message')
        return
      }

      const otherRole = socket.role === 'host' ? 'guest' : 'host'
      const otherToken = await redis('GET', roomKey(socket.roomId, otherRole))
      if (otherToken) {
        await enqueue(socket.roomId, otherRole, { type: 'signal', payload: message.payload })
      }
    } catch {
      socket.close(1011, 'Relay state store unavailable')
    }
  })

  socket.on('close', () => { void cleanup(socket) })
  socket.on('error', () => { void cleanup(socket) })
})

export default server
