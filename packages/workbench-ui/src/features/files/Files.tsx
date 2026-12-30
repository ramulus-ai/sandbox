// SPDX-License-Identifier: AGPL-3.0-only

import { type FileEntry, uploadLimit, type Volume } from "@sandbox/sdk"
import { useEffect, useMemo, useRef, useState } from "react"
import { Result, useData, useDialog, useInfo, useSession, useUI } from "../../model/context.tsx"
import { describe, download, useLocale } from "../../model/locale.tsx"
import { jobLink } from "../../shell/routes.ts"
import {
  Copy,
  Loading,
  lazy,
  Modal,
  Panel,
  plainKey,
  Status,
  Toggle,
  Tool,
  useAction,
} from "../../ui/Controls.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { useRowAnchor } from "./anchor.ts"
import { decode, entries } from "./tree.ts"

const Virtual = lazy(() => import("./Virtual.tsx"))
const Editor = lazy(() => import("./Editor.tsx"))
export default function Files({ volume }: { volume: Volume }) {
  const query = useData(["files", volume.id])
  return <Result query={query}>{(files) => <Directory files={files} id={volume.id} />}</Result>
}
function Directory({ files, id }: { files: FileEntry[]; id: string }) {
  const { t, bytes } = useLocale()
  const { store } = useSession()
  const open = useDialog()
  const info = useInfo()
  const initial = store.getState().directories.get(id)
  const [dir, move] = useState(initial?.dir ?? "")
  const [filter, search] = useState(initial?.filter ?? "")
  const selected = useUI((s) => s.file)
  const [upload, show] = useState(false)
  const [focus, aim] = useState<{ path: string }>()
  const scroll = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const rows = useMemo(() => entries(files, dir, filter), [files, dir, filter])
  useEffect(() => {
    store.getState().directories.set(id, { dir, filter })
  }, [dir, filter, id, store])
  const latest = useData("jobs").data?.find((j) => j.volumeId === id)
  const prefix = id + "/"
  const value = files.find((f) => prefix + f.path === selected)
  const selectedIndex = rows.findIndex((row) => row.file === value)
  const keys = useMemo(() => rows.map((item) => item.file.path), [rows])
  const focused = focus ? keys.indexOf(focus.path) : -1
  const anchor = focused < 0 ? selectedIndex : focused
  const target = focused < 0 ? undefined : focus
  useEffect(() => {
    function entered(e: FocusEvent) {
      if (
        e.target instanceof Element &&
        (!list.current?.contains(e.target) || !e.target.matches("[data-row]"))
      )
        aim(undefined)
    }
    document.addEventListener("focusin", entered)
    return () => document.removeEventListener("focusin", entered)
  }, [])
  useRowAnchor(scroll, rows.length > 200 ? -1 : anchor, target)
  function select(path?: string) {
    aim((old) => (old?.path === path ? old : undefined))
    store.setState({ file: path === undefined ? undefined : prefix + path })
  }
  function closePreview() {
    // Use the file identity after a resize or reordering. The list can be
    // hidden until the preview closes, so let the row anchor reveal it.
    const path = value?.path
    select()
    if (path && selectedIndex >= 0) aim({ path })
  }
  function visit(directory: string) {
    move(directory)
    select()
    search("")
    aim(undefined)
  }
  function row(i: number) {
    const item = rows[i]
    if (!item) return null
    return (
      <button
        type="button"
        key={item.file.path}
        data-row={i}
        onFocus={() => aim((old) => (old?.path === item.file.path ? old : { path: item.file.path }))}
        onKeyDown={(e) => {
          if (!plainKey(e.nativeEvent) || !(e.target instanceof HTMLButtonElement)) return
          const i = Number(e.target.dataset.row)
          const item = rows[i]
          if (e.key === "ArrowLeft" && dir) visit(dir.split("/").slice(0, -1).join("/"))
          else if (e.key === "ArrowRight" && item?.folder) visit(item.file.path)
          else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
            e.preventDefault()
            const next =
              e.key === "Home"
                ? 0
                : e.key === "End"
                  ? rows.length - 1
                  : Math.min(rows.length - 1, Math.max(0, i + (e.key === "ArrowDown" ? 1 : -1)))
            const path = keys[next]
            if (path) aim({ path })
            list.current?.querySelector<HTMLElement>('[data-row="' + next + '"]')?.focus()
          }
        }}
        aria-pressed={item.file === value}
        className="file-row"
        title={item.file.path}
        onClick={() => (item.folder ? visit(item.file.path) : select(item.file.path))}
      >
        <Icon name={item.folder ? "files" : "file"} />
        <span className="ellipsis grow">{item.name}</span>
        {item.folder ? <Icon name="chev" /> : <small>{bytes(item.file.size)}</small>}
      </button>
    )
  }
  return (
    <div className="files-view">
      <div className="row file-bar">
        <div className="inline crumbs">
          <button type="button" className="plain" onClick={() => visit("")}>
            {t("home")}
          </button>
          {dir.length > 0 &&
            dir.split("/").map((name, i) => (
              <button
                type="button"
                key={dir
                  .split("/")
                  .slice(0, i + 1)
                  .join("/")}
                className="plain"
                onClick={() =>
                  visit(
                    dir
                      .split("/")
                      .slice(0, i + 1)
                      .join("/"),
                  )
                }
              >
                <Icon name="chev" />
                {name}
              </button>
            ))}
        </div>
        <button type="button" onClick={() => show(true)}>
          <Icon name="upload" />
          {t("upload")}
        </button>
      </div>
      {files.length ? (
        <div className="file-panes" data-open={!!value}>
          <div className="file-list" ref={list}>
            <div className="search">
              <Icon name="search" />
              <input
                type="search"
                aria-label={t("search")}
                placeholder={t("search")}
                value={filter}
                onChange={(e) => {
                  search(e.target.value)
                  aim(undefined)
                }}
              />
            </div>
            <div className="scroll" ref={scroll}>
              {rows.length > 200 ? (
                <Panel>
                  <Virtual keys={keys} render={row} anchor={anchor} focus={target} />
                </Panel>
              ) : (
                rows.map((_, i) => row(i))
              )}
              {!rows.length && (
                <button type="button" onClick={() => search("")}>
                  {t("clear")}
                </button>
              )}
            </div>
          </div>
          {value && <Preview id={id} file={value} key={value.path} close={closePreview} />}
        </div>
      ) : (
        <div className="center">
          <div className="sprout">
            <Icon name="files" size={37} />
          </div>
          <h2>{t("emptyFiles")}</h2>
          <p>{t("emptyFilesTip")}</p>
          <button
            type="button"
            disabled={!info.runnerReady}
            onClick={() => open({ kind: "run", intent: { sample: true, volumeId: id } })}
          >
            <Icon name="run" />
            {t("sample")}
          </button>
        </div>
      )}
      {latest && (
        <a className="latest row" href={jobLink(latest.id)}>
          <span>{t("lastRun")}</span>
          <Status value={latest.state} />
          <Icon name="chev" />
        </a>
      )}
      {upload && <Upload id={id} files={files} dir={dir} close={() => show(false)} select={select} />}
    </div>
  )
}
function Preview({ id, file, close }: { id: string; file: FileEntry; close: () => void }) {
  const { t, bytes } = useLocale()
  const info = useInfo()
  const { client, store } = useSession()
  const revised = info.features.includes("file-revisions")
  const [content, update] = useState<{ text: string | undefined; etag: string }>()
  const [replace, warn] = useState(false)
  const [error, fail] = useState<unknown>()
  const [version, reload] = useState(0)
  const { message, act, disabled } = useAction()
  const draft = useUI((s) => s.draft)
  const editing = draft?.volumeId === id && draft.path === file.path
  const big = file.size > 524288
  useEffect(() => {
    if (big || editing) return
    const ac = new AbortController()
    fail(undefined)
    update(undefined)
    async function load() {
      const body = revised
        ? await client.readFile(id, file.path, { signal: ac.signal })
        : { blob: await client.download(id, file.path, { signal: ac.signal }), etag: "" }
      const text = await decode(body.blob)
      if (!ac.signal.aborted) update({ text, etag: body.etag })
    }
    void load().catch((e) => {
      if (!ac.signal.aborted) fail(e)
    })
    return () => ac.abort()
  }, [file, id, client, big, version, revised, editing])
  function edit(discard = false) {
    if (!content || content.text === undefined || !content.etag) return
    if (draft && draft.original !== draft.text && !discard) {
      warn(true)
      return
    }
    warn(false)
    store.setState({
      draft: {
        volumeId: id,
        path: file.path,
        text: content.text,
        original: content.text,
        etag: content.etag,
      },
    })
  }
  return (
    <section className="file-detail stack">
      <div className="row">
        <Tool label={t("back")} icon="back" onClick={close} />
        <code className="grow">{file.path}</code>
        <Tool
          icon="download"
          label={t("download")}
          disabled={disabled}
          onClick={() =>
            void act(async () =>
              download(await client.download(id, file.path), file.path.split("/").at(-1) ?? "file"),
            )
          }
        />
      </div>
      <div className="inline">
        <small>{bytes(file.size)}</small>
        <Copy text={file.path} />
        {revised && !editing && content?.text !== undefined && (
          <button type="button" onClick={() => edit()}>
            <Icon name="edit" />
            {t("edit")}
          </button>
        )}
      </div>
      {replace && (
        <Modal title={t("unsaved")} close={() => warn(false)}>
          <p>{t("reset")}</p>
          <code>{draft?.path}</code>
          <button type="button" className="danger" onClick={() => edit(true)}>
            {t("discard")}
          </button>
        </Modal>
      )}
      {editing ? (
        <Panel>
          <Editor draft={draft} />
        </Panel>
      ) : error ? (
        <div>
          <p role="alert">{describe(error, t)}</p>
          <button type="button" onClick={() => reload(version + 1)}>
            {t("retry")}
          </button>
        </div>
      ) : big || (content && content.text === undefined) ? (
        <p>{t("binary")}</p>
      ) : content ? (
        <pre className="source">{content.text}</pre>
      ) : (
        <Loading />
      )}
      {message}
    </section>
  )
}
function Upload({
  id,
  files,
  dir,
  close,
  select,
}: {
  id: string
  files: FileEntry[]
  dir: string
  close: () => void
  select: (path: string) => void
}) {
  const { t, bytes, num } = useLocale()
  const { client, active } = useSession()
  const info = useInfo()
  const [file, set] = useState<File>()
  const [path, change] = useState("")
  const [confirmed, approve] = useState(false)
  const revised = info.features.includes("file-revisions")
  const [conditional] = useState(revised)
  const changed = conditional !== revised
  const exists = files.some((v) => v.path === path)
  const [etag, remember] = useState("")
  const { act, message, disabled, pending } = useAction()
  function reset() {
    approve(false)
    remember("")
  }
  return (
    <Modal title={t("upload")} close={close} locked={pending}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault()
          if (!file || changed || pending || (exists && !confirmed) || (revised && exists && !etag))
            return
          void act(async () => {
            if (revised) await client.writeFile(id, path, file, exists ? etag : null)
            else await client.upload(id, path, file)
            if (active()) {
              select(path)
              close()
            }
          })
        }}
      >
        <input
          aria-label={t("upload")}
          type="file"
          required
          disabled={pending}
          onChange={(e) => {
            const value = e.target.files?.[0]
            set(value)
            change(value ? (dir ? dir + "/" : "") + value.name : "")
            reset()
          }}
        />
        <small>
          {file && file.size > uploadLimit ? (
            t("excessBytes", { count: file.size - uploadLimit, size: num(file.size) })
          ) : (
            <>
              {file && bytes(file.size) + " / "}
              {bytes(uploadLimit)}
            </>
          )}
        </small>
        <label>
          {t("uploadPath")}
          <input
            required
            disabled={pending}
            value={path}
            onChange={(e) => {
              change(e.target.value)
              reset()
            }}
          />
        </label>
        {changed ? (
          <p role="alert">{t("uploadChanged")}</p>
        ) : (
          !revised && <p className="warning">{t("legacy")}</p>
        )}
        {!changed && exists && (
          <Toggle
            value={confirmed}
            label={t("overwrite")}
            change={(v) => {
              if (!v) {
                reset()
                return
              }
              void act(async () => {
                if (revised) remember((await client.readFile(id, path)).etag)
                approve(true)
              })
            }}
          />
        )}
        {file && file.size > uploadLimit && <p role="alert">{t("sizeLimit")}</p>}
        {message}
        <button
          type="submit"
          className="primary"
          disabled={disabled || changed || !file || file.size > uploadLimit || (exists && !confirmed)}
        >
          {t("upload")}
        </button>
      </form>
    </Modal>
  )
}
