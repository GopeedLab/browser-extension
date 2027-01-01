import type { CreateTaskWithRequest } from "@gopeed/types"

import Client, { type RestRequest } from "~util/gopeed-sdk"
import { onReply } from "~util/port-reply"

export interface AppEvent {
  type: string
  data?: unknown
}

export type AppEventCallback = (event: AppEvent) => void | Promise<void>

export interface GopeedConnection {
  target: string
  mode: "remote" | "v2" | "legacy"
  running: boolean
}

type WakePolicy = "if-enabled" | "always"
export type AppRoute = "/" | "/tasks" | "/extensions" | "/settings"
export interface StoreExtension {
  identity: string
  title: string
  name: string
  author: string
  description: string
  version: string
  icon?: string
  repoUrl?: string
  /** Public store manifest, absent for entries awaiting a sync. */
  manifest?: Record<string, unknown> & {
    browser?: { anchors?: import("./anchors").PageAnchor[] }
    scripts?: { event: string; match?: { urls?: string[] } }[]
  }
}
export type BridgeCommand =
  | { action: "getStoreExtensions"; target: string }
  | { action: "connection" }
  | { action: "target" }
  | { action: "wake"; target: string }
  | { action: "show"; target: string; route?: AppRoute }
  | { action: "openCreateTask"; target: string; task: CreateTaskWithRequest }
  | {
      action: "request"
      target: string
      request: RestRequest
      wake?: WakePolicy
    }
export type FailureKind =
  | "transport"
  | "outcome_unknown"
  | "not_running"
  | "upgrade_required"
  | "unsupported"

export class ConnectionError extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string
  ) {
    super(message)
  }
}

async function call<T>(command: BridgeCommand): Promise<T> {
  const lostReply =
    command.action === "openCreateTask" ||
    (command.action === "request" && command.request.method !== "GET")
      ? "outcome_unknown"
      : "transport"
  type Reply = { ok: boolean; value?: T; kind?: FailureKind; message?: string }
  const reply = await new Promise<Reply>((resolve, reject) => {
    let port: chrome.runtime.Port
    try {
      port = chrome.runtime.connect({ name: "gopeed-rest" })
      port.onDisconnect.addListener(() => {
        reject(
          new ConnectionError(
            lostReply,
            chrome.runtime.lastError?.message ?? "Gopeed connection unavailable"
          )
        )
      })
      onReply(port, (response) => {
        resolve(response)
        port.disconnect()
      })
      port.postMessage(command)
    } catch (error) {
      port?.disconnect()
      reject(new ConnectionError("transport", (error as Error).message))
    }
  })
  if (!reply?.ok)
    throw new ConnectionError(
      reply?.kind ?? lostReply,
      reply?.message ?? "Gopeed connection unavailable"
    )
  return reply.value
}

function openPanel(
  command: BridgeCommand,
  callback: AppEventCallback
): Promise<void> {
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: "gopeed-panel" })
    port.onDisconnect.addListener(() => {
      reject(
        new ConnectionError(
          "outcome_unknown",
          chrome.runtime.lastError?.message || "Panel connection closed"
        )
      )
    })
    port.onMessage.addListener((message) => {
      if (message.ok === false) {
        reject(new ConnectionError(message.kind, message.message))
        port.disconnect()
      } else if (message.ok === true) {
        resolve()
      } else if (message.event) {
        const event: AppEvent = message.event
        if (event.type === "closed" || event.type === "returnToBrowser")
          port.disconnect()
        if (event.type !== "closed")
          void Promise.resolve()
            .then(() => callback(event))
            .catch(console.error)
      }
    })
    port.postMessage(command)
  })
}

export function getGopeedConnection(): Promise<GopeedConnection> {
  return call({ action: "connection" })
}

export function getGopeedClient({
  connection,
  wake
}: { connection?: GopeedConnection; wake?: WakePolicy } = {}) {
  let target = connection && Promise.resolve(connection.target)
  function getTarget() {
    return (target ??= call<string>({ action: "target" }).catch((error) => {
      target = undefined
      throw error
    }))
  }
  const api = new Client({
    transport: async (request) =>
      call({ action: "request", target: await getTarget(), request, wake })
  })
  return {
    api,
    app: {
      async getStoreExtensions(): Promise<StoreExtension[]> {
        return call({ action: "getStoreExtensions", target: await getTarget() })
      },
      async openCreateTask(
        task: CreateTaskWithRequest,
        callback?: AppEventCallback
      ): Promise<void> {
        const command: BridgeCommand = {
          action: "openCreateTask",
          target: await getTarget(),
          task
        }
        if (callback) await openPanel(command, callback)
        else await call(command)
      },
      async show(route?: AppRoute): Promise<void> {
        await call({ action: "show", target: await getTarget(), route })
      },
      async wake(): Promise<void> {
        await call({ action: "wake", target: await getTarget() })
      }
    }
  }
}
