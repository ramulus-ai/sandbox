// SPDX-License-Identifier: AGPL-3.0-only
import { followJob, jobSpec, minMemoryMB } from './client.js';
import { shellPanel } from './terminal.js';
import {
  t, h, row, stack, button, form, input, submit, note, code, empty, card, heading,
  dialog, field, select, option, status, loading, warning, alertBox, date, save, icon,
} from './ui.js';

function runForm(app, volumes, show) {
  const { info, api } = app;
  const draft = app.taskDraft ||= { command: 'echo "Hello from Sandbox"' };
  if (app.options.volumeId) draft.volumeId = app.options.volumeId;
  const target = select(!info.volumeId && option('', t('Temporary workspace', '临时工作区')),
    volumes.map(v => option(v.id, v.name + ' · ' + v.id, draft.volumeId === v.id)));
  const workspace = target.querySelector('select');
  workspace.name = 'volumeId';
  const command = h('textarea', {
    name: 'command', required: true, rows: 3, autocapitalize: 'off', spellcheck: 'false', dir: 'ltr',
  }, draft.command);
  const hint = note('');
  const run = submit(t('Run task', '运行任务'), 'play');
  function describe() {
    const v = volumes.find(item => item.id === workspace.value);
    const inaccessible = info.volumeId && v?.id !== info.volumeId;
    run.disabled = !info.runnerReady || inaccessible || ['busy', 'recovery'].includes(v?.state);
    hint.textContent = inaccessible ? t('Workspace unavailable.', '工作区不可用。') : !v
      ? t('Only the report is kept after cleanup.', '清理临时环境后，仅保留任务报告。')
      : v.state === 'busy' ? t('Wait for the active task or cancel it first.', '请等待当前任务结束或先取消任务。')
      : v.state === 'recovery' ? t('This workspace needs recovery.', '此工作区需要恢复。')
      : t('Files are kept. Stopped workspaces wake automatically.', '保留文件，已停机的工作区将自动唤醒。');
  }
  workspace.addEventListener('change', describe);
  describe();

  function limit(name, title) {
    const max = info.limits[name];
    return field(title, input({
      type: 'number', min: name === 'memoryMB' ? minMemoryMB : 1, max, name,
      placeholder: String(max), required: false, value: draft[name],
    }));
  }
  const fields = [
    !info.runnerReady && warning(t('The runner is unavailable. Check the server and refresh.', '运行器不可用，请检查服务器并刷新。')),
    stack(field(t('Workspace', '工作区'), target), hint),
    field(t('Command', '命令'), command, t('Quote arguments with spaces. Shell syntax requires an explicit shell inside the sandbox.',
      '含空格的参数请加引号。使用 Shell 语法时，请在沙箱内显式调用 Shell。')),
    h('details', {}, h('summary', {}, icon('chevron'), t('Resource limits', '资源上限')),
      h('div', { class: 'limits' }, limit('cpus', 'CPU'), limit('memoryMB', t('Memory (MB)', '内存 (MB)')),
        limit('timeoutSeconds', t('Timeout (s)', '超时 (秒)'))),
      note(t('Leave blank for server defaults. The hints show maximum values.', '留空使用服务器默认值，输入框中提示的是上限。'))),
  ];
  const node = form(fields, async el => {
    let spec;
    try {
      spec = jobSpec(Object.fromEntries(new FormData(el)));
    } catch (error) {
      if (error instanceof RangeError) throw new Error(t('Memory must be at least 32 MB.', '内存不能低于 32 MB。'));
      throw new Error(t('Enter an executable and close any open quotes.', '请输入可执行命令，并补全引号。'));
    }
    const job = await api.run(spec);
    if (el.isConnected) show(job.id, job);
    else app.selectJob(job.id);
  }, run);
  node.addEventListener('input', () => {
    Object.assign(draft, Object.fromEntries(new FormData(node)));
    delete app.options.volumeId;
  });
  return card(heading(t('Run a task', '运行任务')), node);
}

function reportBody(job, cancel) {
  const active = job.state === 'running';
  const meta = [
    [t('Workspace', '工作区'), job.volumeId || t('Temporary', '临时')],
    [t('Started', '开始时间'), date(job.createdAt)],
    [t('Finished', '结束时间'), date(job.finishedAt)],
    [t('Exit code', '退出码'), active ? '—' : job.exitCode],
    [t('Cleanup', '资源清理'), job.cleanup ? t('Confirmed', '已确认')
      : active ? t('Pending', '等待中') : t('Unconfirmed', '未确认')],
    [t('Operation', '操作 ID'), job.operationId],
  ];
  const report = button(t('Download report', '下载报告'), 'download',
    () => save(new Blob([job.stdout || ''], { type: 'text/plain;charset=utf-8' }), job.id + '.txt'), 'plain');
  return stack(
    h('div', { class: 'between' }, code(job.id), status(job.state)),
    h('dl', { class: 'facts' }, meta.flatMap(([key, value]) => [h('dt', {}, key), h('dd', {}, value)])),
    job.error && warning(job.error),
    job.truncated && warning(t('The output reached the server limit and was truncated.', '输出达到服务器上限，已被截断。')),
    h('div', { class: 'logs' },
      h('div', { class: 'between' }, h('h3', {}, 'stdout'), !active && report),
      h('pre', { tabindex: 0, dir: 'ltr' }, job.stdout || (active ? t('Waiting for output…', '等待输出…') : '—')),
      h('h3', {}, 'stderr'), h('pre', { tabindex: 0, dir: 'ltr' }, job.stderr || '—')),
    active && row(button(t('Cancel task', '取消任务'), 'stop', cancel, 'destructive')));
}

export async function tasks(app, root, signal) {
  const { api } = app;
  const [volumeResult, jobResult] = await Promise.allSettled([app.volumes(), api.jobs()]);
  if (signal.aborted) return;
  const volumes = volumeResult.value || [];
  const recent = jobResult.value || [];
  const list = h('div', { class: 'list' });
  const result = h('div', { class: 'report-body' });
  const terminal = h('div', { class: 'feedback' });
  const connection = h('div', { class: 'feedback', role: 'status' });
  let stop, shell;

  function history() {
    list.replaceChildren(...recent.slice(0, 100).map(job => {
      const open = button(t('Open', '查看'), 'arrow', () => show(job.id, undefined, true), 'plain');
      open.setAttribute('aria-label', t('Open task ', '查看任务 ') + job.id);
      const workspace = job.volumeId
        ? volumes.find(v => v.id === job.volumeId)?.name || job.volumeId : t('Temporary', '临时');
      const item = h('div', { class: 'item' },
        h('div', { class: 'grow' }, code(job.id), note(workspace + ' · ' + date(job.createdAt))),
        status(job.state), open);
      if (job.id === app.lastJob) item.classList.add('selected');
      return item;
    }));
    if (!recent.length && !jobResult.reason) {
      list.append(empty('tasks', t('Your recent tasks will appear here.', '最近的任务将显示在这里。')));
    }
  }

  function show(id, initial, reveal = false) {
    stop?.();
    shell?.close();
    shell = null;
    terminal.replaceChildren();
    app.selectJob(id);
    delete app.options.jobId;
    let lastJob;
    connection.replaceChildren();
    result.replaceChildren(code(id), loading());
    if (reveal) {
      report.focus({ preventScroll: true });
      report.scrollIntoView({ block: 'nearest' });
    }
    const cancel = () => dialog(t('Cancel this task?', '取消此任务？'), [
      code(id), warning(t('The running command will be interrupted. Files already written may be incomplete.',
        '将中断当前命令，已写入的文件可能不完整。')),
    ], t('Cancel task', '取消任务'), async () => {
      const job = await api.cancel(id);
      if (!signal.aborted) show(job.id, job);
    }, true);

    stop = followJob(api, id, {
      update(job) {
        connection.replaceChildren();
        if (lastJob?.state === job.state && job.state === 'running'
          && lastJob.stdout === job.stdout && lastJob.stderr === job.stderr) return;
        if (job.state !== lastJob?.state) {
          // Keep large logs only for the active report, never in the list.
          const summary = { id, state: job.state, volumeId: job.volumeId, createdAt: job.createdAt };
          const index = recent.findIndex(item => item.id === id);
          if (index < 0) recent.unshift(summary);
          else recent[index] = summary;
          history();
          connection.textContent = t('Task status ', '任务状态 ') + status(job.state).textContent;
          connection.className = 'feedback sr-only';
        }
        lastJob = job;
        result.replaceChildren(reportBody(job, cancel));
        if (job.state !== 'running') shell?.close();
        else if (!shell && app.info.features?.includes('terminal')) {
          shell = shellPanel(api, id);
          terminal.replaceChildren(shell.panel);
        }
      },
      failed(error, retry) {
        connection.className = 'feedback';
        connection.replaceChildren(alertBox(error));
        if (retry) connection.append(note(t('Reconnecting to the same task…', '正在重新连接原任务…')));
        if (!lastJob) result.replaceChildren(code(id));
      },
    }, initial?.state === 'running' ? initial : undefined);
  }

  function reconnect() {
    const id = input({ autofocus: true, value: app.lastJob || '', spellcheck: 'false', autocapitalize: 'off', pattern: '[A-Za-z0-9_.:\\-]+' });
    dialog(t('Reconnect to a task', '重新连接任务'), [field(t('Task ID', '任务 ID'), id)],
      t('Reconnect', '重新连接'), () => show(id.value.trim(), undefined, true));
    id.select();
  }
  signal.addEventListener('abort', () => { stop?.(); shell?.close(); }, { once: true });
  const report = card(heading(t('Task report', '任务报告'), button(t('Reconnect', '重新连接'), 'refresh', reconnect, 'plain')),
    connection, result, terminal);
  report.setAttribute('tabindex', '-1');
  report.setAttribute('aria-label', t('Task report', '任务报告'));
  root.replaceChildren(...(volumeResult.reason ? [alertBox(volumeResult.reason)] : []),
    h('div', { class: 'columns' }, runForm(app, volumes, (id, job) => show(id, job, true)), report),
    card(heading(t('Recent tasks', '最近任务')), jobResult.reason && alertBox(jobResult.reason), list));
  history();
  const current = app.options.jobId || app.lastJob || recent[0]?.id;
  if (current) show(current);
  else result.append(h('div', { class: 'first-report' }, h('img', { src: '/static/garden.svg', alt: '' }),
    h('h3', {}, t('Ready for your first run', '准备运行第一个任务')),
    note(t('Run the sample to see its output, exit code and cleanup status.', '运行示例，查看输出、退出码和资源清理状态。'))));
}
