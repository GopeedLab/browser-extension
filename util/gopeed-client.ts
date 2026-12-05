import type { CreateTaskWithRequest } from "@gopeed/types"

import Client, { type RestRequest } from "~util/gopeed-sdk"

export interface GopeedConnection {
  target: string
  mode: "remote" | "v2" | "legacy"
  running: boolean
}

type WakePolicy = "if-enabled" | "always"
export type BridgeCommand =
  | { action: "connection" }
  | { action: "target" }
  | { action: "wake"; target: string }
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
    try {
      chrome.runtime.sendMessage(
        { name: "gopeed-rest", command },
        (response) => {
          const error = chrome.runtime.lastError
          if (error)
            reject(
              new ConnectionError(
                lostReply,
                error.message ?? "Gopeed connection unavailable"
              )
            )
          else resolve(response)
        }
      )
    } catch (error) {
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
      async openCreateTask(task: CreateTaskWithRequest): Promise<void> {
        await call({
          action: "openCreateTask",
          target: await getTarget(),
          task
        })
      },
      async wake(): Promise<void> {
        await call({ action: "wake", target: await getTarget() })
      }
    }
  }
}
