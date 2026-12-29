import styles from "data-text:~components/download-picker.css"
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { createRoot } from "react-dom/client"

import { getMessage, type Language } from "~i18n"
import type { Settings } from "~options/types"
import type { MatchedAnchor as Mount } from "~util/anchors"
import {
  compatible,
  evaluate,
  fitFileName,
  groupFiles,
  initialValues,
  supports,
  validateBatch,
  type FieldState,
  type FileGroup,
  type Preview,
  type Selection,
  type Value,
  type Values
} from "~util/download-options"
import { onReply } from "~util/port-reply"

import { FileSelectionStats } from "./FileSelectionStats"
import { LazyPicker, TreeModel } from "./LazyPicker"

export interface Catalog {
  scope: string
  mounts: Mount[]
  language: Language
  theme: Settings["theme"]
}

type Translate = (key: string) => string

function formatSize(bytes: number) {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"]
  let index = 0
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024
    index++
  }
  return Number(bytes.toFixed(2)) + " " + units[index]
}

let textMetrics: CanvasRenderingContext2D | null

function FileName({ name }: { name: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [display, setDisplay] = useState(name)
  useEffect(() => {
    const element = ref.current!
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.contentRect.width
      if (!width) return
      const context = (textMetrics ??= document
        .createElement("canvas")
        .getContext("2d"))
      if (!context) return
      const style = getComputedStyle(element)
      context.font =
        style.fontWeight + " " + style.fontSize + " " + style.fontFamily
      setDisplay(
        fitFileName(
          name,
          Math.floor(width) - 1,
          (text) => context.measureText(text).width
        )
      )
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [name])
  return (
    <span className="file-name" ref={ref}>
      {display}
    </span>
  )
}

const glyphs = {
  tune: "M3 6h4m4 0h10M3 12h10m4 0h4M3 18h4m4 0h10M7 4h4v4H7zM13 10h4v4h-4zM7 16h4v4H7z",
  close: "M6 6l12 12M18 6 6 18",
  down: "m6 9 6 6 6-6",
  folder:
    "M3 6a2 2 0 0 1 2-2h5l2.5 3H20a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 10h19",
  file: "M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9ZM14 3v6h6M8 13h8M8 17h5"
}

function Icon({ name }: { name: keyof typeof glyphs }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={"icon " + name}>
      <path d={glyphs[name]} />
    </svg>
  )
}

function Poster({ url, label }: { url?: string; label: string }) {
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const preview = useRef<HTMLImageElement>(null)
  const timer = useRef<number>()
  const cancelHover = () => {
    clearTimeout(timer.current)
    timer.current = undefined
  }
  useEffect(() => cancelHover, [])
  useEffect(() => {
    const panel = preview.current
    const button = trigger.current
    if (!open || !panel || !button) return
    const rect = button.getBoundingClientRect()
    // The popover lives in the top layer. Only the viewport constrains it.
    const width = Math.min(320, innerWidth - 24)
    const center = rect.left + rect.width / 2
    const above = rect.top - 20
    const below = innerHeight - rect.bottom - 20
    const image = button.querySelector("img")!
    const height = image.naturalWidth
      ? Math.min(300, (width * image.naturalHeight) / image.naturalWidth)
      : 300
    const up = above >= height || above >= below
    panel.style.maxHeight =
      Math.max(0, Math.min(300, up ? above : below)) + "px"
    panel.style.left =
      Math.max(12, Math.min(center - width / 2, innerWidth - width - 12)) + "px"
    if (up) panel.style.bottom = innerHeight - rect.top + 8 + "px"
    else panel.style.top = rect.bottom + 8 + "px"
    const dismiss = () => setOpen(false)
    const scroller = button.closest(".body")
    panel.addEventListener("beforetoggle", (e) => {
      if ((e as ToggleEvent).newState === "closed") dismiss()
    })
    panel.showPopover()
    scroller?.addEventListener("scroll", dismiss)
    window.addEventListener("resize", dismiss)
    return () => {
      scroller?.removeEventListener("scroll", dismiss)
      window.removeEventListener("resize", dismiss)
    }
  }, [open])
  if (!url || failed)
    return (
      <span className="file-icon">
        <Icon name="file" />
      </span>
    )
  return (
    <>
      <button
        className="poster-trigger"
        type="button"
        ref={trigger}
        aria-label={label}
        aria-expanded={open}
        onPointerMove={(e) => {
          // Scrolling can fire pointerenter on every row under a stationary cursor.
          if (
            e.pointerType !== "mouse" ||
            open ||
            timer.current ||
            !(e.movementX || e.movementY)
          )
            return
          timer.current = window.setTimeout(() => {
            timer.current = undefined
            setOpen(true)
          }, 220)
        }}
        onPointerLeave={(e) => {
          cancelHover()
          if (e.pointerType === "mouse") setOpen(false)
        }}
        onClick={(e) => {
          cancelHover()
          setOpen(e.detail > 0 || !open)
        }}>
        <img
          className="poster"
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          src={url}
          onError={() => setFailed(true)}
        />
      </button>
      {open && (
        <img
          ref={preview}
          {...{ popover: "auto" }}
          className="poster-preview"
          alt=""
          referrerPolicy="no-referrer"
          src={url}
          onError={() => setOpen(false)}
        />
      )}
    </>
  )
}

// Native popovers share the dialog's theme and escape its scroll clipping.
// The browser handles nested menus, light dismissal, Esc and focus return.
function Dropdown({
  label,
  summary,
  className,
  children,
  invalid,
  hint
}: {
  label: string
  summary?: string
  className: "multi" | "more"
  children: ReactNode
  invalid?: boolean
  hint?: string
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const button = trigger.current!
    const panel = menu.current!
    button.popoverTargetElement = panel
    function toggle(event: Event) {
      setOpen((event as ToggleEvent).newState === "open")
    }
    panel.addEventListener("beforetoggle", toggle)
    return () => panel.removeEventListener("beforetoggle", toggle)
  }, [])

  useEffect(() => {
    if (!open) return
    const button = trigger.current!
    const panel = menu.current!
    function position() {
      const rect = button.getBoundingClientRect()
      const below = window.innerHeight - rect.bottom - 14
      const above = rect.top - 14
      const height = Math.min(panel.scrollHeight, 320)
      const action = button
        .closest("dialog")
        ?.querySelector("footer button")
        ?.getBoundingClientRect()
      const coversActions =
        action &&
        rect.right > action.left &&
        rect.bottom + 12 + height > action.top
      const up =
        (below < height && above > below) || (coversActions && above >= height)
      panel.style.maxHeight =
        Math.max(0, Math.min(320, up ? above : below)) + "px"
      panel.style.top =
        (up ? rect.top - panel.offsetHeight - 6 : rect.bottom + 6) + "px"
      panel.style.left =
        Math.max(
          8,
          Math.min(
            rect.right - panel.offsetWidth,
            window.innerWidth - panel.offsetWidth - 8
          )
        ) + "px"
    }
    position()
    const observer = new ResizeObserver(position)
    observer.observe(button)
    observer.observe(panel)
    window.addEventListener("resize", position)
    const scroller = button.closest(".body, .options-menu")
    const dismiss = () => panel.hidePopover()
    scroller?.addEventListener("scroll", dismiss)
    return () => {
      observer.disconnect()
      window.removeEventListener("resize", position)
      scroller?.removeEventListener("scroll", dismiss)
    }
  }, [open])

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={className}
        aria-label={label}
        aria-expanded={open}
        aria-invalid={invalid}
        title={hint || label}>
        {className === "more" ? (
          <Icon name="tune" />
        ) : (
          <>
            <span>{summary}</span>
            <Icon name="down" />
          </>
        )}
      </button>
      <div
        {...{ popover: "auto" }}
        ref={menu}
        role="group"
        aria-label={label}
        className={"options-menu " + className + "-menu"}>
        {open && children}
      </div>
    </>
  )
}

interface FieldProps {
  state: FieldState
  change: (value: Value) => void
  count?: (value: Value) => string
}

function OptionField({
  state,
  change,
  count,
  expanded,
  t
}: FieldProps & { t: Translate; expanded?: boolean }) {
  const { field, value, choices, source, valid } = state
  const required = field.required && !count
  const empty = value == null || (Array.isArray(value) && !value.length)
  const title = field.title + (required && empty ? " *" : "")
  const placeholder = count ? t("default") : t("choose")
  const selected: (string | number)[] = Array.isArray(value) ? value : []
  const select = field.type !== "boolean" && !!field.options?.length
  const selectedLabels = field.multiple
    ? choices
        .filter(
          ({ value }) => typeof value !== "boolean" && selected.includes(value)
        )
        .map((item) => item.label)
    : []
  const error = !valid
    ? t("invalid")
    : source === "unavailable"
    ? t("fallback")
    : ""
  const index = choices.findIndex((item) => item.value === value)
  return (
    <div className={"field " + source} title={error || field.description}>
      {field.type !== "boolean" &&
        (!select || (expanded && !field.multiple)) && (
          <span className="field-heading">{title}</span>
        )}
      {field.type === "boolean" ? (
        <button
          type="button"
          role="switch"
          aria-checked={value === true}
          aria-invalid={!valid}
          className="toggle"
          onClick={() => change(value !== true)}>
          <span>{title}</span>
          <span className="track" aria-hidden="true" />
        </button>
      ) : field.multiple ? (
        <Dropdown
          className="multi"
          summary={
            selectedLabels.length
              ? title + " · " + selectedLabels.join(", ")
              : title
          }
          label={title}
          invalid={!valid}
          hint={error || [title, ...selectedLabels].join(" · ")}>
          {choices.map(
            ({ value: item, label }, i) =>
              typeof item !== "boolean" && (
                <label key={i}>
                  <input
                    type="checkbox"
                    checked={selected.includes(item)}
                    onChange={(e) => {
                      const next = e.target.checked
                        ? [...selected, item]
                        : selected.filter((v) => v !== item)
                      if (count && !next.length) change(null)
                      else if (
                        next.every((v): v is string => typeof v === "string")
                      )
                        change(next)
                      else if (
                        next.every((v): v is number => typeof v === "number")
                      )
                        change(next)
                    }}
                  />
                  {label}
                  {count?.(typeof item === "string" ? [item] : [item])}
                </label>
              )
          )}
        </Dropdown>
      ) : field.options?.length ? (
        <div className="select">
          <select
            aria-label={title}
            aria-required={required}
            aria-invalid={!valid}
            title={
              error ||
              [
                field.title,
                choices[index]?.label,
                source === "batch" && t("follows")
              ]
                .filter(Boolean)
                .join(" · ")
            }
            value={index}
            onChange={(e) =>
              change(choices[Number(e.target.value)]?.value ?? null)
            }>
            {index < 0 && (
              <option value={-1} disabled>
                {title}
              </option>
            )}
            {!required && !count && index >= 0 && (
              <option value={-1}>{placeholder}</option>
            )}
            {choices.map((item, i) => (
              <option key={i} value={i}>
                {item.label}
                {count?.(item.value)}
              </option>
            ))}
          </select>
          <Icon name="down" />
        </div>
      ) : (
        <input
          aria-label={title}
          aria-required={required}
          aria-invalid={!valid}
          type={field.type === "number" ? "number" : "text"}
          step={field.type === "number" ? "any" : undefined}
          value={value == null ? "" : String(value)}
          placeholder={placeholder}
          onChange={(e) =>
            change(
              !e.target.value
                ? null
                : field.type === "number"
                ? e.target.valueAsNumber
                : e.target.value
            )
          }
        />
      )}
      {error && <small className={valid ? "fallback" : "error"}>{error}</small>}
    </div>
  )
}

// Reserve a stable budget by control type. Changing a value or typing a
// longer name must not move the active control into or out of the menu.
function priority({ state: { field } }: FieldProps) {
  if (field.type === "boolean") return 1
  return field.options?.length ? 0 : 2
}

function controlWidth({ state: { field } }: FieldProps) {
  if (field.type === "boolean") return 128
  if (field.multiple) return 136
  return field.options?.length ? 92 : 168
}

const gap = 8
const moreWidth = 32
const maxWidth = 400

function Options({
  fields,
  t,
  locked
}: {
  fields: FieldProps[]
  t: Translate
  locked?: boolean
}) {
  const row = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(maxWidth)
  const measure = fields.length > 0
  useEffect(() => {
    if (!measure) return
    // Measure the available space independently of the visible controls.
    // Otherwise a collapsed menu can keep the row too narrow to expand again.
    const element = row.current!
    const observer = new ResizeObserver(() => {
      const limit = parseFloat(getComputedStyle(element).maxWidth)
      if (Number.isFinite(limit)) setWidth(limit)
    })
    observer.observe(element.parentElement!)
    return () => observer.disconnect()
  }, [measure])
  if (!fields.length) return null

  const controls = [...fields].sort((a, b) => priority(a) - priority(b))
  let used = 0
  const overflow = controls.findIndex((control, index) => {
    const next = used + controlWidth(control)
    const reserve = index + 1 < controls.length ? gap + moreWidth : 0
    if (next + reserve > width) return true
    used = next + gap
    return false
  })
  const visible = overflow < 0 ? controls : controls.slice(0, overflow)
  const extra = controls.slice(visible.length)
  const warning = extra.some(({ state }) => !state.valid)
  const label = fields[0].count ? t("batch") : t("options")
  return (
    <div
      className="fields"
      {...(locked ? { inert: "" } : {})}
      role="group"
      aria-label={label}
      ref={row}
      style={{
        maxWidth: `min(${maxWidth}px, var(--available))`,
        gap
      }}>
      {visible.map((props) => (
        <OptionField {...props} key={props.state.field.name} t={t} />
      ))}
      {!!extra.length && (
        <Dropdown
          className="more"
          invalid={warning}
          label={t("more") + " (" + extra.length + ")"}
          hint={extra.map(({ state }) => state.field.title).join(" · ")}>
          {extra.map((props) => (
            <OptionField
              {...props}
              key={props.state.field.name}
              t={t}
              expanded
            />
          ))}
        </Dropdown>
      )}
    </div>
  )
}

function Folder({
  name,
  initiallyOpen,
  checked,
  total,
  change,
  locked,
  t,
  root,
  children,
  actions
}: {
  name: string
  checked: number
  total: number
  locked?: boolean
  change: (enabled: boolean) => void
  t: Translate
  root?: boolean
  initiallyOpen: boolean
  children: ReactNode
  actions?: ReactNode
}) {
  const [open, setOpen] = useState(initiallyOpen)
  function toggle() {
    setOpen(!open)
  }
  const empty = total === 0
  return (
    <section
      className={root ? "tree" : "folder"}
      role="group"
      aria-label={name}>
      <div className="folder-row">
        <div className="folder-name">
          <input
            type="checkbox"
            aria-label={root ? t("all") : name}
            disabled={empty || locked}
            checked={!empty && checked === total}
            ref={(node) => {
              if (node) node.indeterminate = checked > 0 && checked < total
            }}
            onChange={(e) => change(e.target.checked)}
          />
          {root ? (
            <span className="folder-text" title={name}>
              <span role="heading" aria-level={3}>
                {name}
              </span>
            </span>
          ) : (
            <button
              className="folder-text"
              aria-label={(open ? t("collapse") : t("expand")) + " " + name}
              title={name}
              disabled={empty}
              onClick={toggle}
              aria-expanded={open}>
              <Icon name="folder" />
              <span role="heading" aria-level={3}>
                {name}
              </span>
              <Icon name="down" />
            </button>
          )}
        </div>
        {empty ? (
          <small className="empty-folder">{t("emptyFolder")}</small>
        ) : (
          actions
        )}
      </div>
      {(root || open) && <div className="children">{children}</div>}
    </section>
  )
}

type PreviewUpdate =
  | Preview["files"]
  | { replacement: Preview; previous: number[] }

export function FilePicker({
  compact = false,
  creating = false,
  finished = false,
  preview: initialPreview,
  refresh,
  submit,
  close,
  t
}: {
  compact?: boolean
  creating?: boolean
  finished?: boolean
  preview: Preview
  refresh?: (selection: Selection) => Promise<PreviewUpdate>
  submit: (selection: Selection) => void
  close: () => void
  t: Translate
}) {
  const [preview, setPreview] = useState(initialPreview)
  const [refreshing, setRefreshing] = useState(false)
  const { files, options = [] } = preview
  const locked = creating || finished
  const [selection, setSelection] = useState(() => files.map(() => true))
  const [batch, setBatch] = useState(() => initialValues(options))
  const [edits, setEdits] = useState<Record<number, Values>>({})
  const snapshot = useMemo(
    () => ({
      batch,
      files: files.map((_, index) => ({ index, overrides: edits[index] ?? {} }))
    }),
    [batch, edits, files]
  )
  const [confirmed, setConfirmed] = useState({ snapshot, files })
  const replaced = useRef(false)
  const last = useRef(snapshot)
  useEffect(() => {
    if (replaced.current) {
      replaced.current = false
      last.current = snapshot
      setConfirmed({ snapshot, files })
      return
    }
    if (locked || !preview.dynamic || !refresh || last.current === snapshot)
      return
    let stale = false
    const timer = setTimeout(async () => {
      last.current = snapshot
      setRefreshing(true)
      const result = await refresh(snapshot)
      if (stale) return
      setRefreshing(false)
      if (Array.isArray(result)) {
        setConfirmed({ snapshot, files: result })
        return
      }
      const { replacement, previous } = result
      replaced.current = true
      setPreview(replacement)
      setBatch(initialValues(replacement.options))
      setSelection((current) => previous.map((i) => i < 0 || current[i]))
      setEdits(Object.fromEntries(previous.map((i, j) => [j, edits[i] ?? {}])))
      setConfirmed({ snapshot, files: replacement.files })
    }, 100)
    return () => {
      stale = true
      clearTimeout(timer)
    }
  }, [snapshot, preview.dynamic, refresh, locked])
  const displayed = preview.dynamic ? confirmed.files : files
  const rows = displayed.map((file, index) => {
    const local = evaluate(file, options, batch, edits[index] ?? {})
    if (!preview.dynamic) return local
    const effective = evaluate(file, [], {}, {})
    if (file.error) effective.valid = false
    effective.states.forEach((state, i) => {
      state.source = local.states[i].source
    })
    return effective
  })
  const selectedFiles = displayed.filter((_, i) => selection[i])
  const totalSize = selectedFiles.every((file) => file.size > 0 && !file.error)
    ? selectedFiles.reduce((sum, file) => sum + file.size, 0)
    : 0
  const chosen = rows.filter((_, i) => selection[i])
  const valid =
    (!preview.dynamic || confirmed.snapshot === snapshot) &&
    chosen.length > 0 &&
    chosen.every((row) => row.valid) &&
    validateBatch(options, batch)
  function update(index: number, name: string, value: Value) {
    setEdits({ ...edits, [index]: { ...edits[index], [name]: value } })
  }
  function confirm() {
    if (!valid || locked) return
    submit({
      batch,
      files: files.flatMap((_, index) =>
        selection[index] ? [{ index, overrides: edits[index] ?? {} }] : []
      )
    })
  }
  const tree = useMemo(() => groupFiles(preview), [preview])
  const multiple = files.length > 1
  const grouped = multiple || options.length > 0 || !!files[0]?.path
  const batchFields: FieldProps[] = options.flatMap((field) => {
    const matching = chosen.flatMap((row) =>
      row.states.filter((s) => compatible(s.field, field))
    )
    if (
      chosen.length &&
      !matching.length &&
      files.some(
        (file) => file.options?.some((other) => compatible(other, field))
      )
    )
      return []
    const declared = files.filter(
      (file, i) =>
        selection[i] && file.options?.some((s) => compatible(s, field))
    ).length
    const change = (value: Value) => setBatch({ ...batch, [field.name]: value })
    return {
      state: {
        field,
        value: batch[field.name] ?? null,
        choices: field.options ?? [],
        source: "default",
        valid: true
      },
      count: (value: Value) =>
        declared
          ? " (" +
            matching.filter((s) => supports(s, value)).length +
            "/" +
            declared +
            ")"
          : "",
      change
    }
  })
  function toggle(indexes: number[], checked: boolean) {
    const next = [...selection]
    for (const index of indexes) next[index] = checked
    setSelection(next)
  }
  function renderFile(i: number) {
    const file = displayed[i]
    const row = rows[i]
    const name = selection[i] ? row.fileName : file.name
    const fields = row.states.map((state) => ({
      state,
      change: (v: Value) => update(i, state.field.name, v)
    }))
    return (
      <div key={i} className="file-row">
        <div className="name">
          <input
            type="checkbox"
            disabled={locked}
            id={"file-" + i}
            checked={!!selection[i]}
            aria-label={name}
            onChange={(e) => toggle([i], e.target.checked)}
          />
          <Poster url={file.thumbnail} label={t("preview") + " · " + name} />
          <label
            className="file-text"
            title={name}
            dir="auto"
            htmlFor={"file-" + i}>
            <FileName name={name} />
            {file.error && (
              <span className="error" role="alert">
                {" "}
                · {file.error}
              </span>
            )}
          </label>
        </div>
        {selection[i] && fields.length > 0 && (
          <Options locked={locked || refreshing} t={t} fields={fields} />
        )}
        {file.size > 0 && !file.error && (
          <small className="size">{formatSize(file.size)}</small>
        )}
      </div>
    )
  }
  function renderFolder(group: FileGroup): ReactNode {
    const root = group === tree
    return (
      <Folder
        locked={locked}
        key={"dir:" + group.path}
        t={t}
        name={group.name || t("files")}
        root={root}
        initiallyOpen={
          root ||
          !preview.initialLevel ||
          group.path.split("/").length < preview.initialLevel
        }
        total={group.indexes.length}
        checked={group.indexes.filter((i) => selection[i]).length}
        change={(checked) => {
          toggle(group.indexes, checked)
        }}
        actions={
          root && (
            <Options locked={locked || refreshing} t={t} fields={batchFields} />
          )
        }>
        {group.children.map((child) =>
          typeof child === "number" ? renderFile(child) : renderFolder(child)
        )}
      </Folder>
    )
  }
  return (
    <>
      {compact ? (
        <fieldset disabled={locked || refreshing} className="compact-fields">
          {rows.map((row, i) => (
            <div key={i}>
              {row.states.map((state) => (
                <OptionField
                  key={state.field.name}
                  expanded
                  state={state}
                  change={(v) => update(i, state.field.name, v)}
                  t={t}
                />
              ))}
              {displayed[i].error && (
                <div className="error">{displayed[i].error}</div>
              )}
            </div>
          ))}
          {batchFields.map((field) => (
            <OptionField
              key={field.state.field.name}
              expanded
              {...field}
              t={t}
            />
          ))}
        </fieldset>
      ) : (
        <div className={grouped ? "body" : "body single"}>
          {grouped ? renderFolder(tree) : renderFile(0)}
        </div>
      )}
      <footer>
        {compact && totalSize > 0 && (
          <span className="summary">{formatSize(totalSize)}</span>
        )}
        {!compact && multiple && (
          <FileSelectionStats
            label={t("selected")}
            count={chosen.length}
            total={files.length}
            size={totalSize > 0 ? formatSize(totalSize) : undefined}
          />
        )}
        <button className="cancel" disabled={creating} onClick={close}>
          {t(finished ? "close" : "cancel")}
        </button>
        <button
          className="primary"
          aria-label={
            creating
              ? t("creating")
              : multiple
              ? t("download") + " (" + chosen.length + ")"
              : t("download")
          }
          onClick={(e) => {
            if (e.isTrusted) confirm()
          }}
          disabled={!valid || locked}>
          {creating ? <span className="spinner" /> : t("download")}
        </button>
      </footer>
    </>
  )
}

export function openPicker(
  catalog: Catalog,
  mount: Mount,
  url: URL,
  button: HTMLButtonElement,
  labels: Record<string, string>,
  onClose: () => void
) {
  const t = (key: string) => getMessage(catalog.language, "anchor_" + key)
  const host = document.createElement("div")
  host.setAttribute("data-gopeed-mount", "")
  const shadow = host.attachShadow({ mode: "closed" })
  // Keep typing and selection shortcuts inside the modal on video sites.
  for (const event of ["keydown", "keyup", "keypress", "click"]) {
    host.addEventListener(event, (e) => e.stopPropagation())
  }
  const style = document.createElement("style")
  style.textContent = styles
  const dialog = document.createElement("dialog")
  const mode = mount.anchor.mode ?? "direct"
  let floating = mode !== "picker"
  let compact = false
  const rect = button.getBoundingClientRect()
  button.setAttribute("data-active", "")
  button.setAttribute("aria-busy", "true")
  function place() {
    if (!compact || !dialog.open) return
    const left = Math.min(
      innerWidth - dialog.offsetWidth - 12,
      Math.max(12, rect.right - dialog.offsetWidth)
    )
    const top =
      rect.bottom + dialog.offsetHeight + 16 < innerHeight
        ? rect.bottom + 8
        : Math.max(8, rect.top - dialog.offsetHeight - 8)
    dialog.style.left = left + "px"
    dialog.style.top = top + "px"
  }
  const observer = new ResizeObserver(place)
  function outside(e: Event) {
    if (compact && !submitting && !e.composedPath().includes(host)) close()
  }
  function display() {
    dialog.className = compact ? "compact" : floating ? "floating" : ""
    if (floating || compact) {
      if (!dialog.open) dialog.show()
      if (compact) {
        observer.observe(dialog)
        place()
        document.addEventListener("pointerdown", outside, true)
      }
    } else {
      if (dialog.open) dialog.removeAttribute("open")
      dialog.showModal()
    }
  }
  const system = window.matchMedia("(prefers-color-scheme: dark)")
  let theme = catalog.theme
  function applyTheme() {
    dialog.dataset.theme =
      theme === "light" || theme === "dark"
        ? theme
        : system.matches
        ? "dark"
        : "light"
  }
  applyTheme()
  system.addEventListener("change", applyTheme)
  dialog.setAttribute("aria-labelledby", "picker-title")
  shadow.append(style, dialog)
  document.documentElement.append(host)
  const root = createRoot(dialog)
  const port = chrome.runtime.connect({ name: "gopeed-anchor" })
  let revision = 0
  let receive: (files: PreviewUpdate) => void
  function refresh(selection: Selection): Promise<PreviewUpdate> {
    return new Promise((resolve) => {
      receive = resolve
      port.postMessage({ action: "options", selection, revision: ++revision })
    })
  }
  let closed = false
  let submitting = false
  let finished = false
  let noticeTimer: number | undefined
  const keepAlive = setInterval(
    () => port.postMessage({ action: "keepAlive" }),
    20000
  )
  let preview: Preview | undefined
  let lazy: TreeModel | undefined
  function stopPositioning() {
    observer.disconnect()
    document.removeEventListener("pointerdown", outside, true)
    dialog.style.left = ""
    dialog.style.top = ""
    compact = false
  }
  function close() {
    if (closed) return
    closed = true
    clearTimeout(delay)
    stopPositioning()
    button.removeAttribute("data-active")
    button.removeAttribute("aria-busy")
    system.removeEventListener("change", applyTheme)
    clearInterval(keepAlive)
    window.clearTimeout(noticeTimer)
    port.disconnect()
    dialog.close()
    root.unmount()
    host.remove()
    onClose()
  }
  function submit(selection: Selection) {
    if (submitting || finished) return
    submitting = true
    render()
    port.postMessage({ action: "create", selection })
  }
  function finish(message: string, success = false, canShow = false) {
    if (finished || closed) return
    finished = true
    clearTimeout(delay)
    button.removeAttribute("aria-busy")
    if (success && !floating) {
      // Release modal focus and the backdrop before showing the same notice as direct downloads.
      dialog.close()
      stopPositioning()
      dialog.removeAttribute("aria-labelledby")
      floating = true
      preview = undefined
      lazy = undefined
    }
    if (floating) display()
    clearInterval(keepAlive)
    render(message, success, canShow)
    if (!canShow) port.disconnect()
  }
  function render(message = "", success = false, canShow = false) {
    if (closed) return
    window.clearTimeout(noticeTimer)
    // Keep initial resolve errors visible when there is no file tree to return to.
    if (floating && message) {
      noticeTimer = window.setTimeout(close, 5000)
    } else if (preview && message && !finished) {
      noticeTimer = window.setTimeout(() => render(), 5000)
    }
    const notice = message && (
      <div className="notice" role={success ? "status" : "alert"}>
        <span aria-hidden="true">{success ? "✓" : "!"}</span>
        {message}
        {success && canShow && (
          <button
            type="button"
            onClick={(event) => {
              if (!event.isTrusted) return
              event.currentTarget.disabled = true
              port.postMessage({ action: "showTasks" })
            }}>
            {t("openGopeed")}
          </button>
        )}
      </div>
    )
    if (floating) {
      root.render(
        notice || (
          <div className="status" role="status">
            <div className="spinner" />
            {t(submitting ? "creating" : "resolving")}
          </div>
        )
      )
      return
    }
    const header = (selectAll?: ReactNode) => (
      <header>
        {preview && notice}
        <h2 id="picker-title">
          {compact ? t("download") : t(preview?.name ? "files" : "title")}
        </h2>
        <span className="provider" title={mount.title}>
          {mount.title}
        </span>
        {selectAll}
        <button className="close" aria-label={t("close")} onClick={close}>
          <Icon name="close" />
        </button>
      </header>
    )
    root.render(
      <>
        {!lazy && header()}
        {!preview && notice}
        {lazy ? (
          <LazyPicker
            tree={lazy}
            refreshOptions={async (selection) => {
              const rows = await refresh(selection)
              if (!Array.isArray(rows)) throw new Error("Invalid lazy preview")
              return rows
            }}
            renderOptions={(options, change, locked, batch) => {
              const fields = evaluate(
                { name: "", size: 0, options },
                [],
                {},
                {}
              ).states.map((state) => ({
                state,
                change: (value: Value) => change(state.field.name, value),
                count: batch ? () => "" : undefined
              }))
              return <Options fields={fields} locked={locked} t={t} />
            }}
            header={header}
            t={t}
            Icon={Icon}
            formatSize={formatSize}
            close={close}
            busy={submitting && !finished}
            finished={finished}
            load={(key) => port.postMessage({ action: "page", key })}
            submit={(rules) => {
              if (submitting || finished) return
              submitting = true
              lazy.progress = 0
              lazy.finalSelection = undefined
              render()
              port.postMessage({ action: "downloadTree", rules })
            }}
          />
        ) : preview ? (
          <FilePicker
            compact={compact}
            creating={submitting && !finished}
            finished={finished}
            refresh={refresh}
            preview={preview}
            submit={submit}
            close={close}
            t={t}
          />
        ) : (
          !finished && (
            <div className="status" role="status">
              <div className="spinner" />
              <span>{t("resolving")}</span>
            </div>
          )
        )}
      </>
    )
  }
  onReply(port, (reply) => {
    if (reply.shown !== undefined) {
      if (reply.shown) return close()
      port.disconnect()
      return render(t("openFailed"))
    }
    if (reply.theme) {
      theme = reply.theme
      applyTheme()
      return
    }
    if (finished || closed) return
    if (reply.replacement) {
      if (reply.revision === revision) receive(reply)
      return
    }
    if (reply.rows) {
      if (reply.revision === revision) receive(reply.rows)
      return
    }
    if (reply.creating) {
      submitting = true
      return render()
    }
    if (reply.lazy) {
      lazy = new TreeModel(reply.lazy)
      reply.preview = { name: reply.lazy.name, files: [] }
    }
    if (lazy && reply.page) {
      lazy.append(reply.page)
      return render()
    }
    if (lazy && reply.progress !== undefined) {
      lazy.progress = reply.progress
      if (reply.finalSelection) lazy.finalSelection = reply.finalSelection
      return render()
    }
    if (reply.preview) {
      clearTimeout(delay)
      button.removeAttribute("aria-busy")
      preview = reply.preview
      floating = false
      compact = mode === "options" && reply.preview.files.length === 1
      if (!dialog.open || dialog.className === "floating") display()
      return render()
    }
    if (reply.uncertain) return finish(t("unknown"))
    if (reply.retryable && floating)
      return finish(reply.error || t("createFailed"))
    if (reply.retryable && submitting) {
      submitting = false
      return render(reply.error || t("createFailed"))
    }
    if (reply.error) return finish(reply.error)
    if (!submitting || !reply.requested) return finish(t("unknown"))
    if (reply.created !== reply.requested) return finish(t("partial"))
    finish(
      t("created") +
        (lazy
          ? " · " + reply.created + " 个文件"
          : floating && reply.created > 1
          ? " · " + reply.created
          : ""),
      true,
      reply.canShow
    )
  })
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError
    finish(t(submitting ? "unknown" : "lost"))
  })
  dialog.addEventListener("cancel", (e) => {
    e.preventDefault()
    close()
  })
  dialog.addEventListener("close", () => {
    // close() queues this event. The dialog may already be open again as a notice.
    if (!dialog.open) close()
  })
  const delay = floating ? window.setTimeout(display, 1000) : undefined
  render()
  if (!floating) display()
  port.postMessage({
    action: "resolve",
    mode,
    labels,
    userAgent: navigator.userAgent,
    page: location.href,
    scope: catalog.scope,
    identity: mount.identity,
    anchorId: mount.anchor.id,
    target: mount.anchor.source ? url.href : undefined
  })
  return Object.assign(close, { dismissible: () => floating && finished })
}
