// SPDX-License-Identifier: AGPL-3.0-only

import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete"
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands"
import { HighlightStyle, LanguageDescription, syntaxHighlighting } from "@codemirror/language"
import { languages } from "@codemirror/language-data"
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search"
import { Compartment, EditorState } from "@codemirror/state"
import { EditorView, highlightActiveLine, keymap, lineNumbers } from "@codemirror/view"
import { tags } from "@lezer/highlight"
import { useEffect, useRef, useState } from "react"
import { useInfo, useSession } from "../../model/context.tsx"
import { download, useLocale } from "../../model/locale.tsx"
import type { Draft } from "../../model/session.ts"
import { Modal, useAction } from "../../ui/Controls.tsx"
import { watchCaret } from "./anchor.ts"
import { changedLines, decode } from "./tree.ts"

const colors = HighlightStyle.define([
  { tag: [tags.keyword, tags.operator], color: "var(--accent)" },
  { tag: tags.string, color: "var(--warn)" },
  { tag: tags.number, color: "var(--blue)" },
  { tag: tags.comment, color: "var(--muted)", fontStyle: "italic" },
])
function palette(dark: boolean) {
  return EditorView.theme(
    {
      "&": { color: "var(--ink)", backgroundColor: "var(--surface)", height: "100%" },
      ".cm-scroller": { overflow: "auto" },
      ".cm-gutters": { background: "var(--pane)", color: "var(--muted)" },
      ".cm-activeLine": { background: "var(--selected)" },
    },
    { dark },
  )
}
export default function Editor({ draft: d }: { draft: Draft }) {
  const { store, client, active } = useSession()
  const { t, theme } = useLocale()
  const node = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | undefined>(undefined)
  const [style] = useState(() => new Compartment())
  const [position, set] = useState({ line: 1, col: 1 })
  const [dialog, show] = useState<"compare" | "saveAs" | "reload" | null>(null)
  const [base, compare] = useState(d.original)
  const [path, rename] = useState(d.path)
  const { act, pending, disabled, message } = useAction()
  const dirty = d.text !== d.original
  const revisions = useInfo().features.includes("file-revisions")
  const save = useRef(() => {})
  save.current = () => {
    if (!dirty || disabled || !revisions) return
    void act(async () => {
      const result = await client.writeFile(d.volumeId, d.path, new Blob([d.text]), d.etag)
      const next = store.getState().draft
      if (active() && next?.etag === d.etag && next.path === d.path && next.volumeId === d.volumeId)
        store.setState({ draft: { ...next, original: d.text, etag: result.etag } })
    })
  }
  useEffect(() => {
    const parent = node.current
    const draft = store.getState().draft
    if (!parent || !draft) return
    const language = new Compartment()
    const nonce = document.querySelector<HTMLMetaElement>("meta[name=csp-nonce]")?.nonce ?? ""
    const editor = new EditorView({
      parent,
      state: EditorState.create({
        doc: draft.text,
        ...(draft.selection ? { selection: draft.selection } : {}),
        extensions: [
          ...(draft.text.includes("\r\n") && !/(^|[^\r])\n/.test(draft.text)
            ? [EditorState.lineSeparator.of("\r\n")]
            : []),
          EditorView.cspNonce.of(nonce),
          EditorView.contentAttributes.of({ "aria-label": draft.path, "aria-multiline": "true" }),
          style.of(palette(false)),
          lineNumbers(),
          highlightActiveLine(),
          history(),
          closeBrackets(),
          highlightSelectionMatches(),
          language.of([]),
          syntaxHighlighting(colors),
          keymap.of([
            {
              key: "Mod-s",
              run: () => {
                save.current()
                return true
              },
            },
            ...closeBracketsKeymap,
            ...defaultKeymap,
            ...historyKeymap,
            ...searchKeymap,
          ]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              const current = store.getState().draft
              if (current?.path === draft.path && current.volumeId === draft.volumeId)
                store.setState({ draft: { ...current, text: update.state.sliceDoc() } })
            }
            if (update.selectionSet || update.docChanged) {
              const head = update.state.selection.main.head
              const line = update.state.doc.lineAt(head)
              set({ line: line.number, col: head - line.from + 1 })
            }
          }),
        ],
      }),
    })
    const stopWatching = watchCaret(editor)
    view.current = editor
    const { head } = editor.state.selection.main
    const line = editor.state.doc.lineAt(head)
    set({ line: line.number, col: head - line.from + 1 })
    if (draft.selection) editor.dispatch({ scrollIntoView: true })
    const description = LanguageDescription.matchFilename(languages, draft.path)
    void description
      ?.load()
      .then((support) => {
        if (view.current === editor) editor.dispatch({ effects: language.reconfigure(support) })
      })
      .catch(() => {
        /* plain text remains usable */
      })
    return () => {
      // Closing the route destroys this component. Keep the range with
      // the in-memory document only, never with an older or replaced draft.
      const current = store.getState().draft
      if (
        current?.path === draft.path &&
        current.volumeId === draft.volumeId &&
        current.text === editor.state.sliceDoc()
      ) {
        const { anchor, head } = editor.state.selection.main
        store.setState({ draft: { ...current, selection: { anchor, head } } })
      }
      view.current = undefined
      stopWatching()
      editor.destroy()
    }
  }, [store, style])
  useEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)")
    const apply = () =>
      view.current?.dispatch({
        effects: style.reconfigure(palette(theme === "dark" || (theme === "system" && media.matches))),
      })
    apply()
    media.addEventListener("change", apply)
    return () => media.removeEventListener("change", apply)
  }, [theme, style])
  const diff = dialog === "compare" ? changedLines(base, d.text) : null
  return (
    <>
      <div className="editor" ref={node} />
      <small>
        {t("position", position)} · {t(dirty ? "unsaved" : "saved")}
      </small>
      <div className="inline">
        <button
          type="button"
          disabled={disabled || !dirty || !revisions}
          className="primary"
          onClick={() => save.current()}
        >
          {t("save")}
        </button>
        <button
          type="button"
          disabled={disabled || !revisions}
          onClick={() =>
            void act(async () => {
              const result = await client.readFile(d.volumeId, d.path)
              const text = await decode(result.blob)
              if (text === undefined) throw Error()
              compare(text)
              show("compare")
            })
          }
        >
          {t("compare")}
        </button>
        <button type="button" disabled={disabled || !revisions} onClick={() => show("saveAs")}>
          {t("saveAs")}
        </button>
        <button
          type="button"
          onClick={() => download(new Blob([d.text]), d.path.split("/").at(-1) ?? "draft")}
        >
          {t("download")}
        </button>
        <button
          type="button"
          onClick={() => (dirty ? show("reload") : store.setState({ draft: undefined }))}
        >
          {t(dirty ? "reload" : "close")}
        </button>
      </div>
      {!revisions && !dialog && (
        <p role="status" className="warning">
          {t("draftLocal")}
        </p>
      )}
      {!dialog && message}
      {dialog && (
        <Modal title={t(dialog)} locked={pending} close={() => show(null)}>
          {diff ? (
            <>
              <h3>{t("original")}</h3>
              <pre className="minus">{diff.removed.join("\n")}</pre>
              <h3>{t("draft")}</h3>
              <pre className="plus">{diff.added.join("\n")}</pre>
            </>
          ) : dialog === "saveAs" ? (
            <>
              <label>
                {t("path")}
                <input required value={path} onChange={(e) => rename(e.target.value)} />
              </label>
              <button
                type="button"
                disabled={disabled || !revisions || !path || path === d.path}
                onClick={() =>
                  void act(async () => {
                    await client.writeFile(d.volumeId, path, new Blob([d.text]), null)
                    if (active()) store.setState({ file: d.volumeId + "/" + path, draft: undefined })
                    show(null)
                  })
                }
              >
                {t("saveAs")}
              </button>
            </>
          ) : (
            <>
              <p>{t("reset")}</p>
              <button
                type="button"
                className="danger"
                onClick={() => store.setState({ draft: undefined })}
              >
                {t("discard")}
              </button>
            </>
          )}
          {!revisions && dialog === "saveAs" && (
            <p role="status" className="warning">
              {t("draftLocal")}
            </p>
          )}
          {message}
        </Modal>
      )}
    </>
  )
}
