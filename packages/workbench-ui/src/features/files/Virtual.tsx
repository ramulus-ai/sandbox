// SPDX-License-Identifier: AGPL-3.0-only
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual"
import { type ReactNode, useCallback, useRef } from "react"
import { useRowAnchor } from "./anchor.ts"

export default function Virtual({
  keys,
  render,
  focus,
  anchor,
}: {
  keys: string[]
  render: (index: number) => ReactNode
  focus: { path: string } | undefined
  anchor: number
}) {
  const ref = useRef<HTMLDivElement>(null)
  const list = useVirtualizer({
    count: keys.length,
    getScrollElement: () => ref.current,
    getItemKey: useCallback((i: number) => keys[i] ?? i, [keys]),
    estimateSize: () => 48,
    overscan: 6,
    useAnimationFrameWithResizeObserver: true,
    // Keep the actual keyboard target mounted across window changes.
    rangeExtractor: (range) => {
      const indices = defaultRangeExtractor(range)
      if (focus && anchor >= 0 && !indices.includes(anchor)) {
        indices.push(anchor)
        indices.sort((a, b) => a - b)
      }
      return indices
    },
  })
  const reveal = useCallback((index: number) => list.scrollToIndex(index, { align: "auto" }), [list])
  useRowAnchor(ref, anchor, focus, reveal)
  return (
    <div className="virtual" ref={ref}>
      <div style={{ height: list.getTotalSize(), position: "relative" }}>
        {list.getVirtualItems().map((item) => (
          <div
            key={item.key}
            data-index={item.index}
            ref={list.measureElement}
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              width: "100%",
              transform: "translateY(" + item.start + "px)",
            }}
          >
            {render(item.index)}
          </div>
        ))}
      </div>
    </div>
  )
}
