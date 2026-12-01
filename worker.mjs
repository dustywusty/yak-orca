// The panel supplies one credential per request. The destination comes only from Orca settings.
import { decodeRoute } from './routes.mjs'
import { credentialRefusal } from './shared/operator.js'
import { parseWireJSON } from './shared/wire-json.js'

const bridgeBudget = 1000 * 1024
const pageKeys = ['limit', 'page_token']
const channelPath = /^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/

function problem(status, code, detail) {
  return { status, data: { code, detail }, date: null, replayed: false }
}

function keysWithin(object, allowed) {
  return object != null && typeof object === 'object' && !Array.isArray(object) &&
    Object.keys(object).every(key => allowed.includes(key))
}

function apiOrigin(value) {
  const url = new URL(value)
  if (url.username || url.password || url.pathname !== '/' || /[?#\\]/.test(value) ||
      !(url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw Error('Invalid API origin')
  }
  return url.origin
}

const queries = {
  boards: pageKeys, actors: pageKeys, channels: pageKeys, messages: pageKeys,
  tasks: pageKeys, snapshotPage: pageKeys, threads: [...pageKeys, 'channel'],
  permissions: ['channel'], events: ['cursor', 'from', 'limit', 'wait_ms'],
}

function queryParams(op, params) {
  const keys = queries[op] ?? []
  if (!keysWithin(params, keys)) throw Error('Invalid parameters')

  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value == null || value === '') continue
    if (key === 'limit' || key === 'wait_ms') {
      if (!Number.isSafeInteger(value) || value < (key === 'limit' ? 1 : 0)) throw Error('Invalid number')
      query.set(key, String(Math.min(value, key === 'wait_ms' ? 10000 : 200)))
    } else {
      if (typeof value !== 'string' || value.length > 8192) throw Error('Invalid parameter')
      if (key === 'from' && value !== 'latest') throw Error('Invalid event position')
      if (key === 'channel' && (value.length > 255 || !channelPath.test(value))) throw Error('Invalid channel')
      query.set(key, value)
    }
  }
  return query
}

function validPost(op, body) {
  const thread = op === 'startThread'
  const keys = thread ? ['channel', 'title', 'text', 'mentions'] : ['text', 'mentions']
  if (!keysWithin(body, keys) || typeof body.text !== 'string' || !body.text.trim()) return false
  if (thread && (typeof body.title !== 'string' || !body.title.trim() ||
      typeof body.channel !== 'string' || body.channel.length > 255 || !channelPath.test(body.channel))) return false
  return body.mentions === undefined ||
    Array.isArray(body.mentions) && body.mentions.every(id => typeof id === 'string' && id.length > 0)
}

function validHeaders(headers, posting, revoking) {
  const allowed = posting ? ['Idempotency-Key', 'Yak-Run-Id'] : revoking ? ['Yak-Run-Id'] : []
  if (!keysWithin(headers, allowed) || posting && !Object.hasOwn(headers, 'Idempotency-Key')) return false
  return Object.entries(headers).every(([key, value]) => typeof value === 'string' &&
    /^[!-~]+$/.test(value) && value.length <= (key === 'Idempotency-Key' ? 255 : 128))
}

class PageTooLarge extends Error {}

async function readResponse(response) {
  const result = {
    status: response.status,
    date: response.headers.get('date'),
    replayed: response.headers.get('idempotent-replayed') === 'true',
    data: null,
  }
  if (!response.body || response.status === 204) return result
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > bridgeBudget) throw new PageTooLarge()
    chunks.push(chunk)
  }
  if (size) {
    try {
      result.data = parseWireJSON(Buffer.concat(chunks, size).toString('utf8'))
    } catch (error) {
      if (response.ok) throw error
      result.data = {code: 'upstream_error', detail: 'The Yak server refused this request.'}
    }
  }
  if (Buffer.byteLength(JSON.stringify(result)) > bridgeBudget) throw new PageTooLarge()
  return result
}

async function dispatch(origin, path, method, query, credential, headers, body, signal) {
  const url = new URL(path, origin)
  const requestHeaders = { Accept: 'application/json', ...headers }
  if (credential) requestHeaders.Authorization = 'Bearer ' + credential
  if (body != null) requestHeaders['Content-Type'] = 'application/json'
  for (;;) {
    url.search = query.toString()
    const response = await fetch(url, {
      method, headers: requestHeaders, redirect: 'error', signal,
      body: body == null ? undefined : JSON.stringify(body),
    })
    try {
      return await readResponse(response)
    } catch (error) {
      if (!(error instanceof PageTooLarge)) throw error
      const limit = Number(query.get('limit'))
      if (!response.ok) return problem(response.status, 'upstream_error', 'The Yak server refused this request.')
      if (method === 'GET' && limit > 1) {
        query.set('limit', String(Math.max(1, Math.floor(limit / 2))))
        if (query.has('wait_ms')) query.set('wait_ms', '0')
        continue
      }
      return problem(method === 'POST' ? 503 : 413, 'bridge_limit', 'Yak response exceeds the sidebar size limit.')
    }
  }
}

async function handle(settings, request, hostSignal) {
  const configured = await settings.get('apiUrl')
  if (configured !== request?.endpoint) {
    return problem(409, 'endpoint_changed', 'The Yak server setting changed. Reconnect to continue.')
  }
  let origin, route, query
  try {
    origin = apiOrigin(configured)
  } catch {
    return problem(400, 'invalid_endpoint', 'Configure a Yak HTTPS origin or an HTTP origin on 127.0.0.1 or [::1].')
  }
  try {
    route = decodeRoute(request)
    query = queryParams(request.op, request.params ?? {})
  } catch {
    return problem(400, 'invalid_request', 'Unsupported sidebar operation or parameters.')
  }
  const { method, path } = route
  const { credential, headers = {}, body } = request
  if (!(path === '/v1/server' && !credential) &&
      (typeof credential !== 'string' || !/^[!-~]+$/.test(credential) || credential.length > 8192)) {
    return problem(401, 'missing_credential', 'Enter a Yak access token.')
  }
  const posting = request.op === 'reply' || request.op === 'startThread'
  const revoking = request.op === 'revokeSelf'
  if (!validHeaders(headers, posting, revoking) || (posting ? !validPost(request.op, body) :
      body != null && !(request.op === 'openSnapshot' && keysWithin(body, [])))) {
    return problem(400, 'invalid_request', 'Unsupported sidebar request body or headers.')
  }
  const timeout = AbortSignal.timeout(24000)
  const signal = hostSignal ? AbortSignal.any([hostSignal, timeout]) : timeout
  try {
    if (posting || revoking) {
      const get = (path, token) => dispatch(origin, path, 'GET', new URLSearchParams(), token, {}, null, signal)
      const [me, server] = await Promise.all([get('/v1/me', credential), get('/v1/server')])
      if (me.status !== 200) return me
      if (server.status !== 200) return server
      const refusal = credentialRefusal(me.data, server.data, Date.parse(me.date))
      if (refusal) return problem(403, 'operator_refused', refusal)
      const c = me.data.credential
      if (posting && (!c.scopes.includes('post') || !c.board_ids.includes(request.board))) {
        return problem(403, 'operator_refused', 'This credential cannot post to the selected board.')
      }
      if (revoking && request.credentialId !== c.id) {
        return problem(403, 'operator_refused', 'Only the signed-in credential can be revoked.')
      }
      if (await settings.get('apiUrl') !== configured) {
        return problem(409, 'endpoint_changed', 'The Yak server setting changed. Reconnect to continue.')
      }
    }
    return await dispatch(origin, path, method, query, path === '/v1/server' ? null : credential, headers, body, signal)
  } catch {
    return problem(503, 'transport_unavailable', 'Could not complete the Yak request. Retry with the same intent.')
  }
}

export default function activate(orca) {
  orca.panels.handle('yak.request', (request, { signal } = {}) => handle(orca.settings, request, signal))
}
