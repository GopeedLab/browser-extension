import logoSource from "data-text:~assets/anchor.svg"

import { getMessage, type Language } from "~i18n"
import {
  extractLabels,
  validTarget,
  type AnchorMount,
  type MatchedAnchor as Mount,
  type Placement
} from "~util/anchors"

const buttonStyles = `
  :host { color-scheme: light; }
  .buttons { display:flex; align-items:center; gap:6px; }
  button:disabled {opacity:.48;cursor:not-allowed}
  button[aria-busy] {cursor:wait;position:relative}
  button[aria-busy] > * {visibility:hidden}
  button[aria-busy]::after {content:"";position:absolute;width:13px;height:13px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:spin .7s linear infinite}
  @keyframes spin {to{transform:rotate(1turn)}}
  button {
    all:unset; box-sizing:border-box; display:inline-flex; flex:none; align-items:center;
    justify-content:center; cursor:pointer; height:34px; width:34px;
    border:1px solid #ffffffb0; border-radius:50%; background:white;
    box-shadow:0 1px 4px #0002; transition:box-shadow .15s, transform .15s;
  }
  button { pointer-events:auto; }
  @media (hover: hover) and (pointer: fine) {
    button[data-waiting]:not(:focus-within) { opacity:0; pointer-events:none; }
  }
  button:focus-visible { outline:3px solid #60a5fa; outline-offset:2px; }
  button:hover { box-shadow:0 0 0 4px #55c26b33; }
  button[data-hover-color]:is(:hover,:focus-visible) { color:var(--hover-color) !important; }
  button:active { scale:.94; }
  .logo { width:var(--icon-size,100%); height:var(--icon-size,100%); max-width:100%; max-height:100%; object-fit:contain; flex:none; }
  .logo.tinted .brand { fill:var(--icon-color); }
  .logo.tinted .detail { display:none; }
  button.with-title {
    width:auto; gap:6px; padding:0 12px 0 5px; border-radius:18px;
    color:#176c39; font:600 13px/1.3 system-ui,sans-serif; white-space:nowrap;
  }
  button.with-title.text-only { padding-inline:12px; }
  .with-title .logo { width:var(--icon-size,24px); height:var(--icon-size,24px); }
  .action { max-width:min(160px,30vw); overflow:hidden; text-overflow:ellipsis; }
  [popover] {
    position:fixed; inset:auto; margin:0; border:0; border-radius:7px;
    padding:7px 10px; max-width:min(320px,80vw); overflow-wrap:anywhere;
    background:#18241f; color:white; box-shadow:0 3px 12px #0002;
    pointer-events:none; font:500 13px/1.4 system-ui,sans-serif;
  }
`

// Keep positioning, focus feedback and the click target under browser control.
// Never insert manifest text into the shadow stylesheet.
const pixels = new Map([
  ["width", [24, 320]],
  ["height", [24, 80]],
  ["gap", [0, 24]],
  ["--icon-size", [12, 64]],
  ["letter-spacing", [0, 4]],
  ["font-size", [10, 24]],
  ["border-width", [0, 4]]
])

function inRange(value: string, min: number, max: number) {
  if (!/^(?:0|\d+(?:\.\d+)?px)$/i.test(value)) return false
  const n = parseFloat(value)
  return n >= min && n <= max
}

export function applyButtonStyle(target: CSSStyleDeclaration, style?: string) {
  if (typeof style !== "string") return
  for (const declaration of style.split(";")) {
    const colon = declaration.indexOf(":")
    if (colon < 1) continue
    let name = declaration.slice(0, colon).trim().toLowerCase()
    const value = declaration.slice(colon + 1).trim()
    if (!value || /[!{}\\]/.test(value)) continue
    const range = pixels.get(name)
    if (range) {
      if (!inRange(value, range[0], range[1])) continue
    } else if (name === "padding") {
      const parts = value.split(/\s+/)
      if (parts.length > 4 || !parts.every((v) => inRange(v, 0, 24))) continue
    } else if (name === "border-radius") {
      if (!/^[\d.\s%px/]+$/i.test(value)) continue
    } else if (name === "box-shadow") {
      if (value !== "none") continue
    } else if (name === "font-weight") {
      if (!/^(normal|bold|[1-9]00)$/.test(value)) continue
    } else if (name === "border") {
      if (
        !/^(?:none|0|[0-4]px (?:solid|dashed|dotted)(?: (?:#\w+|[a-z]+))?)$/i.test(
          value
        )
      )
        continue
    } else if (
      [
        "background",
        "background-color",
        "border-color",
        "color",
        "--hover-color",
        "--icon-color"
      ].includes(name)
    ) {
      if (name === "background") name = "background-color"
      if (name.startsWith("--") && !CSS.supports("color", value)) continue
      if (
        !/^(?:#[\da-f]+|[a-z]+|(?:rgba?|hsla?)\([\d.,%+\s/-]+\))$/i.test(value)
      )
        continue
    } else continue
    target.setProperty(name, value)
  }
}

function targetURL(mount: Mount, element: Element) {
  const { source } = mount.anchor
  const page = new URL(location.href)
  if (!source) return page
  try {
    let node = source.closest ? element.closest(source.closest) : element
    if (source.selector) node = node?.querySelector(source.selector)
    const value = node?.getAttribute(source.attribute)?.trim()
    if (!value) return
    const url = new URL(value, document.baseURI)
    if (validTarget(mount, page, url)) return url
  } catch {
    // Invalid selectors or incomplete virtualized rows cannot be activated.
  }
}

type Activate = (
  mount: Mount,
  url: URL,
  button: HTMLButtonElement,
  labels: Record<string, string>
) => void
type Candidate = Mount & { rule: AnchorMount }

function addTooltip(button: HTMLButtonElement, text: string) {
  button.setAttribute("aria-description", text)
  const tip = document.createElement("span")
  if (!tip.showPopover) {
    button.title = text
    return
  }
  tip.popover = "manual"
  tip.setAttribute("aria-hidden", "true")
  tip.textContent = text
  button.append(tip)
  const hide = () => {
    if (tip.matches(":popover-open")) tip.hidePopover()
  }
  function show() {
    if (
      !tip.isConnected ||
      button.hasAttribute("data-active") ||
      tip.matches(":popover-open")
    )
      return
    tip.showPopover()
    const rect = button.getBoundingClientRect()
    const x = rect.left + (rect.width - tip.offsetWidth) / 2
    const y = rect.top - tip.offsetHeight - 8
    tip.style.left =
      Math.max(6, Math.min(innerWidth - tip.offsetWidth - 6, x)) + "px"
    tip.style.top = (y >= 6 ? y : rect.bottom + 8) + "px"
  }
  button.addEventListener("mouseenter", show)
  button.addEventListener("focus", show)
  button.addEventListener("blur", hide)
  button.addEventListener("mouseleave", hide)
  button.addEventListener("click", hide)
}

// A short grace period bridges the gap between the target and a floating button.
export function revealOnHover(
  element: Element,
  button: HTMLButtonElement,
  signal: AbortSignal
) {
  let timer = 0
  const show = () => {
    clearTimeout(timer)
    button.removeAttribute("data-waiting")
  }
  const hide = () => {
    clearTimeout(timer)
    timer = window.setTimeout(() => {
      if (
        !element.matches(":hover, :focus-within") &&
        !button.matches(":hover, :focus-within")
      )
        button.setAttribute("data-waiting", "")
    }, 180)
  }
  if (!element.matches(":hover, :focus-within"))
    button.setAttribute("data-waiting", "")
  for (const node of [element, button]) {
    node.addEventListener("mouseenter", show, { signal })
    node.addEventListener("mouseleave", hide, { signal })
    node.addEventListener("focusin", show, { signal })
    node.addEventListener("focusout", hide, { signal })
  }
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true })
}

export function showButtonIcon(anchor: Mount["anchor"]) {
  return anchor.showIcon !== false || !anchor.title?.trim()
}

// Parse the bundled Gopeed artwork once. Manifest values never enter the SVG.
let logoTemplate: Element
export function buttonLogo(tinted: boolean) {
  logoTemplate ??= new DOMParser().parseFromString(
    logoSource,
    "image/svg+xml"
  ).documentElement
  const logo = document.importNode(logoTemplate, true)
  if (tinted) logo.classList.add("tinted")
  return logo
}

function makeButton(
  mount: Candidate,
  element: Element,
  language: Language,
  activate: Activate
) {
  const { offset } = mount.rule
  const title = mount.anchor.title?.trim()
  const button = document.createElement("button")
  button.type = "button"
  applyButtonStyle(button.style, mount.anchor.style)
  if (button.style.getPropertyValue("--hover-color"))
    button.setAttribute("data-hover-color", "")
  button.setAttribute(
    "aria-label",
    title || getMessage(language, "anchor_download")
  )
  addTooltip(
    button,
    mount.anchor.tooltip?.trim() ||
      getMessage(language, "anchor_provider", mount.title)
  )
  if (offset) button.style.transform = `translate(${offset.x}px, ${offset.y}px)`
  const showIcon = showButtonIcon(mount.anchor)
  if (showIcon) {
    const logo = buttonLogo(!!button.style.getPropertyValue("--icon-color"))
    button.append(logo)
  }
  if (title) {
    const action = document.createElement("span")
    action.className = "action"
    action.textContent = title
    button.className = showIcon ? "with-title" : "with-title text-only"
    button.append(action)
  }
  button.addEventListener("click", (event) => {
    event.preventDefault()
    event.stopPropagation()
    if (!event.isTrusted) return
    const url = targetURL(mount, element)
    if (!url || button.hasAttribute("aria-busy")) return
    let labels: Record<string, string>
    try {
      labels = extractLabels(mount.anchor, element)
    } catch {
      button.disabled = true
      return
    }
    activate(mount, url, button, labels)
  })
  return button
}

function findElements(mount: Candidate, roots: Set<ShadowRoot>) {
  const { selector, all } = mount.rule
  if (!selector) return [document.documentElement]
  try {
    let scopes: ParentNode[] = [document]
    let nodes: Element[] = []
    for (const part of selector.split(">>>")) {
      nodes = scopes.flatMap((scope) =>
        Array.from(scope.querySelectorAll(part.trim()))
      )
      scopes = []
      for (const node of nodes) {
        if (node.shadowRoot) {
          roots.add(node.shadowRoot)
          scopes.push(node.shadowRoot)
        }
      }
    }
    const matches: Element[] = []
    for (const node of nodes) {
      if (
        node.hasAttribute("data-gopeed-mount") ||
        !node.getClientRects().length ||
        getComputedStyle(node).visibility === "hidden" ||
        !targetURL(mount, node)
      )
        continue
      matches.push(node)
      if (!all) break
    }
    return matches
  } catch {
    // A stale site selector must not suppress other fallbacks or extensions.
    return []
  }
}

export function firstMatchingMount(
  candidates: Candidate[],
  roots: Set<ShadowRoot>
) {
  for (const mount of candidates) {
    const elements = findElements(mount, roots)
    if (elements.length) return { mount, elements }
  }
}

const inline = new Set<Placement>([
  "beforebegin",
  "afterbegin",
  "beforeend",
  "afterend"
])

interface Group {
  buttons?: HTMLButtonElement[]
  controller: AbortController
  host: HTMLElement
  mounts: Candidate[]
  element: Element
  placement: Placement
}

function position({ host, mounts, placement, element }: Group) {
  const inViewport = !mounts[0].rule.selector
  const rect = inViewport
    ? new DOMRect(0, 0, innerWidth, innerHeight)
    : element.getBoundingClientRect()
  const { left, top, right, bottom, width, height } = rect
  const gap = inViewport ? 16 : 6
  const centerX = left + width / 2
  const centerY = top + height / 2
  const align = (x: number, y: number, dx: number, dy: number) => {
    host.style.left = x + "px"
    host.style.top = y + "px"
    host.style.transform = `translate(${dx}%,${dy}%)`
  }
  host.style.visibility =
    width &&
    height &&
    bottom > 0 &&
    right > 0 &&
    top < innerHeight &&
    left < innerWidth
      ? "visible"
      : "hidden"
  switch (placement) {
    case "left":
      return align(left - gap, centerY, -100, -50)
    case "right":
      return align(right + gap, centerY, 0, -50)
    case "top":
      return align(centerX, top - gap, -50, -100)
    case "bottom":
      return align(centerX, bottom + gap, -50, 0)
    default: {
      const east = placement.endsWith("right")
      const south = placement.startsWith("bottom")
      align(
        east ? right - gap : left + gap,
        south ? bottom - gap : top + gap,
        east ? -100 : 0,
        south ? -100 : 0
      )
    }
  }
}

function insert(group: Group, language: Language, activate: Activate) {
  const { host, element, placement, mounts } = group
  host.setAttribute("data-gopeed-mount", "")
  host.style.cssText =
    "all:initial;display:inline-flex;vertical-align:middle;isolation:isolate;pointer-events:none;"
  const root = host.attachShadow({ mode: "closed" })
  const style = document.createElement("style")
  style.textContent = buttonStyles
  const buttons = document.createElement("div")
  buttons.className = "buttons"
  group.buttons = []
  for (const mount of mounts) {
    const button = makeButton(mount, element, language, activate)
    if (mount.rule.showOn === "hover")
      revealOnHover(element, button, group.controller.signal)
    group.buttons.push(button)
    buttons.append(button)
  }
  root.append(style, buttons)
  if (inline.has(placement)) {
    host.style.marginInline = "4px"
    try {
      element.insertAdjacentElement(placement as InsertPosition, host)
    } catch {
      // A selector may resolve to the root or a detached node during navigation.
      return
    }
  } else {
    host.style.width = "max-content"
    host.style.position = "fixed"
    host.style.zIndex = "2147483646"
    document.documentElement.append(host)
    position(group)
  }
}

function inPosition({ host, element, placement }: Group) {
  if (!host.isConnected) return false
  switch (placement) {
    case "beforebegin":
      return element.previousElementSibling === host
    case "afterend":
      return element.nextElementSibling === host
    case "afterbegin":
      return element.firstElementChild === host
    case "beforeend":
      return element.lastElementChild === host
    default:
      return host.parentNode === document.documentElement
  }
}

// One host per element and placement, one button per extension and anchor.
// Reconcile by actual DOM identity: SPA rerenders often reuse the same HTML id.
export function mountAnchors(
  mounts: Mount[],
  language: Language,
  activate: Activate
) {
  // Keep each rule's identity stable across rescans. Two rules can match the
  // same element and placement but use different offsets.
  const candidates = mounts.map((mount) =>
    mount.anchor.mounts.map((rule) => ({ ...mount, rule }))
  )
  let groups = new Map<Element, Map<Placement, Group>>()
  let overlays: Group[] = []
  let scanTimer = 0
  let layoutFrame = 0
  const layout = () => {
    if (layoutFrame || !overlays.length) return
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = 0
      overlays.forEach(position)
    })
  }
  const schedule = () => {
    // Streaming pages can update playback styles and counters every frame.
    // Coalesce mutations independently of the scroll positioning frame.
    if (!scanTimer) scanTimer = window.setTimeout(scan, 120)
  }
  const observer = new MutationObserver((records) => {
    if (
      records.some(
        ({ target }) =>
          !(
            target instanceof Element &&
            target.hasAttribute("data-gopeed-mount")
          )
      )
    )
      schedule()
  })
  const resize = new ResizeObserver(layout)
  function scan() {
    scanTimer = 0
    observer.disconnect()
    const roots = new Set<ShadowRoot>()
    const desired = new Map<Element, Map<Placement, Candidate[]>>()
    for (const alternatives of candidates) {
      const match = firstMatchingMount(alternatives, roots)
      if (!match) continue
      const { mount, elements } = match
      const placement = mount.rule.placement ?? "afterend"
      for (const element of elements) {
        if (!desired.has(element)) desired.set(element, new Map())
        const byPlacement = desired.get(element)
        if (!byPlacement.has(placement)) byPlacement.set(placement, [])
        byPlacement.get(placement).push(mount)
      }
    }
    const next = new Map<Element, Map<Placement, Group>>()
    overlays = []
    resize.disconnect()
    for (const [element, placements] of desired) {
      const bucket = new Map<Placement, Group>()
      next.set(element, bucket)
      for (const [placement, list] of placements) {
        const previous = groups.get(element)?.get(placement)
        const reuse =
          previous &&
          inPosition(previous) &&
          previous.mounts.length === list.length &&
          list.every((m, i) => m === previous.mounts[i])
        const group: Group = reuse
          ? previous
          : {
              controller: new AbortController(),
              host: document.createElement("span"),
              mounts: list,
              element,
              placement
            }
        if (reuse) groups.get(element).delete(placement)
        else insert(group, language, activate)
        group.buttons?.forEach((button, i) => {
          if (!list[i].anchor.extract) return
          try {
            extractLabels(list[i].anchor, element)
            button.disabled = false
          } catch {
            button.disabled = true
          }
        })
        bucket.set(placement, group)
        if (!inline.has(placement)) {
          overlays.push(group)
          resize.observe(element)
        }
      }
    }
    for (const placements of groups.values()) {
      for (const { host, controller } of placements.values()) {
        controller.abort()
        host.remove()
      }
    }
    groups = next
    layout()
    const observe = (root: Node) =>
      observer.observe(root, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true
      })
    observe(document.documentElement)
    roots.forEach(observe)
  }
  scan()
  window.addEventListener("scroll", layout, true)
  window.addEventListener("resize", schedule)
  return () => {
    observer.disconnect()
    resize.disconnect()
    window.removeEventListener("scroll", layout, true)
    window.removeEventListener("resize", schedule)
    clearTimeout(scanTimer)
    cancelAnimationFrame(layoutFrame)
    for (const placements of groups.values()) {
      for (const { host, controller } of placements.values()) {
        controller.abort()
        host.remove()
      }
    }
  }
}
