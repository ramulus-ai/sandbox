// SPDX-License-Identifier: AGPL-3.0-only
try {
  const value = localStorage.getItem("sandbox.theme")
  if (value === "light" || value === "dark") document.documentElement.dataset.theme = value
} catch {
  // Privacy mode uses the system palette.
}
