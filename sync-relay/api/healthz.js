export default async function handler(_request, response) {
  const configured = Boolean(
    process.env.UPSTASH_REDIS_REST_URL &&
    process.env.UPSTASH_REDIS_REST_TOKEN
  )

  if (!configured) {
    response.statusCode = 503
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({
      status: 'not_ready',
      service: 'tubora-sync-relay',
      missing: ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
    }))
    return
  }

  try {
    const ping = await fetch(process.env.UPSTASH_REDIS_REST_URL, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + process.env.UPSTASH_REDIS_REST_TOKEN,
        'content-type': 'application/json',
      },
      body: JSON.stringify(['PING']),
    })
    if (!ping.ok) throw new Error('Redis health check failed')
    const result = await ping.json()
    if (result.result !== 'PONG') throw new Error('Redis did not respond to PING')

    response.statusCode = 200
    response.setHeader('content-type', 'application/json')
    response.setHeader('cache-control', 'no-store')
    response.end(JSON.stringify({ status: 'ok', service: 'tubora-sync-relay' }))
  } catch {
    response.statusCode = 503
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ status: 'unavailable', service: 'tubora-sync-relay' }))
  }
}
