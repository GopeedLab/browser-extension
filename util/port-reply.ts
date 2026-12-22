// Chromium also limits each message between the background and an extension
// page or content script. Keep room for JSON escaping and multi-byte characters.
const PART_CHARS = 4 * 1024 * 1024

export function postReply(port: chrome.runtime.Port, reply: unknown) {
  try {
    const json = JSON.stringify(reply)
    if (json.length <= PART_CHARS) {
      port.postMessage(reply)
      return
    }
    // These ports have a single writer. Send the parts of one reply together.
    for (let start = 0; start < json.length; start += PART_CHARS) {
      port.postMessage({
        part: json.slice(start, start + PART_CHARS),
        last: start + PART_CHARS >= json.length
      })
    }
  } catch {
    // The reader handles disconnects, including incomplete replies.
    port.disconnect()
  }
}

export function onReply(
  port: chrome.runtime.Port,
  receive: (value: any) => void
) {
  let json = ""
  port.onMessage.addListener((message) => {
    if (typeof message?.part !== "string") return receive(message)
    json += message.part
    if (!message.last) return
    const reply = JSON.parse(json)
    json = ""
    receive(reply)
  })
  port.onDisconnect.addListener(() => {
    json = ""
  })
}
