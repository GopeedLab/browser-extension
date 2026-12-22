export type Placement =
  | InsertPosition
  | "left"
  | "right"
  | "top"
  | "bottom"
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right"

export interface AnchorMount {
  showOn?: "always" | "hover"
  selector?: string
  all?: boolean
  placement?: Placement
  offset?: { x: number; y: number }
}

type ExtractRule =
  import("@gopeed/sdk-source/packages/gopeed-types/src/index").AnchorExtract
export interface AnchorButton {
  mode?: "direct" | "options" | "picker"
  extract?: Record<string, ExtractRule>
  labels?: Record<string, string>
  id: string
  mounts: AnchorMount[]
  title?: string
  tooltip?: string
  showIcon?: boolean
  style?: string
  cookies?: boolean
  source?: { closest?: string; selector?: string; attribute: string }
}

export interface MatchedAnchor {
  identity: string
  title: string
  anchor: AnchorButton
}

function safeURL(url: URL) {
  return (
    ["https:", "http:"].includes(url.protocol) && !url.username && !url.password
  )
}

export type PageAnchor = AnchorButton & {
  urls: string[]
  excludeUrls?: string[]
}
export interface InstalledExtension {
  identity: string
  title: string
  version: string
  disabled: boolean
  browser?: { anchors: PageAnchor[] }
}

// Keep HTTP(S) rules in sync with Gopeed pkg/util/matcher.go. Never match query or fragment.
export function matchURL(pattern: string, page: URL) {
  if (!safeURL(page) || typeof pattern !== "string") return false
  const rule = /^(\*|https?):\/\/(\[[^\]]+\]|[^/:]+)(?::([^/]*))?(\/.*)?$/.exec(
    pattern
  )
  if (!rule) return false
  const [, scheme, host, port, raw = "/"] = rule
  if (scheme !== "*" && scheme + ":" !== page.protocol) return false
  const name = host.toLowerCase()
  if (
    name !== "*" &&
    name !== page.hostname &&
    !(
      name.startsWith("*.") &&
      (page.hostname === name.slice(2) || page.hostname.endsWith(name.slice(1)))
    )
  )
    return false
  if (
    port &&
    port !== "*" &&
    port !== (page.port || (page.protocol === "https:" ? "443" : "80"))
  )
    return false
  let path: string
  try {
    path = decodeURIComponent(page.pathname)
  } catch {
    return false
  }
  if (!path.endsWith("/")) path += "/"
  const glob = raw.endsWith("*") || raw.endsWith("/") ? raw : raw + "/"
  // Match literal chunks in order without compiling extension-supplied regexes.
  const parts = glob.split("*")
  if (parts.length === 1) return path === glob
  const first = parts.shift()!,
    last = parts.pop()!
  if (!path.startsWith(first) || !path.endsWith(last)) return false
  let i = first.length
  for (const part of parts) {
    const pos = path.indexOf(part, i)
    if (pos === -1) return false
    i = pos + part.length
  }
  return i <= path.length - last.length
}

export function pageAnchors(
  list: InstalledExtension[],
  page: URL
): MatchedAnchor[] {
  return list.flatMap(({ identity, title, disabled, browser }) =>
    disabled
      ? []
      : (browser?.anchors ?? []).flatMap(({ urls, excludeUrls, ...anchor }) =>
          urls.some((p) => matchURL(p, page)) &&
          !excludeUrls?.some((p) => matchURL(p, page))
            ? [{ identity, title, anchor }]
            : []
        )
  )
}

export function validTarget(
  mount: MatchedAnchor,
  page: URL,
  url: URL
): boolean {
  return safeURL(url) && (!!mount.anchor.source || page.href === url.href)
}

// Read only the values declared by this button, at the instant it is clicked.
export function extractLabels(anchor: AnchorButton, target: Element) {
  if (!anchor.labels) return {}
  function read(rule: ExtractRule, parent: Element): unknown {
    const start = rule.scope === "document" ? document.documentElement : parent
    const root = rule.closest ? start.closest(rule.closest) : start
    if (rule.index) {
      // Count only matching rows, even when the button targets a nested cell.
      if (!root || !rule.closest || !rule.selector) {
        if (rule.required) throw Error("Missing selection")
        return ""
      }
      const rows = root.querySelectorAll(rule.selector)
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].contains(parent)) return String(i)
      }
      if (rule.required) throw Error("Missing selection")
      return ""
    }
    const elements = !root
      ? []
      : rule.selector
      ? Array.from(root.querySelectorAll(rule.selector))
      : [root]
    function value(el: Element) {
      if (rule.fields)
        return Object.fromEntries(
          Object.entries(rule.fields).map(([key, sub]) => [key, read(sub, el)])
        )
      return (
        (rule.text
          ? el.textContent
          : el.getAttribute(rule.attribute)
        )?.trim() ?? ""
      )
    }
    const result = rule.all
      ? elements.map(value)
      : elements.length
      ? value(elements[0])
      : ""
    if (
      rule.required &&
      (result === "" ||
        (Array.isArray(result) && (!result.length || result.includes(""))))
    )
      throw Error("Missing selection")
    return result
  }
  const vars = new Map(
    Object.entries(anchor.extract ?? {}).map(([k, r]) => [k, read(r, target)])
  )
  return Object.fromEntries(
    Object.entries(anchor.labels).map(([key, template]) => [
      key,
      template.replace(/\{\{(\w+)\}\}/g, (_, name) => {
        if (!vars.has(name)) throw Error("Unknown template variable")
        const v = vars.get(name)
        return typeof v === "string" ? v : JSON.stringify(v)
      })
    ])
  )
}
