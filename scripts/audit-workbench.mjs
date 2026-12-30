// SPDX-License-Identifier: AGPL-3.0-only

// Run in a real Workbench document after animations settle. No page text or IDs leave this function.
// It covers flat composited backgrounds, not imagery, overlapping layers or a full accessibility audit.
export function auditWorkbench() {
  const canvas = document.createElement("canvas")
  canvas.width = canvas.height = 1
  const ctx = canvas.getContext("2d", { willReadFrequently: true })
  const colors = new Map()
  function rgba(css) {
    if (!colors.has(css)) {
      ctx.clearRect(0, 0, 1, 1)
      ctx.fillStyle = css
      ctx.fillRect(0, 0, 1, 1)
      colors.set(css, [...ctx.getImageData(0, 0, 1, 1).data])
    }
    return colors.get(css)
  }
  function paint(bg, fg) {
    const a = fg[3] / 255
    return [0, 1, 2].map((i) => bg[i] * (1 - a) + fg[i] * a)
  }
  function luminance(rgb) {
    const [r, g, b] = rgb.map((n) =>
      n / 255 <= 0.04045 ? n / 3294.6 : ((n / 255 + 0.055) / 1.055) ** 2.4,
    )
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const backgrounds = new Map()
  function backdrop(node) {
    if (!node) return [255, 255, 255]
    if (!backgrounds.has(node)) {
      const style = getComputedStyle(node)
      const color = rgba(style.backgroundColor)
      const parent = color[3] < 255 ? backdrop(node.parentElement) : [0, 0, 0]
      backgrounds.set(node, style.backgroundImage === "none" && parent ? paint(parent, color) : null)
    }
    return backgrounds.get(node)
  }
  const issues = new Set()
  const samples = { text: 0, icon: 0, boundary: 0, skipped: 0 }
  const minimum = { text: null, icon: null, boundary: null }
  function test(node, kind, color, bg = backdrop(node)) {
    if (!bg) {
      samples.skipped++
      return
    }
    const a = luminance(bg)
    const b = luminance(paint(bg, rgba(color)))
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
    samples[kind]++
    minimum[kind] = Math.min(minimum[kind] ?? Infinity, ratio)
    if (ratio < (kind === "text" ? 4.5 : 3)) {
      const label = node.localName + (node.classList.length ? "." + node.classList[0] : "")
      issues.add(kind + " " + label + " " + ratio.toFixed(3))
    }
  }
  const scope = [...document.querySelectorAll("dialog[open]")].at(-1) ?? document.body
  for (const node of scope.querySelectorAll("*")) {
    if (
      !node.getClientRects().length ||
      node.closest(":disabled, [inert], .xterm, [aria-hidden=true].brand")
    )
      continue
    const style = getComputedStyle(node)
    if (style.visibility !== "visible" || Number(style.opacity) === 0) continue
    if (node.matches("svg")) test(node, "icon", style.color)
    if (node.matches("input:not([type=range]), textarea")) {
      test(node, "text", style.color)
      if (node.placeholder) test(node, "text", getComputedStyle(node, "::placeholder").color)
      const box = node.closest(".search") ?? node
      test(box, "boundary", getComputedStyle(box).borderTopColor, backdrop(box.parentElement))
    } else if ([...node.childNodes].some((c) => c.nodeType === Node.TEXT_NODE && c.textContent.trim())) {
      test(node, "text", style.color)
    }
  }
  return { samples, minimum, issues: [...issues] }
}
