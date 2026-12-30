// SPDX-License-Identifier: AGPL-3.0-only
export type View = "files" | "runs" | "terminal" | "backups"
export type Page = "workspaces" | "jobs" | "backups" | "activity" | "settings"
export type Route = { page: Page; workspace?: string; view?: View; job?: string; invalid?: boolean }
export function parseRoute(hash: string): Route {
  const invalid = { page: "workspaces", invalid: true } as const
  if (!hash || hash === "#/") return { page: "workspaces" }
  if (!hash.startsWith("#/")) return invalid
  try {
    const parts = hash.slice(2).split("/").map(decodeURIComponent)
    const [page, id, view] = parts
    if (
      parts.length === 1 &&
      page &&
      ["workspaces", "jobs", "backups", "activity", "settings"].includes(page)
    )
      return { page: page as Page }
    if (!id || id === "." || id === ".." || /[/\\?#\s\p{Cc}]/u.test(id)) return invalid
    if (page === "jobs" && parts.length === 2) return { page, job: id }
    if (
      page === "w" &&
      parts.length === 3 &&
      view &&
      ["files", "runs", "terminal", "backups"].includes(view)
    )
      return { page: "workspaces", workspace: id, view: view as View }
    return invalid
  } catch {
    return invalid
  }
}
export function workspace(id: string, view: View = "files") {
  return "#/w/" + encodeURIComponent(id) + "/" + view
}
export function jobLink(id: string) {
  return "#/jobs/" + encodeURIComponent(id)
}
export function tier(width: number, height: number) {
  if (width < 720 || (width <= 900 && height <= 500)) return "mobile"
  if (width < 860) return "sheet"
  if (width < 1040) return "dock"
  return "wide"
}
