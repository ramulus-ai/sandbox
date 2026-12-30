// SPDX-License-Identifier: AGPL-3.0-only

import type { NodeView } from "@sandbox/sdk"
import { useCallback, useRef, useState } from "react"
import { z } from "zod/mini"
import { describe, useLocale } from "../../model/locale.tsx"
import { Loading, Modal, Tool, useAction } from "../../ui/Controls.tsx"
import type { TeamRequest } from "./api.ts"
import { useRead } from "./Read.tsx"

const limit = 10000
const id = z.string().check(
  z.regex(/^[A-Za-z0-9_.:-]{1,128}$/),
  z.refine((value) => value !== "." && value !== ".."),
)
const revision = z.string().check(z.regex(/^[1-9][0-9]{0,18}$/))
const nodeView = z.object({
  nodeId: id,
  state: z.string(),
  revision,
  capacity: z.int().check(z.gte(1), z.lte(limit)),
  active: z.int().check(z.gte(0), z.lte(limit)),
})
const impact = z
  .extend(nodeView, { runIds: z.array(id).check(z.maxLength(limit)) })
  .check(
    z.refine(
      ({ active, capacity, runIds }) =>
        active <= capacity && runIds.length === active && new Set(runIds).size === active,
    ),
  )

function sameReadyNode(a: NodeView, b: NodeView | undefined) {
  return (
    a.state === "ready" &&
    b?.state === "ready" &&
    a.nodeId === b.nodeId &&
    a.revision === b.revision &&
    a.capacity === b.capacity &&
    a.active === b.active
  )
}

type Props = {
  node: NodeView
  current: NodeView | undefined
  api: TeamRequest
  disabled: boolean
  close: () => void
  reload: () => void
}

export function NodeDrain({ node, current, api, disabled, close, reload }: Props) {
  const { t, num } = useLocale()
  const action = useAction()
  const [review, setReview] = useState({ node, attempt: 0, rejected: "" })
  const ready =
    current?.nodeId === node.nodeId &&
    sameReadyNode(review.node, current) &&
    id.safeParse(node.nodeId).success &&
    !action.offline
  const path = ready ? `nodes/${encodeURIComponent(node.nodeId)}` : ""
  const read = useRead(
    useCallback(
      async (signal) => {
        if (!path) return
        const value = await api(`${path}/impact`, impact, { signal })
        return { api, signal, value }
      },
      [api, path],
    ),
    `${path}/${review.attempt}`,
  )
  // A node can disappear and return with the same revision before the next read settles.
  const snapshot = read?.data?.api === api && !read.data.signal.aborted ? read.data.value : undefined
  const changed =
    !ready ||
    (snapshot && (!sameReadyNode(review.node, snapshot) || snapshot.revision === review.rejected))
  const error = action.error ?? read?.error
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined
  const conflict =
    code === "revision_mismatch" || code === "precondition_failed" || code === "node_quarantined"
  const verified = !changed && !error ? snapshot : undefined

  function problem() {
    if (conflict) return t("drainChanged")
    if (code === "shared_pool") return t("drainShared")
    if (error instanceof z.core.$ZodError) return t("drainIncomplete")
    if (error) return describe(error, t)
    if (changed && !action.pending) return t(action.offline ? "disconnected" : "drainChanged")
  }

  function refresh() {
    action.fail(undefined)
    // Only an explicit refresh can advance the selection. Compare canonical decimals losslessly.
    const newer =
      current?.nodeId === node.nodeId &&
      current.state === "ready" &&
      revision.safeParse(current.revision).success &&
      (current.revision.length > review.node.revision.length ||
        (current.revision.length === review.node.revision.length &&
          current.revision > review.node.revision))
    setReview({
      node: newer ? current : review.node,
      attempt: review.attempt + 1,
      rejected: conflict ? review.node.revision : review.rejected,
    })
    if (changed || conflict) reload()
  }

  function confirm() {
    if (!verified || disabled || action.disabled) return
    void action.act(async () => {
      const drained = nodeView.check(
        z.refine(
          (result) =>
            result.nodeId === verified.nodeId &&
            result.state === "draining" &&
            result.active <= result.capacity,
        ),
      )
      await api(`${path}/drain`, drained, { body: {}, revision: verified.revision })
      close()
      reload()
    })
  }

  const notice = problem()
  return (
    <Modal title={t("drain")} close={close} locked={action.pending}>
      <code>{node.nodeId}</code>
      <p aria-live="polite">{t(action.pending ? "drainPending" : "drainEffect")}</p>
      {notice ? (
        <p role="alert">{notice}</p>
      ) : verified ? (
        <>
          <div className="row">
            <strong>
              {t("affected")} · {num(verified.active)}
            </strong>
            <span>
              {t("capacity")} · {num(verified.capacity - verified.active)}/{num(verified.capacity)}
            </span>
          </div>
          {verified.active > 0 && <AffectedRuns ids={verified.runIds} />}
        </>
      ) : (
        !action.pending && <Loading />
      )}
      <footer>
        <button type="button" disabled={action.disabled} onClick={refresh}>
          {t(read?.error ? "retry" : "refresh")}
        </button>
        <button
          type="button"
          className="primary"
          disabled={!verified || disabled || action.disabled}
          onClick={confirm}
        >
          {t("confirm")}
        </button>
      </footer>
    </Modal>
  )
}

const pageSize = 100
function AffectedRuns({ ids }: { ids: string[] }) {
  const { t } = useLocale()
  const [start, move] = useState(0)
  const end = Math.min(start + pageSize, ids.length)
  const last = Math.floor((ids.length - 1) / pageSize) * pageSize
  const list = useRef<HTMLOListElement>(null)
  function navigate(index: number) {
    move(index)
    if (list.current) {
      list.current.scrollTop = 0
      list.current.focus()
    }
  }
  return (
    <>
      {last > 0 && (
        <nav className="row run-pages" aria-label={t("affected")}>
          <div className="inline">
            <Tool
              label={t("previousPage")}
              icon="back"
              disabled={!start}
              onClick={() => navigate(start - pageSize)}
            />
            <span aria-live="polite">
              {t("drainRange", { first: start + 1, last: end, total: ids.length })}
            </span>
            <Tool
              label={t("nextPage")}
              icon="chev"
              disabled={start === last}
              onClick={() => navigate(end)}
            />
          </div>
          {last > pageSize && (
            <div className="inline">
              <button type="button" disabled={!start} onClick={() => navigate(0)}>
                {t("firstPage")}
              </button>
              <button type="button" disabled={start === last} onClick={() => navigate(last)}>
                {t("lastPage")}
              </button>
            </div>
          )}
        </nav>
      )}
      <ol
        className="node-drain-runs"
        aria-label={t("affected")}
        start={start + 1}
        ref={list}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: The independently scrolling list must accept keyboard input.
        tabIndex={0}
      >
        {ids.slice(start, end).map((id) => (
          <li key={id}>
            <code>{id}</code>
          </li>
        ))}
      </ol>
    </>
  )
}
