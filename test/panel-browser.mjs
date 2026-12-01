// Run the staged frame in Chromium with a controllable Orca host. Holding
// replies at the IPC boundary makes the workspace races deterministic.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

function host() {
  const workspace = { workspaceId: 'workspace-a', displayName: 'Worktree A' }
  const state = window.fixture = { posts: [], commits: 0, failOnce: true, workspace, endpoint: 'http://127.0.0.1:8080' }
  const board = { id: 'brd_one', name: 'Team' }
  const actor = { id: 'act_one', kind: 'human', handle: 'sam' }
  const thread = { id: 'thr_one', board_id: board.id, channel_path: 'general', title: 'Launch notes', message_count: 1,
    created_by_actor_id: actor.id, updated_at: '2026-11-30T15:00:00Z', revision: '1' }
  const task = state.task = {id: 'task_one', board_id: board.id, channel_path: 'general', title: 'Check release notes',
    state: 'ready', assignee_actor_id: actor.id, revision: '1', brief_revision: '1', root_redacted: false}
  const otherTask = {...task, id: 'task_two', channel_path: 'docs', title: 'Review guide', state: 'blocked', assignee_actor_id: null}
  state.events = []
  state.ops = []
  const me = { actor, credential: { id: 'cred_one', scopes: ['read','post'], board_ids: [board.id],
    expires_at: new Date(Date.now()+3600000).toISOString(), may_manage_credentials: false, may_delegate: false } }
  const pref = new Map(), receipts = new Map()
  window.orca = {
    on(name, fn) {
      state.move = id => { workspace.workspaceId = id; fn({ context: { ...workspace } }) }
      queueMicrotask(() => fn({ context: { ...workspace } }))
    },
    settings: { get: async () => state.endpoint, onDidChange(fn) { state.changed = fn } },
    storage: { get: async k => pref.get(k), set: async (k,v) => pref.set(k,v) },
    host: { call: async (name, params) => {
      if (name === 'settings.set') { state.endpoint = params.value; state.changed(); return {ok:true} }
      if (name === 'shell.openExternal') { state.opened = params.url; return {opened:true} }
      return { ...workspace }
    } },
    plugin: { async request(name, req) {
      if (name !== 'yak.request') throw Error('Invalid method')
      state.ops.push(req.op)
      let status = 200, data = {}
      switch (req.op) {
        case 'server':
          if (!req.credential && state.holdProbe) await new Promise(resolve => { state.releaseProbe = resolve })
          if (state.offline) { status = 503; break }
          data = {protocol: {name: state.wrongServer ? 'other' : 'yak', versions:['1']}, capabilities: ['yak.credentials.restrictions','yak.tasks','yak.tasks.briefs'], limits: {}}
          break
        case 'identity':
          if (state.invalidToken) { status = 401; break }
          data = state.reader ? {...me, credential: {...me.credential, scopes: ['read']}} : me; break
        case 'boards':
          if (state.hold) await new Promise(resolve => { state.release = resolve })
          data = { boards: state.secondBoard ? [board,{id:'brd_two',name:'Second team'}] : [board] }; break
        case 'board': data = board; break
        case 'actors': data = { actors: [actor] }; break
        case 'channels': data = { channels: state.denied ? [] : [{ path: 'general', caller_capabilities: state.readOnly ? ['read'] : ['read','post'] },
          {path: 'docs', caller_capabilities: ['read']}, {path: 'empty', caller_capabilities: ['read']}] }; break
        case 'openSnapshot': data = { id: 'snap' }; break
        case 'snapshotPage': data = { items: state.denied || req.board === 'brd_two' ? [] : [{ type: 'thread', id: thread.id, data: thread },
          ...[task, otherTask].map(data => ({type: 'task', id: data.id, data: {...data}}))], continuation_cursor: 'cursor' }; break
        case 'closeSnapshot': break
        case 'events':
          await new Promise(r => setTimeout(r, 50))
          if (state.resync) { state.resync = false; status = 409; data = { code: 'resync_required' }; break }
          data = { events: state.events.splice(0), next_cursor: 'cursor' }; break
        case 'brief':
          if (state.holdBrief) await new Promise(resolve => { state.releaseBrief = resolve })
          if (state.refuseBrief) { status = 403; break }
          data = {task_id: req.task, revision: req.revision, text: 'Instructions for ' + req.task + ' v' + req.revision, redacted: false}
          break
        case 'startThread': data = {thread:{...thread,id:'thr_new',title:req.body.title}}; break
        case 'messages': data = { messages: [] }; break
        case 'permissions': data = { capabilities: ['read','post'] }; break
        case 'reply':
          if (state.expireOnWrite) { status = 401; data = {code:'unauthenticated'}; break }
          state.posts.push(req)
          const key = req.headers['Idempotency-Key']
          if (!receipts.has(key)) { receipts.set(key, req.body); state.commits++ }
          if (state.failOnce) { state.failOnce = false; throw Error('response lost') }
          break
        case 'revokeSelf': state.revoked = req.credentialId; status = 204; break
        default: throw Error('Unhandled ' + req.op)
      }
      return { status, data, date: new Date().toUTCString(), replayed: false }
    } },
  }
}
async function check() {
  const $ = id => document.getElementById(id)
  async function until(fn, label) {
    for (let i=0; i<160; i++) { if(fn()) return; await new Promise(r => setTimeout(r,25)) }
    throw Error('Timed out: ' + label + ' (' + $('status').textContent + ')')
  }
  function connect() {
    $('credential').value = 'test-credential'
    $('sign-in').click()
  }
  function empty() {
    return !$('login').hidden && $('board-view').hidden && !$('credential').value && !$('threads').children.length &&
      !$('messages').children.length && !$('body').value && !$('board').options.length
  }
  await until(() => !$('sign-in').disabled, 'host ready')
  fixture.hold = true
  connect()
  await until(() => fixture.release, 'pending directory')
  fixture.move('workspace-b')
  fixture.move('workspace-a')
  fixture.hold = false
  fixture.release()
  await new Promise(r => setTimeout(r,75))
  if (!empty()) throw Error('Restored a stale directory after A → B → A')
  connect()
  await until(() => $('threads').querySelector('button'), 'synced thread')
  $('threads').querySelector('button').click()
  $('reply').click()
  $('body').value = '界'.repeat(24000)
  $('send').click()
  await until(() => $('status').textContent.includes('too large'), 'oversize intent rejected locally')
  if ($('body').readOnly || $('cancel').disabled || fixture.posts.length) throw Error('Oversized post was dispatched or locked')
  $('body').value = 'A stable reply.'
  $('send').click()
  await until(() => $('send').textContent === 'Retry same post', 'retry offered')
  $('send').click()
  await until(() => $('composer').hidden, 'reply completed')
  if (fixture.posts.length !== 2 || fixture.commits !== 1 ||
      JSON.stringify(fixture.posts[0]) !== JSON.stringify(fixture.posts[1])) throw Error('Changed the pending intent')
  $('reply').click()
  $('body').value = 'Unconfirmed reply'
  fixture.failOnce = true
  $('send').click()
  await until(() => $('send').textContent === 'Retry same post', 'second loss')
  const before = fixture.posts.length
  fixture.readOnly = fixture.resync = true
  await until(() => $('composer').hidden && !$('detail').hidden && $('status').textContent.includes('history'), 'released unconfirmed intent')
  if (fixture.posts.length !== before || $('board').disabled || !$('reply').hidden || !$('actor').textContent.includes('Read only')) throw Error('Lost posting grant left an active intent')
  fixture.readOnly = false
  fixture.resync = true
  await until(() => !$('reply').hidden, 'posting restored')
  $('back').click()
  $('new-thread').click()
  $('title').value = 'New decision'
  $('body').value = 'Discuss here.'
  $('send').click()
  await until(() => !$('detail').hidden && $('subject').textContent === 'New decision', 'created thread opened')
  $('reply').click()
  $('body').value = 'A private draft'
  fixture.endpoint = 'https://other.example'
  fixture.changed()
  await until(empty, 'endpoint cleared')
  connect()
  await until(() => $('threads').querySelector('button'), 'explicit reconnect')
  $('new-thread').click()
  $('title').value = 'Draft on a revoked channel'
  $('body').value = 'Private text'
  fixture.denied = fixture.resync = true
  await until(() => !$('threads').children.length && !$('body').value && $('empty').textContent.includes('No readable'), 'permission loss')
  if (!$('new-thread').hidden || !$('composer').hidden) throw Error('Posting controls survived permission loss')
  fixture.denied = false
  fixture.resync = true
  await until(() => $('threads').querySelector('button'), 'access restored')
  $('threads').querySelector('button').click()
  $('reply').click()
  $('body').value = 'Expired session'
  fixture.expireOnWrite = true
  $('send').click()
  await until(empty, '401 clears active session')
  fixture.expireOnWrite = false
  connect()
  await until(() => $('threads').querySelector('button'), 'sign in before logout')
  $('disconnect').click()
  await until(() => empty() && fixture.revoked === 'cred_one', 'logout')
}

async function checkTasks() {
  const $ = id => document.getElementById(id)
  const list = $('tasks')
  const row = () => list.querySelector('button')
  async function until(condition, label) {
    for (let i = 0; i < 160; i++) {
      if (condition()) return
      await new Promise(r => setTimeout(r, 25))
    }
    throw Error('Timed out: ' + label)
  }
  function channel(value) {
    $('channel').value = value
    $('channel').dispatchEvent(new Event('change'))
  }
  function update(fields) {
    Object.assign(fixture.task, fields)
    fixture.events.push({id: 'event-' + fields.revision, type: 'task.updated', payload: {task: {...fixture.task}}})
  }
  fixture.reader = true
  fixture.secondBoard = true
  await until(() => !$('sign-in').disabled, 'host ready')
  $('credential').value = 'reader'
  $('sign-in').click()
  await until(() => $('threads').children.length, 'snapshot')
  $('show-tasks').click()
  if (list.hidden || list.children.length !== 1 || !row().textContent.includes('Ready · @sam') || !$('new-thread').hidden) throw Error('Wrong tasks or actions')
  fixture.holdBrief = true
  row().click()
  await until(() => fixture.releaseBrief, 'pending brief')
  fixture.holdBrief = false
  update({revision:'2', brief_revision:'2', state:'claimed'})
  await until(() => list.textContent.includes('Claimed') && list.textContent.includes('task_one v2'), 'live state and brief')
  fixture.releaseBrief()
  await new Promise(r => setTimeout(r, 75))
  if (list.textContent.includes('v1')) throw Error('Older brief overwrote revision 2')
  update({revision:'3', root_redacted:true})
  await until(() => list.textContent.includes('Brief removed.'), 'redaction')
  if (list.textContent.includes('Instructions')) throw Error('Redacted text visible')
  channel('empty')
  if (list.children.length || !$('empty').textContent.includes('No tasks')) throw Error('Missing empty channel state')
  channel('docs')
  if (list.children.length !== 1 || !row().textContent.includes('Blocked · Unassigned')) throw Error('Wrong channel')
  row().click()
  await until(() => list.textContent.includes('task_two v1'), 'second channel brief')
  fixture.resync = fixture.denied = true
  await until(() => !list.textContent && $('empty').textContent === 'No readable channels.', 'grant loss clears tasks')
  fixture.resync = true
  fixture.denied = false
  await until(() => row(), 'access restored')
  $('board').value = 'brd_two'
  $('board').dispatchEvent(new Event('change'))
  await until(() => $('empty').textContent.includes('No tasks'), 'empty second board')
  if (list.textContent || list.hidden) throw Error('Tasks from first board visible on second board')
  $('board').value = 'brd_one'
  $('board').dispatchEvent(new Event('change'))
  await until(() => row(), 'restore first board')
  channel('docs')
  fixture.refuseBrief = true
  row().click()
  await until(() => $('status').textContent.includes('no longer available') && $('channel').options.length > 0, 'denied brief reloads the board')
  if (list.textContent.includes('Instructions') || list.hidden) throw Error('Denied brief survived the refresh')
  fixture.refuseBrief = false
  channel('docs')
  fixture.holdBrief = true
  fixture.releaseBrief = null
  row().click()
  await until(() => fixture.releaseBrief, 'held brief before workspace switch')
  fixture.move('workspace-b')
  fixture.move('workspace-a')
  fixture.releaseBrief()
  await new Promise(r => setTimeout(r,75))
  if ($('login').hidden || list.textContent) throw Error('Task data survived workspace switch')
  if (fixture.ops.some(op => !['server','identity','boards','board','actors','channels','openSnapshot','snapshotPage','closeSnapshot','events','brief'].includes(op))) throw Error('Unexpected request from task view')
}

const chrome = process.env.CHROME || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/google-chrome','/usr/bin/chromium',
].find(existsSync)
async function runPanel(t, scenario) {
  assert.ok(chrome, 'Set CHROME to a Chromium executable')
  const dir = await mkdtemp(join(tmpdir(),'yak-sidebar-ui-'))
  t.after(() => rm(dir, {recursive:true, force:true, maxRetries:3, retryDelay:100}))
  const source = fileURLToPath(new URL('../',import.meta.url))
  const stage = join(source, 'stage.mjs')
  const plugin = existsSync(stage) ? join(dir, 'plugin') : source
  if (plugin !== source) execFileSync(process.execPath, [stage, plugin])
  const result = Promise.withResolvers()
  const server = createServer(async (req,res) => {
    if (req.url === '/result' && req.method === 'POST') {
      let message = ''; for await (const chunk of req) message += chunk
      res.writeHead(204).end()
      result.resolve(message); return
    }
    if (!/^\/(?:panel\/(?:index\.html|board\.css|board\.js)|routes\.mjs|shared\/[\w-]+\.js)$/.test(req.url)) {
      res.writeHead(404).end(); return
    }
    let body = await readFile(join(plugin,req.url),'utf8')
    if(req.url.endsWith('index.html')) {
      body = body.replace('<script type="module"', '<script>(' + host.toString() + ')()</script><script type="module"')
      body += '<script type="module">try { await (' + scenario.toString() + ')(); await fetch("/result",{method:"POST",body:"ok"}) } catch(e) { await fetch("/result",{method:"POST",body:e.message}) }</script>'
    }
    const mime = {'.html':'text/html','.css':'text/css','.js':'text/javascript','.mjs':'text/javascript'}
    res.writeHead(200,{'content-type':mime[extname(req.url)]}).end(body)
  })
  server.listen(0,'127.0.0.1'); await once(server,'listening')
  let browser
  t.after(async () => {
    if (browser && browser.exitCode == null && browser.signalCode == null) { const stopped = once(browser,'exit'); browser.kill(); await stopped }
    server.closeAllConnections(); await new Promise(resolve=>server.close(resolve))
  })
  browser = spawn(chrome,['--headless=new','--disable-gpu','--no-first-run','--no-sandbox','--no-default-browser-check',
    '--user-data-dir='+join(dir,'profile'),'http://127.0.0.1:'+server.address().port+'/panel/index.html'],{stdio:'ignore'})
  browser.once('error',error=>result.reject(error))
  assert.equal(await result.promise,'ok')
}

async function checkSetup() {
  const $ = id => document.getElementById(id)
  async function until(condition, label) {
    for (let i = 0; i < 160; i++) {
      if (condition()) return
      await new Promise(r => setTimeout(r, 25))
    }
    throw Error(label)
  }
  function edit(url) {
    $('server-address').value = url
    $('server-address').dispatchEvent(new Event('input'))
    $('check-server').click()
  }
  await until(() => !$('sign-in').disabled, 'Server check did not complete')
  fixture.offline = true
  $('credential').value = 'unused-token'
  edit('https://down.example')
  await until(() => $('server-status').textContent.includes('reach'), 'Missing offline recovery')
  if (!$('connect').hidden || $('credential').value || fixture.ops.some(op => op !== 'server')) throw Error('Offline setup retained or requested credentials')
  $('server-guide').click()
  if (!fixture.opened?.endsWith('/docs/operations.md')) throw Error('Setup guide did not open')
  edit('http://remote.example')
  if (fixture.endpoint !== 'https://down.example' || !$('connect').hidden) throw Error('Invalid origin saved')
  fixture.offline = false
  fixture.wrongServer = true
  edit('https://other.example')
  await until(() => $('server-status').textContent.includes('Yak v1'), 'Wrong service accepted')
  fixture.wrongServer = false
  fixture.holdProbe = true
  $('check-server').click()
  await until(() => fixture.releaseProbe, 'Expected a delayed check')
  $('server-address').value = 'https://team.example'
  $('server-address').dispatchEvent(new Event('input'))
  fixture.releaseProbe()
  await new Promise(r => setTimeout(r, 30))
  if (!$('connect').hidden) throw Error('An outdated server check exposed the token form')
  fixture.holdProbe = false
  $('check-server').click()
  await until(() => !$('connect').hidden, 'Could not recover with a new server')
  fixture.invalidToken = true
  $('credential').value = 'expired'
  $('sign-in').click()
  await until(() => $('credential').getAttribute('aria-invalid') === 'true', 'Missing token recovery')
  if ($('credential').value || document.activeElement !== $('credential')) throw Error('Token recovery focus or clearing failed')
  fixture.invalidToken = false
  $('credential').value = 'valid'
  $('sign-in').click()
  await until(() => !$('board-view').hidden, 'Could not sign in after a rejected token')
}

test('server setup handles offline, wrong service, address changes and expired tokens', {timeout:30000}, t => runPanel(t, checkSetup))
test('workspace and endpoint changes clear state, and ambiguous writes retry their original intent', {timeout:30000}, t => runPanel(t, check))
test('read-only tasks follow the channel, brief revision, access and workspace', {timeout:30000}, t => runPanel(t, checkTasks))
