import type {
  LoadSelectionInput,
  PreviewFile,
  PreviewPage,
  SelectedPage
} from "@gopeed/types"

import { getMessage, type Language } from "~i18n"
import {
  evaluate,
  validateBatch,
  validateFields,
  type Field,
  type Selection
} from "~util/download-options"

import type { registerGopeedApi } from "./gopeed-api"

type Connection = Awaited<ReturnType<ReturnType<typeof registerGopeedApi>>>
function isPreviewFile(
  entry: PreviewPage["items"][number]
): entry is PreviewFile {
  return entry.folderId === undefined
}
type FileEntry = PreviewFile & { error?: string }
export type Page = PreviewPage
export type Row = {
  key: string
  dir: boolean
  name: string
  size?: number
  options?: Field[]
  error?: string
}
export type DisplayPage = { key: string; items: Row[]; hasMore: boolean }
export type Rule = { key: string; selected: boolean }

// One instance per preview/port. The page never supplies a cursor, request or target path.
export class PickerTree {
  private folders = new Map<
    string,
    { folderId?: string; cursor?: string; done?: boolean; busy?: boolean }
  >([["root", {}]])
  private files = new Map<string, FileEntry>()
  private multiple = true
  constructor(
    private connection: Connection,
    private previewId: string,
    private name?: string,
    private options?: Field[],
    private language: Language = "auto"
  ) {
    validateFields(options, true)
  }
  private updating = false
  async update({ batch, files }: Selection) {
    const seen = new Set<number>()
    if (
      this.updating ||
      !validateBatch(this.options, batch) ||
      files.length !== this.files.size
    )
      throw new Error("Invalid preview change")
    for (const { index } of files) {
      if (!this.files.has("f" + index) || seen.has(index))
        throw new Error("Invalid preview index")
      seen.add(index)
    }
    this.updating = true
    try {
      const { files: rows } = await this.connection.api.updateResolveOptions({
        previewId: this.previewId,
        batch,
        files
      })
      if (
        rows.length !== seen.size ||
        !rows.every((row) => seen.delete(row.index))
      )
        throw new Error("Incomplete file preview")
      return rows.map(({ index, name, size, options, error }) => {
        const key = "f" + index
        const file = this.files.get(key)!
        if (error) file.error = error
        else {
          validateFields(options)
          Object.assign(file, { name, size, options, error: undefined })
        }
        return {
          key,
          name: file.name,
          size: file.size,
          options: file.options,
          error
        }
      })
    } finally {
      this.updating = false
    }
  }
  add(key: string, page: Page): DisplayPage {
    const folder = this.folders.get(key)!
    if (key === "root" && folder.done === undefined) {
      this.multiple =
        !!page.nextCursor ||
        page.items.length !== 1 ||
        !isPreviewFile(page.items[0])
    }
    folder.cursor = page.nextCursor
    folder.done = !page.nextCursor
    const items = page.items.map((entry) => {
      if (!isPreviewFile(entry)) {
        const key = "d" + this.folders.size
        this.folders.set(key, { folderId: entry.folderId })
        return { key, name: entry.name, dir: true }
      }
      const key = "f" + entry.index
      if (
        !Number.isInteger(entry.index) ||
        entry.index < 0 ||
        !entry.req?.url ||
        this.files.has(key)
      )
        throw new Error("Invalid preview file")
      validateFields(entry.options)
      this.files.set(key, entry)
      return {
        key,
        name: entry.name,
        dir: false,
        size: entry.size,
        ...(entry.options?.length ? { options: entry.options } : {})
      }
    })
    return { key, items, hasMore: !folder.done }
  }
  async load(key: string) {
    const folder = this.folders.get(key)
    if (!folder || folder.done || folder.busy)
      throw new Error("Invalid preview folder")
    folder.busy = true
    try {
      const page = await this.connection.api.loadFiles({
        previewId: this.previewId,
        folderId: folder.folderId,
        cursor: folder.cursor
      })
      return this.add(key, page)
    } finally {
      folder.busy = false
    }
  }
  async collect(
    rules: Rule[],
    active: () => boolean,
    progress: (count: number) => void
  ) {
    if (this.updating) throw new Error("Preview still updating")
    let root = false
    const folders: { folderId: string; selected: boolean }[] = []
    const files: { index: number; selected: boolean }[] = []
    const chosen = new Map<number, FileEntry>()
    for (const { key, selected } of rules) {
      if (typeof selected !== "boolean") throw new Error("Invalid selection")
      if (key === "root") {
        root = selected
        continue
      }
      const id = this.folders.get(key)?.folderId
      if (id) {
        folders.push({ folderId: id, selected })
        continue
      }
      const file = this.files.get(key)
      if (!file) throw new Error("Stale preview")
      files.push({ index: file.index, selected })
      if (selected) chosen.set(file.index, file)
    }
    if (root || folders.some((f) => f.selected)) {
      let cursor: string | undefined
      do {
        if (!active()) return
        const data: LoadSelectionInput = cursor
          ? { previewId: this.previewId, cursor }
          : { previewId: this.previewId, selection: { root, folders, files } }
        const step: SelectedPage = await this.connection.api.loadSelection(data)
        if (!active()) return
        for (const file of step.files) chosen.set(file.index, file)
        progress(chosen.size)
        cursor = step.nextCursor
      } while (cursor)
    }
    if (!chosen.size)
      throw new Error(getMessage(this.language, "anchor_noFiles"))
    return {
      group: !!this.name?.trim() && this.multiple,
      groupName: this.name,
      reqs: [...chosen.values()].map((f) => {
        const row = evaluate({ ...f, size: f.size ?? 0 }, [], {}, {})
        if (f.error || this.files.get("f" + f.index)?.error || !row.valid)
          throw new Error("Invalid download options")
        const req = { ...f.req }
        if (f.options?.length)
          req.extension = { ...req.extension, options: row.values }
        return {
          req,
          opts: {
            name: row.fileName,
            ...(f.path ? { path: f.path } : {}),
            ...(f.size > 0 && /^https?:/i.test(req.url) ? { size: f.size } : {})
          }
        }
      })
    }
  }
}
