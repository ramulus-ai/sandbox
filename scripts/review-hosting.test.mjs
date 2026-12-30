// SPDX-License-Identifier: AGPL-3.0-only

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import {
  closeSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { compare, example } from "./compare-costs.mjs"
import { review } from "./review-hosting.mjs"

// Fabricated observations and ephemeral keys exercise the wire format only.
const roles = ["security", "capacity", "recovery", "settlement"]
const keys = Object.fromEntries(roles.map((role) => [role, generateKeyPairSync("ed25519")]))
const start = Date.now() - 80 * 3600000
const at = (minutes) => new Date(start + minutes * 60000).toISOString()
const yes = (names) => Object.fromEntries(names.split(" ").map((name) => [name, true]))
const digest = (data) => createHash("sha256").update(data).digest("hex")
const hash = (obj) => digest(JSON.stringify(obj))
const identity = { organizationId: "org", projectId: "project", currency: "USD" }
const basis = { peakSlots: 6, retentionDays: 7, workloadRef: "mix", region: "r1" }

// Replay the public comparison format with a late correction, a split
// measurement and both a positive and an explicit zero exclusion total.
function settlementExample() {
  const data = example()
  Object.assign(data, identity, { source: "reported" })
  Object.assign(data.basis, basis, { revenueMicros: null })
  for (const [name, d] of Object.entries(data.deployments)) {
    d.pricingRef = `${name}-pricing`
    d.laborRef = `${name}-hours`
    d.latencyRef = `${name}-latency`
  }
  const { windows, entries } = data.ledger
  const shift = start - Date.parse(windows[0].from)
  const move = (date) => new Date(Date.parse(date) + shift).toISOString()
  for (const key of ["unavailableAt", "restoredAt", "recoveryPointAt"])
    data.drill[key] = move(data.drill[key])
  for (const e of entries) for (const key of ["startAt", "endAt", "recordedAt"]) e[key] = move(e[key])
  for (const [i, w] of windows.entries()) {
    w.from = move(w.from)
    w.to = move(w.to)
    w.inventoryRef = `raw${i}`
    w.infrastructureRef = `invoice${i}`
    w.rejectedRef = `exclusions${i}`
    w.successRef = `receipt${i}`
  }
  const unknown = entries.find((e) => e.entryId === "investigate")
  unknown.attemptId = "attempt"
  const proof = { ...unknown, evidence: "journal", recordedAt: at(4321) }
  entries.push(
    { ...proof, entryId: "reverse", disposition: "reversal", reverses: unknown.entryId },
    {
      ...proof,
      entryId: "measured",
      disposition: "confirmed",
      corrects: unknown.entryId,
      endAt: at(2401),
      units: 60000,
      micros: 0,
    },
  )
  // Move one minute out of the aggregate into the measured run.
  entries.find((e) => e.entryId === "run_ms-1").units -= 60000
  windows[1].expectedEntries.push("reverse", "measured")
  return {
    input: data,
    costs: compare(data),
    invoices: windows.map((w) => ({
      from: w.from,
      to: w.to,
      inventory: w.inventoryRef,
      infrastructure: w.infrastructureRef,
      rejected: w.rejectedRef,
      successes: w.successRef,
      sourceIds: w.expectedEntries,
      invoiceMicros: w.infrastructureMicros,
      rejectedMicros: w.expectedRejectedMicros,
      cleanSuccesses: w.successes,
    })),
  }
}
const sample = settlementExample()

function fixture(ctx, change = () => {}, capture) {
  const root = mkdtempSync(join(tmpdir(), "review-"))
  ctx.after(() => rmSync(root, { recursive: true, force: true }))
  const pack = join(root, "pack")
  mkdirSync(pack)
  const path = (name) => join(pack, `${name}.json`)
  const target = join(root, "trusted.json")
  const t = {
    version: 1,
    ...identity,
    ...basis,
    environment: "lab",
    ...(capture ? { origin: capture.origin } : {}),
    generation: "epoch7",
    scopeRef: "pilot",
    revision: "a".repeat(40),
    buildDigest: `sha256:${"b".repeat(64)}`,
    imageDigest: `sha256:${"c".repeat(64)}`,
    domains: ["east", "west"],
    deployment: "zeroWarm",
    since: at(-20),
    expires: at(9000),
    operators: ["operator"],
    contributors: ["author"],
    reviewers: Object.fromEntries(
      roles.map((role) => [
        role,
        { person: role, publicKey: keys[role].publicKey.export({ format: "jwk" }).x },
      ]),
    ),
  }
  const common = (name) => ({
    target: hash(t),
    source: "observed",
    from: at(0),
    to: at(4600),
    operator: "operator",
    commandRef: "command",
    toolVersion: "v1",
    samplesRef: `${name}-trace`,
    risks: [],
    rollbackRef: "rollback",
    failures: [],
    unrun: [],
  })
  const { costs, invoices } = structuredClone(sample)
  const docs = {
    security: {
      ...common("security"),
      openBlockers: 0,
      remediations: [],
      checks: yes(
        "hardwarePerAttempt hostileTenants noWeakFallback imageProvenance hardQuotas networkDenied previewSeparated cacheSeparated tenantStorageSeparated independentBackup independentDeletion encryptedReadback singleUseSecrets revocation hostMaintenance cleanupVerified uncertainReuseDenied oldWriterFenced",
      ),
    },
    capacity: {
      ...common("capacity"),
      to: at(4330),
      workloadRef: "mix",
      nodes: 3,
      organizations: 2,
      backlogGrowing: false,
      unexplainedAtTenMinutes: 0,
      hours: Array.from({ length: 72 }, (_, i) => ({
        from: at(i * 60),
        minSlots: 6,
        total: 1003,
        valid: 1000,
        platformFailures: 0,
        expected: 2,
        injected: 1,
        unknown: 0,
        pendingCleanup: 0,
      })),
    },
    recovery: {
      ...common("recovery"),
      volumeCount: 8,
      volumeMiB: 512,
      receipts: 10000,
      maxWriteGapMs: 60000,
      keyRecoveryRef: "escrow",
      trials: [100, 200, 300].map((m, i) => {
        const point = m - 5
        return {
          catalogSha256: digest(`checkpoint-${i}`),
          writes: Array.from({ length: 5 }, (_, j) => {
            const sha256 = digest(`marker-${i}-${j}`)
            const restored = j === 0 ? sha256 : ""
            return {
              issued: at(point + j - 0.01),
              confirmed: at(point + j),
              readback: at(point + j + 0.01),
              sha256,
              volumeSha256: restored,
              serviceSha256: restored,
            }
          }),
          lost: t.domains[i % 2],
          busy: i === 0,
          spareSlots: 6,
          sustainedSlots: 6,
          loss: at(m),
          point: at(m - 5),
          fenced: at(m + 1),
          volumeReady: at(m + 9),
          serviceReady: at(m + 15),
          rejoined: at(m + 20),
          ...yes(
            "wholeDomainLost cleanReplacement keysRecovered devicesVerified leasesVerified receiptsVerified filesVerified pendingHeld oldWriterDeniedOnReturn newTaskVerified noDuplicateStarts noLostReceipts noDoubleWrites",
          ),
        }
      }),
    },
    settlement: {
      ...common("settlement"),
      sameSourceReviewed: true,
      unexplained: 0,
      reportHash: hash(costs),
      windows: invoices,
    },
    controls: {
      ...common("controls"),
      gates: Object.fromEntries(
        ["admission", "storage", "isolation", "capacity", "recovery", "settlement"].map((gate, i) => [
          gate,
          {
            scopeRef: "pilot",
            stopRef: `stop${i}`,
            resumeRef: `resume${i}`,
            paused: at(i * 5),
            denied: at(i * 5 + 1),
            resumed: at(i * 5 + 2),
            verified: at(i * 5 + 3),
            othersUnchanged: true,
            recoveryAvailable: true,
          },
        ]),
      ),
    },
    costs,
  }
  change(docs, t)
  docs.settlement.reportHash = capture ? digest(capture.bytes) : hash(costs)
  writeFileSync(target, JSON.stringify(t))
  const digests = [hash(t)]
  for (const [name, doc] of Object.entries(docs)) {
    const data = name === "costs" && capture ? capture.bytes : JSON.stringify(doc)
    writeFileSync(path(name), data)
    digests.push(digest(data))
  }
  if (capture?.dir)
    for (const name of ["ledger", "inventory"]) {
      const key = `${name}.ndjson`
      copyFileSync(join(capture.dir, key), join(pack, key))
      digests.push(JSON.parse(capture.bytes).ledger.files[name].sha256)
    }
  for (const role of roles) {
    const person = t.reviewers[role].person,
      signedAt = capture ? new Date().toISOString() : at(4700),
      decision = "reviewed"
    const message = JSON.stringify([
      capture?.dir ? "sandbox-hosting/v2" : "sandbox-hosting/v1",
      ...digests,
      role,
      person,
      signedAt,
      decision,
    ])
    const signature = sign(null, Buffer.from(message), keys[role].privateKey).toString("base64url")
    writeFileSync(
      path(`review-${role}`),
      JSON.stringify({ role, person, signedAt, decision, signature }),
    )
  }
  return { target, pack, path, run: () => review(target, pack) }
}

test("four reviews accept a measured correction and independent exclusions for human review only", (ctx) => {
  const { ledger } = sample.costs
  assert.equal(ledger.sources.find((e) => e.entryId === "investigate").disposition, "unknown")
  assert.ok(ledger.windows[1].reversals.includes("reverse"))
  assert.deepEqual(ledger.combined.unknown, [])
  assert.deepEqual(
    ledger.windows.map((w) => w.rejectedMicros),
    [500, 0],
  )
  assert.deepEqual(fixture(ctx).run(), {
    blockedAt: null,
    evidenceComplete: true,
    operatorDecisionRequired: true,
    signedOff: false,
    hostingEnabled: false,
    billingAuthorized: false,
  })
})

test("signed exclusions are independently checked even when all balance flags are true", (ctx) => {
  for (const change of [
    (_, receipt) => {
      receipt.rejectedMicros++
    },
    (_, receipt) => {
      delete receipt.rejectedMicros
    },
    (_, receipt) => {
      delete receipt.rejected
    },
    (w, receipt) => {
      w.evidence.rejected = receipt.infrastructure
      receipt.rejected = receipt.infrastructure
    },
    (w) => {
      delete w.expectedRejectedMicros
    },
    (w) => {
      w.expectedRejectedMicros++
    },
    (w) => {
      delete w.reconciliation.rejectedDifferenceMicros
    },
    (w) => {
      w.reconciliation.rejectedDifferenceMicros = 1
    },
  ]) {
    const pack = fixture(ctx, ({ costs, settlement }) => {
      change(costs.ledger.windows[1], settlement.windows[1])
    })
    assert.equal(pack.run().blockedAt, "settlement", String(change))
  }
  const changedSource = fixture(ctx, ({ costs }) => {
    costs.ledger.sources.find((e) => e.entryId === "excluded").micros++
  })
  assert.equal(changedSource.run().blockedAt, "settlement")
})

test("a signed split exclusion must follow cumulative rounding in each window", (ctx) => {
  for (const [a, b] of [
    [250, 251],
    [251, 250],
  ]) {
    const pack = fixture(ctx, ({ costs, settlement }) => {
      const { windows, sources, combined } = costs.ledger
      const excluded = sources.find((e) => e.entryId === "excluded")
      Object.assign(excluded, { startAt: at(0), endAt: at(4320), recordedAt: at(4320), micros: 501 })
      combined.rejectedMicros = 501
      combined.late.push("excluded")
      windows[1].sourceIds.push("excluded")
      windows[1].rejected.push("excluded")
      settlement.windows[1].sourceIds.push("excluded")
      for (const [i, amount] of [a, b].entries()) {
        windows[i].late.push("excluded")
        windows[i].rejectedMicros = amount
        windows[i].expectedRejectedMicros = amount
        settlement.windows[i].rejectedMicros = amount
      }
    })
    assert.equal(pack.run().blockedAt, a === 250 ? null : "settlement")
  }
})

test("signed unknowns require an exact reversal and a linked active measurement", (ctx) => {
  for (const [id, field, value] of [
    ["investigate", "micros", 0],
    ["reverse", "rule", "other"],
    ["reverse", "units", 1],
    ["reverse", "endAt", at(2401)],
    ["reverse", "recordedAt", at(4322)],
    ["measured", "corrects", undefined],
    ["measured", "corrects", "reverse"],
    ["measured", "attemptId", "different"],
    ["measured", "runId", "different"],
    ["measured", "meter", "wait_ms"],
    ["measured", "resourceId", "other"],
    ["measured", "units", null],
    ["measured", "units", 60001],
    ["measured", "evidence", undefined],
  ]) {
    const pack = fixture(ctx, ({ costs }) => {
      costs.ledger.sources.find((e) => e.entryId === id)[field] = value
    })
    assert.equal(pack.run().blockedAt, "settlement", `${id}.${field}=${value}`)
  }
})

for (const [name, stage, change] of [
  [
    "author as security reviewer",
    "target",
    (_, t) => {
      t.reviewers.security.person = "AUTHOR"
    },
  ],
  [
    "shared signing key",
    "target",
    (_, t) => {
      t.reviewers.capacity.publicKey = t.reviewers.security.publicKey
    },
  ],
  [
    "expired target",
    "target",
    (_, t) => {
      t.expires = at(4600)
    },
  ],
  [
    "wrong revision",
    "security",
    (_, t) => {
      t.revision = "d".repeat(40)
    },
  ],
  [
    "other build",
    "security",
    (_, t) => {
      t.buildDigest = `sha256:${"e".repeat(64)}`
    },
  ],
  [
    "stale record",
    "security",
    (d) => {
      d.security.from = at(-60)
    },
  ],
  [
    "unverified storage",
    "security",
    (d) => {
      d.security.checks.independentDeletion = false
    },
  ],
  [
    "weak isolation",
    "security",
    (d) => {
      d.security.checks.noWeakFallback = false
    },
  ],
  [
    "unresolved finding",
    "security",
    (d) => {
      d.security.openBlockers = 1
    },
  ],
  [
    "missing retest",
    "security",
    (d) => {
      d.security.remediations = [{ issue: "a", fixed: at(12) }]
    },
  ],
  [
    "synthetic load",
    "capacity",
    (d) => {
      d.capacity.source = "synthetic"
    },
  ],
  [
    "short soak",
    "capacity",
    (d) => {
      d.capacity.hours.pop()
    },
  ],
  [
    "loss of capacity",
    "capacity",
    (d) => {
      d.capacity.hours[0].minSlots = 5
    },
  ],
  [
    "exactly 0.1 percent",
    "capacity",
    (d) => {
      d.capacity.hours[0].platformFailures = 72
    },
  ],
  [
    "only one domain",
    "recovery",
    (d) => {
      d.recovery.trials[1].lost = "east"
    },
  ],
  [
    "excess RPO",
    "recovery",
    (d) => {
      d.recovery.trials[1].point = at(194)
    },
  ],
  [
    "worst RTO",
    "recovery",
    (d) => {
      d.recovery.trials[2].serviceReady = at(316)
    },
  ],
  [
    "old writer not fenced",
    "recovery",
    (d) => {
      d.recovery.trials[0].oldWriterDeniedOnReturn = false
    },
  ],
  [
    "insufficient reserve",
    "recovery",
    (d) => {
      d.recovery.trials[0].spareSlots = 5
    },
  ],
  [
    "missing pause",
    "controls",
    (d) => {
      delete d.controls.gates.storage
    },
  ],
  [
    "batch resume",
    "controls",
    (d) => {
      d.controls.gates.admission.verified = at(6)
    },
  ],
  [
    "wrong scope",
    "controls",
    (d) => {
      d.controls.gates.storage.scopeRef = "other"
    },
  ],
  [
    "synthetic report",
    "settlement",
    (d) => {
      d.costs.source = "synthetic"
    },
  ],
  [
    "other project",
    "settlement",
    (d) => {
      d.costs.projectId = "other"
    },
  ],
  [
    "one window",
    "settlement",
    (d) => {
      d.costs.ledger.windows.pop()
    },
  ],
  [
    "unknown despite balanced flag",
    "settlement",
    (d) => {
      d.costs.ledger.windows[1].unknown = ["investigate"]
    },
  ],
  [
    "duplicate",
    "settlement",
    (d) => {
      d.costs.ledger.windows[1].reconciliation.duplicates = 1
    },
  ],
  [
    "invoice mismatch",
    "settlement",
    (d) => {
      d.settlement.windows[1].invoiceMicros++
    },
  ],
  [
    "missing detail",
    "settlement",
    (d) => {
      d.settlement.windows[0].sourceIds = []
    },
  ],
  [
    "billing claim",
    "settlement",
    (d) => {
      d.costs.gates.billingAuthorized = true
    },
  ],
])
  test(name, (ctx) => assert.equal(fixture(ctx, change).run().blockedAt, stage))

test("changed bytes invalidate a valid signature", (ctx) => {
  const f = fixture(ctx)
  writeFileSync(f.path("capacity"), `${readFileSync(f.path("capacity"), "utf8")}\n`)
  assert.equal(f.run().blockedAt, "review-security")
})
test("missing, substituted or duplicate files fail closed", (ctx) => {
  const f = fixture(ctx)
  unlinkSync(f.path("review-recovery"))
  assert.equal(f.run().blockedAt, "pack")
  symlinkSync(f.target, f.path("review-recovery"))
  assert.equal(f.run().blockedAt, "review-recovery")
  writeFileSync(f.path("security"), '{"source":"synthetic","source":"observed"}')
  assert.equal(f.run().blockedAt, "security")
})
test("CLI never echoes private paths, content or parser failures", (ctx) => {
  const f = fixture(ctx)
  writeFileSync(f.path("controls"), "PRIVATE-CONTENT")
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./review-hosting.mjs", import.meta.url)), f.target, f.pack],
    { encoding: "utf8" },
  )
  assert.equal(child.status, 2)
  assert.equal(child.stderr, "")
  assert.equal(child.stdout, `${JSON.stringify(f.run())}\n`)
  assert.equal(JSON.parse(child.stdout).blockedAt, "controls")
})
test("redelivery can only refer to an existing canonical source", (ctx) => {
  for (const canonicalId of ["vcpu_ms-0", "absent"]) {
    const pack = fixture(ctx, ({ costs }) => {
      costs.ledger.rawDeliveries++
      costs.ledger.duplicateDeliveries.push({ entryId: "retry", canonicalId, recordedAt: at(2161) })
    })
    assert.equal(pack.run().blockedAt, canonicalId === "vcpu_ms-0" ? null : "settlement")
  }
})

test("the designated security reviewer cannot be an evidence operator", (ctx) => {
  const pack = fixture(ctx, (_, t) => {
    t.reviewers.security.person = t.operators[0]
  })
  assert.equal(pack.run().blockedAt, "target")
})

test("a receipt for one section cannot sign another", (ctx) => {
  const pack = fixture(ctx)
  writeFileSync(pack.path("review-capacity"), readFileSync(pack.path("review-security")))
  assert.equal(pack.run().blockedAt, "review-capacity")
})

test("independently checks the model's allocation and setup split against both windows", (ctx) => {
  for (const change of [
    (report) => {
      const usage = report.deployments.zeroWarm.usage
      usage.vcpu_ms.micros++
      usage.setup_cleanup_ms.micros--
    },
    (report) => {
      report.deployments.zeroWarm.usage.allocated_slot_ms.units++
    },
    (report) => {
      report.ledger.combined.units.vcpu_ms++
    },
    (report) => {
      delete report.deployments.zeroWarm.usage.setup_cleanup_ms
    },
  ]) {
    const pack = fixture(ctx, ({ costs }) => change(costs))
    assert.equal(pack.run().blockedAt, "settlement")
  }
})

test("review checks both restorations against every acknowledged marker and the final gap", (ctx) => {
  for (const change of [
    (trial) => {
      delete trial.writes
    },
    (trial) => {
      trial.writes = []
    },
    (trial) => {
      delete trial.catalogSha256
    },
    (trial, d) => {
      trial.catalogSha256 = d.trials[0].catalogSha256
    },
    (trial) => {
      trial.writes.shift()
    },
    (trial) => {
      trial.writes.pop()
    },
    (trial) => {
      trial.writes.splice(2, 1)
    },
    (trial) => {
      trial.writes[2].confirmed = new Date(Date.parse(trial.writes[2].confirmed) + 1).toISOString()
    },
    (trial) => {
      trial.writes[2].sha256 = trial.writes[1].sha256
    },
    (trial) => {
      trial.writes[1].issued = trial.point
    },
    (trial) => {
      trial.writes[1].confirmed = trial.writes[1].readback.slice(0, -1)
    },
    (trial) => {
      trial.writes[1].readback = trial.writes[1].issued
    },
    (trial) => {
      trial.writes.at(-1).readback = trial.loss
    },
    (trial) => {
      trial.writes.at(-1).serviceSha256 = null
    },
    (trial) => {
      trial.writes[0].serviceSha256 = ""
    },
    (trial) => {
      trial.writes[0].volumeSha256 = digest("different")
    },
    (trial) => {
      trial.writes[2].volumeSha256 = trial.writes[2].sha256
    },
    (trial) => {
      delete trial.writes[1].serviceSha256
    },
    (_trial, d) => {
      d.maxWriteGapMs = 59999
    },
    (_trial, d) => {
      d.from = at(95)
    },
  ]) {
    const f = fixture(ctx, ({ recovery: d }) => change(d.trials[1], d))
    assert.equal(f.run().blockedAt, "recovery", String(change))
  }
})
test("only an explicit preflight can inspect six unsigned documents before independent reviews", (ctx) => {
  const f = fixture(ctx)
  const invoke = (...args) => {
    const child = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./review-hosting.mjs", import.meta.url)), ...args, f.target, f.pack],
      { encoding: "utf8" },
    )
    assert.equal(child.stderr, "")
    return { code: child.status, ...JSON.parse(child.stdout) }
  }
  assert.equal(invoke("--preflight").blockedAt, "pack")
  for (const role of roles) unlinkSync(f.path(`review-${role}`))
  const outcome = invoke("--preflight")
  assert.equal(outcome.code, 0)
  assert.equal(outcome.readyForReview, true)
  for (const key of ["evidenceComplete", "signedOff", "hostingEnabled", "billingAuthorized"])
    assert.equal(outcome[key], false)
  assert.deepEqual(outcome.measurements, {
    hours: 72,
    trials: 3,
    busyTrials: 1,
    confirmedWrites: 15,
    maxWriteGapMs: 60000,
    rpoMs: 300000,
    volumeRtoMs: 540000,
    serviceRtoMs: 900000,
  })
  const names = ["target", ...roles, "controls", "costs"]
  assert.deepEqual(Object.keys(outcome.sha256), names)
  for (const key of names)
    assert.equal(outcome.sha256[key], digest(readFileSync(key === "target" ? f.target : f.path(key))))
  assert.equal(invoke().code, 2)
  assert.equal(f.run().evidenceComplete, false)
  const current = JSON.parse(readFileSync(f.path("recovery")))
  current.trials[0].writes.pop()
  writeFileSync(f.path("recovery"), JSON.stringify(current))
  const failure = invoke("--preflight")
  assert.equal(failure.code, 2)
  assert.equal(failure.blockedAt, "recovery")
  assert.equal(failure.readyForReview, false)
  assert.equal(failure.measurements, undefined)
  assert.equal(failure.sha256, undefined)
})

test("operator captures must match the pinned deployment, pool, read time and completed counts", (ctx) => {
  const origin = { deploymentId: "deployment", poolId: "workers" }
  for (const change of [
    null,
    (ledger) => {
      ledger.origin.poolId = "another"
    },
    (ledger) => {
      ledger.origin.deploymentId = "other"
    },
    (ledger) => {
      ledger.origin.readAt = at(4320)
    },
    (ledger) => {
      delete ledger.origin
    },
    (ledger) => {
      ledger.windows[0].observedSuccesses++
    },
    (ledger) => {
      ledger.combined.late.pop()
    },
    (ledger) => {
      ledger.combined.reversals.pop()
    },
    (ledger) => {
      ledger.duplicateDeliveries[0].recordedAt = at(1)
    },
    (ledger) => {
      ledger.duplicateDeliveries.push({
        entryId: "second-delivery",
        canonicalId: "vcpu_ms-1",
        recordedAt: at(4330),
      })
      ledger.rawDeliveries++
    },
  ]) {
    const report = structuredClone(sample.costs)
    report.ledger.origin = { ...origin, readAt: at(4400) }
    for (const w of report.ledger.windows) w.observedSuccesses = w.successes
    change?.(report.ledger)
    const f = fixture(ctx, undefined, { origin, bytes: JSON.stringify(report) })
    assert.equal(f.run().blockedAt, change ? "settlement" : null, String(change))
  }
})

test("50,000 and 100,001 PostgreSQL deliveries survive operator export, comparison and independent offline review", {
  skip: process.env.SANDBOX_TEAM_PROTOCOL !== "1",
  timeout: 150000,
}, async (ctx) => {
  const { queueDatabase } = await import("../apps/control-plane/test/queue-load.ts")
  const { provision, transaction } = await import("../apps/control-plane/src/index.ts")
  const { SchedulerTx } = await import("../packages/control/src/index.ts")
  const url = process.env.SANDBOX_TEST_DATABASE_URL
  const { pool, close } = await queueDatabase(url)
  ctx.after(close)
  const root = mkdtempSync(join(tmpdir(), "costs-pipeline-"))
  ctx.after(() => rmSync(root, { recursive: true, force: true }))
  const { organizationId, projectId } = identity
  const project = { organizationId, projectId }
  const origin = { deploymentId: "reporting", poolId: "verified" }
  const scope = { poolId: origin.poolId, projects: [project] }
  const imageDigest = `sha256:${"c".repeat(64)}`
  const owner = (
    await pool.query(
      "SELECT session_user AS operator,current_schema() AS schema,current_database() AS database",
    )
  ).rows[0]
  const trust = join(root, "trust.json")
  writeFileSync(
    trust,
    JSON.stringify({
      ...owner,
      allowed: scope,
      reviewer: "external",
      deploymentId: origin.deploymentId,
      reviewKey: keys.settlement.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    }),
    { mode: 0o600 },
  )
  const { input, invoices } = settlementExample()
  const { entries, windows } = input.ledger
  const period = { scope, from: windows[0].from, split: windows[0].to, to: windows[1].to }
  // Both 36-hour windows and the combined storage total exceed 2^53.
  // Keep every individual posting safe. Leave a one-byte-ms remainder.
  for (const [i, w] of windows.entries()) {
    const original = entries.find((e) => e.entryId === `volume_byte_ms-${i}`)
    const perHour = (hour) => new Date(Date.parse(w.from) + 3600000 * hour).toISOString()
    assert.equal(perHour(36), w.to)
    const charge = (hour) => Math.floor((original.micros * hour) / 36)
    for (let h = 35; h >= 0; h--) {
      const slice = {
        ...original,
        startAt: perHour(h),
        endAt: perHour(h + 1),
        units: 2 ** 30 * 3600000 + (i === 1 && h === 35 ? 1 : 0),
        micros: charge(h + 1) - charge(h),
      }
      if (h === 0) Object.assign(original, slice)
      else {
        slice.entryId += `-${h}`
        w.expectedEntries.push(slice.entryId)
        entries.push(slice)
      }
    }
  }
  input.deployments.zeroWarm.meters.volume_byte_ms.units = "278313880780800001"
  const extras = 50000 - new Set(entries.map((e) => e.entryId)).size
  await transaction(pool, async (db) => {
    const tx = new SchedulerTx(db)
    await provision(db, tx, {
      ...project,
      organizationName: "Review",
      projectName: "Capture",
      ownerSubject: "admin",
      issuer: "https://issuer.example",
    })
    await tx.configureProject({
      ...project,
      poolId: origin.poolId,
      trustDomain: "test",
      arch: "arm64",
      imageDigest,
      isolation: "hardware",
      maxConcurrent: 6,
      maxQueued: 10,
      softLimitMicros: 100000000,
      hardLimitMicros: 200000000,
      cpuSecondMicros: 1,
      gibSecondMicros: 1,
    })
    for (const entry of entries) {
      // Synthetic infrastructure records, with no user jobs or account data.
      const posting = { ...entry }
      for (const key of ["runId", "attemptId", "recordedAt"]) delete posting[key]
      if (entry.reverses) await tx.reverseUsage(projectId, entry.reverses, entry.entryId, entry.evidence)
      else await tx.recordUsage(projectId, posting)
    }
    // Archived completions and long, late exclusions span both windows.
    for (const [i, w] of windows.entries()) {
      await db.query(
        `INSERT INTO sc_runs(run_id,project_id,operation_id,credential_id,cpus,memory_mb,timeout_seconds,
        image,rates,reserve,state,cleanup,created_at,deadline,finished_at)
        SELECT $1||n,$2,$1||n,'test',1,256,60,$3,'{}',0,'succeeded',true,
        $4::timestamptz-interval '1 second',$4::timestamptz+interval '1 minute',$4
        FROM generate_series(1,$5::int)n`,
        [`record-${i}-`, projectId, imageDigest, w.from, w.successes],
      )
    }
    await db.query(
      `INSERT INTO sc_usage(project_id,entry_id,resource_id,meter,rule,evidence,fingerprint,
      dimension,start_at,end_at,units,micros,disposition)
      SELECT $1,ref,ref,'object_requests','v1',ref,'test',ref,$2,$3,0,0,'rejected'
      FROM (SELECT lpad(n::text,128,'r') ref FROM generate_series(1,$4::int)n) ids`,
      [projectId, period.from, period.to, extras],
    )
  })
  for (let i = 1; i <= extras; i++) {
    const ref = String(i).padStart(128, "r")
    for (const w of windows) w.expectedEntries.push(ref)
  }
  input.ledger.entries = []
  input.ledger.origin = origin
  const config = join(root, "independent.json"),
    capture = join(root, "capture.json")
  writeFileSync(config, JSON.stringify(input))
  const run = (file, args, options = {}) => {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL(file, import.meta.url)), ...args],
      {
        timeout: 75000,
        maxBuffer: 96 * 1024 * 1024,
        ...options,
      },
    )
    assert.equal(result.status, 0, result.stderr?.toString())
    return result.stdout
  }
  const raw = run("../apps/control-plane/src/operator.ts", ["ledger"], {
    input: JSON.stringify(period),
    env: {
      PATH: process.env.PATH,
      TMPDIR: root,
      SANDBOX_OPERATOR_TRUST_FILE: trust,
      SANDBOX_OPERATOR_DATABASE_URL: url,
    },
  })
  assert.ok(raw.length > 16 * 1024 * 1024 && raw.length <= 32 * 1024 * 1024)
  writeFileSync(capture, raw)
  const bytes = run("./compare-costs.mjs", ["--input", config, "--ledger", capture, "--strict"])
  const f = fixture(
    ctx,
    (docs) => {
      docs.settlement.windows = invoices
      docs.settlement.to = new Date().toISOString()
    },
    { origin, bytes },
  )
  const final = JSON.parse(run("./review-hosting.mjs", [f.target, f.pack]))
  assert.equal(final.evidenceComplete, true)
  assert.equal(final.hostingEnabled, false)
  assert.equal(final.billingAuthorized, false)
  ctx.diagnostic(
    JSON.stringify({
      synthetic: true,
      deliveries: 50000,
      operatorBytes: raw.length,
      reportBytes: bytes.length,
      settlementBytes: statSync(f.path("settlement")).size,
    }),
  )
  // Preserve the same windows, corrections and real duplicate source. The
  // second capture exceeds v1 for both bytes and rows. Keep each consumer
  // on a bounded JS heap and use only the compact result in this process.
  const more = 50001
  await pool.query(
    `INSERT INTO sc_usage(project_id,entry_id,resource_id,meter,rule,evidence,fingerprint,
    dimension,start_at,end_at,units,micros,disposition)
    SELECT $1,ref,ref,'object_requests','v1',ref,'test',ref,$2,$3,0,0,'rejected'
    FROM (SELECT lpad(n::text,128,'s') ref FROM generate_series(1,$4::int)n) ids`,
    [projectId, period.from, period.to, more],
  )
  for (let i = 1; i <= more; i++) {
    const key = String(i).padStart(128, "s")
    for (const invoice of invoices) invoice.sourceIds.push(key)
  }
  const streamPath = join(root, "ledger.ndjson")
  const { data, header } = inventoryConfig(input, origin)
  writeFileSync(config, JSON.stringify(data))
  inventoryFile(join(root, "inventory.ndjson"), header, invoices)
  const limited = { ...process.env, NODE_OPTIONS: "--max-old-space-size=96" }
  const started = performance.now()
  const summary = JSON.parse(
    run("../apps/control-plane/src/operator.ts", ["ledger-stream", streamPath], {
      input: JSON.stringify(period),
      env: {
        PATH: process.env.PATH,
        TMPDIR: root,
        NODE_OPTIONS: limited.NODE_OPTIONS,
        SANDBOX_OPERATOR_TRUST_FILE: trust,
        SANDBOX_OPERATOR_DATABASE_URL: url,
      },
    }),
  )
  const exported = performance.now()
  assert.equal(summary.sources + summary.duplicates, 100001)
  assert.equal(summary.duplicates, 1)
  assert.ok(summary.bytes > 32 * 1024 * 1024)
  assert.equal(summary.bytes, statSync(streamPath).size)
  const compact = run("./compare-costs.mjs", ["--input", config, "--streams", root, "--strict"], {
    env: limited,
  })
  const compared = performance.now()
  const report = JSON.parse(compact)
  assert.equal(report.ledger.rawDeliveries, 100001)
  assert.equal(report.ledger.files.ledger.sha256, summary.sha256)
  const originalReport = JSON.parse(bytes)
  assert.deepEqual(report.ledger.combined.byMeter, originalReport.ledger.combined.byMeter)
  for (const current of [originalReport, report]) {
    assert.equal(current.ledger.combined.units.volume_byte_ms, "278313880780800001")
    assert.deepEqual(
      current.ledger.windows.map((w) => w.units.volume_byte_ms),
      ["139156940390400000", "139156940390400001"],
    )
  }
  assert.ok(compact.length < 1024 * 1024)
  const signed = streamPack(ctx, root, origin, invoices, compact)
  const verdict = JSON.parse(run("./review-hosting.mjs", [signed.target, signed.pack], { env: limited }))
  assert.equal(verdict.evidenceComplete, true)
  assert.equal(verdict.hostingEnabled, false)
  assert.equal(verdict.billingAuthorized, false)
  ctx.diagnostic(
    JSON.stringify({
      synthetic: true,
      deliveries: report.ledger.rawDeliveries,
      files: report.ledger.files,
      reportBytes: compact.length,
      exportMs: Math.round(exported - started),
      compareMs: Math.round(compared - exported),
      packAndReviewMs: Math.round(performance.now() - compared),
    }),
  )
})

function inventoryConfig(input, origin) {
  const { windows, deployment } = input.ledger
  const header = {
    format: "sandbox.inventory.v1",
    ...origin,
    organizationId: input.organizationId,
    projectId: input.projectId,
    windows: windows.map(({ from, to, inventoryRef }) => ({ from, to, inventoryRef })),
  }
  const data = {
    ...input,
    version: 2,
    ledger: { deployment, origin, windows: windows.map(({ expectedEntries, ...w }) => w) },
  }
  return { data, header }
}
function inventoryFile(path, header, invoices) {
  const fd = openSync(path, "wx", 0o600)
  try {
    writeFileSync(fd, `${JSON.stringify(header)}\n`)
    for (const [window, w] of invoices.entries()) {
      for (let i = 0; i < w.sourceIds.length; i += 512)
        writeFileSync(
          fd,
          w.sourceIds
            .slice(i, i + 512)
            .map((entryId) => `${JSON.stringify({ window, entryId })}\n`)
            .join(""),
        )
    }
    writeFileSync(fd, `${JSON.stringify({ expected: invoices.map((w) => w.sourceIds.length) })}\n`)
  } finally {
    closeSync(fd)
  }
}
function streamPack(ctx, dir, origin, invoices, bytes, change = () => {}) {
  return fixture(
    ctx,
    (docs) => {
      docs.settlement.windows = invoices.map(({ sourceIds, ...w }) => ({
        ...w,
        sourceCount: sourceIds.length,
      }))
      docs.settlement.to = new Date().toISOString()
      change(docs)
    },
    { origin, bytes, dir },
  )
}
function streams(ctx) {
  const dir = mkdtempSync(join(tmpdir(), "streams-"))
  ctx.after(() => rmSync(dir, { recursive: true, force: true }))
  const origin = { deploymentId: "reporting", poolId: "verified" }
  const { costs, input, invoices } = settlementExample()
  const { data, header } = inventoryConfig(input, origin)
  const { sources, duplicateDeliveries } = costs.ledger
  const aliases = duplicateDeliveries.filter((d) => d.entryId !== d.canonicalId)
  const ledgerHeader = {
    ...header,
    format: "sandbox.ledger.v2",
    readAt: at(4500),
    windows: data.ledger.windows.map(({ from, to, successes }) => ({ from, to, successes })),
  }
  const ledger = join(dir, "ledger.ndjson"),
    inventory = join(dir, "inventory.ndjson")
  const lines = [
    ledgerHeader,
    ...sources,
    ...aliases,
    { sources: sources.length, duplicates: aliases.length },
  ]
  const save = () => writeFileSync(ledger, lines.map((e) => `${JSON.stringify(e)}\n`).join(""))
  save()
  inventoryFile(inventory, header, invoices)
  const check = (report, change) =>
    streamPack(ctx, dir, origin, invoices, Buffer.from(JSON.stringify(report)), change)
  return { data, dir, invoices, lines, save, ledger, inventory, check }
}

test("both reviews check large storage totals against the original numeric postings", (ctx) => {
  function sized(input, entries) {
    entries.find((e) => e.entryId === "volume_byte_ms-0").units = Number.MAX_SAFE_INTEGER
    entries.find((e) => e.entryId === "volume_byte_ms-1").units = 2
    input.deployments.zeroWarm.meters.volume_byte_ms.units = "9007199254740993"
  }
  const { input } = settlementExample()
  sized(input, input.ledger.entries)
  const bundle = streams(ctx)
  sized(bundle.data, bundle.lines)
  bundle.save()
  const reports = [compare(input), compare(bundle.data, undefined, bundle.dir)]
  const inline = (report) => fixture(ctx, ({ costs }) => Object.assign(costs, report))
  for (const [i, report] of reports.entries()) {
    const inspect = i === 0 ? inline : bundle.check
    assert.equal(report.gates.readyForReview, true)
    assert.equal(report.ledger.combined.units.volume_byte_ms, "9007199254740993")
    assert.equal(inspect(report).run().evidenceComplete, true)
    for (const value of ["9007199254740992", "09007199254740993", 2 ** 53]) {
      const wrong = structuredClone(report)
      wrong.ledger.combined.units.volume_byte_ms = value
      wrong.deployments.zeroWarm.usage.volume_byte_ms.units = value
      assert.equal(inspect(wrong).run().blockedAt, "settlement")
    }
    const shifted = structuredClone(report)
    shifted.ledger.windows[1].units.volume_byte_ms = "2"
    assert.equal(inspect(shifted).run().blockedAt, "settlement")
  }
})

test("stream review signs both captures and independently recomputes split costs and adjustments", (ctx) => {
  const { data, dir, check } = streams(ctx)
  const report = compare(data, undefined, dir)
  assert.equal(report.gates.readyForReview, true)
  const { combined, windows, duplicateCount } = report.ledger
  assert.equal(duplicateCount, 1)
  for (const [i, w] of [...windows, combined].entries()) {
    const old = i < 2 ? sample.costs.ledger.windows[i] : sample.costs.ledger.combined
    assert.equal(w.sourceCount, old.sourceIds.length)
    for (const k of ["byMeter", "units", "confirmedMicros", "rejectedMicros", "costPerSuccessMicros"])
      assert.deepEqual(w[k], old[k])
  }
  const f = check(report)
  assert.equal(f.run().evidenceComplete, true)
  assert.equal(f.run().billingAuthorized, false)
  for (const role of roles) unlinkSync(f.path(`review-${role}`))
  const result = JSON.parse(
    spawnSync(process.execPath, ["scripts/review-hosting.mjs", "--preflight", f.target, f.pack]).stdout,
  )
  assert.equal(result.readyForReview, true)
  assert.equal(result.evidenceComplete, false)
  for (const k of ["ledger", "inventory"])
    assert.equal(result.sha256[`${k}.ndjson`], report.ledger.files[k].sha256)
  for (const mutate of [
    (x) => x.combined.units.vcpu_ms++,
    (x) => x.windows[1].lateCount++,
    (x) => x.windows[0].rejectedMicros++,
    (x) => x.duplicateCount++,
    (x) => x.windows[0].reconciliation.missing++,
    (x) => x.files.ledger.bytes++,
    (x) => (x.files.inventory.sha256 = "a".repeat(64)),
    (x) => (x.origin.readAt = at(4499)),
  ]) {
    const changed = structuredClone(report)
    mutate(changed.ledger)
    assert.equal(check(changed).run().blockedAt, "settlement")
  }
  assert.equal(
    check(report, (docs) => docs.settlement.windows[0].sourceCount++).run().blockedAt,
    "settlement",
  )
  const original = check(report)
  const file = join(original.pack, "inventory.ndjson")
  const lines = readFileSync(file, "utf8").split("\n")
  ;[lines[1], lines[2]] = [lines[2], lines[1]]
  writeFileSync(file, lines.join("\n"))
  assert.equal(original.run().blockedAt, "settlement")
  unlinkSync(file)
  assert.equal(original.run().blockedAt, "pack")
})

test("v2 rejects mixed inputs, incomplete captures, ambiguous rows and a wrong origin", (ctx) => {
  const { data, dir, ledger, inventory, lines, save } = streams(ctx)
  assert.throws(() => compare(data))
  assert.throws(() => compare({ ...data, version: 1 }, undefined, dir))
  assert.throws(() => compare(data, {}, dir))
  assert.throws(() => compare({ ...data, ledger: { ...data.ledger, entries: [] } }, undefined, dir))
  const text = readFileSync(ledger, "utf8")
  for (const malformed of [
    text.slice(0, -1),
    `${text}\n`,
    `${text}{}\n`,
    text.replace("reporting", "elsewhere"),
    text.replace('{"format"', '{"format":2,"format"'),
    text.replace('{"format"', '{"format" :2,"format"'),
    text.replace('{"format"', `{"format":"${"a".repeat(4096)}","extra"`),
    text.replace('"duplicates":1', '"duplicates":2'),
    text.replace(lines[0].readAt, at(1)),
    Buffer.concat([Buffer.from([0xff]), Buffer.from(text)]),
  ]) {
    writeFileSync(ledger, malformed)
    assert.throws(() => compare(data, undefined, dir))
  }
  save()
  const original = readFileSync(inventory, "utf8")
  for (const bad of [
    original.slice(0, original.lastIndexOf("{")),
    original.replace("raw0", "other"),
    original.replace('"window":0', '"window":2'),
  ]) {
    writeFileSync(inventory, bad)
    assert.throws(() => compare(data, undefined, dir))
  }
  unlinkSync(inventory)
  symlinkSync(ledger, inventory)
  assert.throws(() => compare(data, undefined, dir))
})

test("v2 strict CLI preserves all ID discrepancies and never overwrites an earlier investigation", (ctx) => {
  const { dir, data, inventory, invoices } = streams(ctx)
  const existing = invoices[0].sourceIds[0]
  const target = join(dir, "input.json"),
    diff = join(dir, "diff.ndjson")
  const lines = readFileSync(inventory, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line))
  lines[1].entryId = "foreign"
  lines.splice(2, 0, { window: 0, entryId: "foreign" })
  lines.at(-1).expected[0]++
  writeFileSync(inventory, lines.map((row) => `${JSON.stringify(row)}\n`).join(""))
  writeFileSync(target, JSON.stringify(data))
  const run = () =>
    spawnSync(process.execPath, [
      "scripts/compare-costs.mjs",
      "--input",
      target,
      "--streams",
      dir,
      "--differences",
      diff,
      "--strict",
    ])
  const result = run()
  assert.equal(result.status, 2, result.stderr.toString())
  const report = JSON.parse(result.stdout)
  assert.equal(report.gates.readyForReview, false)
  assert.equal(report.ledger.arithmeticBalanced, false)
  const details = readFileSync(diff, "utf8")
  assert.deepEqual(
    new Set(
      details
        .trimEnd()
        .split("\n")
        .map((v) => JSON.parse(v)),
    ),
    new Set([
      { window: 0, kind: "unexpected", entryId: existing, count: 1 },
      { window: 0, kind: "missing", entryId: "foreign", count: 2 },
      { window: 0, kind: "duplicates", entryId: "foreign", count: 1 },
    ]),
  )
  assert.equal(run().status, 1)
  assert.equal(readFileSync(diff, "utf8"), details)
})

test("bounded v2 simulation keeps exact half-window counts over two million attempts", (ctx) => {
  const { data, dir } = streams(ctx)
  data.workload = [
    { kind: "short", count: 2_000_000, durationMs: 2, cleanupMs: 1, cpus: 1, memoryMB: 32 },
  ]
  for (const deployment of Object.values(data.deployments)) {
    Object.assign(deployment, { coldStartMs: 2, warmStartMs: 1, queueMs: 0 })
  }
  const path = join(dir, "model.json")
  writeFileSync(path, JSON.stringify(data))
  const proc = spawnSync(
    process.execPath,
    ["--max-old-space-size=64", "scripts/compare-costs.mjs", "--input", path, "--streams", dir],
    { timeout: 30000 },
  )
  assert.equal(proc.status, 0, proc.stderr.toString())
  const report = JSON.parse(proc.stdout)
  assert.equal(report.runs, 2_000_000)
  assert.equal(report.gates.readyForReview, false)
  assert.equal(report.deployments.zeroWarm.usage.vcpu_ms.units, 4_000_000)
  for (const m of Object.values(report.deployments)) {
    assert.deepEqual(m.windowSuccesses, [1_000_000, 1_000_000])
    assert.equal(
      m.stages.reduce((count, s) => count + s.requests, 0),
      2_000_000,
    )
    for (const phase of m.stages) assert.deepEqual(phase.queueMs, { p50: 0, p95: 0, p99: 0 })
  }
  data.basis.peakSlots = 11
  assert.throws(() => compare(data, undefined, dir), /simulation size/)
  data.workload[0].count++
  assert.throws(() => compare(data, undefined, dir), /count/)
})
