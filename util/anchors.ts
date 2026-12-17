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

export interface AnchorButton {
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

export interface MatchBrowserAnchors {
  url: string
}

function safeURL(url: URL) {
  return (
    ["https:", "http:"].includes(url.protocol) && !url.username && !url.password
  )
}

// Forward paths only. Preserve escaping, non-default ports and trailing slashes.
export function matchRequest(page: URL): MatchBrowserAnchors {
  if (!safeURL(page)) throw new Error("Invalid browser URL")
  return { url: page.origin + page.pathname }
}

export function validTarget(
  mount: MatchedAnchor,
  page: URL,
  url: URL
): boolean {
  return safeURL(url) && (!!mount.anchor.source || page.href === url.href)
}
