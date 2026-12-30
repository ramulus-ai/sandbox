// SPDX-License-Identifier: AGPL-3.0-only
"use strict"

// The observer runs this on a separate device. Only durations, categorical
// observations and slot numbers belong in this local, unsigned notebook.
const study = (() => {
  const source = "3dfbacbd80672b60e8c4a566f8d184bf00bdcbe9146090135a7ff8a80abd9cf8"
  const valid = (ok) => {
    if (!ok) throw new Error("invalid observation")
  }
  const fields = (obj, names) => {
    valid(obj && typeof obj === "object" && !Array.isArray(obj))
    valid(Object.keys(obj).length === names.length && names.every((key) => Object.hasOwn(obj, key)))
  }
  function duration(ms) {
    valid(Number.isSafeInteger(ms) && ms >= 0)
    return ms
  }
  function seconds(input) {
    valid(/^\d+(\.\d{1,3})?$/.test(input))
    return duration(Math.round(Number(input) * 1000))
  }
  function check(row, slot) {
    fields(row, [
      "slot",
      "architecture",
      "assisted",
      "stages",
      "elapsed",
      "image",
      "pairing",
      "approval",
      "failure",
    ])
    valid(row.slot === slot && ["arm64", "amd64"].includes(row.architecture))
    valid(typeof row.assisted === "boolean")
    duration(row.image)
    duration(row.elapsed)
    valid(row.elapsed > 0 && Array.isArray(row.stages) && row.stages.length <= 3)
    let last = 0
    for (const at of row.stages) {
      valid(duration(at) > last && at <= row.elapsed)
      last = at
    }
    valid(row.stages.length !== 3 || last === row.elapsed)
    // Pairing includes approval. Failed attempts can overlap either one.
    valid(duration(row.approval) <= duration(row.pairing) && row.pairing <= row.elapsed)
    valid(duration(row.failure) <= row.elapsed)
    return row.stages.length === 3 && !row.assisted && row.elapsed <= 300000
  }
  function start(mode) {
    return { schema: 1, source, mode, records: [] }
  }
  function summary(group) {
    fields(group, ["schema", "source", "mode", "records"])
    valid(group.schema === 1 && group.source === source && ["observed", "practice"].includes(group.mode))
    valid(Array.isArray(group.records) && group.records.length <= 5)
    const qualified = group.records.filter((r, i) => check(r, i + 1)).length
    const complete = group.records.length === 5
    return { qualified, complete, met: complete && group.mode === "observed" ? qualified >= 4 : null }
  }
  function elapsed(start, now) {
    return duration(Math.ceil(Math.max(now.wall - start.wall, now.mono - start.mono, 0)))
  }
  return Object.freeze({ start, summary, check, seconds, elapsed })
})()

if (typeof document === "undefined") globalThis.sandboxFirstUse = study
else mountObserver()

function mountObserver() {
  const el = (id) => document.getElementById(id)
  const labels = ["安装完成", "连接成功", "任务已核实"]
  const now = () => ({ wall: Date.now(), mono: performance.now() })
  let group = study.start("practice")
  let live = null
  let draft = null
  let timer
  let dirty = false
  let reading = false
  const message = (text) => {
    el("notice").textContent = text
  }
  const display = (ms) => {
    const seconds = Math.floor(ms / 1000)
    return [Math.floor(seconds / 60), seconds % 60].map((v) => String(v).padStart(2, "0")).join("∶")
  }
  const describe = (r) =>
    r.stages.length < 3
      ? ["安装未完成", "连接未完成", "任务未核实"][r.stages.length]
      : r.assisted
        ? "有协助"
        : r.elapsed > 300000
          ? "超过五分钟"
          : "独立完成"
  function showRecord(index) {
    const r = group.records[index]
    const buttons = Array.from(el("picks").children)
    for (const [i, button] of buttons.entries()) button.setAttribute("aria-pressed", String(i === index))
    el("participant").textContent =
      "第 " +
      r.slot +
      " 位 · " +
      r.architecture.toUpperCase() +
      " · " +
      describe(r) +
      (r.assisted && r.stages.length < 3 ? " · 有协助" : "")
    const details = el("breakdown")
    details.replaceChildren()
    const pair = (name, ms) => {
      const dt = document.createElement("dt"),
        dd = document.createElement("dd")
      dt.textContent = name
      dd.textContent = ms / 1000 + " 秒"
      details.append(dt, dd)
    }
    for (const [i, stage] of ["安装", "连接", "首个任务"].entries()) {
      const t = r.stages[i]
      const from = r.stages[i - 1] ?? 0
      pair(t === undefined ? stage + "（未完成）" : stage, (t ?? r.elapsed) - from)
      if (t === undefined) break
    }
    pair("总用时", r.elapsed)
    pair("另计镜像准备", r.image)
    pair("其中首次配对", r.pairing)
    pair("其中人工审批", r.approval)
    pair("其中失败重试", r.failure)
  }
  for (let i = 0; i < 5; i++) {
    const button = document.createElement("button")
    button.type = "button"
    button.textContent = String(i + 1)
    button.setAttribute("aria-label", "查看第 " + (i + 1) + " 位")
    button.onclick = () => showRecord(i)
    el("picks").append(button)
  }
  function render() {
    const { qualified, complete, met } = study.summary(group)
    const n = group.records.length
    const busy = !!draft || reading
    const practice = group.mode === "practice"
    el("reviewer").hidden = !complete
    if (complete) showRecord(0)
    el("setup").hidden = !!draft || complete
    el("mode").hidden = n !== 0 || !!draft
    el("start").disabled = reading
    el("load").disabled = reading
    el("mode").disabled = reading
    el("clock").hidden = !draft
    el("controls").hidden = !live
    el("review").hidden = !draft || !!live
    el("save").disabled = busy || !n
    el("step").textContent = complete ? "本组已结束" : "第 " + (n + 1) + " 位"
    el("badge").textContent = practice ? "试填 · 不计成绩" : "现场观察"
    el("total").textContent = n + " / 5"
    el("score").textContent =
      met === null
        ? practice
          ? "试填不会生成现场结论"
          : "集齐五人后再计算结果"
        : met
          ? "达到本组目标"
          : "未达到本组目标"
    el("count").textContent = "独立且用时不超过五分钟 " + qualified + " 人"
    for (const [i, li] of Array.from(el("seats").children).entries()) {
      const r = group.records[i]
      li.dataset.state = r ? (study.check(r, i + 1) ? "done" : "miss") : i === n ? "active" : ""
      li.lastElementChild.textContent = r
        ? describe(r) + " · " + r.elapsed / 1000 + " 秒"
        : i === n
          ? draft
            ? "记录中"
            : "待开始"
          : "待观察"
    }
    if (draft) {
      el("marks").textContent =
        draft.stages.map((t, i) => labels[i] + " " + t / 1000 + " 秒").join(" · ") || "从开始安装计时"
      if (live) el("mark").textContent = labels[draft.stages.length]
      else el("outcome").textContent = draft.stages.length === 3 ? "三步已核实" : describe(draft)
    }
  }
  function tick() {
    if (!live) return
    draft.elapsed = Math.max(draft.elapsed, study.elapsed(live, now()))
    el("time").textContent = display(draft.elapsed)
    el("limit").textContent = draft.elapsed > 300000 ? "已超过五分钟，继续记录至结束" : "目标用时 5 分钟"
  }
  el("setup").onsubmit = (e) => {
    e.preventDefault()
    if (draft || reading || group.records.length === 5) return
    let image
    try {
      image = study.seconds(el("image").value)
    } catch {
      message("镜像准备用时请填写非负秒数，最多三位小数。")
      return
    }
    if (!group.records.length) group = study.start(el("observed").checked ? "observed" : "practice")
    draft = {
      slot: group.records.length + 1,
      architecture: el("amd").checked ? "amd64" : "arm64",
      image,
      stages: [],
      elapsed: 0,
      pairing: 0,
      approval: 0,
      failure: 0,
      assisted: false,
    }
    message("")
    live = now()
    render()
    tick()
    timer = setInterval(tick, 200)
    el("mark").focus()
  }
  function advance(mark) {
    if (!live) return
    tick()
    if (draft.elapsed === 0 || (mark && draft.elapsed <= draft.stages.at(-1))) return
    if (mark) draft.stages.push(draft.elapsed)
    if (!mark || draft.stages.length === 3) {
      clearInterval(timer)
      live = null
      el("time").textContent = draft.elapsed / 1000 + " 秒"
      el("limit").textContent = draft.elapsed > 300000 ? "超过五分钟" : "计时已停止"
    }
    render()
    if (!live) el("pairing").focus()
  }
  el("mark").onkeydown = (e) => {
    if (e.repeat) e.preventDefault()
  }
  el("mark").onclick = (e) => {
    if (e.detail < 2) advance(true)
  }
  el("stop").onclick = () => advance(false)
  el("review").onsubmit = (e) => {
    e.preventDefault()
    if (!draft || live) return
    try {
      const record = { ...draft, assisted: el("help").checked }
      for (const key of ["pairing", "approval", "failure"]) record[key] = study.seconds(el(key).value)
      study.check(record, group.records.length + 1)
      group.records.push(record)
    } catch {
      message("请核对秒数。审批不能超过配对，配对和失败用时均不能超过总时长。")
      return
    }
    draft = null
    dirty = true
    el("review").reset()
    el("ready").checked = false
    for (const option of document.querySelectorAll("[name=arch]")) option.checked = false
    el("image").value = ""
    render()
    message(
      group.records.length === 5
        ? "本组结束。请导出记录，供观察员复核。"
        : "本条已记在当前页面。可导出后稍后继续。",
    )
    el("save").focus()
  }
  el("mode").onchange = () => {
    group = study.start(el("observed").checked ? "observed" : "practice")
    render()
  }
  el("load").onchange = async (e) => {
    const file = e.target.files[0]
    e.target.value = ""
    if (!file || reading || draft || group.records.length) return
    reading = true
    render()
    try {
      if (file.size > 16384) throw new Error()
      const loaded = JSON.parse(await file.text())
      study.summary(loaded)
      if (!loaded.records.length) throw new Error()
      group = loaded
      message("已载入本版本的未签名记录。请独立核对来源和原始观察。")
    } catch {
      message("未载入。请选择本版本导出的完整记录。")
    } finally {
      reading = false
      render()
    }
  }
  el("save").onclick = () => {
    if (draft || !group.records.length) return
    const data = new Blob([JSON.stringify(group, null, 2) + "\n"], { type: "application/json" })
    const a = document.createElement("a")
    a.href = URL.createObjectURL(data)
    a.download = "sandbox-r37-" + group.mode + "-" + group.records.length + ".json"
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 60000)
    message("已请求下载。关闭前请检查下载文件，记录不自动保存。")
    dirty = false
  }
  addEventListener("beforeunload", (e) => {
    if (!draft && !dirty) return
    e.preventDefault()
    e.returnValue = true
  })
  el("setup").reset()
  el("review").reset()
  render()
}
