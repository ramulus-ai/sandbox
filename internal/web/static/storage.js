// SPDX-License-Identifier: AGPL-3.0-only
import { uploadLimit } from './client.js';
import {
  t, h, row, stack, button, note, code, empty, card, heading, dialog, confirmID, field,
  input, select, option, status, loading, notice, warning, alertBox, date, size, save, icon,
} from './ui.js';

function named(text) {
  const name = text.trim();
  if (!name) throw new Error(t('Enter a name.', '请输入名称。'));
  return name;
}

function newWorkspace(app, snapshot) {
  const name = input({ autofocus: true });
  const create = t('Create workspace', '创建工作区');
  dialog(snapshot ? t('Restore snapshot', '恢复快照') : create, [
    snapshot && code(snapshot.id),
    snapshot && note(t('Restoring creates a new stopped workspace. The original is unchanged.',
      '快照将恢复到新的已停机工作区，原工作区保持不变。')),
    field(t('Workspace name', '工作区名称'), name),
  ], snapshot ? t('Restore to new workspace', '恢复到新工作区') : create, async () => {
    const volume = snapshot ? await app.api.restore(snapshot.id, named(name.value)) : await app.api.create(named(name.value));
    app.go('workspaces', { volumeId: volume.id });
  });
}

function migrate(app) {
  const name = input({ autofocus: true });
  const archive = input({ type: 'file' });
  dialog(t('Import encrypted backup', '导入加密备份'), [
    note(t('This server must have the same recovery key used for export. Check the imported files before switching over.',
      '此服务器必须使用导出时的恢复密钥。切换前请先核对导入的文件。')),
    field(t('New workspace name', '新工作区名称'), name),
    field(t('Encrypted archive', '加密备份文件'), archive),
  ], t('Import as new workspace', '导入为新工作区'), async () => {
    const volume = await app.api.importVolume(named(name.value), archive.files[0]);
    app.go('workspaces', { volumeId: volume.id });
  });
}

function exportFile(app, volume) {
  return button(t('Export', '导出'), 'download', async () => {
    const data = await app.api.exportVolume(volume.id);
    save(data, volume.id + '.sandbox');
  });
}

function upload(app, volume) {
  const file = input({ type: 'file' });
  const path = input({ spellcheck: 'false', autocapitalize: 'off', dir: 'ltr' });
  const overwrite = input({ type: 'checkbox', required: false });
  const approval = h('label', { class: 'check', hidden: true }, overwrite,
    t('Replace the existing file at this path.', '确认覆盖该路径下的现有文件。'));
  function reset() {
    approval.hidden = true;
    overwrite.checked = false;
  }
  file.addEventListener('change', () => {
    path.value = file.files[0]?.name || '';
    reset();
  });
  path.addEventListener('input', reset);
  dialog(t('Upload file', '上传文件'), [
    field(t('File (up to 16 MiB)', '文件（最大 16 MiB）'), file),
    field(t('Path in workspace', '工作区内的路径'), path), approval,
  ], t('Upload', '上传'), async () => {
    const data = file.files[0];
    const target = path.value;
    if (data.size > uploadLimit) throw new Error(t('Choose a file of 16 MiB or smaller.', '请选择不超过 16 MiB 的文件。'));
    if (target.includes('\\') || target.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error(t('Enter a relative file path without dot segments.', '请输入不含点路径段的相对文件路径。'));
    }
    const files = await app.api.files(volume.id);
    if (file.files[0] !== data || path.value !== target) {
      throw new Error(t('The upload changed. Review the file and path before sending.', '上传内容已更改，请确认文件和路径后重新提交。'));
    }
    if (files.some(f => f.path === target) && !overwrite.checked) {
      approval.hidden = false;
      overwrite.focus();
      throw new Error(t('This file exists. Choose another path or confirm replacement.', '文件已存在，请修改路径或确认覆盖。'));
    }
    await app.api.upload(volume.id, target, data);
    app.go('workspaces', { volumeId: volume.id });
    app.flash(t('Uploaded ', '已上传 ') + target);
  });
}

function protection(v) {
  if (v.backupError) return warning(t('Backup failed · ', '备份失败 · ') + v.backupError);
  if (v.dirtySince && v.lastBackupAt) return note(t('Changes since the last backup · ', '最近一次备份后有改动 · ') + date(v.lastBackupAt));
  return note(v.lastBackupAt ? t('Last backup · ', '上次备份 · ') + date(v.lastBackupAt)
    : t('No successful backup recorded', '暂无成功备份记录'));
}

function fileList(app, volume, files, review = false) {
  if (!files.length) return empty('file', t('No files in this workspace.', '此工作区没有文件。'));
  return h('ul', { class: 'list files' }, files.map(file =>
    h('li', { class: 'item' }, icon('file'), h('div', { class: 'grow' }, code(file.path), note(size(file.size))),
      !review && button(t('Download', '下载'), 'download', async () => {
        save(await app.api.download(volume.id, file.path), file.path.split('/').pop());
      }, 'plain'))));
}

async function deleteWorkspace(app, volume, signal) {
  const files = await app.api.files(volume.id);
  if (signal.aborted) return;
  const label = t('Delete workspace', '删除工作区');
  confirmID(label, volume.id, [
    h('strong', {}, volume.name),
    warning(t('This permanently deletes the workspace and all files below. There is no undo period. Existing snapshots survive.',
      '将永久删除工作区和以下所有文件，没有撤销期限。已有快照将保留。')),
    protection(volume), fileList(app, volume, files, true),
  ], label, async () => {
    await app.api.removeVolume(volume.id);
    app.go('workspaces');
    app.flash(t('Workspace deleted.', '已删除工作区。'));
  });
}

function snapshotButton(app, volume) {
  return button(t('Create snapshot', '创建快照'), 'backups', async () => {
    const snapshot = await app.api.backup(volume.id);
    app.go('backups');
    app.flash(t('Snapshot created · ', '已创建快照 · ') + snapshot.id);
  });
}

function details(app, volume, signal) {
  const { api, info } = app;
  const { id, state } = volume;
  const writable = state === 'ready' || state === 'stopped';
  const busy = state === 'busy';
  const actions = row();
  if (busy) {
    actions.append(button(t('View active task', '查看运行中的任务'), 'tasks', async () => {
      const job = (await api.jobs()).find(j => j.volumeId === id && j.state === 'running');
      if (signal.aborted) return;
      if (job) app.go('tasks', { jobId: job.id });
      else app.go('workspaces', { volumeId: id });
    }));
  } else if (writable) {
    actions.append(button(t('Run task', '运行任务'), 'play', () => app.go('tasks', { volumeId: id }), 'primary'));
    if (state === 'stopped') {
      actions.append(button(t('Wake', '唤醒'), 'play', async () => {
        await api.wake(id);
        if (!signal.aborted) app.go('workspaces', { volumeId: id });
      }));
    } else {
      actions.append(button(t('Stop', '停机'), 'stop', async () => {
        await api.stop(id);
        if (!signal.aborted) app.go('workspaces', { volumeId: id });
      }));
    }
  }
  if (writable) actions.append(snapshotButton(app, volume), exportFile(app, volume));
  const files = h('div', {}, loading());
  if (!writable) files.replaceChildren(note(t('Files will appear after the active writer releases the workspace.', '工作区解除写入锁后即可查看文件。')));
  else api.files(id).then(items => {
    if (!signal.aborted) files.replaceChildren(fileList(app, volume, items));
  }).catch(error => files.replaceChildren(alertBox(error)));
  return card(h('div', { class: 'between' }, h('h2', {}, volume.name), status(state)), code(id),
    note(t('Created · ', '创建时间 · ') + date(volume.createdAt)), protection(volume),
    !info.backupConfigured && warning(t('Snapshots stay on this server. Export a copy to keep it separately.',
      '快照仅保存在本机，请导出副本并单独保存。')),
    info.backupConfigured && info.backupOnline === false && warning(t('Backup storage is offline.', '备份存储已离线。')),
    busy && warning(t('Cancel the running task before stopping the workspace.', '停机前请先取消正在运行的任务。')),
    state === 'recovery' && warning(t('Check the operation history before continuing. Keep a copy of any accessible files.',
      '请先检查操作记录，并另存可读取的文件。')),
    actions,
    h('hr'), heading(t('Files', '文件'), writable && button(t('Upload', '上传'), 'upload', () => upload(app, volume))),
    note(t('Files stay accessible when the workspace is stopped.', '工作区停机后仍可访问文件。')), files,
    info.admin && state === 'ready' && note(t('Stop this workspace before deleting it.', '请先停机再删除工作区。')),
    info.admin && state === 'stopped' && row(button(t('Delete workspace', '删除工作区'), 'delete',
      () => deleteWorkspace(app, volume, signal), 'plain destructive')));
}

export async function workspaces(app, root, signal) {
  const volumes = await app.volumes();
  if (signal.aborted) return;
  const selected = app.options.volumeId || app.workspace;
  const current = volumes.find(v => v.id === selected) || volumes[0];
  app.workspace = current?.id;
  const toolbar = app.info.volumeId ? note(t('Your assigned workspace', '已授权的工作区')) : row(
    button(t('Create workspace', '创建工作区'), 'plus', () => newWorkspace(app), 'primary'),
    button(t('Import backup', '导入备份'), 'upload', () => migrate(app)));
  if (!current) {
    root.replaceChildren(card(heading(t('Keep your files between runs', '在任务间保留文件')),
      note(t('Create a workspace or import an encrypted backup.', '创建工作区或导入加密备份。')), toolbar));
    return;
  }
  const list = h('div', { class: 'workspace-list' }, volumes.map(volume => {
    const choice = button(stack(h('strong', {}, volume.name), code(volume.id), status(volume.state)), null,
      () => app.go('workspaces', { volumeId: volume.id }), 'choice');
    if (volume === current) choice.setAttribute('aria-current', 'true');
    return choice;
  }));
  root.replaceChildren(toolbar, h('div', { class: 'columns workspace' }, list, details(app, current, signal)));
}

export async function backups(app, root, signal) {
  const { api, info } = app;
  const [volumes, snapshots] = await Promise.allSettled([app.volumes(), api.snapshots()]);
  if (signal.aborted) return;
  const items = volumes.value || [];
  const choices = select(items.map(v => option(v.id, v.name + ' · ' + v.id, v.id === app.workspace)));
  const picker = choices.querySelector('select');
  const actions = row();
  function display() {
    const volume = items[picker.selectedIndex];
    if (!volume) return;
    if (volume.state === 'ready' || volume.state === 'stopped') {
      actions.replaceChildren(exportFile(app, volume), snapshotButton(app, volume));
    } else {
      actions.replaceChildren(note(t('Wait for the workspace to become available.', '请等待工作区可用。')));
    }
  }
  picker.addEventListener('change', display);
  display();
  const migration = card(heading(t('Move a workspace', '迁移工作区')),
    info.volumeId ? note(t('Use an unscoped credential to import or restore a new workspace.', '新建工作区以导入或恢复时，请使用不限工作区的凭据。')) :
    note(t('Finish active tasks before exporting. Import on a server with the same recovery key, then verify the files before retiring the original.',
      '请先结束活动任务再导出。在使用相同恢复密钥的服务器上导入并核对文件后，再停用原工作区。')),
    volumes.reason && alertBox(volumes.reason),
    items.length > 0 && field(t('Workspace', '工作区'), choices), actions,
    !info.volumeId && row(button(t('Import encrypted backup', '导入加密备份'), 'upload', () => migrate(app), 'primary')));
  const list = h('div', { class: 'list' });
  for (const snapshot of snapshots.value || []) {
    const { id, volumeId, createdAt, automatic } = snapshot;
    const remove = () => confirmID(t('Delete snapshot', '删除快照'), id, [
      warning(t('This recovery point will be permanently lost. Workspaces already restored will remain.',
        '将永久删除此恢复点，已恢复的工作区不受影响。')), code(volumeId), note(date(createdAt)),
    ], t('Delete snapshot', '删除快照'), async () => {
      await api.removeSnapshot(id);
      app.go('backups');
      app.flash(t('Snapshot deleted.', '已删除快照。'));
    });
    list.append(h('div', { class: 'item' }, h('div', { class: 'grow' },
      h('strong', {}, items.find(v => v.id === volumeId)?.name || volumeId),
      note(date(createdAt) + ' · ' + (automatic ? t('Automatic', '自动备份') : t('Manual', '手动备份'))), code(id)),
      !info.volumeId && row(button(t('Restore', '恢复'), 'refresh', () => newWorkspace(app, snapshot)),
        info.admin && button(t('Delete', '删除'), 'delete', remove, 'plain destructive'))));
  }
  const history = card(heading(t('Snapshots', '快照')),
    !info.backupConfigured ? warning(t('Local snapshots only. Export a copy for recovery on another machine.', '仅保留本机快照，请另行导出以备异机恢复。'))
      : info.backupOnline === false ? warning(t('Backup storage is offline.', '备份存储已离线。'))
      : notice(t('Automatic backups enabled', '已开启自动备份')),
    snapshots.reason ? alertBox(snapshots.reason) : list.childElementCount ? list
      : empty('backups', t('No snapshots yet.', '暂无快照。')));
  root.replaceChildren(h('div', { class: 'columns' }, migration, history));
}
