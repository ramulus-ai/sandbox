// SPDX-License-Identifier: AGPL-3.0-only
import { mountWorkbench } from "@sandbox/workbench-ui"
import "@sandbox/workbench-ui/styles.css"
import { loadLocale } from "@sandbox/i18n"

const node = document.getElementById("app")
if (node) {
  const locale = await loadLocale()
  const unmount = mountWorkbench(node, {
    locale,
    origin: location.origin,
    fetch: window.fetch.bind(window),
  })
  if (import.meta.hot) import.meta.hot.dispose(unmount)
}
