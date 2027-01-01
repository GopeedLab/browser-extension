import {
  nativeConnection,
  NativeFailure,
  type NativeSession,
  type PanelListener
} from "~background/native"
import type { Settings } from "~options/types"
import type { Server } from "~types"
import type {
  AppRoute,
  BridgeCommand,
  GopeedConnection
} from "~util/gopeed-client"
import { ConnectionError } from "~util/gopeed-client"
import Client, {
  createHttpTransport,
  type RestRequest,
  type RestTransport
} from "~util/gopeed-sdk"
import { postReply } from "~util/port-reply"

type Target =
  | { key: string; server: Server }
  | { key: string; session: NativeSession }
const sessionKeys = new WeakMap<NativeSession, string>()

async function target(settings: Settings): Promise<Target> {
  if (settings.remote.enabled) {
    const server = settings.remote.servers.find(
      (s) => s.protocol + "://" + s.url === settings.remote.selectedServer
    )
    if (!server) throw new Error("No Gopeed server selected")
    return { key: settings.remote.selectedServer, server }
  }
  const session = await nativeConnection()
  if (!sessionKeys.has(session)) sessionKeys.set(session, crypto.randomUUID())
  return { key: sessionKeys.get(session)!, session }
}

function validate(request: RestRequest) {
  if (
    !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(request.method) ||
    !request.path.startsWith("/api/v1/") ||
    request.path.includes("#")
  )
    throw new Error("Invalid Gopeed request")
  const pathname = decodeURIComponent(request.path.split("?")[0])
  if (
    pathname.includes("\\") ||
    pathname.split("/").some((part) => part === "." || part === "..")
  )
    throw new Error("Invalid Gopeed path")
}

// A v2 Host can still be paired with an older desktop. Probe its read-only
// IPC route before exposing management or dispatching a mutation after wake.
const desktopChecks = new WeakMap<NativeSession, Promise<boolean>>()

function supportsDesktopForward(session: NativeSession): Promise<boolean> {
  let check = desktopChecks.get(session)
  if (!check) {
    check = session
      .request<{ code: number }>({
        method: "forward",
        params: { method: "GET", path: "/api/v1/info" }
      })
      .then((result) => {
        if (result.code === 2) return false // Desktop IPC /forward returned 404.
        if (result.code !== 0 || typeof result.data?.code !== "number")
          throw new NativeFailure(result.message || "Invalid Gopeed response")
        return true
      })
      .catch((error) => {
        desktopChecks.delete(session)
        throw error
      })
    desktopChecks.set(session, check)
  }
  return check
}

async function isRunning(session: NativeSession) {
  const ping = await session.request<boolean>({ method: "ping" })
  const running = ping.code === 0 && ping.data === true
  if (!running) desktopChecks.delete(session)
  return running
}

export function registerGopeedApi(settings: () => Promise<Settings>) {
  async function dispatch(
    command: BridgeCommand,
    onEvent?: PanelListener,
    signal?: AbortSignal
  ) {
    const config = await settings()
    const selected = await target(config)
    if (command.action === "target") return selected.key
    if (command.action === "connection") {
      if ("server" in selected)
        return {
          mode: "remote",
          target: selected.key,
          running: true
        } satisfies GopeedConnection
      const mode = await selected.session.ready
      const running = await isRunning(selected.session)
      const legacyDesktop =
        mode === "v2" &&
        running &&
        !(await supportsDesktopForward(selected.session))
      return {
        target: selected.key,
        mode: legacyDesktop ? "legacy" : mode,
        running
      } satisfies GopeedConnection
    }
    if (selected.key !== command.target)
      throw new Error("Gopeed connection changed")
    async function checkTarget() {
      if ((await target(await settings())).key !== selected.key)
        throw new ConnectionError("transport", "Gopeed connection changed")
    }
    if (
      command.action === "getStoreExtensions" ||
      command.action === "openCreateTask" ||
      command.action === "wake" ||
      command.action === "show"
    ) {
      if ("server" in selected)
        throw new ConnectionError(
          "unsupported",
          "App commands require a local Gopeed connection"
        )
      const { session } = selected
      if (command.action === "getStoreExtensions") {
        const result = await session.request(
          { method: "getStoreExtensions" },
          signal,
          checkTarget
        )
        if (result.code !== 0 || !Array.isArray(result.data))
          throw new ConnectionError(
            "unsupported",
            result.message || "Store cache unavailable"
          )
        return result.data
      }
      if (command.action === "show") {
        const result = await session.request(
          { method: "show", params: { route: command.route } },
          signal,
          checkTarget
        )
        if (result.code !== 0)
          throw new ConnectionError(
            "unsupported",
            result.message || "Cannot show Gopeed"
          )
        return
      }
      if (command.action === "wake") {
        try {
          await session.wake(checkTarget)
        } catch (error) {
          if (
            error instanceof NativeFailure &&
            error.message === "Unknown method: wakeup"
          )
            throw new ConnectionError(
              "upgrade_required",
              "Upgrade Gopeed to use standalone wakeup"
            )
          throw error
        }
      } else {
        if (typeof command.task?.req?.url !== "string" || !command.task.req.url)
          throw new ConnectionError("transport", "A download URL is required")
        try {
          await session.createTask(command.task, {
            silent: false,
            beforeSend: checkTarget,
            onEvent,
            signal
          })
        } catch (error) {
          if (error instanceof NativeFailure && error.sent)
            throw new ConnectionError("outcome_unknown", error.message)
          throw error
        }
      }
      return
    }
    if (command.action !== "request") throw new Error("Unknown Gopeed command")
    const { request, wake } = command
    validate(request)
    const read = request.method === "GET"
    if ("server" in selected) {
      try {
        return await createHttpTransport({
          host: selected.key,
          token: selected.server.token ?? ""
        })(request)
      } catch (e) {
        throw new ConnectionError(
          read ? "transport" : "outcome_unknown",
          (e as Error).message
        )
      }
    }
    const { session } = selected
    if ((await session.ready) !== "v2")
      throw new ConnectionError(
        "upgrade_required",
        "Upgrade Gopeed to use the REST API"
      )
    if (!(await isRunning(session))) {
      if (!(wake === "always" || (wake === "if-enabled" && config.autoWakeup)))
        throw new ConnectionError("not_running", "Gopeed is not running")
      await session.wake(checkTarget)
    }
    if (!(await supportsDesktopForward(session)))
      throw new ConnectionError("upgrade_required", "Upgrade or restart Gopeed")
    await checkTarget()
    try {
      const result = await session.request<{ code: number }>({
        method: "forward",
        params: request
      })
      if (result.code === 2) {
        desktopChecks.set(session, Promise.resolve(false))
        throw new ConnectionError(
          "upgrade_required",
          "Upgrade or restart Gopeed"
        )
      }
      if (result.code !== 0 || typeof result.data?.code !== "number")
        throw new NativeFailure(
          result.message || "Invalid Gopeed response",
          true
        )
      return result.data
    } catch (e) {
      if (e instanceof ConnectionError) throw e
      throw new ConnectionError(
        !read && e instanceof NativeFailure && e.sent
          ? "outcome_unknown"
          : "transport",
        (e as Error).message
      )
    }
  }

  function trusted(sender?: chrome.runtime.MessageSender) {
    const page = sender?.url?.split(/[?#]/)[0]
    return (
      sender?.id === chrome.runtime.id &&
      ["popup.html", "options.html"].some(
        (path) => page === chrome.runtime.getURL(path)
      )
    )
  }

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== "gopeed-panel" && port.name !== "gopeed-rest") return
    if (!trusted(port.sender)) {
      port.disconnect()
      return
    }
    const owner = new AbortController()
    port.onDisconnect.addListener(() => owner.abort())
    const open = (command: BridgeCommand) => {
      port.onMessage.removeListener(open)
      if (port.name === "gopeed-rest") {
        dispatch(command, undefined, owner.signal).then(
          (value) => {
            if (!owner.signal.aborted) postReply(port, { ok: true, value })
          },
          (error) => {
            if (!owner.signal.aborted)
              postReply(port, {
                ok: false,
                kind: error.kind ?? "transport",
                message: error.message
              })
          }
        )
        return
      }
      if (command?.action !== "openCreateTask") {
        port.disconnect()
        return
      }
      function post(message: unknown) {
        if (owner.signal.aborted) return
        try {
          port.postMessage(message)
        } catch {
          // The calling page can close before Chrome dispatches onDisconnect.
          owner.abort()
        }
      }
      // Deliver the ACK first, including when a legacy host immediately ends events.
      const ack: Promise<unknown> = dispatch(
        command,
        (event) => {
          void ack.then(
            () => post({ event }),
            () => {}
          )
        },
        owner.signal
      )
      void ack.then(
        () => post({ ok: true }),
        (error) =>
          post({
            ok: false,
            kind: error.kind ?? "transport",
            message: error.message
          })
      )
    }
    port.onMessage.addListener(open)
  })

  // Background-only clients use the same target and transport checks as the
  // management bridge. Content scripts never receive this client or its token.
  return async (config: Settings, wake?: "always") => {
    const { key } = await target(config)
    const api = new Client({
      transport: (request) =>
        dispatch({
          action: "request",
          target: key,
          wake,
          request
        }) as ReturnType<RestTransport>
    })
    return {
      key,
      api,
      app: {
        async show(route?: AppRoute) {
          await dispatch({ action: "show", target: key, route })
        }
      }
    }
  }
}
