const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const test = require("node:test")
const vm = require("node:vm")
const ts = require("typescript")

const root = path.join(__dirname, "..")
const compile = (file) =>
  ts.transpileModule(fs.readFileSync(path.join(root, file), "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ESNext,
      esModuleInterop: true
    }
  }).outputText
const settingsModule = { exports: {} }
vm.runInNewContext(compile("options/types.ts"), {
  exports: settingsModule.exports
})
const settingsUtil = {}
vm.runInNewContext(compile("util/settings.ts"), {
  exports: settingsUtil,
  require: () => settingsModule.exports
})
const background = compile("background/index.ts")
const flush = () => new Promise(setImmediate)
const item = {
  id: 1,
  url: "https://example.com/file.zip",
  filename: "file.zip",
  fileSize: 1024
}

function event() {
  const listeners = new Set()
  return {
    listeners,
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
    emit: (...args) => [...listeners].map((listener) => listener(...args))[0]
  }
}

function setup({
  firefox = false,
  v2 = false,
  response = { code: 0 },
  notify = false,
  initialSettings,
  running = true
} = {}) {
  const settings = structuredClone(settingsModule.exports.defaultSettings)
  settings.notifyOnNativeSuccess = notify
  const calls = []
  const suggestions = []
  const messages = []
  const timers = new Map()
  const intervals = []
  const port = {
    onMessage: event(),
    onDisconnect: event(),
    disconnect: () => calls.push(["disconnect"]),
    postMessage(message) {
      if (message.method === "hello") {
        queueMicrotask(() => port.onMessage.emit(v2
          ? { _id: message._id, code: 0, data: { protocolVersion: 2 } }
          : { code: 1, message: "Unknown method: hello" }))
        return
      }
      messages.push(message)
      if (response === "throw") throw new Error("Post failed")
      if (response === "pending") return
      queueMicrotask(() => {
        if (response === "disconnect") port.onDisconnect.emit()
        else
          port.onMessage.emit(
            { ...(v2 ? { _id: message._id } : {}),
              ...(message.method === "ping" ? { code: 0, data: running } : response) }
          )
      })
    }
  }
  const record =
    (name) =>
    async (...args) => {
      calls.push(name === "erase" ? [name, args[0].id] : [name, ...args])
      return 2
    }
  const chrome = {
    runtime: {
      id: "test-extension",
      connectNative: () => port,
      onStartup: event(),
      getURL: (url) => url
    },
    downloads: {
      onDeterminingFilename: firefox ? undefined : event(),
      onCreated: event(),
      pause: record("pause"),
      resume: record("resume"),
      cancel: record("cancel"),
      erase: record("erase"),
      download: record("download")
    },
    webRequest: { onBeforeSendHeaders: event(), onHeadersReceived: event() },
    cookies: {
      getAll: async () => [{ name: "fnos_session", value: "abc123" }]
    },
    contextMenus: { create() {}, onClicked: event() },
    notifications: { create: record("notify"), clear() {} }
  }
  let storageReads = 0
  const modules = {
    "~background/anchors": { registerAnchors: () => () => {} },
    "~background/gopeed-api": { registerGopeedApi() {} },
    "~util/gopeed-sdk": class {
      async createTask() {
        calls.push(["remote-create"])
        if (response.code !== 0) throw new Error("Remote create failed")
      }
    },
    "content-disposition": require("content-disposition"),
    "@plasmohq/storage": {
      Storage: class {
        get() {
          return ++storageReads === 1
            ? initialSettings ?? new Promise(() => {})
            : Promise.resolve(settings)
        }
        watch(handlers) {
          if (!initialSettings) handlers.settings({ newValue: settings })
        }
      }
    },
    "~background/messages/api/select-server": {},
    "~background/messages/api/skip": { skip: false },
    "~constants": { STORAGE_SETTINGS: "settings" },
    "~i18n": { getMessage: (_, key) => key },
    "~options/components/RemoteSettings": {
      getFullUrl: (server) => server.url
    },
    "~options/types": settingsModule.exports,
    "~util/settings": {
      getMergedSettings: (value) =>
        Object.assign(settings, settingsUtil.getMergedSettings(value))
    }
  }
  const context = {
    chrome,
    exports: {},
    crypto: require("node:crypto").webcrypto,
    btoa,
    AbortController,
    process: { env: { PLASMO_BROWSER: firefox ? "firefox" : "chrome" } },
    console: { log() {}, warn() {}, error() {} },
    require: (name) => (name === "path" ? require(name) : modules[name]),
    setInterval: (callback) => intervals.push(callback),
    setTimeout: (callback, delay) => {
      const id = {}
      timers.set(id, { callback, delay })
      return id
    },
    clearTimeout: (id) => timers.delete(id)
  }
  const nativeExports = {}
  vm.runInNewContext(compile("background/native.ts"), { ...context, exports: nativeExports })
  modules["~background/native"] = nativeExports
  vm.runInNewContext(
    background +
      `
    globalThis.api = { connectNativeAndPost: require("~background/native").connectNativeAndPost, initContextMenus };
  `,
    context
  )
  return {
    settings,
    calls,
    suggestions,
    messages,
    timers,
    port,
    chrome,
    api: context.api,
    tick: () => intervals[0](),
    download: (downloadItem = item) =>
      new Promise((resolve) => {
        const result = (
          chrome.downloads.onDeterminingFilename || chrome.downloads.onCreated
        ).emit(
          downloadItem,
          firefox
            ? undefined
            : () => {
                suggestions.push(downloadItem.id)
                resolve()
              }
        )
        if (!firefox)
          assert.equal(
            result,
            true,
            "filename listener must return true synchronously"
          )
        if (firefox) flush().then(resolve)
      }),
    headers: () =>
      chrome.webRequest.onHeadersReceived.emit({
        url: item.url,
        statusCode: 200,
        type: "main_frame",
        tabId: 1,
        responseHeaders: [
          {
            name: "content-disposition",
            value: 'attachment; filename="file.zip"'
          }
        ]
      })
  }
}

function firstCapture(firefox) {
  let load
  const initialSettings = new Promise((resolve) => {
    load = resolve
  })
  const h = setup({ firefox, v2: true, initialSettings })
  const download = firefox ? h.headers() : h.download()
  const creates = () => h.messages.filter((m) => m.method === "create")
  return { h, load, download, creates }
}

test("the first capture uses the saved preference and skips confirmation by default", async () => {
  for (const firefox of [false, true]) {
    for (const stored of [
      null,
      {},
      { confirmBeforeDownload: false },
      { confirmBeforeDownload: true }
    ]) {
      const { load, download, creates } = firstCapture(firefox)
      await flush()
      assert.equal(creates().length, 0)
      load(stored)
      await download
      assert.equal(creates().length, 1)
      assert.equal(creates()[0].meta.silent, !stored?.confirmBeforeDownload)
    }
  }
})

test("Chrome keeps the download when settings arrive after the handoff deadline", async () => {
  const { h, load, download, creates } = firstCapture(false)
  const deadline = [...h.timers.values()].find(({ delay }) => delay === 10000)
  deadline.callback()
  await download
  load(null)
  await flush()
  assert.equal(creates().length, 0)
  assert.deepEqual(h.calls, [])
  assert.deepEqual(h.suggestions, [1])
})

test("local failure resumes the original browser download and obeys the notification switch", async () => {
  for (const notify of [false, true]) {
    const h = setup({ response: { code: 1, message: "Create failed" }, notify })
    await h.download()
    assert.deepEqual(
      h.calls.map(([name]) => name),
      notify ? ["notify"] : []
    )
    assert.deepEqual(h.suggestions, [1])
    assert.equal(
      h.messages.filter(({ method }) => method === "create").length,
      1
    )
  }
})

test("filename selection is held until acknowledgement, then the cancelled placeholder is erased", async () => {
  for (const notify of [false, true]) {
    const h = setup({ response: "pending", notify })
    const download = h.download()
    await flush()
    assert.deepEqual(h.calls, [])
    assert.deepEqual(h.suggestions, [])
    h.port.onMessage.emit({ code: 0 })
    await download
    await flush()
    assert.deepEqual(
      h.calls.map(([name]) => name),
      notify ? ["notify", "cancel", "erase"] : ["cancel", "erase"]
    )
    assert.deepEqual(h.suggestions, [1])
    assert.deepEqual(
      h.messages.map(({ method }) => method),
      ["create"]
    )
  }
})

test("an immediate return waits for Chrome to finish handoff and replays the download only once", async () => {
  const h = setup({ v2: true, response: "pending" })
  h.settings.confirmBeforeDownload = true
  h.chrome.webRequest.onBeforeSendHeaders.emit({
    url: item.url,
    method: "GET",
    requestHeaders: []
  })
  let finishErase
  h.chrome.downloads.erase = () =>
    new Promise((resolve) => {
      finishErase = resolve
    })
  const handoff = h.download()
  await flush()
  const req = h.messages.find((m) => m.method === "create")
  assert.equal(req.meta.events, true)
  h.port.onMessage.emit({ _id: req._id, code: 0 })
  const event = { _id: req._id, type: "event", event: "returnToBrowser" }
  h.port.onMessage.emit(event)
  h.port.onMessage.emit(event)
  await flush()
  assert.deepEqual(
    h.calls.map(([name]) => name),
    ["cancel"]
  )
  finishErase()
  await handoff
  await flush()
  assert.deepEqual(
    h.calls.map(([name]) => name),
    ["cancel", "download"]
  )
  assert.equal(h.calls[1][1].url, item.url)
})

test("a POST capture and an expired handoff cannot replay a browser download", async () => {
  for (const method of ["POST", "GET"]) {
    const h = setup({ v2: true, response: "pending" })
    h.settings.confirmBeforeDownload = true
    h.chrome.webRequest.onBeforeSendHeaders.emit({
      url: item.url,
      method,
      requestHeaders: []
    })
    const handoff = h.download()
    await flush()
    const req = h.messages.at(-1)
    assert.equal(!!req.meta.events, method === "GET")
    const deadline = [...h.timers.values()].find((t) => t.delay === 10000)
    deadline.callback()
    await handoff
    h.port.onMessage.emit({ _id: req._id, code: 0 })
    h.port.onMessage.emit({
      _id: req._id,
      type: "event",
      event: "returnToBrowser"
    })
    await flush()
    assert.deepEqual(h.calls, [])
  }
})

test("confirmation mode still falls back on failure without a browser notification", async () => {
  const h = setup({ response: { code: 1 }, notify: true })
  h.settings.confirmBeforeDownload = true
  await h.download()
  assert.deepEqual(h.calls, [])
  assert.deepEqual(h.suggestions, [1])
  assert.equal(
    h.messages.find(({ method }) => method === "create").meta.silent,
    false
  )
})

test("downloads triggered outside a navigation fall back to the cookie store", async () => {
  const h = setup()
  const url = "https://nas.example.com/multiple-download?token=1"
  await h.download({ ...item, url })
  const create = h.messages.find(({ method }) => method === "create")
  const req = JSON.parse(atob(create.params)).req
  assert.equal(req.extra.header.Cookie, "fnos_session=abc123")
  assert.equal(req.extra.header["Accept-Encoding"], "identity")
})
test("captured request headers take precedence over the cookie store", async () => {
  const h = setup()
  const url = "https://nas.example.com/files/archive.zip"
  h.chrome.webRequest.onBeforeSendHeaders.emit({
    url,
    requestHeaders: [{ name: "Cookie", value: "captured=1" }]
  })
  await h.download({ ...item, url })
  const create = h.messages.find(({ method }) => method === "create")
  assert.equal(JSON.parse(atob(create.params)).req.extra.header.Cookie, "captured=1")
})
test("Unicode URLs survive the native host's base64 JSON decoder", async () => {
  const h = setup()
  await h.download({ ...item, url: "https://example.com/下载.zip" })
  const create = h.messages.find(({ method }) => method === "create")
  assert.equal(
    JSON.parse(atob(create.params)).req.url,
    "https://example.com/下载.zip"
  )
})

test("disconnects and synchronous post failures resume without notifications or leaked listeners", async () => {
  for (const response of ["disconnect", "throw"]) {
    const h = setup({ response })
    await h.download()
    assert.deepEqual(h.calls, [])
    assert.deepEqual(h.suggestions, [1])
    assert.equal(h.port.onMessage.listeners.size, response === "disconnect" ? 0 : 1)
    assert.equal(h.port.onDisconnect.listeners.size, 1)
    assert.equal(h.timers.size, 0)
  }
})

test("an unresponsive host times out and returns the download to the browser", async () => {
  const h = setup({ response: "pending" })
  const download = h.download()
  await flush()
  const timeout = [...h.timers.values()].find(({ delay }) => delay === 30000)
  assert.ok(timeout)
  timeout.callback()
  await download
  await flush()
  assert.deepEqual(h.calls, [["disconnect"]])
  assert.deepEqual(h.suggestions, [1])
  assert.equal(h.port.onMessage.listeners.size, 0)
})

test("Chrome releases filename selection after 10 seconds and ignores late acknowledgements", async () => {
  for (const code of [0, 1]) {
    const h = setup({ response: "pending" })
    const download = h.download()
    const timeout = [...h.timers.values()].find(({ delay }) => delay === 10000)
    assert.ok(timeout, "the deadline starts synchronously with the filename event")
    await flush()
    assert.deepEqual(h.suggestions, [])
    assert.deepEqual(h.messages.map(({ method }) => method), ["create"])

    timeout.callback()
    await download
    assert.deepEqual(h.suggestions, [1])
    assert.deepEqual(h.calls, [])

    h.port.onMessage.emit({ code })
    await flush()
    assert.deepEqual(h.calls, [])
    assert.deepEqual(h.suggestions, [1])
    assert.equal(h.timers.size, 0)
  }
})

test("Chrome's 10-second deadline includes native host queue time", async () => {
  for (const queuedAtTimeout of [false, true]) {
    const h = setup({ response: "pending" })
    const ping = h.api.connectNativeAndPost({ method: "ping" })
    const download = h.download()
    const timeout = [...h.timers.values()].find(({ delay }) => delay === 10000)
    assert.ok(timeout)
    await flush()
    assert.deepEqual(h.messages.map(({ method }) => method), ["ping"])

    const finishPing = async (methods) => {
      h.port.onMessage.emit({ code: 0, data: true })
      await ping
      await flush()
      assert.deepEqual(h.messages.map(({ method }) => method), methods)
    }
    if (!queuedAtTimeout) await finishPing(["ping", "create"])
    assert.ok([...h.timers.values()].includes(timeout), "queueing must not reset the deadline")
    timeout.callback()
    await download
    assert.deepEqual(h.suggestions, [1])
    assert.deepEqual(h.calls, [])

    if (queuedAtTimeout) await finishPing(["ping"])
    h.port.onMessage.emit({ code: 0 })
    await flush()
    assert.deepEqual(h.calls, [])
    assert.deepEqual(h.suggestions, [1])
    assert.equal(h.timers.size, 0)
  }
})

test("ping and create requests cannot consume each other's responses", async () => {
  const h = setup({ response: "pending" })
  const ping = h.api.connectNativeAndPost({ method: "ping" })
  const create = h.api.connectNativeAndPost({ method: "create" })
  await flush()
  assert.deepEqual(
    h.messages.map(({ method }) => method),
    ["ping"]
  )
  h.port.onMessage.emit({ code: 0, data: true })
  assert.equal((await ping).data, true)
  await flush()
  assert.deepEqual(
    h.messages.map(({ method }) => method),
    ["ping", "create"]
  )
  h.port.onMessage.emit({ code: 1 })
  assert.equal((await create).code, 1)
})

test("Firefox lets the original request continue after failure without recapturing it", async () => {
  const h = setup({ firefox: true, response: { code: 1 } })
  assert.equal((await h.headers()).cancel, false)
  await h.download()
  assert.deepEqual(h.calls, [])
  assert.equal(h.messages.filter(({ method }) => method === "create").length, 1)
})

test("Firefox hands off at the response before any save dialog or browser download", async () => {
  const h = setup({ firefox: true })
  assert.equal((await h.headers()).cancel, true)
  await h.download()
  assert.deepEqual(h.calls, [])
  assert.deepEqual(h.calls, [])
})

test("successful handoff does not monitor task status or trigger a later browser fallback", async () => {
  const h = setup()
  await h.download()
  await h.tick()
  await h.tick()
  assert.deepEqual(
    h.messages.map(({ method }) => method),
    ["create", "ping", "ping"]
  )
  assert.deepEqual(h.calls, [
    ["cancel", 1],
    ["erase", 1]
  ])
})

test("context menu failure starts a browser download that bypasses capture", async () => {
  for (const unavailable of [false, true]) {
    const h = setup({ response: { code: 1 }, running: !unavailable })
    h.settings.autoWakeup = !unavailable
    h.api.initContextMenus()
    await h.chrome.contextMenus.onClicked.emit({ linkUrl: item.url })
    assert.equal(h.calls.length, 1)
    assert.equal(h.calls[0][0], "download")
    assert.equal(h.calls[0][1].url, item.url)
    const messageCount = h.messages.length
    await h.download({ ...item, byExtensionId: h.chrome.runtime.id })
    assert.equal(h.messages.length, messageCount)
    assert.equal(h.calls.length, 1)
  }
})

test("remote downloads retain their existing cancellation and notification behavior", async () => {
  for (const code of [0, 1]) {
    const h = setup({ response: { code } })
    Object.assign(h.settings.remote, {
      enabled: true,
      selectedServer: "https://server.example",
      servers: [{ url: "https://server.example" }]
    })
    await h.download()
    await flush()
    assert.deepEqual(
      h.calls.map(([name]) => name),
      code === 0
        ? ["cancel", "erase", "remote-create"]
        : ["cancel", "erase", "remote-create", "notify"]
    )
    assert.equal(h.messages.length, 0)
  }
})

test(
  "installed Gopeed keeps accepted downloads after both failure and completion",
  {
    skip: !process.env.GOPEED_NATIVE_HOST,
    timeout: 60000
  },
  async () => {
    const { spawn } = require("node:child_process")
    const http = require("node:http")
    const os = require("node:os")
    const directory = fs.mkdtempSync(
      path.join(os.tmpdir(), "gopeed-fallback-test-")
    )
    const server = http.createServer((req, res) => {
      if (req.url === "/failure") {
        res.writeHead(403)
        res.end()
      } else {
        res.writeHead(200, {
          "Content-Length": "4",
          "Content-Disposition": 'attachment; filename="fallback-test.txt"'
        })
        res.end("test")
      }
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    const child = spawn(process.env.GOPEED_NATIVE_HOST, [], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    })
    let buffer = Buffer.alloc(0)
    let receive
    child.stdout.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length < 4 || buffer.length < buffer.readUInt32LE(0) + 4)
        return
      const size = buffer.readUInt32LE(0)
      const response = JSON.parse(buffer.subarray(4, size + 4).toString())
      buffer = buffer.subarray(size + 4)
      receive(response)
    })
    const post = (message) =>
      new Promise((resolve) => {
        receive = resolve
        const data = Buffer.from(JSON.stringify(message))
        const size = Buffer.alloc(4)
        size.writeUInt32LE(data.length)
        child.stdin.write(Buffer.concat([size, data]))
      })
    const taskIds = []
    try {
      for (const scenario of ["failure", "success"]) {
        const h = setup()
        h.port.postMessage = (message) => {
          h.messages.push(message)
          if (message.method === "create") {
            const data = JSON.parse(atob(message.params))
            data.opts = { path: directory, name: `${scenario}.txt` }
            message = { ...message, params: btoa(JSON.stringify(data)) }
          }
          post(message).then((response) => h.port.onMessage.emit(response))
        }
        await h.download({
          ...item,
          url: `http://127.0.0.1:${server.address().port}/${scenario}`
        })
        assert.deepEqual(h.calls, [
          ["cancel", 1],
          ["erase", 1]
        ])
        const url = JSON.parse(
          atob(h.messages.find(({ method }) => method === "create").params)
        ).req.url
        let status
        for (let i = 0; i < 100; i++) {
          const result = await post({
            method: "forward",
            params: { method: "GET", path: "/api/v1/tasks" }
          })
          const task = result.data.data.find(
            (task) => task.meta?.req?.url === url
          )
          if (task && !taskIds.includes(task.id)) taskIds.push(task.id)
          status = task?.status
          if (status === "error" || status === "done") break
          await new Promise((resolve) => setTimeout(resolve, 200))
        }
        assert.equal(status, scenario === "failure" ? "error" : "done")
        await h.tick()
        assert.deepEqual(
          h.calls.map(([name]) => name),
          ["cancel", "erase"]
        )
      }
    } finally {
      for (const id of taskIds) {
        await post({
          method: "forward",
          params: {
            method: "DELETE",
            path: `/api/v1/tasks/${encodeURIComponent(id)}?force=true`
          }
        })
      }
      child.stdin.end()
      child.kill()
      server.close()
      assert.equal(
        path.dirname(path.resolve(directory)),
        path.resolve(os.tmpdir())
      )
      assert.ok(path.basename(directory).startsWith("gopeed-fallback-test-"))
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }
)
