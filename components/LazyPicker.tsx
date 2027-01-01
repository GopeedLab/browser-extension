import { useEffect, useState, type ReactNode } from "react"

import type { DisplayPage, Row, Rule } from "~background/lazy"
import {
  initialValues,
  type Field,
  type Selection,
  type Value,
  type Values
} from "~util/download-options"

import { FileSelectionStats } from "./FileSelectionStats"

const categories = {
  video: {
    exts: ["mp4", "mkv", "avi", "mov", "wmv", "flv", "webm", "m4v"],
    path: "M3 4h18v16H3zM3 9h18M7 4l3 5m3-5 3 5"
  },
  audio: {
    exts: ["mp3", "flac", "wav", "aac", "m4a", "ogg", "ape"],
    path: "M9 18V5l11-2v13M9 8l11-2M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0M20 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0"
  },
  image: {
    exts: ["jpg", "jpeg", "png", "gif", "bmp", "webp", "svg"],
    path: "M3 3h18v18H3zM3 18l6-6 4 4 3-3 5 5M17 8a2 2 0 1 1-4 0 2 2 0 0 1 4 0"
  }
}
type Category = keyof typeof categories
type Item = Row & {
  parent?: Item
  children: Item[]
  open?: boolean
  more?: boolean
  loaded?: boolean
  busy?: boolean
  error?: string
  rule?: boolean
  levels?: number
}

function selected(i?: Item): boolean {
  return i ? i.rule ?? selected(i.parent) : false
}
// Include the directory rule only while there are unread entries. For a
// complete directory, derive its checkbox from the actual file selections.
function checked(i: Item): boolean | undefined {
  if (!i.dir) return selected(i)
  let state: boolean | undefined
  function visit(node: Item, inherited: boolean): boolean {
    const value = node.rule ?? inherited
    if (!node.dir || !node.loaded || node.more) {
      if (state !== undefined && state !== value) return false
      state = value
    }
    return node.children.every((child) => visit(child, value))
  }
  return visit(i, selected(i.parent)) ? state ?? false : undefined
}
function clear(i: Item) {
  i.rule = undefined
  i.children.forEach(clear)
}

export class TreeModel {
  root: Item
  nodes = new Map<string, Item>()
  progress?: number
  finalSelection?: { count: number; size: number; unknown: boolean }
  filters = new Set<Category>()
  options?: Field[]
  batch: Values
  edits = new Map<string, Values>()
  selection(): Selection {
    return {
      batch: this.batch,
      files: [...this.nodes.values()]
        .filter((n) => !n.dir)
        .map((n) => ({
          index: Number(n.key.slice(1)),
          overrides: this.edits.get(n.key) ?? {}
        }))
    }
  }
  toggle(i: Item) {
    this.filters.clear()
    const value = checked(i) !== true
    clear(i)
    if (value !== selected(i.parent)) i.rule = value
  }
  private matches(i: Item) {
    if (i.dir) return false
    const dot = i.name.lastIndexOf(".")
    if (dot < 0) return false
    const ext = i.name.slice(dot + 1).toLowerCase()
    return [...this.filters].some((kind) => categories[kind].exts.includes(ext))
  }
  filter(kind: Category) {
    if (!this.filters.delete(kind)) this.filters.add(kind)
    clear(this.root)
    for (const n of this.nodes.values()) if (this.matches(n)) n.rule = true
  }
  stats() {
    let count = 0,
      total = 0,
      size = 0,
      unknown = false,
      unread = false,
      selectedUnread = false
    for (const item of this.nodes.values()) {
      if (item.dir) {
        if (!item.loaded || item.more) {
          unread = true
          if (selected(item)) selectedUnread = true
        }
        continue
      }
      total++
      if (!selected(item)) continue
      count++
      if (item.size > 0) size += item.size
      else unknown = true
    }
    return { count, total, size, unknown, unread, selectedUnread }
  }
  constructor(
    page: DisplayPage & {
      name?: string
      initialLevel?: number
      options?: Field[]
    }
  ) {
    this.options = page.options
    this.batch = initialValues(page.options)
    this.root = {
      key: page.key,
      levels: page.initialLevel ?? 1,
      dir: true,
      name: page.name ?? "",
      open: true,
      children: []
    }
    this.nodes.set(page.key, this.root)
    this.append(page)
  }
  // Map insertion order keeps initial expansion breadth first. Manual reads
  // take priority and closing a branch skips its remaining first pages.
  nextInitial() {
    let next: Item | undefined
    for (const item of this.nodes.values()) {
      if (item.busy) return
      if (
        next ||
        !item.dir ||
        item.loaded ||
        item.error ||
        !item.levels ||
        item.open === false
      )
        continue
      let parent = item.parent
      while (parent?.open) parent = parent.parent
      if (!parent) next = item
    }
    return next
  }
  append(page: DisplayPage & { error?: string }) {
    const n = this.nodes.get(page.key)
    if (!n) return
    n.busy = false
    n.error = page.error
    if (n.error) return
    const levels = !n.loaded && n.levels > 1 ? n.levels - 1 : 0
    n.loaded = true
    n.more = page.hasMore
    for (const row of page.items) {
      const child: Item = { ...row, parent: n, children: [], levels }
      // Only a folder selection covers future pages. Filters are snapshots.
      if (!row.dir) this.filters.clear()
      this.nodes.set(row.key, child)
      n.children.push(child)
    }
  }
}

export function LazyPicker({
  tree,
  load,
  renderOptions,
  refreshOptions,
  submit,
  close,
  busy,
  finished,
  Icon,
  formatSize,
  header,
  t
}: {
  header: (selectAll: ReactNode) => ReactNode
  t: (key: string) => string
  tree: TreeModel
  load: (key: string) => void
  renderOptions: (
    fields: Field[],
    change: (name: string, value: Value) => void,
    locked: boolean,
    batch: boolean
  ) => ReactNode
  refreshOptions: (selection: Selection) => Promise<Partial<Row>[]>
  submit: (rules: Rule[]) => void
  close: () => void
  busy: boolean
  finished: boolean
  Icon: (props: { name: "down" | "file" | "folder" }) => JSX.Element
  formatSize: (bytes: number) => string
}) {
  const [offset, setOffset] = useState(0)
  const [, refresh] = useState(0)
  const update = () => refresh((n) => n + 1)
  const [editing, setEditing] = useState(false)
  const locked = finished || busy || editing
  const nodes = Array.from(tree.nodes.values())
  const rules = nodes
    .filter((i) => i.rule !== undefined)
    .map((i) => ({ key: i.key, selected: i.rule! }))
  const stats = tree.stats()
  const canSubmit =
    (stats.count > 0 || stats.selectedUnread) &&
    !nodes.some((n) => !n.dir && selected(n) && n.error)
  function options(item?: Item) {
    const fields = item
      ? item.options
      : tree.options?.map((f) => ({ ...f, value: tree.batch[f.name] ?? null }))
    if (!fields?.length) return null
    return renderOptions(
      fields,
      async (name, value) => {
        if (item)
          tree.edits.set(item.key, {
            ...tree.edits.get(item.key),
            [name]: value
          })
        else tree.batch = { ...tree.batch, [name]: value }
        setEditing(true)
        try {
          const changes = await refreshOptions(tree.selection())
          for (const row of changes) {
            const file = tree.nodes.get(row.key)
            if (file && !file.dir) Object.assign(file, row)
          }
        } finally {
          setEditing(false)
        }
      },
      locked || nodes.some((n) => n.busy),
      !item
    )
  }
  const final = busy || finished ? tree.finalSelection : undefined
  const { count, size, unknown } = final ?? stats
  const total = stats.unread ? undefined : stats.total
  const rows: { node: Item; depth: number; more?: boolean }[] = []
  function visit(i: Item, depth: number) {
    if (!i.open) return
    for (const child of i.children) {
      rows.push({ node: child, depth })
      visit(child, depth + 1)
    }
    if (i.more || i.busy || i.error || !i.children.length)
      rows.push({ node: i, depth, more: true })
  }
  visit(tree.root, 0)
  function request(i: Item) {
    if (i.busy || locked || (i.loaded && !i.more)) return
    i.busy = true
    i.error = undefined
    load(i.key)
    update()
  }
  useEffect(() => {
    if (locked) return
    const next = tree.nextInitial()
    if (next) {
      next.open = true
      request(next)
    }
  })
  function toggle(i: Item) {
    if (locked) return
    tree.toggle(i)
    update()
  }
  function open(i: Item) {
    if (!i.dir) return toggle(i)
    i.open = !i.open
    if (i.open && !i.loaded) request(i)
    update()
  }
  function check(i: Item) {
    const state = checked(i)
    return (
      <input
        type="checkbox"
        aria-label={i === tree.root ? t("all") : i.name}
        checked={state === true}
        ref={(el) => {
          if (el) el.indeterminate = state === undefined
        }}
        disabled={locked || (i.loaded && !i.more && !i.children.length)}
        onChange={(e) => {
          if (e.isTrusted) toggle(i)
        }}
      />
    )
  }
  const height = 42
  const first = Math.max(0, Math.floor(offset / height) - 4)
  return (
    <>
      {header(
        <>
          {options()}
          <label className="repo-select-all">
            {check(tree.root)}
            {t("all")}
          </label>
        </>
      )}
      <div className="repo-container">
        <div
          className="repo-list"
          onScroll={(e) => {
            const { scrollTop, clientHeight } = e.currentTarget
            if (scrollTop > offset && !locked) {
              const end = Math.ceil((scrollTop + clientHeight) / height)
              const marker = rows
                .slice(Math.floor(scrollTop / height), end + 1)
                .find(
                  (r) => r.more && r.node.more && !r.node.busy && !r.node.error
                )
              if (marker) request(marker.node)
            }
            setOffset(scrollTop)
          }}>
          <div style={{ height: height * rows.length, position: "relative" }}>
            {rows
              .slice(first, first + 19)
              .map(({ node: i, depth, more }, index) => {
                const rowStyle = {
                  top: (first + index) * height,
                  height,
                  paddingInlineStart: 16 + Math.min(depth * 20, 160)
                }
                if (more)
                  return (
                    <div
                      key={"more-" + i.key}
                      className="repo-row"
                      style={rowStyle}>
                      <button
                        className="repo-more"
                        disabled={locked || i.busy || (!i.more && !i.error)}
                        title={i.error}
                        onClick={() => request(i)}>
                        {i.busy
                          ? t("loading")
                          : i.error
                          ? t("retryLoad")
                          : i.more
                          ? t("loadMore")
                          : t("emptyFolder")}
                      </button>
                      {i.error && (
                        <small className="repo-error">{i.error}</small>
                      )}
                    </div>
                  )
                return (
                  <div key={i.key} className="repo-row" style={rowStyle}>
                    {check(i)}
                    <button
                      className="repo-entry"
                      title={i.name}
                      aria-expanded={i.dir ? !!i.open : undefined}
                      disabled={locked}
                      onClick={(e) => {
                        if (e.isTrusted) open(i)
                      }}>
                      {i.dir && <Icon name="down" />}
                      <Icon name={i.dir ? "folder" : "file"} />
                      <span dir="auto">
                        {i.error ? i.name + " · " + i.error : i.name}
                      </span>
                      {!i.dir && <small>{formatSize(i.size ?? 0)}</small>}
                    </button>
                    {!i.dir && selected(i) && options(i)}
                  </div>
                )
              })}
          </div>
        </div>
      </div>
      <footer className="repo-footer">
        <div
          className="repo-filters"
          role="group"
          aria-label={t("filterFiles")}>
          {(Object.keys(categories) as Category[]).map((kind) => {
            const { path } = categories[kind]
            const label = t(kind)
            return (
              <button
                key={kind}
                type="button"
                title={label}
                aria-label={label}
                aria-pressed={tree.filters.has(kind)}
                disabled={locked}
                onClick={(e) => {
                  if (e.isTrusted) {
                    tree.filter(kind)
                    update()
                  }
                }}>
                <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
                  <path d={path} />
                </svg>
              </button>
            )
          })}
        </div>
        {busy && !final ? (
          <span className="summary" role="status">
            {t("collecting")} · {tree.progress ?? 0}
          </span>
        ) : count > 0 ? (
          <FileSelectionStats
            label={t("selected")}
            count={count}
            total={total}
            size={!unknown && size > 0 ? formatSize(size) : undefined}
          />
        ) : null}
        <button className="cancel" onClick={close}>
          {t(finished ? "close" : "cancel")}
        </button>
        {!finished && (
          <button
            className="primary"
            aria-label={busy ? t("creating") : t("download")}
            disabled={!canSubmit || locked || nodes.some((i) => i.busy)}
            onClick={(e) => {
              if (e.isTrusted) submit(rules)
            }}>
            {busy ? <span className="spinner" /> : t("download")}
          </button>
        )}
      </footer>
    </>
  )
}
