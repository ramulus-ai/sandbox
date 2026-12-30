<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Sandbox Workbench

The Web entry point supplies the origin, transport and locale through `mountWorkbench`. Its return value tears down the React root. One Workbench adapts to wide, docked, sheet and mobile layouts. Keep domain decisions in the service. The UI uses only the public [SDK](../../sdk/typescript/README.md) and scoped team management endpoints.

## State and lifecycle

- The SDK owns reads, in-flight deduplication, invalidation, event cursors and operation recovery. The Workbench uses a fresh Zustand store for each authenticated standalone session. Keep drafts, terminal text and submitted commands in memory. Confirm before abandoning a draft.
- A standalone deep link missing from a warm workspace list revalidates that list once. Refresh jobs when the server confirms the workspace and the user still has it open. Reuse cached entries for known links. A device limited to one volume reads only its assigned workspace.
- Local storage contains language and theme selections. Optional tab storage can remember a device credential and scoped navigation. Administrative credentials never use that option. Pending receipt references exclude input, terminal contents and response secrets. Logout discards the live client. A server, project or credential change must create a new scope.
- An accepted operation, completed job, released writer and verified backup have separate states. Keep an uncertain request attached to its key. Confirm that key before starting another intent. Never automatically resend input or attempt to retrieve a one-time secret again.
- Standalone administrator settings read checkpoint status from the shared usage projection. Use the freshest successful server or usage reading for the backup directory. Show workspace error counts separately. Keep the last verified service point visible to the second after an unsuccessful copy and mark stale data if refresh fails. Explain that saves made during copying fall outside that recovery point. Keep the job admission indicator separate from file availability. Start and retain whole-service backups through the [local operator workflow](../../deploy/README.md#request-a-checkpoint-without-restarting-the-service).
- Team sessions use same-origin cookies and CSRF headers. A role or authorization revision changes the projection. Project views subscribe through the SDK. Management requests use scoped schemas in `src/features/team`. Platform recovery decisions remain in the separate [operator workflow](../../deploy/team-operator.md).

### Device sessions and terminal recovery

- A standalone device with a known expiration leaves the Workbench when its grant runs out, including while offline. Check elapsed time and wall time on return from the background. A sign-out from a second tab also applies to a matching login or restoration still awaiting its first response. Older servers without an expiration time need an online access check.
- Keep each job's line draft, output decoder and send lock in its authenticated session. Retain up to eight recent buffers, protecting unsent drafts and active submissions from eviction. The only persistent recovery data is the scoped receipt reference. A new tab or identity must never receive command text from recovery storage.
- A blank first submission attaches the existing job shell. Count the final newline toward the 4,096-byte limit. Preview multiline input. After a lost response, look up the original receipt and verify the action and job before clearing the draft. Success means queued. Rejection allows editing. Unknown or interrupted results stay locked until checked or explicitly discarded. Discarding a draft leaves its unresolved receipt in Activity. Never replay terminal input.
- Continue reading from the applied byte cursor. Preserve a reader's scroll position while they review prior output. Follow the end through resizes if already there. The line terminal announces a recent excerpt only on request. In the interactive terminal, Input focuses the emulator, Shift+Tab leaves it and Output opens a read-only snapshot. Pending paste decisions belong to one attachment. A disconnect or output gap cancels them.
- Exercise these paths with the [job report](src/model/job-status.test.tsx), [interactive terminal](src/features/terminal/Tty.test.tsx) and [login](src/model/login.test.tsx) tests. Also check the embedded application against a real guest. Interrupt a response after admission, compare the original receipt with actual shell output, and verify the keyboard controls in both orientations. Browser emulation cannot establish physical keyboard, IME or screen reader results.

### Team session and node review

Pin same-origin API and SDK requests to the current browser session. Remember the selected project only for that credential in tab storage. While the tab is visible, read the project directory every four seconds without overlapping polls. Publish only complete, validated pages. Abandon obsolete requests on reconnect. A temporary outage keeps the last verified view and the in-memory command draft, shows the verification time and pauses writes. A denial or changed scope removes the old view. Enforce the shorter of the server's remaining lifetime and fifteen minutes from request start. Check again on visibility and page restoration, even offline.

The command field accepts Control+Enter or Command+Enter outside composition. Suppress repeated and trailing IME submission keys. Use one polite status for the latest acknowledged action. Keep the highest observed revision across history pages and describe each cancel button with its run ID.

The operator dialog fetches `nodes/{id}/impact` before confirmation. Render at most 100 IDs at once. A stale or incomplete review, a shared pool, a disconnect or a pending receipt blocks confirmation. Require an explicit refresh and a new decision after a revision conflict. A draining node reports occupied slots.

### Team cost review

Use one `ledger` request per page. Keep the last confirmed summary in memory for this API instance and date range. Pass its revision on pagination and discard the previous amounts when the server supplies a new version. Render only a result matching the current request. Abort obsolete reads. Retry a failed page with the same cursor and a fresh summary. A new date search returns to page one. Focus the page heading after navigation and render large ID lists on demand.

The cost view labels workspace volumes, snapshots and replicas in GiB-hours. Small nonzero values below 0.1 have their own label. Approximate labels round to tenths below 1,000 GiB-hours and to whole units above that threshold. Expand the row for the meter name and exact byte-milliseconds. The downloaded JSON preserves the [wire quantities](../../deploy/costs.md#exact-storage-quantities) without display formatting. A missing meter, an unsafe number or a noncanonical string invalidates the page. Retry before exporting.

The date picker, posting intervals and recording times all use UTC. The page download contains that page of entries and its full-window summary. Use the [operator export](../../deploy/team-operator.md#export-two-usage-windows) for reconciliations across pages.

## Interface conventions

The visual and layering reference is Ramulus `40d52acf3f010141d7a9eac5258061625661c51e`. This repository owns its own tokens, icons, controls, styles, packages and build. Use shared controls, a capsule for primary actions, circular icon controls, concentric corners, visible focus, localized names, reduced motion and non-color state cues. Keep setup decisions separate from destructive confirmations.

Route by hash. Preserve the work stage when a sheet opens. Check both sides of 720, 860 and 1040 CSS pixels, short landscape, a narrow file pane on a wide screen, coarse touch and browser Back. Keep bottom navigation above the safe area. When a keyboard shortens the screen, place icons beside labels only if the navigation content has at least 420 CSS pixels. Exercise English and Chinese at 320 and 390 pixels and on both sides of that container threshold. Check that all four targets remain reachable without splitting a label. Lists through 200 entries render directly. Longer directories use TanStack Virtual. Load CodeMirror and its language extension only on edit, and xterm only for a requested PTY. Keep read-only, line terminal and classic paths working with missing capabilities.

Run `pnpm --filter @sandbox/workbench-ui test` after building the SDK. Tests use production components with Vitest, Testing Library and happy-dom. Exercise the built [browser entry](../../apps/web/README.md) separately with real services, disconnections and authorization changes. Check keyboard focus, composition, assistive technology, contrast, zoom, rotation, themes and both locales on the deployment's supported browsers.

Team run submissions and cancellations use the public SDK queue with the active project, authorization revision and CSRF token. A lost write retains only the receipt key in scoped tab storage. A revision conflict requires an explicit decision against the updated run. The run list uses server timestamps for queue and execution duration. A cancellation before dispatch shows only queue time. Unconfirmed duration stays visibly unresolved. Verify both sides of the 760 CSS pixel stage breakpoint with English and Chinese text.

The team run list shows a localized placement reason and the server's deadline while waiting. Show cancellation only when the role and run allow it. Treat unknown reason codes as pending assignment. History uses the authorized cursor and paged SDK subscription. Check a mixed-role user, an interrupted page read, a changing revision beyond the first 100 items and navigation back to the newest page. The refresh button reopens the project feed while retaining the command draft.
