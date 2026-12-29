import type { ExtensionSetting, SettingType } from "@gopeed/types"

type Scalar = string | number | boolean
export type Value = Scalar | number[] | string[] | null
export type Values = Record<string, Value>
type Condition = Record<string, Scalar[]>

interface Choice {
  label: string
  value: Scalar
  fileName?: string
  enabledWhen?: Condition
}

export interface Field extends Omit<ExtensionSetting, "value" | "options"> {
  value?: Value
  multiple?: boolean
  enabledWhen?: Condition
  options?: Choice[]
}

export interface PreviewFile {
  error?: string
  path?: string
  name: string
  size: number
  sizeEstimated?: boolean
  thumbnail?: string
  options?: Field[]
}

export interface Preview {
  initialLevel?: number
  dynamic?: boolean
  name: string
  files: PreviewFile[]
  options?: Field[]
}

export interface FileGroup {
  name: string
  path: string
  indexes: number[]
  children: (FileGroup | number)[]
}

// The original indexes are also the keys used to submit selections.
export function groupFiles(preview: Preview) {
  const root: FileGroup = {
    name: preview.name,
    path: "",
    indexes: [],
    children: []
  }
  const folders = new Map<string, FileGroup>()
  function locate(path: string, index: number) {
    let parent = root
    let key = ""
    parent.indexes.push(index)
    for (const part of path.split("/")) {
      if (!part) continue
      key = key ? key + "/" + part : part
      let folder = folders.get(key)
      if (!folder) {
        folder = { name: part, path: key, indexes: [], children: [] }
        folders.set(key, folder)
        parent.children.push(folder)
      }
      folder.indexes.push(index)
      parent = folder
    }
    return parent
  }
  preview.files.forEach(({ path }, index) =>
    locate(path ?? "", index).children.push(index)
  )
  return root
}

export interface Selection {
  batch: Values
  files: { index: number; overrides: Values }[]
}

export interface FieldState {
  field: Field
  value: Value
  choices: Choice[]
  source: "override" | "batch" | "default" | "unavailable"
  valid: boolean
}

function conditionMet(when: Condition | undefined, values: Values) {
  return Object.entries(when ?? {}).every(([key, allowed]) =>
    allowed.some((v) => v === values[key])
  )
}

function isScalar(type: SettingType, value: unknown) {
  return typeof value === type && (type !== "number" || Number.isFinite(value))
}

function valid(field: Field, value: Value, choices: Choice[]) {
  if (value == null || value === "") return !field.required
  const items = Array.isArray(value) ? value : [value]
  return (
    !!field.multiple === Array.isArray(value) &&
    (!field.required || items.length > 0) &&
    new Set(items).size === items.length &&
    items.every(
      (item) =>
        isScalar(field.type, item) &&
        (!field.options?.length ||
          choices.some((choice) => choice.value === item))
    )
  )
}

export function validateFields(fields: Field[] = [], batch = false) {
  const seen = new Map<string, Field>()
  const invalid = () => {
    throw new Error("Invalid extension download options")
  }
  function checkCondition(when?: Condition) {
    for (const [key, allowed] of Object.entries(when ?? {})) {
      const parent = seen.get(key)
      if (
        batch ||
        !parent ||
        parent.multiple ||
        !Array.isArray(allowed) ||
        !allowed.length ||
        allowed.some((v) => !isScalar(parent.type, v))
      )
        invalid()
    }
  }
  for (const field of fields) {
    if (
      !field?.name ||
      !field.title ||
      seen.has(field.name) ||
      ["__proto__", "constructor", "prototype"].includes(field.name) ||
      !["string", "number", "boolean"].includes(field.type) ||
      (field.multiple && !field.options?.length) ||
      (field.type === "boolean" &&
        (field.multiple ||
          (field.options?.length && field.options.length !== 2)))
    )
      invalid()
    checkCondition(field.enabledWhen)
    const choices = new Set()
    for (const option of field.options ?? []) {
      if (
        !option ||
        !isScalar(field.type, option.value) ||
        (field.type === "boolean" && option.enabledWhen) ||
        choices.has(option.value)
      )
        invalid()
      checkCondition(option.enabledWhen)
      choices.add(option.value)
    }
    if (field.value != null && !valid(field, field.value, field.options ?? []))
      invalid()
    seen.set(field.name, field)
  }
}

export function initialValues(fields: Field[] = []): Values {
  return Object.fromEntries(
    fields
      .filter((field) => field.value != null)
      .map((field) => [field.name, field.value])
  )
}

export function compatible(a: Field, b: Field) {
  return a.name === b.name && a.type === b.type && !!a.multiple === !!b.multiple
}

export function supports(state: FieldState, value: Value) {
  return valid(state.field, value, state.choices)
}

// Evaluate in declaration order. Disabled fields never participate in later
// conditions or in the submitted request. An explicit invalid edit stays visible.
export function evaluate(
  file: PreviewFile,
  fields: Field[] = [],
  batch: Values,
  overrides: Values
) {
  const values: Values = Object.create(null)
  const states: FieldState[] = []
  let fileName = file.name
  for (const field of file.options ?? []) {
    if (!conditionMet(field.enabledWhen, values)) continue
    const choices = (field.options ?? []).filter((choice) =>
      conditionMet(choice.enabledWhen, values)
    )
    const name = field.name
    let value = field.value ?? null
    let source: FieldState["source"] = "default"
    if (Object.prototype.hasOwnProperty.call(overrides, name)) {
      source = "override"
      value = overrides[name]
    } else if (
      Object.prototype.hasOwnProperty.call(batch, name) &&
      batch[name] != null &&
      fields.some((other) => compatible(field, other))
    ) {
      if (valid(field, batch[name], choices)) {
        source = "batch"
        value = batch[name]
      } else {
        source = "unavailable"
      }
    }
    const ok = valid(field, value, choices)
    if (ok && value != null && value !== "") {
      values[name] = value
      const output = choices.find((choice) => choice.value === value)?.fileName
      if (output && !/[\\/]/.test(output) && output !== "." && output !== "..")
        fileName = output
    }
    states.push({ field, value, choices, source, valid: ok })
  }
  return {
    fileName,
    values,
    states,
    valid: states.every((state) => state.valid)
  }
}

export function validateBatch(fields: Field[] = [], batch: Values) {
  return Object.entries(batch).every(([name, value]) => {
    const field = fields.find((f) => f.name === name)
    return field && (value == null || valid(field, value, field.options ?? []))
  })
}

// Keep the differentiating suffix (part number, quality and extension) in view.
export function fitFileName(
  name: string,
  width: number,
  measure: (value: string) => number
) {
  if (measure(name) <= width) return name
  const chars =
    typeof Intl.Segmenter === "function"
      ? Array.from(new Intl.Segmenter().segment(name), (part) => part.segment)
      : Array.from(name)
  let low = 0,
    high = chars.length - 1
  function shorten(count: number) {
    const tail = Math.ceil(count / 2)
    return (
      chars.slice(0, count - tail).join("") +
      "…" +
      chars.slice(chars.length - tail).join("")
    )
  }
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (measure(shorten(mid)) <= width) low = mid
    else high = mid - 1
  }
  return shorten(low)
}
