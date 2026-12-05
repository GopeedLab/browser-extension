import {
  Alert,
  Button,
  LinearProgress,
  Stack,
  TextField,
  Typography
} from "@mui/material"
import { useEffect, useRef, useState } from "react"

import { useI18n } from "~hooks/useI18n"
import {
  ConnectionError,
  getGopeedClient,
  getGopeedConnection,
  type GopeedConnection,
  type WakePolicy
} from "~util/gopeed-client"

type Row = { id: string; name: string; percent?: number }

export function GopeedTasks() {
  const { t } = useI18n()
  const [connection, setConnection] = useState<GopeedConnection>()
  const [error, setError] = useState("")
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function probe() {
      try {
        const next = await getGopeedConnection()
        if (active) {
          setConnection((prev) =>
            prev?.target === next.target &&
            prev.mode === next.mode &&
            prev.running === next.running
              ? prev
              : next
          )
          setError("")
        }
      } catch (e) {
        if (active) {
          setConnection(undefined)
          setError((e as Error).message)
        }
      } finally {
        if (active) timer = setTimeout(probe, 10000)
      }
    }
    void probe()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [])
  if (!connection)
    return error ? <Alert severity="warning">{error}</Alert> : null
  if (connection.mode === "legacy")
    return (
      <Typography variant="caption" sx={{ px: 2 }}>
        {t("native_legacy")}
      </Typography>
    )
  return <TaskPanel key={connection.target} connection={connection} />
}

function TaskPanel({ connection }: { connection: GopeedConnection }) {
  const { t } = useI18n()
  const [version, setVersion] = useState("")
  const [expanded, setExpanded] = useState(false)
  const [rows, setRows] = useState<Row[]>([])
  const [offline, setOffline] = useState(false)
  const [error, setError] = useState("")
  const [installError, setInstallError] = useState("")
  const [gitUrl, setGitUrl] = useState("")
  const [installing, setInstalling] = useState(false)
  const [installed, setInstalled] = useState("")
  const [refreshId, setRefreshId] = useState(0)
  const intent = useRef<WakePolicy>("passive")
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    let active = true
    if (connection.running)
      getGopeedClient(connection)
        .getInfo()
        .then((info) => {
          if (active) setVersion(info.version)
        })
        .catch(() => {})
    return () => {
      active = false
      mounted.current = false
    }
  }, [connection])
  useEffect(() => {
    if (!expanded) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function refresh(intent: WakePolicy) {
      try {
        const tasks = await getGopeedClient(connection, intent).getTasks()
        if (!active) return
        setRows(
          tasks.map((task) => {
            const total = task.meta?.res?.size ?? task.size
            return {
              id: task.id,
              name: task.name,
              percent:
                total > 0
                  ? Math.min(
                      100,
                      Math.round(
                        (100 * (task.progress?.downloaded ?? 0)) / total
                      )
                    )
                  : undefined
            }
          })
        )
        setOffline(false)
        setError("")
        if (intent !== "passive") {
          const info = await getGopeedClient(connection).getInfo()
          if (!active) return
          setVersion(info.version)
        }
      } catch (e) {
        if (!active) return
        if (e instanceof ConnectionError && e.kind === "not_running")
          setOffline(true)
        else setError((e as Error).message)
      } finally {
        if (active) timer = setTimeout(() => refresh("passive"), 3000)
      }
    }
    const initialIntent = intent.current
    intent.current = "passive"
    void refresh(initialIntent)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [connection, expanded, refreshId])

  async function install(wake: WakePolicy) {
    setInstalling(true)
    setInstallError("")
    setInstalled("")
    try {
      const identity = await getGopeedClient(connection, wake).installExtension(
        { url: gitUrl.trim() }
      )
      if (mounted.current) {
        setInstalled(identity)
        setGitUrl("")
      }
    } catch (e) {
      if (mounted.current) {
        if (e instanceof ConnectionError && e.kind === "not_running")
          setOffline(true)
        else
          setInstallError(
            e instanceof ConnectionError && e.kind === "outcome_unknown"
              ? t("native_unknown")
              : (e as Error).message
          )
      }
    } finally {
      if (mounted.current) setInstalling(false)
    }
  }
  return (
    <Stack spacing={1} sx={{ px: 2, pb: 1 }}>
      <Button
        aria-expanded={expanded}
        onClick={() => {
          intent.current = "user"
          setExpanded(!expanded)
        }}>
        {t("native_tasks")}
        {version && ` · ${version}`}
      </Button>
      {expanded && (
        <>
          {offline && (
            <Button
              onClick={() => {
                intent.current = "explicit"
                setRefreshId((id) => id + 1)
              }}>
              {t("native_start")}
            </Button>
          )}
          {error && <Alert severity="error">{error}</Alert>}
          {!offline &&
            rows.map((task) => (
              <Stack key={task.id}>
                <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
                  {task.name}
                  {task.percent !== undefined && ` · ${task.percent}%`}
                </Typography>
                {task.percent !== undefined && (
                  <LinearProgress variant="determinate" value={task.percent} />
                )}
              </Stack>
            ))}
          <TextField
            size="small"
            label="Git URL"
            value={gitUrl}
            onChange={(event) => setGitUrl(event.target.value)}
          />
          <Button
            disabled={installing || !gitUrl.trim()}
            onClick={() => install(offline ? "explicit" : "user")}>
            {offline && t("native_start") + " · "}
            {t("native_install")}
          </Button>
          {installError && <Alert severity="error">{installError}</Alert>}
          {installed && <Alert severity="success">{installed}</Alert>}
        </>
      )}
    </Stack>
  )
}
