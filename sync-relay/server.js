import { createServer } from 'node:http'
import { WebSocketServer, WebSocket } from 'ws'

const port = Number(process.env.PORT || 8787)
const maxPayload = 16 * 1024
const rooms = new Map()

const httpServer = createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/healthz') {
    response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    response.end(JSON.stringify({ status: 'ok', service: 'tubora-sync-relay' }))
    return
  }

  response.writeHead(404, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ error: 'Not found' }))
})

const server = new WebSocketServer({
  server: httpServer,
  maxPayload,
  perMessageDeflate: false,
})

function send(socket, message) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message))
  }
}

function removePeer(socket) {
  const room = rooms.get(socket.roomId)
  if (!room) return

  if (room[socket.role] === socket) {
    delete room[socket.role]
  }

  const otherRole = socket.role === 'host' ? 'guest' : 'host'
  const other = room[otherRole]
  if (other) send(other, { type: 'peer-left' })

  if (!room.host && !room.guest) {
    rooms.delete(socket.roomId)
  }
}

server.on('connection', (socket) => {
  socket.isAlive = true
  socket.messageWindowStart = Date.now()
  socket.messageCount = 0

  socket.on('pong', () => {
    socket.isAlive = true
  })

  socket.on('message', (raw) => {
    let message
    try {
      message = JSON.parse(raw.toString())
    } catch {
      socket.close(1003, 'Invalid message')
      return
    }

    if (!socket.roomId) {
      if (message.type !== 'join' ||
          typeof message.roomId !== 'string' ||
          !/^[A-Za-z0-9_-]{20,32}$/.test(message.roomId) ||
          !['host', 'guest'].includes(message.role)) {
        socket.close(1008, 'Invalid pairing request')
        return
      }

      const room = rooms.get(message.roomId) || { host: null, guest: null }
      if (room[message.role]) {
        socket.close(1008, 'That pairing code is already in use')
        return
      }

      room[message.role] = socket
      rooms.set(message.roomId, room)
      socket.roomId = message.roomId
      socket.role = message.role
      send(socket, { type: 'joined' })

      const otherRole = message.role === 'host' ? 'guest' : 'host'
      const other = room[otherRole]
      if (other) {
        send(other, { type: 'peer-joined' })
        send(socket, { type: 'peer-ready' })
      }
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

    const room = rooms.get(socket.roomId)
    const other = room?.[socket.role === 'host' ? 'guest' : 'host']
    if (other) {
      send(other, { type: 'signal', payload: message.payload })
    }
  })

  socket.on('close', () => removePeer(socket))
  socket.on('error', () => removePeer(socket))
})

const heartbeat = setInterval(() => {
  for (const socket of server.clients) {
    if (!socket.isAlive) {
      socket.terminate()
      continue
    }

    socket.isAlive = false
    socket.ping()
  }
}, 30_000)

server.on('close', () => clearInterval(heartbeat))

httpServer.listen(port, '0.0.0.0', () => {
  process.stdout.write('Tubora sync relay listening on port ' + port + '\\n')
})
