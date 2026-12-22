const assert = require("node:assert/strict")
const { webcrypto } = require("node:crypto")
const fs = require("node:fs")
const path = require("node:path")
const test = require("node:test")
const vm = require("node:vm")
const ts = require("typescript")

const compiled = new Map()
const tick = () => new Promise(setImmediate)
const v2 = { protocolVersion: 2 }

function event() {
  const members = new Set()
  return {
    addListener: (fn) => members.add(fn),
    removeListener: (fn) => members.delete(fn),
    emit: (...args) => {
      for (const fn of members) fn(...args)
    }
  }
}

function fixture() {
  const ports = []
  const timers = new Map()
  const settings = { autoWakeup: true, remote: { enabled: false } }
  const runtime = {
    id: "extension",
    getURL: (page) => "chrome-extension://extension/" + page,
    onMessage: event(),
    onConnect: event(),
    connectNative() {
      const port = {
        messages: [],
        onMessage: event(),
        onDisconnect: event(),
        postMessage(message) {
          this.messages.push(message)
        },
        // Chrome only notifies the other endpoint for an explicit disconnect.
        disconnect() {
          this.closed = true
        }
      }
      ports.push(port)
      return port
    }
  }
  const modules = {}
  function load(name) {
    let code = compiled.get(name)
    if (!code) {
      const source = fs.readFileSync(
        path.resolve(__dirname, "..", name + ".ts"),
        "utf8"
      )
      code = ts.transpileModule(source, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022
        }
      }).outputText
      compiled.set(name, code)
    }
    const exports = {}
    vm.runInNewContext(code, {
      exports,
      require: (id) => modules[id],
      chrome: { runtime },
      crypto: webcrypto,
      TextDecoder,
      AbortController,
      atob,
      btoa,
      URLSearchParams,
      setTimeout: (fn, delay) => {
        timers.set(fn, delay)
        return fn
      },
      clearTimeout: (fn) => timers.delete(fn)
    })
    modules["~" + name] = exports
    return exports
  }
  const native = load("background/native")
  const { onReply } = load("util/port-reply")
  modules["~util/gopeed-sdk"] = load(
    "node_modules/@gopeed/sdk-source/packages/gopeed-rest/src/index"
  )
  const { getGopeedClient } = load("util/gopeed-client")
  const connect = load("background/gopeed-api").registerGopeedApi(
    async () => settings
  )
  const bridge = (command, url = runtime.getURL("popup.html")) =>
    new Promise((resolve) => {
      const port = runtime.connect({ name: "gopeed-rest" }, url)
      port.onDisconnect.addListener(() => resolve({ ok: false }))
      onReply(port, (message) => {
        resolve(message)
        port.disconnect()
      })
      port.postMessage(command)
    })
  runtime.connect = ({ name }, url = runtime.getURL("popup.html")) => {
    const makePort = () => ({ name, onMessage: event(), onDisconnect: event() })
    const page = makePort()
    const background = makePort()
    let connected = true
    background.sender = { id: runtime.id, url }
    for (const [own, other] of [
      [page, background],
      [background, page]
    ]) {
      own.postMessage = (value) => {
        if (!connected) throw Error("port closed")
        queueMicrotask(() => {
          if (connected) other.onMessage.emit(structuredClone(value))
        })
      }
      own.disconnect = () => {
        if (!connected) return
        connected = false
        queueMicrotask(() => other.onDisconnect.emit())
      }
    }
    queueMicrotask(() => runtime.onConnect.emit(background))
    return page
  }
  return { native, ports, timers, bridge, settings, getGopeedClient, connect }
}

function reply(port, request, data, code = 0) {
  port.onMessage.emit({ _id: request._id, code, data })
}

async function negotiate(h) {
  const first = h.native.nativeConnection()
  assert.equal(h.native.nativeConnection(), first)
  const port = h.ports[0]
  assert.deepEqual(Object.keys(port.messages[0].params), ["protocolVersion"])
  assert.equal(port.messages[0].params.protocolVersion, 2)
  reply(port, port.messages[0], v2)
  return { session: await first, port }
}

test("browser anchor discovery is a passive v2 read pinned to the native session", async () => {
  const h = fixture()
  const { port } = await negotiate(h)
  const { api } = await h.connect(h.settings)
  const path = "/api/v1/extensions"
  const offline = api.request("GET", path)
  await tick()
  reply(port, port.messages.at(-1), false)
  await assert.rejects(offline, (error) => error.kind === "not_running")
  assert.ok(!port.messages.some((m) => m.method === "wakeup"))
  const catalog = api.request("GET", path)
  await tick()
  reply(port, port.messages.at(-1), true)
  await tick()
  assert.equal(port.messages.at(-1).params.path, "/api/v1/info")
  reply(port, port.messages.at(-1), { code: 0, data: {} })
  await tick()
  const message = port.messages.at(-1)
  assert.equal(message.method, "forward")
  assert.equal(message.params.path, path)
  assert.equal(message.params.method, "GET")
  assert.equal(message.params.data,undefined)
  reply(port, message, { code: 0, data: [{ identity: "demo" }] })
  assert.equal((await catalog)[0].identity, "demo")
  h.settings.remote = {
    enabled: true,
    selectedServer: "https://example.org",
    servers: [{ protocol: "https", url: "example.org" }]
  }
  await assert.rejects(
    api.request("POST", "/api/v1/resolve"),
    /connection changed/
  )
})

test("v2 multiplexes operations and reassembles interleaved UTF-8 chunks only once", async () => {
  const { session, port } = await negotiate(fixture())
  const slow = session.request({ method: "forward" })
  const fast = session.request({ method: "ping" })
  await tick()
  const [, a, b] = port.messages
  assert.notEqual(a._id, b._id)
  const body = Buffer.from(
    JSON.stringify({ _id: a._id, code: 0, data: "文件" })
  )
  const split = body.indexOf(Buffer.from("文")) + 1
  const chunks = [body.subarray(0, split), body.subarray(split)].map(
    (part, seq) => ({
      _id: a._id,
      type: "chunk",
      seq,
      total: 2,
      data: part.toString("base64")
    })
  )
  port.onMessage.emit(chunks[1])
  port.onMessage.emit(chunks[1])
  reply(port, b, true)
  assert.equal((await fast).data, true)
  port.onMessage.emit(chunks[0])
  assert.equal((await slow).data, "文件")
})

test("v2 accepts more than 64 MiB on a single request and across concurrent replies", async () => {
  const { session, port } = await negotiate(fixture())
  const big = session.request({ method: "forward" })
  const other = session.request({ method: "forward" })
  await tick()
  const [, a, b] = port.messages
  const part = (req, seq, total, data) =>
    port.onMessage.emit({ _id: req._id, type: "chunk", seq, total, data })
  const start = (req, total) =>
    part(
      req,
      0,
      total,
      Buffer.from(`{"_id":"${req._id}","code":0,"data":"`).toString("base64")
    )
  const block = Buffer.alloc(512 * 1024, "x").toString("base64")
  const end = Buffer.from('完整"}').toString("base64")
  start(a, 130)
  start(b, 2)
  for (let i = 1; i <= 128; i++) part(a, i, 130, block)
  part(b, 1, 2, end)
  assert.equal((await other).data, "完整")
  part(a, 129, 130, end)
  const { data } = await big
  assert.equal(data.length, 64 * 1024 * 1024 + 2)
  assert.equal(data.slice(-3), "x完整")
})

test("v2 still rejects invalid per-frame sizes and unsafe chunk numbers", async () => {
  const { session, port } = await negotiate(fixture())
  for (const invalid of [
    { total: Number.MAX_SAFE_INTEGER + 1 },
    { seq: -1 },
    { data: "" },
    { data: Buffer.alloc(512 * 1024 + 1).toString("base64") },
    { data: "!!!!" }
  ]) {
    const request = session.request({ method: "forward" })
    await tick()
    port.onMessage.emit({
      _id: port.messages.at(-1)._id,
      type: "chunk",
      seq: 0,
      total: 1,
      data: "WA==",
      ...invalid
    })
    await assert.rejects(request, (error) => error.sent === true)
  }
})

test("invalid and interrupted chunk streams reject only the associated request", async () => {
  const h = fixture()
  const { session, port } = await negotiate(h)
  for (const end of ["invalid", "incomplete", "timeout", "disconnect"]) {
    const result = session.request({ method: "forward" })
    await tick()
    const req = port.messages.at(-1)
    const chunk = {
      _id: req._id,
      type: "chunk",
      data: "WA==",
      seq: 0,
      total: 2
    }
    port.onMessage.emit(chunk)
    if (end === "invalid") port.onMessage.emit({ ...chunk, total: 4 })
    if (end === "incomplete") reply(port, req, "unexpected")
    if (end === "timeout") [...h.timers.keys()][0]()
    if (end === "disconnect") port.onDisconnect.emit()
    await assert.rejects(result, (error) => error.sent === true)
    port.onMessage.emit({ ...chunk, seq: 1 })
    assert.equal(h.timers.size, 0)
  }
})

test("an expired download waiting for the v2 handshake is never sent", async () => {
  const h = fixture()
  const deadline = new AbortController()
  const create = h.native.connectNativeAndPost(
    { method: "create" },
    deadline.signal
  )
  const port = h.ports[0]
  deadline.abort()
  reply(port, port.messages[0], v2)
  await assert.rejects(create, (error) => error.sent === false)
  assert.deepEqual(
    port.messages.map((message) => message.method),
    ["hello"]
  )
  const ping = h.native.connectNativeAndPost({ method: "ping" })
  await tick()
  reply(port, port.messages.at(-1), true)
  assert.equal((await ping).data, true)
})

test("a cold v2 host can finish hello after the old three-second deadline", async () => {
  const h = fixture()
  const connecting = h.native.nativeConnection()
  const port = h.ports[0]
  for (const [expire, delay] of h.timers) {
    if (delay <= 4200) expire()
  }
  await tick()
  assert.equal(h.ports.length, 1)
  assert.equal(port.closed, undefined)
  reply(port, port.messages[0], v2)
  assert.equal(await (await connecting).ready, "v2")
  assert.deepEqual(
    port.messages.map(({ method }) => method),
    ["hello"]
  )
})

test("failed negotiation never selects legacy and the next connection starts with a fresh hello", async () => {
  for (const failure of [
    "timeout",
    "disconnect",
    "wrong id",
    "wrong version",
    "untagged ping",
    "empty id"
  ]) {
    const h = fixture()
    const connecting = h.native.nativeConnection()
    const probe = h.ports[0]
    if (failure === "timeout") [...h.timers.keys()][0]()
    if (failure === "disconnect") probe.onDisconnect.emit()
    if (failure === "wrong id") reply(probe, { _id: "wrong" }, v2)
    if (failure === "wrong version")
      reply(probe, probe.messages[0], { protocolVersion: 3 })
    if (failure === "untagged ping") reply(probe, {}, true)
    if (failure === "empty id")
      probe.onMessage.emit({
        _id: "",
        code: 1,
        message: "Unknown method: hello"
      })

    await assert.rejects(connecting)
    assert.equal(h.native.hasNativePort(), false)
    assert.equal(h.ports.length, 1)
    const reconnect = h.native.nativeConnection()
    assert.equal(h.native.nativeConnection(), reconnect)
    const fresh = h.ports[1]
    assert.equal(fresh.messages[0].method, "hello")
    assert.notEqual(fresh.messages[0]._id, probe.messages[0]._id)
    reply(probe, probe.messages[0], v2)
    reply(fresh, fresh.messages[0], v2)
    assert.equal(await (await reconnect).ready, "v2")
    assert.equal(h.timers.size, 0)
  }
})

test("an explicit legacy hello reply keeps the serial queue and a timeout permits renegotiation", async () => {
  const h = fixture()
  const connecting = h.native.nativeConnection()
  const legacy = h.ports[0]
  legacy.onMessage.emit({ code: 1, message: "Unknown method: hello" })
  const session = await connecting
  assert.equal(await session.ready, "legacy")
  await assert.rejects(session.request({ method: "forward" }))
  const create = session.request({ method: "create" })
  await tick()
  const timeout = [...h.timers.keys()][0]
  timeout()
  await assert.rejects(create, /timed out/)
  const reconnect = h.native.nativeConnection()
  const fresh = h.ports[1]
  legacy.onMessage.emit({ code: 0 })
  reply(fresh, fresh.messages[0], v2)
  assert.equal(await (await reconnect).ready, "v2")
})

test("only trusted pages can forward, and a legacy desktop never receives a mutation", async () => {
  const h = fixture()
  assert.equal(
    (await h.bridge({ action: "connection" }, "https://example.com")).ok,
    false
  )
  assert.equal(h.ports.length, 0)
  const { port } = await negotiate(h)
  const status = h.bridge({ action: "connection" })
  await tick()
  reply(port, port.messages.at(-1), true)
  await tick()
  assert.equal(port.messages.at(-1).params.path, "/api/v1/info")
  reply(port, port.messages.at(-1), undefined, 2)
  const { value } = await status
  assert.equal(value.mode, "legacy")
  const write = h.bridge({
    action: "request",
    target: value.target,
    request: { method: "POST", path: "/api/v1/extensions" },
    wake: "if-enabled"
  })
  await tick()
  reply(port, port.messages.at(-1), true)
  assert.equal((await write).kind, "upgrade_required")
  assert.equal(
    port.messages.filter((m) => m.params?.method === "POST").length,
    0
  )
})

test("passive reads do not wake, concurrent user operations share one wake, and uncertain writes are not replayed", async () => {
  const h = fixture()
  const { port } = await negotiate(h)
  const status = h.bridge({ action: "connection" })
  await tick()
  reply(port, port.messages.at(-1), false)
  const { value } = await status
  const request = (method, wake) =>
    h.bridge({
      action: "request",
      target: value.target,
      request: { method, path: "/api/v1/extensions" },
      wake
    })
  const passive = request("GET")
  await tick()
  reply(port, port.messages.at(-1), false)
  assert.equal((await passive).kind, "not_running")
  h.settings.autoWakeup = false
  const denied = request("POST", "if-enabled")
  await tick()
  reply(port, port.messages.at(-1), false)
  assert.equal((await denied).kind, "not_running")
  assert.equal(port.messages.filter((m) => m.method === "wakeup").length, 0)
  const read = request("GET", "always")
  await tick()
  reply(port, port.messages.at(-1), false)
  await tick()
  assert.equal(port.messages.at(-1).method, "wakeup")
  const waking = port.messages.at(-1)
  h.settings.autoWakeup = true
  const write = request("POST", "if-enabled")
  await tick()
  reply(port, port.messages.at(-1), false)
  await tick()
  assert.equal(port.messages.filter((m) => m.method === "wakeup").length, 1)
  assert.equal(port.messages.filter((m) => m.method === "forward").length, 0)
  reply(port, waking)
  await tick()
  reply(port, port.messages.at(-1), { code: 0, data: { version: "test" } })
  await tick()
  const queries = port.messages.filter(
    (m) => m.params?.path === "/api/v1/extensions"
  )
  assert.equal(queries.length, 2)
  reply(
    port,
    queries.find((m) => m.params.method === "GET"),
    { code: 2001, msg: "missing" }
  )
  assert.equal((await read).value.code, 2001)
  port.onDisconnect.emit()
  assert.equal((await write).kind, "outcome_unknown")
  assert.equal(h.ports.length, 1)
})

test("the popup SDK receives a large result once and can still make ordinary calls", async () => {
  const h = fixture()
  const { port } = await negotiate(h)
  const { api } = h.getGopeedClient()
  const result = api.request("GET", "/api/v1/tasks")
  await tick()
  reply(port, port.messages.at(-1), true)
  await tick()
  reply(port, port.messages.at(-1), { code: 0, data: {} })
  await tick()
  const req = port.messages.at(-1)
  assert.equal(req.params.path, "/api/v1/tasks")
  const name = "大列表 📁"
  const value = { name, content: "x".repeat(5 * 1024 * 1024) + name }
  const body = Buffer.from(
    JSON.stringify({ _id: req._id, code: 0, data: { code: 0, data: value } })
  )
  const size = 512 * 1024
  const total = Math.ceil(body.length / size)
  for (let seq = 0; seq < total; seq++) {
    port.onMessage.emit({
      _id: req._id,
      type: "chunk",
      total,
      seq,
      data: body.subarray(seq * size, (seq + 1) * size).toString("base64")
    })
  }
  const actual = await result
  assert.equal(actual.name, name)
  assert.equal(actual.content, value.content)
  const next = api.request("GET", "/api/v1/info")
  await tick()
  reply(port, port.messages.at(-1), true)
  await tick()
  reply(port, port.messages.at(-1), { code: 0, data: "ok" })
  assert.equal(await next, "ok")
  assert.equal(h.timers.size, 0)
})

test("one client opens the app creation flow and creates tasks through the SDK", async () => {
  const h = fixture()
  const { port } = await negotiate(h)
  const client = h.getGopeedClient()
  const task = {
    req: { url: "https://example.com/文件.zip" },
    opts: { name: "文件.zip" }
  }
  const opened = client.app.openCreateTask(task)
  await tick()
  const create = port.messages.at(-1)
  assert.deepEqual(
    port.messages.map((m) => m.method),
    ["hello", "create"]
  )
  assert.equal(create.meta.silent, false)
  assert.ok(create._id)
  assert.deepEqual(JSON.parse(atob(create.params)), task)
  reply(port, create)
  assert.equal(await opened, undefined)

  const result = client.api.createTask(task)
  await tick()
  reply(port, port.messages.at(-1), true)
  await tick()
  reply(port, port.messages.at(-1), { code: 0, data: { version: "test" } })
  await tick()
  const forward = port.messages.at(-1)
  assert.equal(forward.method, "forward")
  assert.equal(forward.params.method, "POST")
  assert.equal(forward.params.path, "/api/v1/tasks")
  assert.deepEqual(forward.params.data, task)
  reply(port, forward, { code: 0, data: "task-id" })
  assert.equal(await result, "task-id")

  const showing = client.app.show("/tasks")
  await tick()
  const show = port.messages.at(-1)
  assert.equal(show.method, "show")
  assert.equal(show.params.route, "/tasks")
  assert.ok(!port.messages.some((m) => m.method === "wakeup"))
  reply(port, show)
  await showing

  const waking = Promise.all([client.app.wake(), client.app.wake()])
  await tick()
  assert.equal(port.messages.filter((m) => m.method === "wakeup").length, 1)
  reply(port, port.messages.at(-1))
  await waking
})

test("legacy app creation works independently of REST and never replays an unacknowledged handoff", async () => {
  const h = fixture()
  const client = h.getGopeedClient()
  const task = { req: { url: "https://example.com/file" } }
  const create = client.app.openCreateTask(task)
  await tick()
  const port = h.ports[0]
  port.onMessage.emit({ code: 1, message: "Unknown method: hello" })
  await tick()
  const msg = port.messages.at(-1)
  assert.equal(msg.method, "create")
  assert.equal(msg._id, undefined)
  await assert.rejects(
    client.api.getTasks(),
    (e) => e.kind === "upgrade_required"
  )
  const queued = client.app.openCreateTask(task)
  await tick()
  h.settings.remote = {
    enabled: true,
    selectedServer: "http://remote",
    servers: [{ protocol: "http", url: "remote" }]
  }
  port.onDisconnect.emit()
  await assert.rejects(create, (e) => e.kind === "outcome_unknown")
  await assert.rejects(queued, (e) => e.kind === "transport")
  assert.deepEqual(
    port.messages.map((m) => m.method),
    ["hello", "create"]
  )
  const remote = h.getGopeedClient()
  await assert.rejects(
    remote.app.openCreateTask(task),
    (e) => e.kind === "unsupported"
  )
  await assert.rejects(remote.app.wake(), (e) => e.kind === "unsupported")
  assert.equal(h.ports.length, 1)
})

test("explicit legacy wake shares the untagged queue and preserves the host result", async () => {
  const h = fixture()
  const client = h.getGopeedClient()
  const creating = client.app.openCreateTask({
    req: { url: "https://example.com/file" }
  })
  await tick()
  const port = h.ports[0]
  port.onMessage.emit({ code: 1, message: "Unknown method: hello" })
  await tick()
  const waking = Promise.all([client.app.wake(), client.app.wake()])
  await tick()
  assert.deepEqual(
    port.messages.map((m) => m.method),
    ["hello", "create"]
  )
  port.onMessage.emit({ code: 0 })
  await creating
  await tick()
  assert.deepEqual(
    port.messages.map((m) => m.method),
    ["hello", "create", "wakeup"]
  )
  assert.equal(port.messages.at(-1)._id, undefined)
  assert.equal(port.messages.at(-1).meta.silent, true)
  port.onMessage.emit({ code: 0 })
  await waking

  for (const [message, kind] of [
    ["Unknown method: wakeup", "upgrade_required"],
    ["start gopeed failed", "transport"]
  ]) {
    const result = client.app.wake()
    await tick()
    port.onMessage.emit({ code: 1, message })
    await assert.rejects(result, (error) => error.kind === kind)
  }
  assert.equal(port.messages.filter((m) => m.method === "create").length, 1)
  assert.equal(port.messages.filter((m) => m.method === "forward").length, 0)
})

test("app callbacks survive the ACK, stay with their panel, and retire on its terminal event", async () => {
  const h = fixture()
  const { port } = await negotiate(h)
  const client = h.getGopeedClient()
  const received = []
  const task = { req: { url: "https://example.com/a" } }
  const opens = ["a", "b"].map((owner) =>
    client.app.openCreateTask(task, (event) =>
      received.push([owner, event.type, event.data])
    )
  )
  await tick()
  const [a, b] = port.messages.slice(-2)
  assert.ok(a.meta.events && b.meta.events)
  const send = (req, event, data) =>
    port.onMessage.emit({ _id: req._id, type: "event", event, data })
  send(a, "premature")
  reply(port, b)
  reply(port, a)
  await Promise.all(opens)
  assert.deepEqual(received, [])
  send(b, "changed", 1)
  send(a, "closed")
  send(b, "changed", 2)
  send(a, "returnToBrowser")
  send(b, "returnToBrowser")
  send(b, "returnToBrowser")
  await tick()
  assert.deepEqual(received, [
    ["b", "changed", 1],
    ["b", "changed", 2],
    ["b", "returnToBrowser", undefined]
  ])
  assert.equal(h.timers.size, 0)
})

test("expired and disconnected panel callbacks cannot receive a late browser return", async () => {
  for (const ending of ["abort", "expiry", "disconnect", "failure"]) {
    const h = fixture()
    const { session, port } = await negotiate(h)
    const owner = new AbortController()
    const seen = []
    const ack = session.createTask(
      { req: { url: "https://example.com" } },
      {
        silent: false,
        signal: owner.signal,
        onEvent: (event) => seen.push(event.type)
      }
    )
    await tick()
    const req = port.messages.at(-1)
    reply(port, req, undefined, ending === "failure" ? 1 : 0)
    if (ending === "failure") await assert.rejects(ack)
    else await ack
    if (ending === "abort") owner.abort()
    if (ending === "expiry") [...h.timers.keys()][0]()
    if (ending === "disconnect") port.onDisconnect.emit()
    port.onMessage.emit({
      _id: req._id,
      type: "event",
      event: "returnToBrowser"
    })
    await tick()
    assert.deepEqual(seen, ["closed"])
    assert.equal(h.timers.size, 0)
  }
})

test("app reads cached public store manifests through the native host", async () => {
  const h = fixture()
  const { port } = await negotiate(h)
  const store = h.getGopeedClient().app.getStoreExtensions()
  await tick()
  const request = port.messages.at(-1)
  assert.equal(request.method, "getStoreExtensions")
  const rows = [{ identity: "demo", manifest: { browser: { anchors: [] } } }]
  reply(port, request, rows)
  assert.deepEqual(await store, rows)
})
