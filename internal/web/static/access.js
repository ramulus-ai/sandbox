// SPDX-License-Identifier: AGPL-3.0-only
import {
  t, h, row, button, note, code, empty, card, heading, dialog, confirmID, field, input,
  select, option, status, warning, date, form, submit, alertBox, loading,
} from './ui.js';

function operation(op) {
  return h('article', { class: 'item' },
    h('div', { class: 'grow' }, h('strong', {}, op.action), note(date(op.createdAt)
      + (op.finishedAt ? ' → ' + date(op.finishedAt) : '')), code(op.id),
      op.resourceId && note(t('Resource · ', '资源 · ') + op.resourceId), op.error && warning(op.error)),
    status(op.state));
}

export async function activity(app, root) {
  const mode = select(option('id', t('Operation ID', '操作 ID')), option('key', t('Idempotency key', '幂等键')));
  const search = input({
    value: app.receipt, spellcheck: 'false', autocapitalize: 'off', pattern: '[A-Za-z0-9_.:\\-]+',
  });
  const receipt = h('div', { class: 'feedback', 'aria-live': 'polite' });
  const lookup = form([h('div', { class: 'lookup' },
    field(t('Look up by', '查询方式'), mode), field(t('ID or key', 'ID 或键'), search))], async () => {
    receipt.replaceChildren();
    const value = search.value.trim();
    const op = await (mode.querySelector('select').value === 'id' ? app.api.operation(value) : app.api.byKey(value));
    receipt.replaceChildren(operation(op));
  }, row(submit(t('Look up', '查询'), 'activity')));
  const list = h('div', { class: 'list' }, loading());
  root.replaceChildren(card(heading(t('Find an operation', '查询操作')), lookup, receipt),
    card(heading(t('Recent operations', '最近操作')), list));
  try {
    const entries = await app.api.operations();
    if (entries.length) list.replaceChildren(...entries.map(operation));
    else list.replaceChildren(empty('activity', t('No operations recorded.', '暂无操作记录。')));
  } catch (error) {
    list.replaceChildren(alertBox(error));
  }
}

function showOnce(credential) {
  const secret = h('textarea', {
    readonly: true, rows: 3, spellcheck: 'false', autocomplete: 'off', dir: 'ltr', autofocus: true,
  });
  secret.value = credential.token;
  const copied = h('p', { role: 'status' });
  const copy = button(t('Copy token', '复制令牌'), 'copy', async () => {
    secret.select();
    try {
      await navigator.clipboard.writeText(secret.value);
      copied.textContent = t('Copied.', '已复制。');
    } catch {
      copied.textContent = t('Copy the selected token manually.', '请手动复制已选中的令牌。');
    }
  });
  const modal = dialog(t('Save this token', '保存令牌'), [
    warning(t('This is the only time the token is shown. Save it securely before closing.',
      '令牌仅显示一次，请在关闭前妥善保存。')),
    code(credential.id), field(t('Device token', '设备令牌'), secret), row(copy, copied),
  ]);
  modal.addEventListener('close', () => { secret.value = ''; }, { once: true });
}

async function issue(app, signal, pairing = false) {
  const volumes = await app.api.volumes();
  if (signal.aborted) return;
  const scope = select(option('', t('All workspaces', '全部工作区')),
    volumes.map(v => option(v.id, v.name + ' · ' + v.id, v.id === app.workspace)));
  const name = input({ autofocus: !pairing });
  const ttl = input({ type: 'number', min: 60, max: 2592000, value: 86400, step: 1 });
  const pairingCode = input({ pattern: '[0-9A-Fa-f]{8}', maxlength: 8, spellcheck: 'false', autofocus: pairing });
  const create = pairing ? t('Approve device', '批准设备') : t('Issue credential', '签发凭据');
  dialog(create, [
    note(t('Allow access to data and tasks in one workspace or all workspaces. Only administrators can delete workspaces or snapshots and manage credentials.',
      '允许设备访问指定工作区或全部工作区的数据和任务。只有管理员可以删除工作区或快照、管理凭据。')),
    pairing && field(t('Device code', '配对码'), pairingCode, t('Only approve codes shown on a device you trust.',
      '请仅批准可信设备上显示的配对码。')),
    field(t('Device name', '设备名称'), name),
    field(t('Workspace access', '工作区访问范围'), scope),
    field(t('Lifetime in seconds', '有效期（秒）'), ttl, t('From 60 seconds to 30 days. 86,400 seconds is one day.',
      '最短 60 秒，最长 30 天。86,400 秒为一天。')),
  ], create, async node => {
    if (!name.value.trim()) throw new Error(t('Enter a device name.', '请输入设备名称。'));
    const volumeId = scope.querySelector('select').value;
    if (pairing) {
      await app.api.approve(pairingCode.value.toUpperCase(), name.value.trim(), ttl.valueAsNumber, volumeId);
      app.go('credentials');
      app.flash(t('Device approved.', '已批准设备。'));
      return;
    }
    const credential = await app.api.issue(name.value.trim(), ttl.valueAsNumber, volumeId);
    if (signal.aborted) return;
    node.closest('dialog').addEventListener('close', () => {
      if (signal.aborted) return;
      app.go('credentials');
      if (credential.token) showOnce(credential);
      else app.flash(t('Token unavailable. Revoke this credential before issuing a replacement.',
        '令牌无法再次显示，请先撤销此凭据再签发新凭据。'));
    }, { once: true });
  });
}

export async function credentials(app, root, signal) {
  if (!app.info.admin) return app.go('tasks');
  const items = await app.api.credentials();
  if (signal.aborted) return;
  const list = h('div', { class: 'list' });
  for (const credential of items) {
    const { id, name, createdAt, expiresAt, revoked } = credential;
    const state = revoked ? 'revoked' : Date.parse(expiresAt) <= Date.now() ? 'expired' : 'active';
    const revoke = () => confirmID(t('Revoke credential', '撤销凭据'), id, [
      h('strong', {}, name), warning(t('The device will immediately lose access. This cannot be undone.',
        '该设备将立即失去访问权限，此操作不可撤销。')),
    ], t('Revoke', '撤销'), async () => {
      await app.api.revoke(id);
      app.go('credentials');
      app.flash(t('Credential revoked.', '已撤销凭据。'));
    });
    list.append(h('div', { class: 'item' }, h('div', { class: 'grow' }, h('strong', {}, name), ' ', code(id),
      note(credential.volumeId ? t('Workspace · ', '工作区 · ') + credential.volumeId : t('All workspaces', '全部工作区')),
      note(t('Created · ', '创建时间 · ') + date(createdAt)), note(t('Expires · ', '到期时间 · ') + date(expiresAt))),
      status(state), state === 'active' && button(t('Revoke', '撤销'), 'stop', revoke, 'plain destructive')));
  }
  root.replaceChildren(card(heading(t('Device access', '设备访问'),
    button(t('Approve device', '批准设备'), 'check', () => issue(app, signal, true)),
    button(t('Issue credential', '签发凭据'), 'plus', () => issue(app, signal), 'primary')),
    items.length ? list : empty('credentials', t('No device credentials yet.', '尚未签发设备凭据。'))));
}
