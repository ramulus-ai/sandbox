// SPDX-License-Identifier: AGPL-3.0-only

import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"
export default defineConfig({
  base: "/static/ui/",
  plugins: [
    react(),
    {
      name: "sandbox-xterm-styles",
      enforce: "pre",
      transform(source, id) {
        if (!id.endsWith("/@xterm/xterm/lib/xterm.mjs")) return
        // xterm 6 creates its viewport style outside documentOverride. Bind all
        // three style nodes to the page nonce before insertion, and apply the
        // renderer's own cell decorations via CSSOM instead of HTML attributes.
        let styles = 0
        const patched = source
          .replace(/([\w$.]+)\.createElement\("style"\)/g, (_match, doc) => {
            styles++
            return (
              "Object.assign(" +
              doc +
              '.createElement("style"),{nonce:document.querySelector("meta[name=csp-nonce]").nonce})'
            )
          })
          .replace(
            /(\w+)\.setAttribute\("style",[^)]*getAttribute\("style"\)[^)]*?\)/g,
            '$1.style.cssText+=";"+e',
          )
        if (
          styles !== 3 ||
          patched.includes('.setAttribute("style",') ||
          !source.includes('_addStyle(t,e){t.setAttribute("style",')
        )
          throw Error("Review xterm runtime styles before changing the pinned version")
        return { code: patched, map: null }
      },
    },
  ],
  optimizeDeps: { exclude: ["@xterm/xterm"] },
  server: {
    host: "127.0.0.1",
    proxy: { "/v1/": "http://127.0.0.1:7460", "/source.tar.gz": "http://127.0.0.1:7460" },
  },
  build: {
    target: "es2023",
    outDir: "../../internal/web/ui",
    assetsDir: "assets",
    emptyOutDir: true,
    manifest: true,
    cssCodeSplit: true,
    rollupOptions: {
      output: {
        banner: "/*! Ramulus Sandbox · AGPL-3.0-only · See THIRD_PARTY_NOTICES.md */",
        manualChunks(id) {
          if (/\/node_modules\/(react|react-dom|scheduler)\//.test(id)) return "react"
          if (id.includes("/node_modules/@xterm/")) return "xterm"
        },
      },
    },
  },
})
