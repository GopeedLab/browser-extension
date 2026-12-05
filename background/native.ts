import type { CreateTaskWithRequest } from "@gopeed/types"

import type { AppEvent } from "~util/gopeed-client"

export type PanelListener = (event: AppEvent) => void | Promise<void>
const PANEL_LIFETIME = 30 * 60 * 1000
const MAX_PANELS = 64

export interface HostRequest {
  method: string
  meta?: Record<string, unknown>
  params?: unknown
}

export interface HostResponse<T = unknown> {
  _id?: string
  code: number
  message?: string
  data?: T
}

export class NativeFailure extends Error {
  constructor(
    message: string,
    readonly sent = false
  ) {
    super(message)
  }
}

interface Pending {
  resolve: (response: HostResponse) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  chunks?: Map<number, Uint8Array>
  total?: number
  bytes: number
}

const MAX_BYTES = 64 * 1024 * 1024
const CHUNK_BYTES = 512 * 1024
type Mode = "legacy" | "v2"

export class NativeSession {
  private pending = new Map<string, Pending>()
  private panels = new Map<
    string,
    { notify: PanelListener; dispose: () => void }
  >()
  private queue: Promise<unknown> = Promise.resolve()
  private closed = false
  private buffered = 0
  private helloId?: string
  private waking?: Promise<void>
  readonly ready: Promise<Mode>

  constructor(
    private port: chrome.runtime.Port,
    legacy: boolean,
    private onClose: () => void
  ) {
    port.onMessage.addListener(this.receive)
    port.onDisconnect.addListener(() => {
      this.close(
        chrome.runtime.lastError?.message || "Native host disconnected"
      )
    })
    this.ready = legacy ? Promise.resolve("legacy") : this.negotiate()
  }

  private async negotiate(): Promise<Mode> {
    this.helloId = crypto.randomUUID()
    const reply = await this.send(
      this.helloId,
      {
        method: "hello",
        params: { protocolVersion: 2 }
      },
      3000
    )
    if (
      !reply._id &&
      reply.code === 1 &&
      reply.message === "Unknown method: hello"
    )
      return "legacy"
    const data = reply.data as { protocolVersion?: number }
    if (
      reply._id !== this.helloId ||
      reply.code !== 0 ||
      data?.protocolVersion !== 2
    )
      throw new NativeFailure("Incompatible native handshake")
    return "v2"
  }

  async request<T>(
    message: HostRequest,
    signal?: AbortSignal,
    beforeSend?: () => Promise<void>,
    onEvent?: PanelListener
  ): Promise<HostResponse<T>> {
    const mode = await this.ready
    if (mode === "v2") {
      if (beforeSend) await beforeSend()
      const id = crypto.randomUUID()
      if (onEvent && !signal?.aborted && !this.closed) {
        if (this.panels.size < MAX_PANELS) {
          this.watchPanel(id, onEvent, signal)
          message = { ...message, meta: { ...message.meta, events: true } }
        } else {
          onEvent({ type: "closed" })
        }
      }
      return this.send(
        id,
        message,
        message.method === "forward" ? 65000 : 30000,
        signal
      ) as Promise<HostResponse<T>>
    }
    if (!["ping", "create", "wakeup"].includes(message.method))
      throw new NativeFailure("Legacy download mode")
    onEvent?.({ type: "closed" })
    const next = this.queue.then(async () => {
      // Only an operation still waiting in the legacy queue can move to a new port.
      if (beforeSend) await beforeSend()
      else if (this.closed)
        return (await nativeConnection()).request(message, signal)
      return this.send("", message, 30000, signal)
    })
    this.queue = next.catch(() => {})
    return next as Promise<HostResponse<T>>
  }

  async createTask(
    task: CreateTaskWithRequest,
    {
      silent,
      signal,
      beforeSend,
      onEvent
    }: {
      silent: boolean
      signal?: AbortSignal
      beforeSend?: () => Promise<void>
      onEvent?: PanelListener
    }
  ): Promise<void> {
    // Older apps decode the base64 payload as Latin-1. Escape non-ASCII JSON first.
    const params = btoa(
      JSON.stringify(task).replace(
        /[\u007f-\uffff]/g,
        (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")
      )
    )
    const result = await this.request(
      { method: "create", meta: { silent }, params },
      signal,
      beforeSend,
      silent ? undefined : onEvent
    )
    if (result.code !== 0)
      throw new NativeFailure(result.message || "Native create failed", true)
  }

  wake(beforeSend?: () => Promise<void>): Promise<void> {
    if (!this.waking)
      this.waking = this.request(
        { method: "wakeup", meta: { silent: true } },
        undefined,
        beforeSend
      )
        .then((reply) => {
          if (reply.code !== 0)
            throw new NativeFailure(reply.message || "Gopeed failed to start")
        })
        .finally(() => {
          this.waking = undefined
        })
    return this.waking
  }

  private send(
    id: string,
    request: HostRequest,
    timeout: number,
    signal?: AbortSignal
  ): Promise<HostResponse> {
    if (signal?.aborted)
      return Promise.reject(new NativeFailure("Download handoff expired"))
    if (this.closed)
      return Promise.reject(new NativeFailure("Native host disconnected"))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.finish(
          id,
          new NativeFailure("Native host response timed out", true)
        )
        if (!id) this.disconnect()
      }, timeout)
      this.pending.set(id, { resolve, reject, timer, bytes: 0 })
      try {
        this.port.postMessage(id ? { ...request, _id: id } : request)
      } catch (error) {
        this.finish(id, new NativeFailure(String(error)))
      }
    })
  }

  private watchPanel(id: string, notify: PanelListener, signal?: AbortSignal) {
    const close = () => this.panelEvent(id, { type: "closed" })
    const timer = setTimeout(close, PANEL_LIFETIME)
    this.panels.set(id, {
      notify,
      dispose: () => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", close)
      }
    })
    signal?.addEventListener("abort", close, { once: true })
  }

  private panelEvent(id: string, event: AppEvent) {
    const panel = this.panels.get(id)
    if (!panel) return
    if (event.type === "closed" || event.type === "returnToBrowser") {
      this.panels.delete(id)
      panel.dispose()
    }
    void Promise.resolve()
      .then(() => panel.notify(event))
      .catch(console.error)
  }

  private receive = (frame: any) => {
    if (frame?.type === "event") {
      if (typeof frame.event === "string" && !this.pending.has(frame._id))
        this.panelEvent(frame._id, { type: frame.event, data: frame.data })
      return
    }
    // The handshake is the only request in flight until negotiation completes.
    const id = this.pending.has(this.helloId) ? this.helloId : frame?._id ?? ""
    const pending = this.pending.get(id)
    if (!pending) return
    try {
      if (pending.chunks && frame?.type !== "chunk")
        throw new Error("Incomplete native response")
      if (frame?.type === "chunk") {
        if (
          !id ||
          id === this.helloId ||
          !Number.isInteger(frame.total) ||
          frame.total < 1 ||
          frame.total > MAX_BYTES / CHUNK_BYTES ||
          !Number.isInteger(frame.seq) ||
          frame.seq < 0 ||
          frame.seq >= frame.total ||
          typeof frame.data !== "string" ||
          frame.data.length > 4 * Math.ceil(CHUNK_BYTES / 3) ||
          (pending.total !== undefined && pending.total !== frame.total)
        )
          throw new Error("Invalid native chunk")
        pending.total = frame.total
        pending.chunks ??= new Map()
        if (pending.chunks.has(frame.seq)) return
        const bytes = Uint8Array.from(atob(frame.data), (c) => c.charCodeAt(0))
        if (
          bytes.length > CHUNK_BYTES ||
          this.buffered + bytes.length > MAX_BYTES
        )
          throw new Error("Native response too large")
        pending.chunks.set(frame.seq, bytes)
        pending.bytes += bytes.length
        this.buffered += bytes.length
        if (pending.chunks.size !== pending.total) return
        const body = new Uint8Array(pending.bytes)
        let offset = 0
        for (let i = 0; i < pending.total; i++) {
          const part = pending.chunks.get(i)!
          body.set(part, offset)
          offset += part.length
        }
        frame = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(body)
        )
        if (frame._id !== id) throw new Error("Mismatched native response")
      }
      if (!Number.isInteger(frame?.code))
        throw new Error("Invalid native response")
      this.finish(id, undefined, frame)
    } catch (error) {
      this.finish(id, new NativeFailure(String(error), true))
    }
  }

  private finish(id: string, error?: Error, reply?: HostResponse) {
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    this.buffered -= pending.bytes
    clearTimeout(pending.timer)
    if (error || reply?.code !== 0) this.panelEvent(id, { type: "closed" })
    if (error) pending.reject(error)
    else pending.resolve(reply!)
  }

  private close(reason: string) {
    if (this.closed) return
    this.closed = true
    this.onClose()
    this.port.onMessage.removeListener(this.receive)
    for (const id of this.panels.keys()) this.panelEvent(id, { type: "closed" })
    for (const id of this.pending.keys())
      this.finish(id, new NativeFailure(reason, true))
  }

  disconnect() {
    this.close("Native host disconnected")
    this.port.disconnect()
  }
}

let current: NativeSession | undefined
let connecting: Promise<NativeSession> | undefined
function open(legacy: boolean) {
  const port = chrome.runtime.connectNative("com.gopeed.gopeed")
  const session = new NativeSession(port, legacy, () => {
    if (current === session) current = undefined
  })
  current = session
  return session
}

export function hasNativePort() {
  return !!current
}

export function nativeConnection(): Promise<NativeSession> {
  if (connecting) return connecting
  if (current) return Promise.resolve(current)
  connecting = (async () => {
    const session = open(false)
    try {
      await session.ready
      return session
    } catch (error) {
      if (current !== session) throw error
      current = undefined
      session.disconnect()
      // An inconclusive hello must never consume the next untagged reply.
      const legacy = open(true)
      try {
        const ping = await legacy.request<boolean>({ method: "ping" })
        if (
          ping._id !== undefined ||
          (ping.code === 0 && typeof ping.data !== "boolean")
        )
          throw new NativeFailure("Invalid legacy ping response")
        return legacy
      } catch (failure) {
        if (current === legacy) current = undefined
        legacy.disconnect()
        throw failure
      }
    }
  })().finally(() => {
    connecting = undefined
  })
  return connecting
}

export async function connectNativeAndPost<T>(
  message: HostRequest,
  signal?: AbortSignal
) {
  return (await nativeConnection()).request<T>(message, signal)
}
