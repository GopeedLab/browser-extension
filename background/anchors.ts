import type {
  CreateTaskBatch,
  CreateTaskBatchResult,
  Request
} from "@gopeed/types"

import type { registerGopeedApi } from "~background/gopeed-api"
import type { Settings } from "~options/types"
import {
  pageAnchors,
  validTarget,
  type InstalledExtension,
  type MatchedAnchor
} from "~util/anchors"
import {
  evaluate,
  initialValues,
  validateBatch,
  validateFields,
  type Preview,
  type PreviewFile,
  type Selection,
  type Values
} from "~util/download-options"
import { postReply } from "~util/port-reply"

import { PickerTree, type Page, type Rule } from "./lazy"

type ResolvedFile = PreviewFile & {
  req: Request & {
    extension?: { options?: Values; identity?: string; fallback?: boolean }
  }
}
type Resource = Omit<Preview, "files"> & {
  files: ResolvedFile[]
  lazyFiles?: Page
}

type AnchorMessage =
  | {
      action: "resolve"
      userAgent: string
      page: string
      target?: string
      labels?: Record<string, string>
      mode?: string
      identity: string
      anchorId: string
      scope: string
    }
  | { action: "options"; revision: number; selection: Selection }
  | { action: "create"; selection: Selection }
  | { action: "page"; key: string }
  | { action: "downloadTree"; rules: Rule[] }
  | { action: "showTasks" }

// Only the selected anchor can opt in. Never trust a flag from the page.
// Resolve in the sender's own store (also isolates private tabs and containers).
export async function resolveHeaders(
  tab: chrome.tabs.Tab,
  page: URL,
  target: URL,
  remote: string | undefined,
  userAgent: string,
  allowCookies: boolean,
  cookies?: typeof chrome.cookies
) {
  const header: Record<string, string> = { "User-Agent": userAgent }
  if (allowCookies !== true || page.origin !== target.origin) return header
  if (remote) {
    const server = new URL(remote)
    if (
      server.protocol !== "https:" &&
      !["127.0.0.1", "[::1]", "localhost"].includes(server.hostname)
    )
      return header
  }
  const cookieAPI = cookies ?? chrome.cookies
  const stores = await cookieAPI.getAllCookieStores()
  const storeId = stores.find((store) => store.tabIds.includes(tab.id))?.id
  if (storeId == null) return header
  const entries = await cookieAPI.getAll({ url: page.href, storeId })
  const cookie = entries
    .filter(
      ({ path }) =>
        target.pathname === path ||
        target.pathname.startsWith(path.endsWith("/") ? path : path + "/")
    )
    .map(({ name, value }) => name + "=" + value)
    .join("; ")
  if (cookie) header.Cookie = cookie
  return header
}

function previewThumbnail(url?: string) {
  if (typeof url !== "string" || !url) return
  if (url.startsWith("data:")) {
    const prefix = /^data:image\/(png|jpeg|webp);base64,/.exec(url)
    if (!prefix) return
    const encoded = url.slice(prefix[0].length)
    if (encoded.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(encoded))
      return url
    return
  }
  try {
    const parsed = new URL(url)
    if (parsed.protocol === "https:" && !parsed.username && !parsed.password)
      return parsed.href
  } catch {
    // A malformed poster must not prevent a download.
  }
}

function relativePath(path?: string) {
  if (!path || /^(?:[\\/]|[a-z]:)/i.test(path)) return
  const parts = path.split(/[\\/]/).filter((part) => part && part !== ".")
  if (!parts.includes("..") && parts.length <= 32) return parts.join("/")
}

export function previewFor(res: Resource): Preview {
  if (!Array.isArray(res?.files) || !res.files.length)
    throw new Error("No downloadable files")
  validateFields(res.options, true)
  const files = res.files.map(
    ({ name, path, size, sizeEstimated, options, thumbnail, req }) => {
      if (!name || !req?.url) throw new Error("Missing file request")
      const fields = options?.map((field) => ({
        ...field,
        value: field.value ?? req.extension?.options?.[field.name] ?? null
      }))
      validateFields(fields)
      return {
        name,
        path: relativePath(path),
        size,
        sizeEstimated,
        options: fields,
        thumbnail: previewThumbnail(thumbnail)
      }
    }
  )
  return {
    name: res.name,
    options: res.options,
    files,
    ...(res.initialLevel ? { initialLevel: res.initialLevel } : {})
  }
}

export function createBatch(
  res: Resource,
  preview: Preview,
  selection: Selection
) {
  const { batch, files } = selection
  if (
    !Array.isArray(files) ||
    !files.length ||
    files.length > res.files.length ||
    !validateBatch(preview.options, batch)
  )
    throw new Error("Invalid file selection")
  const selected = new Set<number>()
  const reqs = files.map(({ index, overrides }) => {
    if (!Number.isInteger(index) || !res.files[index] || selected.has(index))
      throw new Error("Invalid file index")
    selected.add(index)
    const file = preview.files[index]
    const result = preview.dynamic
      ? evaluate(file, [], {}, {})
      : evaluate(file, preview.options, batch, overrides)
    if (file.error || !result.valid) throw new Error("Invalid download options")
    const req = { ...res.files[index].req }
    if (
      file.options?.length ||
      (preview.dynamic && res.files[index].options?.length)
    )
      req.extension = { ...req.extension, options: result.values }
    // Pass the latest preview as a hint. HTTP metadata and clean EOF win.
    return {
      req,
      opts: {
        name: result.fileName,
        ...(res.name && file.path ? { path: file.path } : {}),
        size: file.size > 0 && /^https?:/i.test(req.url) ? file.size : undefined
      }
    }
  })
  return {
    reqs,
    group: !!res.name && res.files.length > 1,
    groupName: res.name
  }
}

type Connect = ReturnType<typeof registerGopeedApi>
type Connection = Awaited<ReturnType<Connect>>

export function registerAnchors(
  settings: () => Promise<Settings>,
  connect: Connect,
  domainMatch: (host: string, pattern: string) => boolean
) {
  const pickers = new Set<chrome.runtime.Port>()
  const pending = new Map<string, Promise<InstalledExtension[]>>()
  const checked = new Map<string, number>()
  const memory = new Map<string, InstalledExtension[]>()

  async function catalog(
    getConnection: () => Promise<Connection>,
    key: string,
    force: boolean
  ) {
    const storage = chrome.storage?.local
    const previous =
      memory.get(key) ??
      ((await storage?.get(key))?.[key] as InstalledExtension[] | undefined)
    if (!force && !pending.has(key) && Date.now() < (checked.get(key) ?? 0))
      return previous ?? []
    let request = pending.get(key)
    if (force || !request) {
      const fetchList = async () => {
        const connection = await getConnection()
        const rows = await connection.api.request<InstalledExtension[]>(
          "GET",
          "/api/v1/extensions"
        )
        if (!Array.isArray(rows)) throw new Error("Invalid extension list")
        const list = rows.map(
          ({ identity, title, version, disabled, browser }) => ({
            identity,
            title,
            version,
            disabled: !!disabled,
            ...(Array.isArray(browser?.anchors)
              ? {
                  browser: {
                    anchors: browser.anchors.filter(
                      (a) =>
                        Array.isArray(a.urls) &&
                        Array.isArray(a.mounts) &&
                        a.mounts.length &&
                        (!a.excludeUrls || Array.isArray(a.excludeUrls))
                    )
                  }
                }
              : {})
          })
        )
        if (pending.get(key) === request) {
          memory.set(key, list)
          checked.set(key, Date.now() + 30000)
          if (JSON.stringify(previous) !== JSON.stringify(list))
            await storage?.set({ [key]: list }).catch(() => {})
        }
        return list
      }
      if (!force) checked.set(key, Date.now() + 30000)
      request = fetchList().finally(() => {
        if (pending.get(key) === request) pending.delete(key)
      })
      pending.set(key, request)
    }
    if (!force && previous) {
      void request.catch(() => {})
      return previous
    }
    return request
  }

  async function context(
    sender: chrome.runtime.MessageSender,
    pageURL: string,
    {
      picker,
      expectedScope
    }: {
      picker?: chrome.runtime.Port
      expectedScope?: string
    } = {}
  ) {
    if (
      sender?.id !== chrome.runtime.id ||
      sender.tab?.id == null ||
      sender.frameId !== 0
    )
      throw new Error("Invalid browser document")
    // Chromium can retain the initial sender.url across pushState navigations.
    // The isolated script reports the current route, constrained to that origin.
    const page = new URL(pageURL)
    if (page.origin !== new URL(sender.url).origin)
      throw new Error("Page origin changed")
    const config = await settings()
    // A page may still display a cached button. Apply the current
    // preference before waiting for the native connection or a slow resolve.
    if (picker && pickers.has(picker) && config.theme)
      postReply(picker, { theme: config.theme })
    if (
      config.siteEnhancements === false ||
      !["http:", "https:"].includes(page.protocol) ||
      (config.excludeDomains.enabled &&
        config.excludeDomains.list.split("\n").some((line) => {
          const pattern = line.trim()
          return (
            pattern &&
            (domainMatch(page.host, pattern) ||
              (page.port && domainMatch(page.hostname, pattern)))
          )
        }))
    )
      throw new Error("Browser downloads disabled")
    const cacheKey =
      "gopeed.anchors." +
      (config.remote.enabled ? config.remote.selectedServer : "local")
    const scope = cacheKey
    if (expectedScope !== undefined && expectedScope !== scope)
      throw new Error("Gopeed connection changed")
    let session: Promise<Connection> | undefined
    const getConnection = () =>
      (session ??= connect(config, picker ? "always" : undefined))
    const list = await catalog(
      getConnection,
      cacheKey,
      expectedScope !== undefined
    )
    const current = await settings()
    if (
      current.siteEnhancements === false ||
      (current.remote.enabled ? current.remote.selectedServer : "local") !==
        (config.remote.enabled ? config.remote.selectedServer : "local")
    )
      throw new Error("Gopeed connection changed")
    return {
      getConnection,
      page,
      scope,
      mounts: pageAnchors(list, page),
      language: config.language,
      theme: config.theme,
      remote: config.remote.enabled ? config.remote.selectedServer : undefined
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.name !== "gopeed-anchors") return
    context(sender, message.page).then(
      ({ mounts, scope, language, theme }) =>
        respond({ mounts, scope, language, theme }),
      () => respond({ mounts: [] })
    )
    return true
  })

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== "gopeed-anchor") return
    pickers.add(port)
    let alive = true
    let direct = false
    let localApp: Connection["app"] | undefined
    let state: "idle" | "resolving" | "ready" | "submitting" | "done" = "idle"
    let pending: {
      res: Resource
      preview: Preview
      connection: Connection
      scope: string
      identity: string
      anchorId: string
      page: string
      request: {
        req: {
          extension: { identity: string; fallback: boolean }
          url: string
          browser: { anchor: { id: string } }
          extra: { header: Record<string, string> }
        }
      }
    }
    let release: (() => void) | undefined
    let previewId: string | undefined
    let tree: PickerTree | undefined
    let generation = 0
    let latestRevision = 0
    let snapshots: string[] = []
    const fingerprint = (batch: Values, overrides: Values) =>
      JSON.stringify([batch, overrides])
    function dispose() {
      release?.()
      release = undefined
    }
    async function submitBatch(batch: CreateTaskBatch, remote?: string) {
      const { connection } = pending
      const result = await connection.api.request<CreateTaskBatchResult>(
        "POST",
        "/api/v1/tasks/batch",
        { data: batch }
      )
      const created = Array.isArray(result?.taskIds)
        ? result.taskIds.length
        : undefined
      if (created === 0 && !direct) {
        state = "ready"
        return { retryable: true }
      }
      state = "done"
      dispose()
      tree = undefined
      pending = undefined
      if (created === undefined) return { uncertain: true }
      if (!created) return { retryable: true }
      const requested = batch.reqs.length
      if (!remote && created === requested) localApp = connection.app
      return { created, requested, canShow: !!localApp }
    }
    port.onDisconnect.addListener(() => {
      alive = false
      if (!direct) dispose()
      pickers.delete(port)
    })
    // Each preview belongs to a single document Port. Closing it discards the
    // original requests, so another tab cannot submit or replay this preview.
    async function handle(message: AnchorMessage) {
      if (message?.action === "resolve" && state === "idle") {
        state = "resolving"
        // The discovery cache may predate a permissions change.
        const target =
          message.target === undefined ? undefined : new URL(message.target)
        const { getConnection, mounts, page, scope, remote, language } =
          await context(port.sender, message.page, {
            picker: port,
            expectedScope: message.scope
          })
        const connection = await getConnection()
        const { identity, anchorId } = message
        const mount = mounts.find(
          (m) => m.identity === identity && m.anchor.id === anchorId
        )
        const url = target ?? page
        if (
          !mount ||
          scope !== message.scope ||
          !!mount.anchor.source !== !!target ||
          !validTarget(mount, page, url)
        )
          throw new Error("Page or Gopeed connection changed")
        if (!alive) return
        const header = await resolveHeaders(
          port.sender.tab,
          page,
          url,
          remote,
          message.userAgent,
          mount.anchor.cookies
        )
        if (!alive) return
        if ((message.mode ?? "direct") !== (mount.anchor.mode ?? "direct"))
          throw Error("Button configuration changed")
        const labels = message.labels ?? {}
        if (
          Object.keys(labels).some(
            (k) =>
              !Object.hasOwn(mount.anchor.labels ?? {}, k) ||
              typeof labels[k] !== "string"
          ) ||
          Object.keys(mount.anchor.labels ?? {}).some(
            (k) => !Object.hasOwn(labels, k)
          )
        )
          throw Error("Invalid anchor labels")
        direct = (mount.anchor.mode ?? "direct") === "direct"
        const request = {
          req: {
            ...(Object.keys(labels).length ? { labels } : {}),
            url: url.href,
            browser: { anchor: { id: anchorId } },
            extension: { identity, fallback: false },
            extra: { header }
          }
        }
        const { res, previewId: id } = await connection.api.request<{
          res: Resource
          previewId?: string
        }>("POST", "/api/v1/resolve", {
          data: request,
          query: direct
            ? undefined
            : new URLSearchParams({ supportsLazyFiles: "true" })
        })
        if (id) {
          previewId = id
          release = () => {
            void connection.api
              .request(
                "DELETE",
                "/api/v1/resolve/preview/" + encodeURIComponent(id)
              )
              .catch(() => {})
          }
        }
        if (!alive && !direct) return dispose()
        if (res.lazyFiles) {
          if (!id || direct || res.files != null)
            throw new Error("Invalid lazy preview")
          tree = new PickerTree(connection, id, res.name, res.options, language)
          pending = {
            request,
            res,
            preview: { name: res.name, files: [] },
            connection,
            scope,
            identity,
            anchorId,
            page: page.href
          }
          state = "ready"
          return {
            lazy: {
              name: res.name,
              options: res.options,
              initialLevel: res.initialLevel,
              ...tree.add("root", res.lazyFiles)
            }
          }
        }
        const preview = previewFor(res)
        if (id) {
          preview.dynamic = true
          snapshots = preview.files.map(() =>
            fingerprint(initialValues(preview.options), {})
          )
        }
        pending = {
          request,
          res,
          preview,
          connection,
          scope,
          identity,
          anchorId,
          page: page.href
        }
        state = "ready"
        if (direct) {
          const selection = {
            batch: initialValues(preview.options),
            files: preview.files.map((_, index) => ({ index, overrides: {} }))
          }
          if (
            validateBatch(preview.options, selection.batch) &&
            preview.files.every(
              (file) =>
                evaluate(
                  file,
                  preview.dynamic ? [] : preview.options,
                  selection.batch,
                  {}
                ).valid
            )
          ) {
            if (alive) postReply(port, { creating: true })
            return handle({ action: "create", selection })
          }
          direct = false
          if (!alive) return dispose()
        }
        return { preview }
      }
      if (message?.action === "options" && state === "ready" && previewId) {
        const { preview, connection } = pending
        const { batch, files } = message.selection
        latestRevision = message.revision
        if (tree)
          return {
            revision: message.revision,
            rows: await tree.update(message.selection)
          }
        const stamp = ++generation
        const changed = files.filter(
          ({ index, overrides }) =>
            snapshots[index] !== fingerprint(batch, overrides)
        )
        if (
          !validateBatch(preview.options, batch) ||
          files.length !== preview.files.length ||
          files.some(({ index }, i) => index !== i)
        )
          throw new Error("Invalid selection")
        const updates: (PreviewFile & { index: number })[] = []
        for (const file of preview.files) delete file.error
        if (changed.length) {
          const response = await connection.api.request<{
            res?: Resource
            previousIndexes?: number[]
            files: (PreviewFile & { index: number; error?: string })[]
          }>("POST", "/api/v1/resolve/options", {
            data: { previewId, batch, files: changed }
          })
          if (!alive || stamp !== generation) return
          if (response.res) {
            const next = previewFor(response.res)
            next.dynamic = true
            const previous = response.previousIndexes
            if (
              !previous ||
              previous.length !== next.files.length ||
              previous.some(
                (i) => !Number.isInteger(i) || i < -1 || i >= files.length
              )
            )
              throw new Error("Invalid preview mapping")
            const values = initialValues(next.options)
            snapshots = previous.map((i) =>
              fingerprint(values, files[i]?.overrides ?? {})
            )
            pending.res = response.res
            pending.preview = next
            // Keep requests and credentials in the background, as on initial resolve.
            return { revision: message.revision, replacement: next, previous }
          }
          if (response.files.length !== changed.length)
            throw new Error("Incomplete preview")
          response.files.forEach(
            (
              { index, name, size, sizeEstimated, thumbnail, options, error },
              i
            ) => {
              if (index !== changed[i].index)
                throw new Error("Invalid preview index")
              if (error) {
                preview.files[index].error = error
                return
              }
              if (!name) throw new Error("Invalid preview")
              validateFields(options)
              updates.push({
                index,
                name,
                size,
                sizeEstimated,
                thumbnail: previewThumbnail(thumbnail),
                options
              })
            }
          )
          for (const { index, ...row } of updates) {
            preview.files[index] = { ...preview.files[index], ...row }
            snapshots[index] = fingerprint(batch, files[index].overrides)
          }
        }
        return { revision: message.revision, rows: preview.files }
      }
      if (message?.action === "page" && state === "ready" && tree) {
        try {
          return { page: await tree.load(message.key) }
        } catch (error) {
          return { page: { key: message.key, error: error.message } }
        }
      }
      if (message?.action === "downloadTree" && state === "ready" && tree) {
        state = "submitting"
        const { identity, anchorId, scope, page } = pending
        let dispatching = false
        try {
          const batch = await tree.collect(
            message.rules,
            () => alive,
            (progress) => postReply(port, { progress })
          )
          if (!alive || !batch) return
          postReply(port, {
            progress: batch.reqs.length,
            finalSelection: {
              count: batch.reqs.length,
              size: batch.reqs.reduce((sum, r) => sum + (r.opts.size ?? 0), 0),
              unknown: batch.reqs.some((r) => r.opts.size == null)
            }
          })
          const current = await context(port.sender, page, {
            expectedScope: scope
          })
          if (
            current.scope !== scope ||
            !current.mounts.some(
              (m) => m.identity === identity && m.anchor.id === anchorId
            )
          )
            throw new Error("Extension or Gopeed connection changed")
          if (!alive) return
          dispatching = true
          return await submitBatch(batch, current.remote)
        } catch (error) {
          if (dispatching && error.kind === "outcome_unknown") throw error
          state = "ready"
          return { retryable: true, error: error.message }
        }
      }
      if (message?.action === "create" && state === "ready" && !tree) {
        state = "submitting"
        const { res, preview, identity, anchorId } = pending
        if (
          previewId &&
          message.selection.files.some(
            ({ index, overrides }) =>
              snapshots[index] !==
              fingerprint(message.selection.batch, overrides)
          )
        )
          throw new Error("Stale preview")
        const batch = createBatch(res, preview, message.selection)
        const current = await context(port.sender, pending.page, {
          expectedScope: pending.scope
        })
        if (
          current.scope !== pending.scope ||
          !current.mounts.some(
            (m) => m.identity === identity && m.anchor.id === anchorId
          )
        )
          throw new Error("Extension or Gopeed connection changed")
        if (!alive && !direct) return
        return submitBatch(batch, current.remote)
      }
      // Only the same picker can open its successful local batch. The page
      // cannot supply a route or switch to a different Gopeed connection.
      if (message?.action === "showTasks" && state === "done" && localApp) {
        const app = localApp
        localApp = undefined
        try {
          await app.show("/tasks")
          return { shown: true }
        } catch {
          return { shown: false }
        }
      }
      throw new Error("Invalid preview operation")
    }
    port.onMessage.addListener((message) => {
      if (message?.action === "keepAlive" || state === "submitting") return
      handle(message).then(
        (reply) => {
          if (alive && reply) postReply(port, reply)
        },
        (error) => {
          if (
            message?.action === "options" &&
            message.revision !== latestRevision
          )
            return
          const uncertain =
            state === "submitting" && error.kind === "outcome_unknown"
          // Gopeed rejects a batch only if it created no tasks. Keep the
          // preview live so a manual retry can revalidate the same selection.
          if (
            message?.action === "create" &&
            state === "submitting" &&
            !uncertain
          ) {
            state = "ready"
            if (alive)
              postReply(port, { retryable: true, error: error.message })
            return
          }
          dispose()
          state = "done"
          if (alive) port.postMessage({ error: error.message, uncertain })
        }
      )
    })
  })

  return (theme: Settings["theme"]) => {
    for (const port of pickers) postReply(port, { theme })
  }
}
