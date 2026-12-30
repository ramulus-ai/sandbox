// SPDX-License-Identifier: AGPL-3.0-only
const paths = {
  leaf: "M4 16C2 8 10 5 20 3c1 12-3 19-12 16M3 22 15 10M9 16l1-6m2 3 5-1",
  workspaces: "M3 7l9-5 9 5-9 5zM3 7v10l9 5 9-5V7M12 12v10",
  jobs: "M4 4h16v16H4zM8 9l3 3-3 3m5 0h3",
  backups: "M3 10a9 9 0 1 1 2 8M3 4v6h6m3-3v6l4 2",
  activity: "M2 12h5l3-8 4 16 3-8h5",
  settings:
    "M4 7h6m5 0h5M4 17h10m5 0h1M10 7a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0m4 10a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0",
  files: "M3 5h7l2 3h9v12H3zM3 11h18",
  file: "M6 3h8l5 5v13H6zM14 3v6h5M9 13h6m-6 4h4",
  search: "M16 16l5 5M3 10a7 7 0 1 0 14 0 7 7 0 1 0-14 0",
  plus: "M5 12h14M12 5v14",
  close: "M6 6l12 12M18 6 6 18",
  back: "M20 12H4m7-7-7 7 7 7",
  chev: "M9 5l7 7-7 7",
  run: "M7 4l12 8-12 8z",
  stop: "M5 5h14v14H5z",
  upload: "M12 16V3M6 9l6-6 6 6M4 15v5h16v-5",
  download: "M12 3v13m-6-6 6 6 6-6M4 16v5h16v-5",
  details: "M3 5h18v14H3zM15 5v14",
  list: "M3 5h18v14H3zM9 5v14",
  check: "M4 13l5 5L20 6",
  expand: "M4 10V5a1 1 0 0 1 1-1h5m4 0h5a1 1 0 0 1 1 1v5m0 4v5a1 1 0 0 1-1 1h-5m-4 0H5a1 1 0 0 1-1-1v-5",
  contract: "M9 4v5H4m11-5v5h5M9 20v-5H4m11 5v-5h5",
  keyboard: "M3 4h18v12H3zM6 8h.5m3 0h.5m3 0h.5m3 0h.5M8 12h8M9 19l3 2 3-2",
  lock: "M6 10h12v11H6zm2 0V7a4 4 0 0 1 8 0v3m-4 4v3",
  menu: "M5 12h.1m6.9 0h.1m6.9 0h.1",
  sun: "M7 12a5 5 0 1 0 10 0 5 5 0 1 0-10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1",
  copy: "M8 8h12v13H8zM4 16V3h12",
  edit: "M4 16 17 3l4 4L8 20l-5 1zM14 6l4 4",
}
export type IconName = keyof typeof paths
export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={name === "menu" ? 4 : 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  )
}
export function Brand() {
  return (
    <span className="brand" aria-hidden="true">
      <Icon name="leaf" size={25} />
    </span>
  )
}
