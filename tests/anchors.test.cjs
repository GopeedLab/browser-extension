const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const test = require("node:test")
const vm = require("node:vm")
const ts = require("typescript")

function load(name, deps = {}, globals = {}, extension = ".ts") {
  const source = fs.readFileSync(
    path.resolve(__dirname, "..", name + extension),
    "utf8"
  )
  const { outputText } = ts.transpileModule(source, {
    fileName: name + extension,
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022
    }
  })
  const exports = {}
  vm.runInNewContext(outputText, {
    exports,
    require: (id) => deps[id],
    URL,
    URLSearchParams,
    ...globals
  })
  return exports
}

const anchors = load("util/anchors")
const portReply = load("util/port-reply")
const options = load("util/download-options")
const { previewFor, createBatch, resolveHeaders } = load("background/anchors", {
  "~util/anchors": anchors,
  "~util/download-options": options,
  "~util/port-reply": portReply
})
const { matchURL, pageAnchors, validTarget } = anchors
const { evaluate, validateFields } = options
test("every language gets a provider sentence and leaves the supplied title intact", () => {
  const catalogs = Object.fromEntries(
    fs
      .readdirSync(path.join(__dirname, "../locales"))
      .filter((code) => !code.startsWith("."))
      .map((code) => [
        "~locales/" + code + "/messages.json",
        { default: require("../locales/" + code + "/messages.json") }
      ])
  )
  const { getMessage, SUPPORTED_LANGUAGES } = load("i18n/index", catalogs)
  const name = "哔哩哔哩 $1 $$ $&"
  for (const { code } of SUPPORTED_LANGUAGES) {
    if (code === "auto") continue
    const { anchor_provider, anchor_download } =
      catalogs["~locales/" + code + "/messages.json"].default
    assert.ok(anchor_download.message)
    assert.ok(getMessage(code, "anchor_more"))
    assert.ok(
      catalogs["~locales/" + code + "/messages.json"].default.anchor_preview
        .message
    )
    assert.equal(
      getMessage(code, "anchor_provider", name),
      anchor_provider.message.replace("$extension$", () => name)
    )
  }
  assert.equal(
    getMessage("zh", "anchor_provider", "哔哩哔哩"),
    "由 哔哩哔哩 扩展提供支持"
  )
})

test("the row exposes active controls and submits only the enabled options", () => {
  const file = {
    name: "episode.mp4",
    options: [
      {
        name: "mode",
        title: "内容",
        type: "string",
        value: "video",
        options: [
          { label: "音视频", value: "video" },
          { label: "仅下载音频", value: "audio", fileName: "episode.m4a" }
        ]
      },
      {
        name: "hdr",
        title: "HDR",
        type: "boolean",
        value: true,
        enabledWhen: { mode: ["video"] }
      },
      {
        name: "quality",
        title: "画质",
        type: "number",
        value: 80,
        enabledWhen: { mode: ["video"] },
        options: [{ label: "1080P", value: 80 }]
      },
      {
        name: "tags",
        title: "字幕",
        type: "string",
        multiple: true,
        value: ["en", "zh"],
        options: [
          { value: "en", label: "EN" },
          { value: "zh", label: "ZH" }
        ],
        enabledWhen: { mode: ["video"] }
      },
      { name: "note", title: "备注", type: "string", value: "keep private" }
    ]
  }
  validateFields(file.options)
  const batch = [file.options[0]]
  const video = evaluate(file, batch, {}, {})
  assert.deepEqual(
    Array.from(video.states, (s) => s.field.name),
    ["mode", "hdr", "quality", "tags", "note"]
  )
  const audio = evaluate(file, batch, { mode: "audio" }, { quality: 80 })
  assert.deepEqual(
    Array.from(audio.states, (s) => s.field.name),
    ["mode", "note"]
  )
  assert.equal(audio.fileName, "episode.m4a")
  assert.deepEqual({ ...audio.values }, { mode: "audio", note: "keep private" })
})

test("fit file names by measured width while preserving both ends", () => {
  const measure = (text) =>
    Array.from(text).reduce((sum, c) => sum + (c === "课" ? 2 : 1), 0)
  const name = "video.课程(P1).480p.mp4"
  assert.equal(options.fitFileName(name, measure(name), measure), name)
  assert.equal(options.fitFileName(name, 11, measure), "video…p.mp4")
  assert.equal(options.fitFileName("a👨‍👩‍👧b.mp4", 5, measure), "a…p4")
  assert.equal(options.fitFileName(name, 1, measure), "…")
})

test("compact controls stay beside the file and overflow is reachable through More", () => {
  const { createElement } = require("react")
  const { renderToStaticMarkup } = require("react-dom/server")
  const { FilePicker } = load(
    "components/DownloadPicker",
    {
      react: require("react"),
      "react/jsx-runtime": require("react/jsx-runtime"),
      "./FileSelectionStats": load(
        "components/FileSelectionStats",
        { "react/jsx-runtime": require("react/jsx-runtime") },
        {},
        ".tsx"
      ),
      "~util/download-options": options
    },
    {},
    ".tsx"
  )
  const audio = {
    name: "audioOnly",
    title: "Audio only",
    type: "boolean",
    value: false
  }
  const quality = {
    name: "quality",
    title: "Quality",
    type: "number",
    value: 32,
    options: [{ value: 32, label: "480P" }]
  }
  const file = {
    name: "episode.mp4",
    sizeEstimated: true,
    size: 1048576,
    thumbnail: "https://example.org/cover.jpg",
    options: [
      audio,
      quality,
      { name: "prefix", title: "Prefix", type: "string" },
      { name: "start", title: "Start", type: "number" },
      {
        name: "captions",
        title: "Captions",
        type: "string",
        multiple: true,
        options: [{ label: "EN", value: "en" }]
      }
    ]
  }
  const preview = { name: "Course", files: [file], options: [audio, quality] }
  const markup = renderToStaticMarkup(
    createElement(FilePicker, { preview, t: (key) => key })
  )
  assert.equal(markup.match(/role="switch" aria-checked="false"/g)?.length, 1)
  assert.equal(markup.match(/<select /g)?.length, 2)
  assert.match(
    markup,
    /class="poster-trigger" type="button" aria-label="preview · episode.mp4"/
  )
  assert.match(markup, /class="size">1 MB</)
  assert.match(markup, /class="icon tune"/)
  const multiple = renderToStaticMarkup(
    createElement(FilePicker, {
      preview: { ...preview, files: [file, file] },
      t: (key) => key
    })
  )
  assert.match(multiple, /class="total-size">2 MB</)
  assert.doesNotMatch(multiple, /<small>follows|custom [0-9]/)
  assert.match(markup, /<label class="file-text"[^>]*for="file-0"/)
  assert.doesNotMatch(markup, /class="poster-preview"/)
  const finished = renderToStaticMarkup(
    createElement(FilePicker, { preview, finished: true, t: (key) => key })
  )
  assert.doesNotMatch(finished, /value="reset"|class="reset"/)
  assert.match(finished, /class="primary"[^>]*disabled/)
  assert.match(finished, /class="cancel">close</)
  assert.match(finished, /class="poster-trigger"/)
  assert.doesNotMatch(finished, /class="folder-text"[^>]*aria-expanded|≈/)
  const mixed = renderToStaticMarkup(
    createElement(FilePicker, {
      preview: {
        ...preview,
        files: [
          file,
          { name: "unknown", size: 0 },
          { name: "negative", size: -1 }
        ]
      },
      t: (key) => key
    })
  )
  assert.equal(mixed.match(/class="size"/g)?.length, 1)
  assert.doesNotMatch(mixed, /class="total-size"|≈|>—</)
  assert.match(
    finished,
    /class="file-text" title="episode.mp4"[^>]*><span class="file-name">episode.mp4</
  )
  assert.match(
    markup,
    /class="multi" aria-label="Captions" aria-expanded="false"/
  )
  assert.doesNotMatch(markup, /type="number"|type="text"|>EN</)
  assert.match(
    markup,
    /class="more" aria-label="more \(3\)" aria-expanded="false"/
  )
  assert.ok(markup.indexOf("<select ") < markup.indexOf('role="switch"'))
})

test("an audio switch toggles file names and restores the previous per-file quality", () => {
  const audio = {
    name: "audioOnly",
    type: "boolean",
    title: "仅下载音频",
    required: true
  }
  const file = {
    name: "part.mp4",
    options: [
      {
        ...audio,
        value: false,
        options: [
          { value: false, label: "音视频" },
          { value: true, label: "仅下载音频", fileName: "part.m4a" }
        ]
      },
      {
        name: "quality",
        title: "画质",
        type: "number",
        value: 80,
        enabledWhen: { audioOnly: [false] },
        options: [
          { label: "1080P", value: 80 },
          { label: "480P", value: 32, fileName: "part.480p.mp4" }
        ]
      }
    ]
  }
  validateFields(file.options)
  validateFields([audio], true)
  const batch = { audioOnly: true }
  const row = { quality: 32 }
  const on = evaluate(file, [audio], batch, row)
  assert.equal(on.fileName, "part.m4a")
  assert.deepEqual({ ...on.values }, { audioOnly: true })
  const res = {
    files: [{ ...file, req: { url: "https://example.org/watch" } }],
    options: [audio]
  }
  const [item] = createBatch(res, res, {
    batch,
    files: [{ index: 0, overrides: row }]
  }).reqs
  assert.equal(item.opts.name, "part.m4a")
  assert.deepEqual({ ...item.req.extension.options }, { audioOnly: true })
  const off = evaluate(file, [audio], batch, { ...row, audioOnly: false })
  assert.equal(off.fileName, "part.480p.mp4")
  assert.deepEqual({ ...off.values }, { audioOnly: false, quality: 32 })
  assert.equal(evaluate(file, [audio], {}, {}).fileName, "part.mp4")
  assert.throws(() =>
    validateFields([{ ...audio, options: [{ value: true, label: "Yes" }] }])
  )
  assert.throws(() => validateFields([{ ...file.options[0], multiple: true }]))
  assert.throws(() => validateFields([{ ...audio, value: "false" }]))
})

const watch = new URL("https://example.org/watch?v=one")
const button = {
  identity: "one",
  title: "One",
  anchor: {
    id: "download",
    mode: "picker",
    title: "Save movie",
    mounts: [{ selector: "#toolbar" }]
  }
}

function installed(button, urls = ["*://*.example.org/*"]) {
  return [
    {
      identity: button.identity,
      title: button.title,
      browser: { anchors: [{ ...button.anchor, urls }] }
    }
  ]
}

test("page rules mirror Go URL patterns and ignore query strings", () => {
  const page = new URL(
    "https://sub.example.org:8443/list/%E4%B8%AD%2F1/?private=1#test"
  )
  for (const pattern of [
    "*://*.example.org/list/中/*",
    "https://sub.example.org:8443/list/中/1",
    "https://*:*/list/*"
  ])
    assert.ok(matchURL(pattern, page), pattern)
  for (const pattern of [
    "http://*.example.org/*",
    "https://example.org/*",
    "https://*.example.org:443/*",
    "https://*.example.org/list/中/12"
  ])
    assert.ok(!matchURL(pattern, page))
  assert.ok(matchURL("https://[::1]:443/test", new URL("https://[::1]/test/")))
  const entries = installed(button)
  assert.equal(pageAnchors(entries, page).length, 1)
  entries[0].browser.anchors[0].excludeUrls = ["*://*/list/*"]
  assert.equal(pageAnchors(entries, page).length, 0)
  assert.equal(
    pageAnchors([{ ...installed(button)[0], disabled: true }], page).length,
    0
  )
  for (const url of [
    "file:///watch",
    "javascript:alert(1)",
    "https://user:pass@example.org/watch"
  ]) {
    assert.equal(matchURL("*://*/*", new URL(url)), false)
    assert.equal(
      validTarget(
        {
          ...button,
          anchor: { ...button.anchor, source: { attribute: "href" } }
        },
        watch,
        new URL(url)
      ),
      false
    )
  }
})

test("only buttons with a source can use a different target", () => {
  assert.equal(validTarget(button, watch, new URL("?v=two", watch)), false)
  const page = new URL("/list", watch)
  const row = {
    id: "item",
    mounts: [{ selector: ".row", all: true, placement: "left" }],
    source: { attribute: "href" }
  }
  const mount = { ...button, anchor: row }
  assert.ok(validTarget(mount, page, watch))
  assert.equal(
    validTarget(mount, page, new URL("https://user@example.org/watch")),
    false
  )
  assert.equal(validTarget(mount, page, new URL("javascript:alert(0)")), false)
})

test("the first usable mount owns placement, offset and all across rescans", () => {
  const node = () => ({
    hasAttribute: () => false,
    getClientRects: () => [{}],
    visibility: "visible"
  })
  const primary = node()
  const legacy = [node(), node()]
  const document = {
    documentElement: node(),
    querySelectorAll(selector) {
      if (selector === "[") throw Error("invalid selector")
      if (selector === "#primary") return [primary, node()]
      return legacy
    }
  }
  const { firstMatchingMount } = load(
    "components/anchor-mounts",
    { "~util/anchors": anchors },
    { document, location: watch, getComputedStyle: (node) => node }
  )
  const rules = [
    { selector: "[" },
    { selector: "#primary", placement: "left" },
    {
      selector: ".legacy",
      placement: "beforeend",
      offset: { x: 3, y: 4 },
      all: true
    },
    { placement: "bottom-right" }
  ]
  const anchor = { ...button.anchor, mounts: rules }
  const candidates = rules.map((rule) => ({ ...button, anchor, rule }))
  const match = () => firstMatchingMount(candidates, new Set())
  assert.equal(match().mount.rule, rules[1])
  assert.equal(match().elements.length, 1)
  document.querySelectorAll = (selector) =>
    selector === "#primary" ? [primary] : selector === ".legacy" ? legacy : []
  primary.visibility = "hidden"
  assert.equal(match().mount.rule, rules[2])
  assert.deepEqual([...match().elements], legacy)
  legacy.length = 0
  assert.equal(match().mount.rule, rules[3])
  assert.equal(match().elements[0], document.documentElement)
  primary.visibility = "visible"
  assert.equal(match().mount.rule, rules[1])
  assert.equal(match().mount.anchor, anchor)
})

const quality = (levels, value) => ({
  name: "quality",
  title: "Quality",
  type: "number",
  required: true,
  value,
  options: levels.map((value) => ({
    label: value + "p",
    value,
    fileName: value + "p.mp4"
  }))
})
const resource = () => ({
  name: "Videos",
  options: [quality([1080, 720, 480])],
  files: [[1080, 720], [1080, 720], [480]].map((levels, i) => ({
    name: "item" + i,
    size: 100,
    thumbnail: "http://example.org/cover",
    options: [quality(levels)],
    req: {
      url: "https://example.org/" + i,
      extra: { header: { Cookie: "private", "User-Agent": "private UA" } },
      labels: { track: "private" },
      extension: { options: { quality: levels[0] } }
    }
  }))
})

test("thumbnail strings support direct or embedded covers and stay out of the task", () => {
  const res = resource()
  const direct = "https://example.org/poster.jpg"
  const embedded =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
  res.files[0].thumbnail = direct
  res.files[1].thumbnail = embedded
  const preview = previewFor(res)
  assert.equal(preview.files[0].thumbnail, direct)
  assert.equal(preview.files[1].thumbnail, embedded)
  assert.equal(preview.files[2].thumbnail, undefined)
  for (const bad of [
    "data:image/svg+xml;base64,AAAA",
    "data:image/png;base64,bad!",
    "data:image/jpeg;base64,AAA",
    "https://user@example.org/cover.jpg",
    { url: direct }
  ]) {
    res.files[2].thumbnail = bad
    assert.equal(previewFor(res).files[2].thumbnail, undefined)
  }
  const batch = createBatch(res, preview, {
    batch: {},
    files: [
      { index: 0, overrides: {} },
      { index: 1, overrides: {} }
    ]
  })
  assert.equal(batch.reqs.length, 2)
  assert.doesNotMatch(JSON.stringify(batch), /thumbnail|data:image|poster\.jpg/)
})

test("preview redacts requests, batch preferences fall back per file and preserve typed overrides", () => {
  const res = resource()
  const preview = previewFor(res)
  assert.doesNotMatch(JSON.stringify(preview), /private|example\.org/)
  const batch = { quality: 720 }
  const rows = preview.files.map((file, i) =>
    evaluate(file, preview.options, batch, i === 1 ? { quality: 1080 } : {})
  )
  assert.deepEqual(
    rows.map((row) => row.states[0].source),
    ["batch", "override", "unavailable"]
  )
  assert.equal(
    rows.filter((row) => options.supports(row.states[0], 720)).length,
    2
  )
  const created = createBatch(res, preview, {
    batch,
    files: [
      { index: 0, overrides: {} },
      { index: 2, overrides: {} }
    ]
  })
  assert.equal(created.groupName, res.name)
  assert.equal(created.reqs.length, 2)
  assert.equal(created.reqs[0].opts.name, "720p.mp4")
  assert.equal(created.reqs[0].opts.size, 100)
  assert.equal(created.reqs[0].req.extension.options.quality, 720)
  assert.equal(created.reqs[0].req.extra.header.Cookie, "private")
  assert.equal(created.reqs[0].req.extra.header["User-Agent"], "private UA")
  assert.equal(created.reqs[1].req.extension.options.quality, 480)
  assert.equal(res.files[0].req.extension.options.quality, 1080)
})

test("boolean choices keep the file name and preserve true and false in the submitted request", () => {
  const name = "episode.mp4"
  const file = {
    name,
    req: { url: "https://example.org/video" },
    options: [
      {
        name: "subtitles",
        title: "Include subtitles",
        type: "boolean",
        required: true,
        value: true
      }
    ]
  }
  const res = { files: [file] }
  const preview = previewFor(res)
  for (const subtitles of [false, true]) {
    const {
      reqs: [item]
    } = createBatch(res, preview, {
      batch: {},
      files: [{ index: 0, overrides: { subtitles } }]
    })
    assert.equal(item.opts.name, name)
    assert.deepEqual({ ...item.req.extension.options }, { subtitles })
  }
})

test("disabled fields are omitted and multi-select groups apply atomically", () => {
  const languages = {
    type: "string",
    title: "Subtitles",
    name: "langs",
    multiple: true,
    required: true,
    options: [
      { label: "English", value: "en" },
      { label: "French", value: "fr", enabledWhen: { mode: [1] } }
    ],
    enabledWhen: { subs: [true] },
    value: ["en"]
  }
  const file = {
    options: [
      {
        type: "boolean",
        title: "Include subtitles",
        name: "subs",
        value: false,
        required: true
      },
      { type: "number", title: "Mode", name: "mode", value: 0, required: true },
      languages
    ]
  }
  validateFields(file.options)
  const run = (overrides) =>
    evaluate(file, [languages], { langs: ["en", "fr"] }, overrides)
  assert.deepEqual(
    { ...run({ langs: ["fr"] }).values },
    { subs: false, mode: 0 }
  )
  assert.deepEqual(run({ subs: true }).values.langs, ["en"])
  assert.deepEqual(run({ subs: true, mode: 1 }).values.langs, ["en", "fr"])
  assert.equal(run({ subs: true, langs: ["fr"] }).valid, false)
  assert.equal(run({ subs: true, langs: ["en", "en"] }).valid, false)
  assert.equal(run({ subs: true, langs: [] }).valid, false)
})

test("malformed settings and forged selections cannot create requests", () => {
  assert.throws(() => validateFields([quality([720, 720])]))
  assert.throws(() =>
    validateFields([{ ...quality([720]), name: "__proto__" }])
  )
  assert.throws(() =>
    validateFields([{ ...quality([720]), enabledWhen: { mode: [1] } }])
  )
  const res = resource()
  const preview = previewFor(res)
  const one = { index: 0, overrides: {} }
  for (const files of [
    [],
    [one, one],
    [{ ...one, index: -1 }],
    [{ index: 2, overrides: { quality: 720 } }]
  ]) {
    assert.throws(() => createBatch(res, preview, { batch: {}, files }))
  }
  for (const batch of [
    { arbitrary: 1 },
    { quality: "720" },
    { quality: 240 }
  ]) {
    assert.throws(() => createBatch(res, preview, { batch, files: [one] }))
  }
})

test("only a boolean opt-in permits reading the cookie store, UA is independent", async () => {
  const cookies = {
    getAllCookieStores: () => assert.fail("unexpected cookie store access"),
    getAll: () => assert.fail("unexpected cookie access")
  }
  for (const value of [undefined, false, null, "true", 1]) {
    const header = await resolveHeaders(
      { id: 2 },
      watch,
      watch,
      undefined,
      "Test UA",
      value,
      cookies
    )
    assert.equal(header["User-Agent"], "Test UA")
    assert.ok(!("Cookie" in header))
  }
})

function anchorBackground(runtime, storage) {
  const { registerAnchors } = load(
    "background/anchors",
    {
      "~util/anchors": anchors,
      "~util/download-options": options,
      "~util/port-reply": portReply,
      "./lazy": load("background/lazy", {
        "~util/download-options": load("util/download-options")
      })
    },
    { chrome: { runtime, storage }, crypto: require("node:crypto").webcrypto }
  )
  return registerAnchors
}

test("match only the page, then resolve the full row URL with the button owner", async () => {
  let discover, connect, receive
  const runtime = {
    id: "test",
    onMessage: { addListener: (fn) => (discover = fn) },
    onConnect: { addListener: (fn) => (connect = fn) }
  }
  const calls = []
  const page = "https://example.org/list/1?private=1#part"
  const sender = { id: runtime.id, frameId: 0, tab: { id: 2 }, url: page }
  const row = { ...button.anchor, source: { attribute: "href" } }
  const api = {
    async request(method, path, { data } = {}) {
      if (path === "/api/v1/extensions") {
        assert.equal(method, "GET")
        calls.push("list")
        return installed({ ...button, anchor: row })
      }
      assert.equal(path, "/api/v1/resolve")
      assert.equal(data.req.extension.identity, button.identity)
      assert.deepEqual(Object.keys(data).sort(), ["req"])
      assert.equal(data.req.extension.fallback, false)
      assert.deepEqual({ ...data.req.browser.anchor }, { id: row.id })
      assert.equal(data.req.extra.header["User-Agent"], "Test UA")
      calls.push({ target: data.req.url })
      if (data.req.url.includes("/unsupported"))
        throw new Error("no extension returned downloadable files")
      return { res: resource() }
    }
  }
  const registerAnchors = anchorBackground(runtime)
  registerAnchors(
    async () => ({
      enabled: true,
      excludeDomains: {},
      remote: { enabled: false }
    }),
    async () => ({ key: "test", api }),
    () => false
  )
  const visit = () =>
    new Promise((reply) =>
      discover({ name: "gopeed-anchors", page }, sender, reply)
    )
  const { scope } = await visit()
  const activate = (target) =>
    new Promise((reply) => {
      connect({
        name: "gopeed-anchor",
        sender,
        postMessage: reply,
        onDisconnect: { addListener() {} },
        onMessage: { addListener: (fn) => (receive = fn) }
      })
      receive({
        action: "resolve",
        mode: "picker",
        page,
        target,
        scope,
        identity: button.identity,
        anchorId: row.id,
        userAgent: "Test UA"
      })
    })
  const failure = await activate("https://example.org/unsupported?private=2")
  assert.equal(failure.error, "no extension returned downloadable files")
  assert.equal(failure.preview, undefined)
  assert.equal((await visit()).mounts.length, 1)
  assert.ok((await activate(watch.href)).preview)
  assert.deepEqual(calls, [
    "list",
    "list",
    { target: "https://example.org/unsupported?private=2" },
    "list",
    { target: watch.href }
  ])
})

test("share one installed catalog per service without transmitting page URLs", async () => {
  let discover
  const runtime = {
    id: "test",
    onMessage: { addListener: (fn) => (discover = fn) },
    onConnect: { addListener() {} }
  }
  const registerAnchors = anchorBackground(runtime)
  const calls = []
  const config = {
    enabled: true,
    excludeDomains: { enabled: false, list: "example.org" },
    remote: { enabled: false }
  }
  let key = "first"
  registerAnchors(
    async () => config,
    async () => ({
      key,
      api: {
        async request(method, path, body) {
          calls.push([key, method, path, body])
          return installed(button, ["*://example.org/watch"])
        }
      }
    }),
    (host, pattern) => host === pattern
  )
  const sender = { id: runtime.id, frameId: 0, tab: { id: 1 }, url: watch.href }
  const visit = (page) =>
    new Promise((reply) =>
      discover(
        { name: "gopeed-anchors", page: new URL(page, watch).href },
        sender,
        reply
      )
    )
  assert.equal((await visit("?v=1")).mounts.length, 1)
  assert.equal((await visit("?v=2#player")).mounts.length, 1)
  assert.equal((await visit("/other?secret=1")).mounts.length, 0)
  config.remote = { enabled: true, selectedServer: "https://second" }
  key = "second"
  await visit("/other")
  await visit("https://outside.example/watch")
  config.excludeDomains.enabled = true
  await visit("/watch")
  sender.url = "https://example.org:8443/watch"
  await visit(sender.url)
  sender.url = watch.href
  config.excludeDomains.enabled = false
  config.enabled = false
  assert.equal((await visit("/watch")).mounts.length, 1)
  config.siteEnhancements = false
  assert.equal((await visit("/watch")).mounts.length, 0)
  config.enabled = true
  assert.equal((await visit("/watch")).mounts.length, 0)
  assert.deepEqual(calls, [
    ["first", "GET", "/api/v1/extensions", undefined],
    ["second", "GET", "/api/v1/extensions", undefined]
  ])
})

test("opening a picker refreshes the theme and rejects stale cookie permissions", async () => {
  let discover, connect, receive, disconnect, sent
  const themes = []
  let theme = "light"
  let lookups = 0
  const runtime = {
    id: "test",
    onMessage: { addListener: (fn) => (discover = fn) },
    onConnect: { addListener: (fn) => (connect = fn) }
  }
  const registerAnchors = anchorBackground(runtime)
  const api = {
    async request(method, path, body) {
      if (path === "/api/v1/extensions") {
        const cookies = ++lookups === 1
        return installed({ ...button, anchor: { ...button.anchor, cookies } })
      }
      assert.equal(path, "/api/v1/resolve")
      sent = body.data
      return { res: resource() }
    }
  }
  const updateTheme = registerAnchors(
    async () => ({
      enabled: true,
      excludeDomains: {},
      remote: { enabled: true, selectedServer: "https://gopeed.example.org" },
      theme
    }),
    async () => ({ key: "test", api }),
    () => false
  )
  const sender = { id: runtime.id, frameId: 0, tab: { id: 2 }, url: watch.href }
  const catalog = await new Promise((reply) =>
    discover({ name: "gopeed-anchors", page: watch.href }, sender, reply)
  )
  assert.equal(catalog.mounts[0].anchor.cookies, true)
  assert.equal(catalog.theme, "light")
  assert.ok(!("remote" in catalog))
  theme = "dark"
  const response = await new Promise((reply) => {
    connect({
      name: "gopeed-anchor",
      sender,
      postMessage: (message) => {
        if (message.theme) themes.push(message.theme)
        else reply(message)
      },
      onDisconnect: { addListener: (fn) => (disconnect = fn) },
      onMessage: { addListener: (fn) => (receive = fn) }
    })
    receive({
      action: "resolve",
      mode: "picker",
      page: watch.href,
      scope: catalog.scope,
      identity: button.identity,
      anchorId: "download",
      userAgent: "Test UA",
      cookies: true
    })
  })
  assert.ok(response.preview)
  assert.deepEqual(themes, ["dark"])
  updateTheme("system")
  disconnect()
  updateTheme("light")
  assert.deepEqual(themes, ["dark", "system"])
  assert.equal(lookups, 2)
  assert.equal(sent.req.extension.identity, button.identity)
  assert.equal(sent.req.extension.fallback, false)
  assert.deepEqual({ ...sent.req.browser.anchor }, { id: "download" })
  assert.equal(sent.req.url, watch.href)
  assert.deepEqual({ ...sent.req.extra.header }, { "User-Agent": "Test UA" })
})

test("opted-in anchors send only same-origin cookies from the sender's cookie store", async () => {
  let reads = 0
  const cookies = {
    getAllCookieStores: async () => [
      { id: "other", tabIds: [1] },
      { id: "private", tabIds: [2] }
    ],
    getAll: async ({ url, storeId }) => {
      reads++
      assert.equal(url, watch.href)
      assert.equal(storeId, "private")
      return [
        { name: "session", value: "dummy", path: "/" },
        { name: "part", value: "2", path: "/watch" }
      ]
    }
  }
  const headers = (target = watch, remote, id = 2) =>
    resolveHeaders({ id }, watch, target, remote, "Test UA", true, cookies)
  assert.equal((await headers())["User-Agent"], "Test UA")
  assert.equal((await headers()).Cookie, "session=dummy; part=2")
  assert.equal(
    (await headers(new URL("/watchlist", watch), "https://test.local")).Cookie,
    "session=dummy"
  )
  assert.equal(
    (await headers(new URL("https://other.example.org/watch"))).Cookie,
    undefined
  )
  assert.equal((await headers(watch, "http://remote.local")).Cookie, undefined)
  assert.equal((await headers(watch, undefined, 3)).Cookie, undefined)
  assert.equal(reads, 3)
})

test("large embedded covers reach the picker in parts and stay out of the batch", () => {
  const res = resource()
  const cover =
    "data:image/jpeg;base64," +
    Buffer.alloc(4 * 1024 * 1024, 0xff).toString("base64")
  res.files[2].thumbnail = cover
  res.files[2].name = "大图 📸.mp4"
  const preview = previewFor(res)
  assert.equal(preview.files[2].thumbnail, cover)
  const frames = []
  const messages = []
  let receive
  const port = {
    postMessage(frame) {
      frames.push(structuredClone(frame))
    },
    onMessage: {
      addListener(fn) {
        receive = fn
      }
    },
    onDisconnect: { addListener() {} }
  }
  portReply.onReply(port, (value) => messages.push(value))
  portReply.postReply(port, { preview })
  assert.ok(frames.length > 1)
  for (const frame of frames.slice(0, -1)) receive(frame)
  assert.equal(messages.length, 0)
  receive(frames.at(-1))
  assert.equal(messages[0].preview.files[2].thumbnail, cover)
  assert.equal(messages[0].preview.files[2].name, res.files[2].name)
  assert.doesNotMatch(JSON.stringify(messages[0]), /private/)
  const batch = createBatch(res, preview, {
    batch: {},
    files: [{ index: 2, overrides: {} }]
  })
  assert.doesNotMatch(JSON.stringify(batch), /thumbnail|data:image/)
})

test("folder grouping keeps original indexes and previews use only the file name", () => {
  const res = resource()
  res.files[0].title = "Chapter 1"
  res.files[0].path = "Course\\Week 1"
  res.files[1].path = "Course/Week 2"
  res.files[2].path = "Course/Week 1"
  const preview = previewFor(res)
  const tree = options.groupFiles(preview)
  assert.equal("title" in preview.files[0], false)
  assert.equal(preview.files[0].name, res.files[0].name)
  const [first, second] = tree.children[0].children
  assert.deepEqual([...first.indexes], [0, 2])
  assert.deepEqual([...second.indexes], [1])
  const batch = createBatch(res, preview, {
    batch: {},
    files: [{ index: first.indexes[0], overrides: { quality: 720 } }]
  })
  assert.equal(batch.reqs[0].opts.name, "720p.mp4")
  assert.equal(batch.reqs[0].req.url, res.files[0].req.url)
  for (const path of [
    "/private/hidden",
    "..\\secret",
    "C:\\Users\\hidden",
    "x/../hidden"
  ]) {
    res.files[0].path = path
    assert.equal(previewFor(res).files[0].path, undefined)
  }
})

test("callback-confirmed rows keep ownership and drop inactive choices", () => {
  const res = resource()
  const req = res.files[0].req
  req.browser = { anchor: { id: "watch" } }
  Object.assign(req.extension, { identity: "fixture", fallback: false })
  const preview = previewFor(res)
  preview.dynamic = true
  preview.files[0].name = "audio.m4a"
  preview.files[0].options = [
    { name: "audio", title: "Audio", type: "boolean", value: true }
  ]
  const selection = {
    batch: { quality: 720 },
    files: [{ index: 0, overrides: { audio: true, quality: 1080 } }]
  }
  const item = createBatch(res, preview, selection).reqs[0]
  assert.equal(item.opts.name, "audio.m4a")
  assert.equal(item.req.extension.fallback, false)
  assert.equal(item.req.extension.identity, "fixture")
  assert.equal(item.req.browser.anchor.id, "watch")
  assert.deepEqual({ ...item.req.extension.options }, { audio: true })
  preview.files[0].error = "invalid"
  assert.throws(() => createBatch(res, preview, selection))
  assert.equal(req.extension.options.quality, 1080)
})

test("anchor styling changes only button appearance and preserves safe defaults", () => {
  const { applyButtonStyle } = load(
    "components/anchor-mounts",
    {
      "~util/anchors": anchors
    },
    {
      CSS: {
        supports: (_, color) => ["currentColor", "#00aeec"].includes(color)
      }
    }
  )
  const result = {}
  const style = { setProperty: (key, value) => (result[key] = value) }
  applyButtonStyle(style)
  applyButtonStyle(
    style,
    "width: 100vw; height: 999px; position: fixed; display:none; z-index:999; opacity:0; background:url(https://example.org/image); color:var(--site); transform:scale(50); font-size:0; padding:800px; border:999px solid red; color:red!important"
  )
  assert.deepEqual(result, {})
  applyButtonStyle(
    style,
    "--icon-color:url(https://bad); --icon-size:999px; --icon-color:bogus; --other:red"
  )
  assert.deepEqual(result, {})
  applyButtonStyle(style, "--icon-color:currentColor; --icon-size:18px")
  assert.equal(result["--icon-color"], "currentColor")
  applyButtonStyle(style, "--icon-color:#00aeec")
  applyButtonStyle(
    style,
    "width: 108px; height: 32px; border-radius: 8px; background: #00aeec; color:white; padding: 0 12px; font-weight: 500; border:none; gap:4px; font-size:14px"
  )
  assert.deepEqual(result, {
    "--icon-color": "#00aeec",
    "--icon-size": "18px",
    width: "108px",
    height: "32px",
    "border-radius": "8px",
    "background-color": "#00aeec",
    color: "white",
    padding: "0 12px",
    "font-weight": "500",
    border: "none",
    gap: "4px",
    "font-size": "14px"
  })
})

test("hover buttons bridge the gap, support focus and release listeners", () => {
  let timer
  const { revealOnHover } = load(
    "components/anchor-mounts",
    {},
    {
      window: {
        setTimeout(fn) {
          timer = fn
          return 1
        }
      },
      clearTimeout() {
        timer = undefined
      }
    }
  )
  const target = new EventTarget(),
    button = new EventTarget()
  target.matches = button.matches = () => false
  let hidden
  button.setAttribute = () => (hidden = true)
  button.removeAttribute = () => (hidden = false)
  const controller = new AbortController()
  revealOnHover(target, button, controller.signal)
  assert.equal(hidden, true)
  target.dispatchEvent(new Event("mouseenter"))
  assert.equal(hidden, false)
  target.dispatchEvent(new Event("mouseleave"))
  assert.ok(timer)
  button.dispatchEvent(new Event("mouseenter"))
  assert.equal(timer, undefined)
  button.dispatchEvent(new Event("mouseleave"))
  timer()
  assert.equal(hidden, true)
  target.dispatchEvent(new Event("focusin"))
  assert.equal(hidden, false)
  target.dispatchEvent(new Event("focusout"))
  controller.abort()
  assert.equal(timer, undefined)
  target.dispatchEvent(new Event("mouseleave"))
  assert.equal(timer, undefined)
})

test("text-only buttons require an explicit opt-out and a visible title", () => {
  const { showButtonIcon } = load("components/anchor-mounts")
  assert.equal(showButtonIcon({ title: "Save" }), true)
  assert.equal(showButtonIcon({ title: "Save", showIcon: false }), false)
  assert.equal(showButtonIcon({ title: "  ", showIcon: false }), true)
  assert.equal(showButtonIcon({ showIcon: false }), true)
})

test("default and tinted buttons clone the same bundled vector without sharing color state", () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, "../assets/anchor.svg"),
    "utf8"
  )
  assert.match(source, /class="brand".*fill="#5dc76c"/)
  assert.match(source, /class="detail".*fill="#fefefe"/)
  let parses = 0
  const template = {}
  const { buttonLogo } = load(
    "components/anchor-mounts",
    {
      "data-text:~assets/anchor.svg": { default: source }
    },
    {
      DOMParser: class {
        parseFromString(value, type) {
          parses++
          assert.equal(value, source)
          assert.equal(type, "image/svg+xml")
          return { documentElement: template }
        }
      },
      document: {
        importNode(node, deep) {
          assert.equal(node, template)
          assert.equal(deep, true)
          return { classList: new Set() }
        }
      }
    }
  )
  const original = buttonLogo(false)
  assert.ok(buttonLogo(true).classList.has("tinted"))
  assert.equal(original.classList.size, 0)
  assert.equal(buttonLogo(false).classList.size, 0)
  assert.equal(parses, 1)
})

test("ordinary previews allow retry only after rejection and open local tasks only after full success", () =>
  checkBatchOutcome(false))
test("lazy previews allow retry only after rejection and open local tasks only after full success", () =>
  checkBatchOutcome(true))

async function checkBatchOutcome(lazy) {
  for (const outcome of [
    "rejected",
    "empty",
    "partial",
    "unknown",
    "malformed"
  ]) {
    const opened = []
    let discover, connect, receive, respond
    const runtime = {
      id: "test",
      onMessage: { addListener: (fn) => (discover = fn) },
      onConnect: { addListener: (fn) => (connect = fn) }
    }
    let releases = 0,
      attempts = 0,
      resolves = 0
    const api = {
      async request(method, path) {
        if (path === "/api/v1/extensions") return installed(button)
        if (path === "/api/v1/resolve") {
          resolves++
          const files = [0, 1].map((index) => ({
            index,
            name: index + ".mp4",
            req: { url: watch.href }
          }))
          return {
            res: lazy ? { lazyFiles: { items: files } } : { files },
            previewId: "held"
          }
        }
        if (method === "DELETE") {
          releases++
          return
        }
        assert.equal(path, "/api/v1/tasks/batch")
        if (++attempts === 1) {
          if (outcome === "unknown")
            throw Object.assign(new Error("lost"), { kind: "outcome_unknown" })
          if (outcome === "rejected")
            throw Object.assign(new Error("disk full"), { kind: "api" })
          if (outcome === "malformed") return {}
          return { taskIds: outcome === "partial" ? ["first"] : [] }
        }
        return { taskIds: ["first", "second"] }
      }
    }
    anchorBackground(runtime)(
      async () => ({
        enabled: true,
        excludeDomains: {},
        remote: {
          enabled: outcome === "empty",
          selectedServer: "https://gopeed.example.org"
        }
      }),
      async () => ({
        key: "test",
        api,
        app: { show: async (route) => opened.push(route) }
      }),
      () => false
    )
    const sender = {
      id: runtime.id,
      frameId: 0,
      tab: { id: 2 },
      url: watch.href
    }
    const { scope } = await new Promise((reply) =>
      discover({ name: "gopeed-anchors", page: watch.href }, sender, reply)
    )
    connect({
      name: "gopeed-anchor",
      sender,
      postMessage: (msg) => {
        if (msg.progress === undefined) respond(msg)
      },
      onDisconnect: { addListener() {} },
      onMessage: { addListener: (fn) => (receive = fn) }
    })
    const send = (msg) =>
      new Promise((reply) => {
        respond = reply
        receive(msg)
      })
    assert.ok(
      (
        await send({
          action: "resolve",
          mode: "picker",
          page: watch.href,
          scope,
          identity: button.identity,
          anchorId: button.anchor.id,
          userAgent: "Test"
        })
      )[lazy ? "lazy" : "preview"]
    )
    const create = lazy
      ? {
          action: "downloadTree",
          rules: ["f0", "f1"].map((key) => ({ key, selected: true }))
        }
      : {
          action: "create",
          selection: {
            batch: {},
            files: [0, 1].map((index) => ({ index, overrides: {} }))
          }
        }
    const first = await send(create)
    if (outcome === "rejected" || outcome === "empty") {
      assert.ok(first.retryable)
      assert.equal(releases, 0)
      const retried = await send(create)
      assert.equal(retried.created, 2)
      assert.equal(retried.canShow, outcome !== "empty")
      assert.equal(opened.length, 0)
      const reply = await send({ action: "showTasks", route: "/settings" })
      if (outcome === "empty") assert.ok(reply.error)
      else assert.equal(reply.shown, true)
      assert.deepEqual(opened, outcome === "empty" ? [] : ["/tasks"])
      assert.ok((await send({ action: "showTasks" })).error)
      assert.deepEqual(opened, outcome === "empty" ? [] : ["/tasks"])
      assert.equal(attempts, 2)
    } else {
      assert.ok(!first.canShow)
      assert.ok(!first.retryable)
      if (outcome === "partial") assert.equal(first.created, 1)
      else assert.equal(first.uncertain, true)
      assert.ok((await send({ action: "showTasks" })).error)
      assert.deepEqual(opened, [])
      assert.equal(attempts, 1)
    }
    assert.equal(resolves, 1)
    assert.equal(releases, 1)
  }
}

test("closing the file modal leaves the success notice and its Gopeed action alive", async () => {
  class Element extends EventTarget {
    dataset = {}
    style = {}
    setAttribute() {}
    removeAttribute() {}
    getBoundingClientRect() {
      return {}
    }
    attachShadow() {
      return this
    }
    append() {}
    remove() {}
    showModal() {
      this.modal = this.open = true
    }
    show() {
      this.open = true
    }
    close() {
      this.open = this.modal = false
      // Browsers dispatch close after the same dialog has reopened as a notice.
      queueMicrotask(() => this.dispatchEvent(new Event("close")))
    }
  }

  const react = require("react")
  const jsx = { react, "react/jsx-runtime": require("react/jsx-runtime") }
  const labels = require("../locales/zh/messages.json")
  let dialog, reply, sent, view, timeout, closed
  const port = {
    onMessage: { addListener: (fn) => (reply = fn) },
    onDisconnect: { addListener() {} },
    postMessage: (msg) => (sent = msg.action),
    disconnect() {
      this.disconnected = true
    }
  }
  const { openPicker } = load(
    "components/DownloadPicker",
    {
      ...jsx,
      "data-text:~components/download-picker.css": { default: "" },
      "react-dom/client": {
        createRoot: () => ({
          render: (node) => (view = node),
          unmount: () => (view = null)
        })
      },
      "~i18n": { getMessage: (_, key) => labels[key].message },
      "~util/port-reply": portReply,
      "./LazyPicker": load(
        "components/LazyPicker",
        { ...jsx, "~util/download-options": load("util/download-options") },
        {},
        ".tsx"
      )
    },
    {
      chrome: { runtime: { connect: () => port } },
      document: Object.assign(new EventTarget(), {
        createElement: (tag) =>
          tag === "dialog" ? (dialog = new Element()) : new Element(),
        documentElement: new Element()
      }),
      location: watch,
      navigator: { userAgent: "Test" },
      ResizeObserver: class {
        disconnect() {}
      },
      setInterval() {},
      clearInterval() {},
      clearTimeout() {},
      window: {
        matchMedia: () => new EventTarget(),
        clearTimeout: () => (timeout = undefined),
        setTimeout: (callback, ms) => (timeout = { callback, ms })
      }
    },
    ".tsx"
  )

  for (const { lazy, partial } of [
    { lazy: false },
    { lazy: true },
    { lazy: true, partial: true }
  ]) {
    port.disconnected = closed = false
    const close = openPicker(
      {},
      button,
      watch,
      new Element(),
      {},
      () => (closed = true)
    )
    reply(
      lazy ? { lazy: { key: "root", items: [] } } : { preview: { files: [] } }
    )
    const submit = () =>
      react.Children.toArray(view.props.children)
        .find((el) => el.props?.submit)
        .props.submit([])
    submit()
    assert.equal(sent, lazy ? "downloadTree" : "create")
    reply({ retryable: true })
    assert.equal(dialog.modal, true)
    assert.equal(close.dismissible(), false)
    submit()
    if (partial) {
      reply({ created: 1, requested: 2, canShow: false })
      assert.equal(dialog.modal, true)
      assert.equal(close.dismissible(), false)
      assert.equal(timeout, undefined)
      close()
      continue
    }
    reply({ created: 1, requested: 1, canShow: true })
    await Promise.resolve()
    assert.equal(dialog.open, true)
    assert.equal(dialog.modal, false)
    assert.equal(dialog.className, "floating")
    assert.equal(close.dismissible(), true)
    assert.equal(port.disconnected, false)
    assert.equal(view.props.role, "status")
    assert.equal(timeout.ms, 5000)
    const action = react.Children.toArray(view.props.children).find(
      (el) => el.type === "button"
    )
    assert.equal(action.props.children, "打开 Gopeed")
    if (lazy) {
      action.props.onClick({ isTrusted: true, currentTarget: {} })
      assert.equal(sent, "showTasks")
      reply({ shown: true })
    } else timeout.callback()
    assert.ok(closed)
    assert.ok(port.disconnected)
    assert.equal(view, null)
  }
})

test("resource edits replace requests in the background and expose only sanitized file data", async () => {
  let discover, connect, receive, respond, created
  const runtime = {
    id: "test",
    onMessage: { addListener: (fn) => (discover = fn) },
    onConnect: { addListener: (fn) => (connect = fn) }
  }
  const toggle = {
    name: "danmaku",
    title: "Danmaku",
    type: "boolean",
    value: false
  }
  const video = {
    name: "video.mp4",
    size: 1234,
    sizeEstimated: true,
    req: { url: watch.href }
  }
  const xml = {
    name: "chat.xml",
    size: 0,
    req: {
      url: "https://example.org/chat",
      extra: { header: { Cookie: "private" } }
    }
  }
  const api = {
    async request(method, path, input) {
      if (path === "/api/v1/extensions") return installed(button)
      if (path === "/api/v1/resolve")
        return { previewId: "held", res: { files: [video], options: [toggle] } }
      if (path === "/api/v1/resolve/options")
        return {
          res: { files: [xml, video], options: [{ ...toggle, value: true }] },
          files: [],
          previousIndexes: [-1, 0]
        }
      if (path === "/api/v1/tasks/batch") {
        created = input.data
        return { taskIds: ["dm", "mp4"] }
      }
    }
  }
  anchorBackground(runtime)(
    async () => ({
      enabled: true,
      excludeDomains: {},
      remote: { enabled: false }
    }),
    async () => ({ key: "test", api }),
    () => false
  )
  const sender = {
    id: runtime.id,
    frameId: 0,
    tab: { id: 2 },
    url: watch.href
  }
  const { scope } = await new Promise((reply) =>
    discover({ name: "gopeed-anchors", page: watch.href }, sender, reply)
  )
  connect({
    name: "gopeed-anchor",
    sender,
    postMessage: (msg) => respond(msg),
    onDisconnect: { addListener() {} },
    onMessage: { addListener: (fn) => (receive = fn) }
  })
  const send = (msg) =>
    new Promise((reply) => {
      respond = reply
      receive(msg)
    })
  assert.ok(
    (
      await send({
        action: "resolve",
        mode: "picker",
        page: watch.href,
        scope,
        identity: button.identity,
        anchorId: button.anchor.id,
        userAgent: "Test"
      })
    ).preview
  )

  const batch = { danmaku: true }
  const update = await send({
    action: "options",
    revision: 1,
    selection: { batch, files: [{ index: 0, overrides: {} }] }
  })
  assert.equal(update.replacement.files[0].name, "chat.xml")
  assert.doesNotMatch(JSON.stringify(update), /private|Cookie|"req"/)
  assert.equal(update.replacement.files[1].sizeEstimated, true)
  const result = await send({
    action: "create",
    selection: {
      batch,
      files: [0, 1].map((index) => ({ index, overrides: {} }))
    }
  })
  assert.equal(result.created, 2)
  assert.equal(created.reqs[0].req.url, xml.req.url)
  assert.equal(created.reqs[0].opts.size, undefined)
  assert.equal(created.reqs[1].opts.size, 1234)
  assert.doesNotMatch(JSON.stringify(created), /danmaku/)
})

test("offline navigation after worker restart uses persisted anchor metadata", async () => {
  const data = {}
  const storage = {
    local: {
      get: async () => data,
      set: async (items) => Object.assign(data, items)
    }
  }
  async function visit(path, connect) {
    let discover
    const runtime = {
      id: "test",
      onMessage: { addListener: (fn) => (discover = fn) },
      onConnect: { addListener() {} }
    }
    anchorBackground(runtime, storage)(
      async () => ({
        enabled: true,
        excludeDomains: { enabled: false },
        remote: { enabled: false }
      }),
      connect,
      () => false
    )
    const page = new URL(path, watch).href
    return new Promise((reply) =>
      discover(
        { name: "gopeed-anchors", page },
        { id: runtime.id, frameId: 0, tab: { id: 1 }, url: page },
        reply
      )
    )
  }
  const list = installed(button)
  list[0].settings = { token: "private" }
  assert.equal(
    (
      await visit("/first", async () => ({
        api: { request: async () => list }
      }))
    ).mounts.length,
    1
  )
  assert.ok(!JSON.stringify(data).includes("private"))
  const offline = async () => {
    throw new Error("offline")
  }
  assert.equal((await visit("/next", offline)).mounts.length, 1)
  assert.equal((await visit("https://outside.test/", offline)).mounts.length, 0)
})

test("one click collects only the selected rows, preserving string ids and nested names", () => {
  const cell = (id, name) => ({
    getAttribute: () => id,
    querySelectorAll: () => [{ textContent: name }]
  })
  let chosen = [cell("9007199254740993", "foo"), cell(null, " 文档 ")]
  const target = { querySelectorAll: () => chosen }
  const anchor = {
    extract: {
      files: {
        selector: ".selected",
        all: true,
        required: true,
        fields: {
          id: { attribute: "data-id" },
          name: { selector: "a", text: true }
        }
      }
    },
    labels: { files: "{{files}}", action: "selected" }
  }
  const labels = anchors.extractLabels(anchor, target)
  assert.deepEqual(JSON.parse(labels.files), [
    { id: "9007199254740993", name: "foo" },
    { id: "", name: "文档" }
  ])
  assert.equal(labels.action, "selected")
  chosen = []
  assert.throws(() => anchors.extractLabels(anchor, target))
})

test("direct mode resolves once and submits a directory batch even if the tab closes", async () => {
  let discover, connect, send, disconnect, complete
  const done = new Promise((resolve) => (complete = resolve))
  const runtime = {
    id: "test",
    onMessage: { addListener: (fn) => (discover = fn) },
    onConnect: { addListener: (fn) => (connect = fn) }
  }
  const sender = { id: runtime.id, frameId: 0, tab: { id: 1 }, url: watch.href }
  const direct = {
    ...button,
    anchor: { ...button.anchor, mode: "direct", labels: { files: "{{files}}" } }
  }
  let count = 0
  const api = {
    async request(method, path, body) {
      if (path === "/api/v1/extensions") return installed(direct)
      if (path === "/api/v1/resolve") {
        count++
        assert.equal(body.data.req.labels.files, "[1,2]")
        disconnect()
        return {
          res: {
            name: "folder",
            files: ["a", "b"].map((name) => ({
              name,
              path: "dir/sub",
              req: { url: "https://example.org/" + name }
            }))
          }
        }
      }
      if (path === "/api/v1/tasks/batch") {
        complete(body.data)
        return { taskIds: ["1", "2"] }
      }
    }
  }
  anchorBackground(runtime)(
    async () => ({
      enabled: true,
      excludeDomains: {},
      remote: { enabled: false }
    }),
    async () => ({ api, key: "test" }),
    () => false
  )
  const { scope } = await new Promise((resolve) =>
    discover({ name: "gopeed-anchors", page: watch.href }, sender, resolve)
  )
  connect({
    name: "gopeed-anchor",
    sender,
    onDisconnect: { addListener: (fn) => (disconnect = fn) },
    onMessage: { addListener: (fn) => (send = fn) },
    postMessage() {}
  })
  send({
    action: "resolve",
    scope,
    page: watch.href,
    anchorId: direct.anchor.id,
    identity: direct.identity,
    mode: "direct",
    labels: { files: "[1,2]" },
    userAgent: "test"
  })
  const batch = await done
  assert.equal(batch.reqs.length, 2)
  assert.equal(batch.reqs[1].opts.path, "dir/sub")
  assert.equal(count, 1)
})

test("index counts matching rows inside the nearest container at click time", () => {
  const position = { closest: ".list", selector: ":scope > .row", index: true }
  const anchor = { extract: { position }, labels: { row: "{{position}}" } }
  const row = { contains: (el) => el === target || el === row }
  const other = { contains: () => false }
  let rows = [row, other]
  const list = {
    querySelectorAll(selector) {
      assert.equal(selector, ":scope > .row")
      return rows
    }
  }
  const target = { closest: (s) => (s === ".list" ? list : null) }
  row.closest = target.closest
  assert.equal(anchors.extractLabels(anchor, target).row, "0")
  rows.reverse()
  assert.equal(anchors.extractLabels(anchor, row).row, "1")
  assert.equal(anchors.extractLabels(anchor, target).row, "1")
  rows = [other]
  assert.equal(anchors.extractLabels(anchor, target).row, "")
  position.required = true
  assert.throws(() => anchors.extractLabels(anchor, target))
  assert.throws(() => anchors.extractLabels(anchor, { closest: () => null }))
})
test("lazy picker keeps raw requests in the worker and only walks selected folders at submit", async () => {
  const { PickerTree } = load("background/lazy", {
    "~util/download-options": load("util/download-options")
  })
  const file = (index) => ({
    name: index + ".txt",
    index,
    path: "pkg",
    size: 25,
    req: { url: "https://example.org/raw/" + index }
  })
  const requests = []
  const api = {
    async loadFiles(data) {
      requests.push(JSON.parse(JSON.stringify(data)))
      return { items: [file(0)], nextCursor: "hidden-next" }
    },
    async loadSelection(data) {
      requests.push(JSON.parse(JSON.stringify(data)))
      return data.cursor
        ? { files: [file(2)] }
        : { files: [file(1)], nextCursor: "step2" }
    }
  }
  const tree = new PickerTree({ api }, "session", "repo")
  const root = tree.add("root", {
    items: [{ folderId: "secret-dir", name: "pkg" }]
  })
  assert.equal(requests.length, 0)
  const dir = root.items[0].key
  const visible = await tree.load(dir)
  assert.doesNotMatch(
    JSON.stringify([root, visible]),
    /secret-dir|https:|hidden-next/
  )
  const key = visible.items[0].key
  const fileOnly = await tree.collect(
    [{ key, selected: true }],
    () => true,
    () => {}
  )
  assert.equal(fileOnly.reqs[0].req.url, file(0).req.url)
  assert.equal(requests.length, 1)
  const progress = []
  const group = await tree.collect(
    [
      { key: dir, selected: true },
      { key, selected: false }
    ],
    () => true,
    (n) => progress.push(n)
  )
  assert.deepEqual(requests, [
    { previewId: "session", folderId: "secret-dir" },
    {
      previewId: "session",
      selection: {
        root: false,
        folders: [{ folderId: "secret-dir", selected: true }],
        files: [{ index: 0, selected: false }]
      }
    },
    { previewId: "session", cursor: "step2" }
  ])
  assert.deepEqual(progress, [1, 2])
  assert.equal(group.groupName, "repo")
  assert.equal(group.reqs.length, 2)
  assert.equal(group.reqs[1].opts.path, "pkg")
  assert.equal(group.reqs[1].opts.name, "2.txt")
  await assert.rejects(() =>
    tree.collect(
      [{ key: "unknown", selected: true }],
      () => true,
      () => {}
    )
  )
  const closed = await tree.collect(
    [{ key: dir, selected: true }],
    () => false,
    () => {}
  )
  assert.equal(closed, undefined)
  assert.equal(requests.length, 3)
})
test("an empty folder reports the picker language after resolving all pages", async () => {
  const { PickerTree } = load("background/lazy", {
    "~util/download-options": options,
    "~i18n": {
      getMessage: (lang, key) =>
        require("../locales/" + lang + "/messages.json")[key].message
    }
  })
  const api = {
    loadSelection: async ({ cursor }) =>
      cursor ? { files: [] } : { files: [], nextCursor: "more" }
  }
  const tree = new PickerTree({ api }, "preview", undefined, undefined, "zh_TW")
  tree.add("root", { items: [{ name: "photos", folderId: "photos" }] })
  await assert.rejects(
    tree.collect(
      [{ key: "root", selected: true }],
      () => true,
      () => {}
    ),
    /所選資料夾中沒有可下載的檔案/
  )
})

test("lazy totals include inherited files and exclude exceptions across pages and file filters", () => {
  const jsx = {
    react: require("react"),
    "react/jsx-runtime": require("react/jsx-runtime")
  }
  const { TreeModel, LazyPicker } = load(
    "components/LazyPicker",
    {
      ...jsx,
      "~util/download-options": load("util/download-options"),
      "./FileSelectionStats": load(
        "components/FileSelectionStats",
        jsx,
        {},
        ".tsx"
      )
    },
    {},
    ".tsx"
  )
  const labels = require("../locales/zh/messages.json")
  const render = (finished = false, model = tree, messages = labels) =>
    require("react-dom/server").renderToStaticMarkup(
      jsx.react.createElement(LazyPicker, {
        tree: model,
        finished,
        header: (selectAll) =>
          jsx.react.createElement("header", null, selectAll),
        t: (key) => messages["anchor_" + key].message,
        Icon: () => null,
        formatSize: (bytes) => bytes + " B"
      })
    )
  const file = (key, name, size) => ({ key, name, size, dir: false })
  const tree = new TreeModel({
    key: "root",
    items: [{ key: "dir", name: "Assets", dir: true }, file("a", "a.mp3", 50)],
    hasMore: false
  })
  const directories = new TreeModel({
    key: "root",
    name: "gopeed",
    items: [{ key: "dir", name: ".github", dir: true }],
    hasMore: true
  })
  const english = render(
    false,
    directories,
    require("../locales/en/messages.json")
  )
  assert.match(english, /Load more/)
  assert.match(english, /aria-label="Video"/)
  assert.doesNotMatch(english, /[\p{Script=Han}]/u)
  const empty = render(false, directories)
  assert.match(empty, /<header>.*aria-label="全选".*<\/header>/)
  const noStats = (html) =>
    assert.doesNotMatch(html, /class="summary"|未知大小|total-size|已选|…|≥/)
  assert.doesNotMatch(empty, /repo-heading|gopeed/)
  noStats(empty)
  assert.match(empty, /class="primary"[^>]* disabled=""/)
  directories.toggle(directories.root)
  const all = render(false, directories)
  noStats(all)
  assert.doesNotMatch(all, /class="primary"[^>]* disabled=""/)
  directories.toggle(directories.root)
  directories.append({
    key: "dir",
    items: [
      { key: "sub", name: "workflows", dir: true },
      file("1", "CODEOWNERS", 10),
      file("2", "FUNDING.yml", 20),
      file("3", "ISSUE_TEMPLATE.md", 30),
      file("4", "release-drafter.yml", 40)
    ],
    hasMore: false
  })
  directories.toggle(directories.nodes.get("dir"))
  const partial = render(false, directories)
  assert.match(partial, /已选 <b>4<\/b><\/span>/)
  assert.match(partial, /class="total-size">100 B</)
  directories.append({
    key: "sub",
    items: [file("5", "build.yml", 50)],
    hasMore: true
  })
  const next = render(false, directories)
  assert.match(next, /已选 <b>5<\/b><\/span>/)
  assert.match(next, /class="total-size">150 B</)
  directories.append({
    key: "sub",
    items: [file("6", "test.yml", 60)],
    hasMore: false
  })
  assert.match(render(false, directories), /已选 <b>6<\/b><\/span>/)
  directories.append({
    key: "root",
    items: [file("7", "README.md")],
    hasMore: false
  })
  const complete = render(false, directories)
  assert.match(complete, /已选 <b>6<\/b> \/ 7</)
  assert.match(complete, /class="total-size">210 B</)
  directories.toggle(directories.nodes.get("7"))
  const unknownSize = render(false, directories)
  assert.match(unknownSize, /已选 <b>7<\/b> \/ 7</)
  assert.doesNotMatch(unknownSize, /class="total-size"/)

  tree.toggle(tree.nodes.get("dir"))
  noStats(render())
  assert.equal(tree.stats().selectedUnread, true)
  assert.equal(tree.stats().count, 0)
  tree.append({
    key: "dir",
    items: [file("b", "b.PNG", 10), file("c", "c.mp4", 30)],
    hasMore: true
  })
  const verify = (count, total, size, pending) => {
    const summary = tree.stats()
    assert.deepEqual(
      [summary.count, summary.total, summary.size, summary.selectedUnread],
      [count, total, size, pending]
    )
  }
  verify(2, 3, 40, true)
  assert.match(render(), /已选 <b>2<\/b><\/span>/)
  assert.match(render(), /class="total-size">40 B</)
  tree.finalSelection = { count: 12, size: 740, unknown: false }
  assert.match(render(true), /已选 <b>12<\/b><\/span>/)
  assert.match(render(true), /class="total-size">740 B</)
  tree.toggle(tree.nodes.get("c"))
  verify(1, 3, 10, true)
  assert.match(render(), /已选 <b>1<\/b><\/span>/)
  assert.match(render(), /class="total-size">10 B</)
  tree.filter("image")
  verify(1, 3, 10, false)
  assert.match(render(), /已选 <b>1<\/b><\/span>/)
  assert.match(render(), /class="total-size">10 B</)
  tree.append({ key: "dir", items: [file("d", "d.jpg", 40)], hasMore: false })
  verify(1, 4, 10, false)
  assert.equal(tree.filters.size, 0)
  assert.match(render(), /已选 <b>1<\/b> \/ 4</)
  tree.filter("image")
  verify(2, 4, 50, false)
  tree.filter("audio")
  verify(3, 4, 100, false)
  tree.toggle(tree.root)
  verify(4, 4, 130, false)
  assert.equal(tree.filters.size, 0)
  tree.toggle(tree.nodes.get("b"))
  verify(3, 4, 120, false)
  assert.match(render(), /已选 <b>3<\/b> \/ 4/)
  assert.match(render(), /class="total-size">120 B</)
  assert.equal(tree.stats().unread, false)
  tree.toggle(tree.nodes.get("c"))
  tree.toggle(tree.nodes.get("d"))
  verify(1, 4, 50, false)
  tree.toggle(tree.nodes.get("dir"))
  verify(4, 4, 130, false)
  tree.toggle(tree.root)
  verify(0, 4, 0, false)
  for (const key of ["b", "c", "d"]) tree.toggle(tree.nodes.get(key))
  verify(3, 4, 80, false)
  tree.toggle(tree.nodes.get("dir"))
  verify(0, 4, 0, false)
  noStats(render())
})

test("initialLevel opens first pages in order and stops on collapsed ancestors", () => {
  const { TreeModel } = load(
    "components/LazyPicker",
    { "~util/download-options": load("util/download-options") },
    {},
    ".tsx"
  )
  const folder = (key) => ({ key, name: key, dir: true })
  for (const initialLevel of [1, 2, 3]) {
    const model = new TreeModel({
      key: "root",
      initialLevel,
      items: [folder("a"), folder("b")],
      hasMore: true
    })
    const reads = []
    let node
    while ((node = model.nextInitial())) {
      reads.push(node.key)
      node.open = true
      node.busy = true
      assert.equal(model.nextInitial(), undefined)
      model.append({
        key: node.key,
        items: node.key === "a" ? [folder("c")] : [],
        hasMore: true
      })
      if (node.key === "a") {
        node.open = false
        assert.equal(model.nextInitial()?.key, "b")
      }
      if (node.key === "b") {
        assert.equal(model.nextInitial(), undefined)
        model.nodes.get("a").open = true
      }
    }
    assert.deepEqual(reads, [[], ["a", "b"], ["a", "b", "c"]][initialLevel - 1])
    model.append({ key: "root", items: [folder("late")], hasMore: false })
    assert.equal(model.nextInitial(), undefined)
  }
})

test("lazy options keep preview indexes, file overrides and raw requests in the worker", async () => {
  const { PickerTree } = load("background/lazy", {
    "~util/download-options": load("util/download-options")
  })
  const field = (value) => ({
    type: "boolean",
    name: "images",
    title: "Images",
    value
  })
  const calls = []
  const api = {
    async updateResolveOptions(input) {
      calls.push(input)
      return {
        files: input.files.map(({ index, overrides }) => {
          const images = overrides.images ?? input.batch.images
          return {
            index,
            name: images ? "a.pdf" : "a.text.pdf",
            size: images ? 100 : 50,
            options: [field(images)]
          }
        })
      }
    }
  }
  const tree = new PickerTree({ api }, "preview", undefined, [field(true)])
  await tree.update({ batch: { images: false }, files: [] })
  const {
    items: [row]
  } = tree.add("root", {
    items: [
      {
        name: "a.pdf",
        path: "docs",
        index: 42,
        req: { url: "https://example.org/raw" },
        options: [field(true)]
      }
    ]
  })
  const selection = {
    batch: { images: false },
    files: [{ index: 42, overrides: {} }]
  }
  const [edit] = await tree.update(selection)
  assert.equal(edit.name, "a.text.pdf")
  assert.equal(calls[1].previewId, "preview")
  assert.doesNotMatch(JSON.stringify([row, edit]), /example.org/)
  const collect = () =>
    tree.collect(
      [{ key: row.key, selected: true }],
      () => true,
      () => {}
    )
  const changed = await collect()
  assert.equal(changed.reqs[0].req.extension.options.images, false)
  assert.equal(changed.reqs[0].opts.path, "docs")
  assert.equal(changed.reqs[0].opts.name, "a.text.pdf")
  assert.equal(changed.group, false)
  selection.files[0].overrides.images = true
  await tree.update(selection)
  assert.equal((await collect()).reqs[0].req.extension.options.images, true)
  await assert.rejects(
    tree.update({
      batch: { images: false },
      files: [{ index: 0, overrides: {} }]
    }),
    /Invalid preview index/
  )
})

test("a single complete lazy file follows ordinary grouping rules", async () => {
  const { PickerTree } = load("background/lazy", {
    "~util/download-options": load("util/download-options")
  })
  const tree = new PickerTree({ api: {} }, "preview", "repo")
  const page = tree.add("root", {
    items: [
      { name: "README.md", index: 0, req: { url: "https://example.org/raw" } }
    ]
  })
  const batch = await tree.collect(
    [{ key: page.items[0].key, selected: true }],
    () => true,
    () => {}
  )
  assert.equal(batch.group, false)
  assert.equal(batch.reqs[0].opts.name, "README.md")
})
