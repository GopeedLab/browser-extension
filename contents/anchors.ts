import type { PlasmoCSConfig } from "plasmo"

import { mountAnchors } from "~components/anchor-mounts"
import { openPicker, type Catalog } from "~components/DownloadPicker"

export const config: PlasmoCSConfig = {
  matches: ["https://*/*", "http://*/*"],
  run_at: "document_idle"
}

let unmount: () => void
let closePicker: ReturnType<typeof openPicker>
let page = ""
let revision = ""
let dirty = true
let generation = 0

function clear() {
  unmount?.()
  closePicker?.()
  unmount = undefined
  revision = ""
  generation++
}

function refresh() {
  if (page !== location.href) {
    clear()
    page = location.href
    dirty = true
  }
  if (document.hidden || !dirty) return
  dirty = false
  const id = ++generation
  try {
    chrome.runtime.sendMessage(
      { name: "gopeed-anchors", page },
      (catalog: Catalog) => {
        if (
          chrome.runtime.lastError ||
          id !== generation ||
          page !== location.href
        )
          return
        const fingerprint = JSON.stringify(catalog)
        if (revision === fingerprint) return
        unmount?.()
        revision = fingerprint
        if (!catalog?.mounts?.length) return
        unmount = mountAnchors(
          catalog.mounts,
          catalog.language,
          (mount, url, button, labels) => {
            if (closePicker?.dismissible()) closePicker()
            if (page !== location.href || closePicker) return
            closePicker = openPicker(
              catalog,
              mount,
              url,
              button,
              labels,
              () => {
                closePicker = undefined
              }
            )
          }
        )
      }
    )
  } catch {
    // The extension was reloaded while this document remained open.
    clearInterval(timer)
    clear()
  }
}

// pushState/replaceState in the page world do not dispatch popstate in the
// isolated world. Check the URL cheaply even on pages with no current anchors.
chrome.storage.onChanged.addListener((changes, area) => {
  if (
    (area === "local" &&
      Object.keys(changes).some((key) => key.startsWith("gopeed.anchors."))) ||
    changes["settings"]
  ) {
    dirty = true
    refresh()
  }
})
const timer = setInterval(refresh, 750)
window.addEventListener("popstate", refresh)
window.addEventListener("hashchange", refresh)
window.addEventListener("pagehide", () => {
  clear()
  page = ""
})
window.addEventListener("pageshow", refresh)
document.addEventListener("visibilitychange", refresh)
refresh()
