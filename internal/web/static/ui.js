// SPDX-License-Identifier: AGPL-3.0-only
import { APIError, Unconfirmed } from './client.js';

export function preference(key, value, store = 'localStorage') {
  try {
    if (value === undefined) return window[store].getItem('sandbox.' + key);
    if (value === null) window[store].removeItem('sandbox.' + key);
    else window[store].setItem('sandbox.' + key, value);
  } catch {
    // Storage can be disabled. The open session still works in memory.
  }
}

export function setLanguage(choice) {
  const chinese = choice === 'zh-CN' || (choice === 'auto' && /^zh\b/i.test(navigator.language));
  document.documentElement.lang = chinese ? 'zh-CN' : 'en';
}

export function t(english, chinese) {
  return document.documentElement.lang === 'zh-CN' ? chinese : english;
}

export function date(value) {
  return value ? new Date(value).toLocaleString(document.documentElement.lang, {
    dateStyle: 'medium', timeStyle: 'medium',
  }) : '—';
}

export function size(bytes) {
  const scale = Math.min(4, Math.floor(Math.log2(Math.max(bytes, 1)) / 10));
  return (bytes / 1024 ** scale).toLocaleString(document.documentElement.lang, { maximumFractionDigits: 1 })
    + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][scale];
}

// All strings, including filenames, task output and server errors, are text.
export function h(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value != null && value !== false) node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat().filter(child => child != null && child !== false));
  return node;
}

const paths = {
  tasks: 'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm3 5 3 3-3 3m6 0h4',
  workspaces: 'M3 7 12 2l9 5v10l-9 5-9-5V7Zm0 0 9 5 9-5m-9 5v10',
  backups: 'm12 2 10 5-10 5L2 7Zm-10 10 10 5 10-5M2 17l10 5 10-5',
  activity: 'M2 12h5l3-9 4 18 3-9h5',
  credentials: 'M13 13a6 6 0 1 0-2-2l-9 9v2h4v-3h3v-2Zm4-6h.1',
  server: 'M5 3h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm0 10h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2ZM7 7h1m-1 10h1',
  language: 'M2 5h12m-6-3v3m3 0c-1 5-4 9-9 12M5 9l6 6m0 6 5-12 5 12m-8-4h6',
  theme: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm0 0v20',
  logout: 'M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5M9 12h12m-5-5 5 5-5 5',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  play: 'M6 5a1 1 0 0 1 1.6-.8l12 7a1 1 0 0 1 0 1.6l-12 7A1 1 0 0 1 6 19Z',
  stop: 'M7 5h10q2 0 2 2v10q0 2-2 2H7q-2 0-2-2V7q0-2 2-2Z',
  plus: 'M12 5v14m-7-7h14',
  close: 'M6 6l12 12m0-12L6 18',
  refresh: 'M21 10a9 9 0 1 0-2 8m2-14v6h-6',
  upload: 'M12 16V3M7 8l5-5 5 5M4 15v4q0 2 2 2h12q2 0 2-2v-4',
  download: 'M12 3v13m-5-5 5 5 5-5M4 15v4q0 2 2 2h12q2 0 2-2v-4',
  delete: 'M3 6h18M6 6l1 14q0 1 1 1h8q1 0 1-1l1-14M9 6V3h6v3m-5 4v7m4-7v7',
  file: 'M6 2h8l5 5v13q0 2-2 2H6q-2 0-2-2V4q0-2 2-2Zm7 0v6h6M8 13h7m-7 4h5',
  copy: 'M8 8h13v13H8zM4 16H3V3h13v1',
  chevron: 'm6 9 6 6 6-6',
  check: 'm4 12 5 5 11-11',
};

export function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', paths[name]);
  svg.append(path);
  return svg;
}

export const row = (...nodes) => h('div', { class: 'row' }, ...nodes);
export const stack = (...nodes) => h('div', { class: 'stack' }, ...nodes);
export const note = text => h('p', { class: 'muted' }, text);
export const code = text => h('code', { dir: 'ltr' }, text);
export const field = (text, input, hint) => h('label', { class: 'field' },
  h('span', {}, text), input, hint && note(hint));
export const option = (value, name, selected) => h('option', { value, selected }, name);
export const select = (...choices) => h('span', { class: 'select' }, h('select', {}, ...choices), icon('chevron'));
export const empty = (symbol, text) => h('div', { class: 'empty' }, icon(symbol), note(text));
export const loading = () => h('p', { class: 'muted loading', role: 'status' }, t('Loading…', '正在加载…'));
export const heading = (text, ...actions) => h('div', { class: 'between' }, h('h2', {}, text), row(...actions));
export const card = (...nodes) => h('section', { class: 'card stack' }, ...nodes);
export const notice = text => h('p', { class: 'notice' }, text);
export const warning = text => h('p', { class: 'notice warn' }, text);
export const input = (attrs = {}) => h('input', { required: true, autocomplete: 'off', ...attrs });
export const submit = (label, glyph, style = 'primary') =>
  h('button', { type: 'submit', class: style }, glyph && icon(glyph), label);

export function message(error) {
  if (error instanceof APIError) {
    return [error.message, error.code, error.operationId].filter(Boolean).join(' · ');
  }
  if (error instanceof TypeError || error instanceof DOMException) {
    return t('Could not reach the server. Check the connection and try again.', '无法连接服务器，请检查网络后重试。');
  }
  return error.message;
}

export function alertBox(error) {
  return h('p', { role: 'alert', class: 'notice error' }, message(error));
}

export function button(label, glyph, action, style = '') {
  const btn = h('button', { class: style, type: 'button' }, glyph && icon(glyph), label);
  if (!action) btn.disabled = true;
  else btn.addEventListener('click', async () => {
    if (btn.disabled || btn.hasAttribute('aria-busy')) return;
    btn.setAttribute('aria-busy', 'true');
    try {
      await action();
    } catch (error) {
      if (btn.isConnected && !(error instanceof Unconfirmed)) {
        const target = btn.closest('dialog')?.querySelector('.feedback') || document.querySelector('#feedback');
        target?.replaceChildren(alertBox(error));
        target?.scrollIntoView({ block: 'nearest' });
      }
    } finally {
      btn.removeAttribute('aria-busy');
    }
  });
  return btn;
}

export function iconButton(label, glyph, action) {
  const btn = button('', glyph, action, 'plain circle');
  btn.title = label;
  btn.setAttribute('aria-label', label);
  return btn;
}

export function form(nodes, onSubmit, submitButton) {
  const feedback = h('div', { class: 'feedback' });
  const node = h('form', { class: 'stack', autocomplete: 'off' }, nodes, feedback, submitButton);
  node.addEventListener('submit', async event => {
    event.preventDefault();
    if (node.hasAttribute('aria-busy')) return;
    const btn = node.querySelector('[type=submit]');
    if (btn.disabled) return;
    node.setAttribute('aria-busy', 'true');
    btn.disabled = true;
    feedback.replaceChildren();
    try {
      await onSubmit(node);
    } catch (error) {
      if (error instanceof Unconfirmed) node.closest('dialog')?.close();
      else {
        feedback.replaceChildren(alertBox(error));
        feedback.scrollIntoView({ block: 'nearest' });
      }
    } finally {
      node.removeAttribute('aria-busy');
      btn.disabled = false;
    }
  });
  return node;
}

// Native modal focus containment, Escape handling and focus restoration.
export function dialog(title, content, label, confirm, destructive = false) {
  const modal = h('dialog', { 'aria-labelledby': 'modal-title' });
  const dismiss = () => {
    if (!modal.querySelector('form[aria-busy]')) modal.close();
  };
  const close = button(t('Close', '关闭'), null, dismiss);
  const actions = confirm ? row(button(t('Cancel', '取消'), null, dismiss),
    submit(label, null, destructive ? 'danger' : 'primary')) : row(close);
  actions.classList.add('actions');
  const body = confirm ? form(content, async node => {
    await confirm(node);
    modal.close();
  }, actions) : stack(...content, h('div', { class: 'feedback' }), actions);
  modal.append(h('div', { class: 'stack' },
    h('div', { class: 'between' }, h('h2', { id: 'modal-title' }, title),
      iconButton(t('Close', '关闭'), 'close', dismiss)), body));
  modal.addEventListener('cancel', event => {
    if (modal.querySelector('form[aria-busy]')) event.preventDefault();
  });
  modal.addEventListener('close', () => modal.remove(), { once: true });
  document.body.append(modal);
  modal.showModal();
  return modal;
}

export function confirmID(title, id, content, label, confirm) {
  const typed = input({ spellcheck: 'false', autocapitalize: 'off', autofocus: true });
  dialog(title, [...content, field(t('Type the exact ID to confirm', '输入完整 ID 以确认'), typed, code(id))],
    label, async () => {
      if (typed.value !== id) throw new Error(t('The ID does not match.', 'ID 不匹配。'));
      await confirm();
    }, true);
}

export function status(state) {
  const labels = {
    ready: ['Ready', '就绪'], stopped: ['Stopped', '已停机'], busy: ['Busy', '忙碌'],
    recovery: ['Needs recovery', '需要恢复'], running: ['Running', '运行中'],
    succeeded: ['Succeeded', '成功'], failed: ['Failed', '失败'], canceled: ['Canceled', '已取消'],
    timed_out: ['Timed out', '已超时'], interrupted: ['Interrupted', '已中断'],
    revoked: ['Revoked', '已撤销'], expired: ['Expired', '已过期'], active: ['Active', '有效'],
  };
  const pair = Object.hasOwn(labels, state) && labels[state];
  return h('span', { class: 'status ' + (pair ? state : '') }, pair ? t(...pair) : state);
}

export function save(blob, name) {
  const url = URL.createObjectURL(blob);
  const anchor = h('a', { href: url, download: name.replace(/[/\\]/g, '_') });
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
