// SPDX-License-Identifier: AGPL-3.0-only
import type { EditorView } from "@codemirror/view"
import { type RefObject, useLayoutEffect } from "react"

// A container query can hide the list without unmounting it. Restore after
// layout, including the first frame that has a nonzero scroll viewport again.
export function useRowAnchor(
  ref: RefObject<HTMLDivElement | null>,
  index: number,
  focus: { path: string } | undefined,
  reveal?: (index: number) => void,
) {
  useLayoutEffect(() => {
    const box = ref.current
    if (!box || index < 0) return
    let frame = 0
    function position() {
      if (!box?.clientHeight || !box.clientWidth) return
      const row = box.querySelector<HTMLElement>('[data-row="' + index + '"]')
      if (!row) return
      const outer = box.getBoundingClientRect()
      const inner = row.getBoundingClientRect()
      if (inner.top < outer.top) box.scrollTop += inner.top - outer.top
      else if (inner.bottom > outer.bottom) box.scrollTop += inner.bottom - outer.bottom
      // A disappearing row can leave focus on the body. Never displace an
      // editor, the filter, a dialog or another control after the user moves.
      if (focus && (document.activeElement === document.body || box.contains(document.activeElement)))
        row.focus({ preventScroll: true })
    }
    function sync() {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (!box?.clientHeight || !box.clientWidth) return
        reveal?.(index)
        frame = requestAnimationFrame(position)
      })
    }
    const watch = new ResizeObserver(sync)
    watch.observe(box)
    sync()
    return () => {
      watch.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [ref, index, focus, reveal])
}

// A banner or a wrapping action row can take space from the editor. Follow
// only a caret that the resize itself hid. Preserve deliberate scrolling,
// selections and composition, and never scroll the surrounding page.
export function watchCaret(
  editor: Pick<
    EditorView,
    "scrollDOM" | "state" | "hasFocus" | "compositionStarted" | "coordsAtPos" | "scaleY"
  >,
) {
  const box = editor.scrollDOM
  let height = box.clientHeight
  const watch = new ResizeObserver(() => {
    const previous = height
    height = box.clientHeight
    if (!height || height >= previous || !editor.hasFocus || editor.compositionStarted) return
    const range = editor.state.selection.main
    if (!range.empty) return
    const caret = editor.coordsAtPos(range.head)
    if (!caret) return
    const bounds = box.getBoundingClientRect()
    if (caret.left < bounds.left || caret.left > bounds.right) return
    const bottom = (caret.bottom - bounds.top) / editor.scaleY - box.clientTop
    if (bottom > height && bottom <= previous + 1) box.scrollTop += Math.ceil(bottom - height) + 2
  })
  watch.observe(box)
  return () => watch.disconnect()
}
