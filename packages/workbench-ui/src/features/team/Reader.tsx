// SPDX-License-Identifier: AGPL-3.0-only
import type { FileEntry, SandboxClient, Volume } from "@sandbox/sdk"
import { useCallback, useState } from "react"
import { download, useLocale } from "../../model/locale.tsx"
import { Loading, Modal, Status } from "../../ui/Controls.tsx"
import { decode } from "../files/tree.ts"
import type { Project } from "./api.ts"
import { LoadError, useRead } from "./Read.tsx"

type Scope = { client: SandboxClient; project: Project; retry: () => void }
export function Reader({ client, project, retry }: Scope) {
  const { t, date } = useLocale()
  const [id, select] = useState("")
  const volumes = useRead(
    useCallback((signal) => client.volumes({ signal, force: true }), [client]),
    project.projectId,
  )
  if (!volumes) return <Loading />
  if (!volumes.data) return <LoadError error={volumes.error} retry={retry} />
  const current = volumes.data.find((v) => v.id === id)
  return (
    <section className="stack">
      <div className="row">
        <h2>{t("workspaces")}</h2>
        <span>{t("projectReader")}</span>
      </div>
      {current ? (
        <>
          <button type="button" onClick={() => select("")}>
            {t("back")}
          </button>
          <WorkspaceCopy key={id} client={client} project={project} volume={current} retry={retry} />
        </>
      ) : volumes.data.length ? (
        volumes.data.map((v) => (
          <button type="button" className="item" key={v.id} onClick={() => select(v.id)}>
            <span className="grow">
              <strong>{v.name}</strong>
              <small>
                {v.id} · {date(v.createdAt)}
              </small>
            </span>
            <Status value={v.state} />
          </button>
        ))
      ) : (
        <p>{t("empty")}</p>
      )}
    </section>
  )
}
function WorkspaceCopy({ client, project: p, volume: v, retry }: Scope & { volume: Volume }) {
  const { t, date } = useLocale()
  const files = p.permissions.includes("files:read") && p.volumeIds.includes(v.id)
  const jobs = p.permissions.includes("runs:read")
  const [tab, show] = useState<"files" | "jobs" | "backups">(files ? "files" : "backups")
  const [report, inspect] = useState("")
  const result = useRead(
    useCallback(
      async (signal) => {
        const options = { signal, force: true }
        if (tab === "files" && files) return { files: await client.files(v.id, options) }
        if (tab === "jobs" && jobs)
          return { jobs: (await client.jobs(options)).filter((j) => j.volumeId === v.id) }
        return { backups: (await client.snapshots(options)).filter((s) => s.volumeId === v.id) }
      },
      [tab, files, jobs, client, v.id],
    ),
    tab,
  )
  const data = result?.data
  return (
    <>
      <div className="row">
        <h3>{v.name}</h3>
        <Status value={v.state} />
      </div>
      <code>{v.id}</code>
      <div className="inline">
        {(["files", "jobs", "backups"] as const)
          .filter((k) => (k === "files" ? files : k === "jobs" ? jobs : true))
          .map((k) => (
            <button key={k} type="button" aria-pressed={k === tab} onClick={() => show(k)}>
              {t(k)}
            </button>
          ))}
      </div>
      {!result ? (
        <Loading />
      ) : !data ? (
        <LoadError error={result.error} retry={retry} />
      ) : data.files ? (
        <FileList client={client} id={v.id} list={data.files} />
      ) : data.jobs?.length ? (
        data.jobs.map((j) => (
          <div className="item" key={j.id}>
            <span className="grow">
              {date(j.createdAt)}
              <small>{j.id}</small>
            </span>
            <Status value={j.state} />
            {files && (
              <button type="button" onClick={() => inspect(j.id)}>
                {t("report")}
              </button>
            )}
          </div>
        ))
      ) : data.backups?.length ? (
        data.backups.map((s) => (
          <div className="item" key={s.id}>
            <span>{date(s.createdAt)}</span>
            <code>{s.id}</code>
          </div>
        ))
      ) : (
        <p>{t("empty")}</p>
      )}
      {files && report && (
        <Modal title={t("report")} close={() => inspect("")}>
          <Report client={client} job={report} volume={v.id} />
        </Modal>
      )}
    </>
  )
}
function Report({ client, job, volume }: { client: SandboxClient; job: string; volume: string }) {
  const { t } = useLocale()
  const [revision, reload] = useState(0)
  const retry = () => reload(revision + 1)
  const result = useRead(
    useCallback((signal) => client.job(job, { signal, force: true }), [client, job]),
    job + revision,
  )
  if (!result) return <Loading />
  if (!result.data) return <LoadError error={result.error} retry={retry} />
  const j = result.data
  if (j.volumeId !== volume) return <p role="alert">{t("scopeChanged")}</p>
  return (
    <>
      <Status value={j.state} />
      <code>{j.id}</code>
      {j.state !== "running" && <span>{t(j.cleanup ? "cleanup" : "cleanupPending")}</span>}
      {j.finishedAt && (
        <span>
          {t("exit")} · {j.exitCode}
        </span>
      )}
      {j.truncated && <p>{t("truncated")}</p>}
      <pre>{j.stdout || t("noOutput")}</pre>
      {j.stderr && <pre>{j.stderr}</pre>}
    </>
  )
}
function FileList({ client, id, list }: { client: SandboxClient; id: string; list: FileEntry[] }) {
  const { t, bytes } = useLocale()
  const [search, filter] = useState("")
  const [file, select] = useState<FileEntry>()
  const [limit, more] = useState(50)
  const rows = list.filter((f) => f.path.toLowerCase().includes(search.trim().toLowerCase()))
  return (
    <>
      <input
        type="search"
        aria-label={t("search")}
        placeholder={t("search")}
        value={search}
        onChange={(e) => {
          filter(e.target.value)
          more(50)
        }}
      />
      {rows.slice(0, limit).map((f) => (
        <button type="button" className="item" key={f.path} onClick={() => select(f)}>
          <span className="ellipsis grow" title={f.path}>
            {f.path}
          </span>
          <small>{bytes(f.size)}</small>
        </button>
      ))}
      {!rows.length && <p>{t("empty")}</p>}
      {rows.length > limit && (
        <button type="button" onClick={() => more(limit + 50)}>
          {t("more")}
        </button>
      )}
      {file && (
        <Modal title={file.path} close={() => select(undefined)}>
          <ReadFile client={client} id={id} file={file} />
        </Modal>
      )}
    </>
  )
}
function ReadFile({ client, id, file }: { client: SandboxClient; id: string; file: FileEntry }) {
  const { t } = useLocale()
  const [revision, reload] = useState(0)
  const result = useRead(
    useCallback(
      async (signal) => {
        const blob = await client.download(id, file.path, { signal })
        if (blob.size !== file.size) throw { code: "precondition_failed" }
        return { blob, text: await decode(blob) }
      },
      [client, file, id],
    ),
    String(revision),
  )
  if (!result) return <Loading />
  if (!result.data) return <LoadError error={result.error} retry={() => reload(revision + 1)} />
  const { blob, text } = result.data
  return (
    <>
      {text === undefined ? <p>{t("binary")}</p> : <pre>{text}</pre>}
      <button type="button" onClick={() => download(blob, file.path.split("/").at(-1) ?? "file")}>
        {t("download")}
      </button>
    </>
  )
}
