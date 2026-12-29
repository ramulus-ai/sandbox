// SPDX-License-Identifier: AGPL-3.0-only
import { Sandbox, APIError, pairDevice } from './client.js';
import {
  t, preference, setLanguage, h, icon, iconButton, row, note, code, field, input,
  option, button, submit, form, dialog, size, loading, notice, warning, alertBox, status, date,
} from './ui.js';
import { tasks } from './tasks.js';
import { workspaces, backups } from './storage.js';
import { activity, credentials } from './access.js';

const pages = {
  tasks: [tasks, 'Tasks', '任务'],
  workspaces: [workspaces, 'Workspaces', '工作区'],
  backups: [backups, 'Backups', '备份'],
  activity: [activity, 'Activity', '操作记录'],
  credentials: [credentials, 'Credentials', '凭据'],
};
const header = document.querySelector('header');
const main = document.querySelector('main');
let language = preference('language') || 'auto';
let theme = preference('theme') || 'auto';
let session;
setLanguage(language);
document.documentElement.dataset.theme = theme;

function setting(glyph, label, choices, selected, change) {
  const menu = h('select', { 'aria-label': label }, choices.map(([id, text]) => option(id, text, selected === id)));
  menu.addEventListener('change', () => change(menu.value));
  return h('label', { class: 'setting', title: label }, icon(glyph), menu);
}

function chrome() {
  const auto = t('Auto', '自动');
  const locale = setting('language', t('Language', '语言'),
    [['auto', auto], ['en', 'English'], ['zh-CN', '简体中文']], language, value => {
      preference('language', language = value);
      setLanguage(value);
      if (session) {
        chrome();
        session.translateRecovery();
        session.go(session.page, session.options);
      } else restoreDevice();
    });
  const appearance = setting('theme', t('Theme', '外观'),
    [['auto', auto], ['light', t('Light', '浅色')], ['dark', t('Dark', '深色')]], theme, value => {
      preference('theme', theme = value);
      document.documentElement.dataset.theme = value;
    });
  const brand = h('div', { class: 'brand' }, h('img', { src: '/static/mark.svg', alt: '', width: 36, height: 36 }),
    h('span', {}, 'Ramulus ', h('strong', {}, 'Sandbox')));
  const prefs = row(locale, appearance);
  if (session) prefs.append(iconButton(t('Sign out', '退出登录'), 'logout', () => login()));
  header.replaceChildren(h('div', { class: 'masthead wrap between' }, brand, prefs));
  document.querySelector('footer a').textContent = t('Download source', '下载源代码');
  if (!session) return;
  const nav = h('nav', { class: 'wrap', 'aria-label': t('Console', '控制台') });
  for (const [id, [, en, zh]] of Object.entries(pages)) {
    if (id === 'credentials' && !session.info.admin) continue;
    const tab = button(t(en, zh), id, () => session.go(id), 'tab');
    tab.dataset.page = id;
    nav.append(tab);
  }
  header.append(nav);
}

function serverInfo(info) {
  const limits = info.limits;
  const values = [
    [t('Version', '版本'), info.version],
    [t('Image', '镜像'), info.image],
    [t('Credential', '凭据'), info.credentialId],
    [t('Access', '权限'), info.admin ? t('Administrator', '管理员') : t('Device', '设备')],
    [t('Scope', '访问范围'), info.volumeId || t('All workspaces', '全部工作区')],
    [t('Backups', '备份'), info.backupConfigured ? t('Configured', '已配置') : t('Not configured', '未配置')],
    ['CPU', limits.cpus], [t('Memory', '内存'), limits.memoryMB + ' MB'],
    [t('Time limit', '时间上限'), limits.timeoutSeconds + ' s'],
    [t('Output limit', '输出上限'), size(limits.outputBytes)],
    [t('Workspace limit', '工作区容量'), size(limits.volumeBytes)],
    [t('Concurrent tasks', '并发任务'), limits.concurrent],
  ];
  dialog(t('Server details', '服务器详情'), [code(location.host),
    h('dl', { class: 'facts' }, values.flatMap(([label, value]) => [h('dt', {}, label), h('dd', {}, value)]))]);
}

function deviceToken(value) {
  return preference('device', value, 'sessionStorage');
}

async function connect(value, remember, current, deviceOnly = false) {
  const api = new Sandbox(value);
  let info;
  try {
    info = await api.info();
    if (deviceOnly && info.admin !== false) throw new APIError(403);
  } catch (error) {
    api.close();
    if (error instanceof APIError && [401, 403].includes(error.status)) {
      throw new Error(t('Invalid or expired token. Check the token and try again.', '令牌无效或已过期，请检查后重试。'));
    }
    throw error;
  }
  if (!current()) return api.close();
  const save = remember && info.admin === false;
  deviceToken(save ? value : null);
  start(api, info);
  if (save && deviceToken() !== value) {
    session.flash(t('Tab storage is unavailable. Sign in again after a reload.', '标签页存储不可用，刷新后请重新登录。'));
  }
}

function pairing(remember) {
  const content = h('div', { class: 'stack', 'aria-live': 'polite' });
  const modal = dialog(t('Pair this device', '配对此设备'), [content]);
  const controller = new AbortController();
  const current = () => modal.open && modal.isConnected && !controller.signal.aborted;
  modal.addEventListener('close', () => controller.abort(), { once: true });
  async function request() {
    content.replaceChildren(loading());
    let token;
    try {
      token = await pairDevice(controller.signal, (codeValue, expiry) => {
        content.replaceChildren(
          h('strong', { class: 'pair-code', dir: 'ltr' }, codeValue),
          note(t('Waiting for approval · Expires ', '等待批准 · 到期时间 ') + date(expiry)),
          h('p', {}, t('Ask an administrator to run this command with their admin token. Replace NAME with a name for this device.',
            '请管理员使用管理员令牌执行以下命令，并将 NAME 替换为设备名称。')),
          h('pre', { dir: 'ltr', tabindex: 0 }, 'sandbox pair ' + codeValue + ' NAME --ttl 1h'),
          note(t('For access to one workspace, append --volume VOL with its ID.',
            '如需限制到单个工作区，请追加 --volume VOL，并将 VOL 替换为工作区 ID。')));
      });
    } catch (error) {
      if (current()) content.replaceChildren(error.status === 410
        ? warning(t('This code expired.', '配对码已过期。')) : alertBox(error),
        button(t('Get a new code', '获取新配对码'), 'refresh', request));
      return;
    }
    async function finish() {
      if (!current()) return;
      content.replaceChildren(loading());
      try {
        await connect(token, remember, current, true);
        modal.close();
      } catch (error) {
        if (current()) content.replaceChildren(alertBox(error), button(t('Try again', '重试'), 'refresh', finish));
      }
    }
    await finish();
  }
  request();
}

function login(expired = false) {
  session?.view?.abort();
  session?.api.close();
  session = null;
  deviceToken(null);
  document.querySelectorAll('dialog').forEach(node => node.remove());
  document.title = 'Ramulus Sandbox';
  chrome();
  const token = input({
    type: 'password', spellcheck: 'false', autocapitalize: 'none', placeholder: t('Paste a token', '粘贴令牌'),
  });
  const remember = input({ type: 'checkbox', required: false });
  const signIn = form([
    expired && warning(t('Your token is no longer valid. Sign in again.', '令牌已失效，请重新登录。')),
    field(t('Access token', '访问令牌'), token),
    h('label', { class: 'check' }, remember, t('Remember device token in this tab', '在此标签页记住设备令牌')),
    note(t('Admin tokens stay in memory only. Signing out clears the saved device token.',
      '管理员令牌仅保留在内存中，退出登录将清除保存的设备令牌。')),
  ], async node => {
    const value = token.value.trim();
    token.value = '';
    try {
      await connect(value, remember.checked, () => node.isConnected);
    } catch (error) {
      token.focus();
      throw error;
    }
  }, submit(t('Connect', '连接'), 'arrow'));
  const pair = button(t('Sign in with a device code', '使用配对码登录'), 'credentials', () => {
    if (!signIn.hasAttribute('aria-busy')) pairing(remember.checked);
  });
  const content = h('section', { class: 'login' },
    h('div', { class: 'illustration' }, h('img', { src: '/static/garden.svg', alt: '' })),
    h('div', { class: 'login-form stack' },
      h('div', { class: 'host' }, icon('server'), location.host),
      h('h1', {}, t('Open your sandbox', '连接你的沙箱')),
      h('p', {}, t('Use a device token or, for the first sign-in, open ', '使用设备令牌。首次登录时，请打开服务器数据目录下的 '),
        code('admin.token'), t(' in the server’s data directory.', '。')),
      signIn, pair));
  main.className = 'welcome wrap';
  main.replaceChildren(content);
  if (expired) token.focus();
}

// Job and recovery identifiers are separate from optional device sign-in.
function start(api, info) {
  const prefix = info.credentialId + '.';
  const remember = (name, value) => preference(prefix + name, value, 'sessionStorage');
  const app = {
    api, info, lastJob: remember('job'),
    async volumes() {
      return app.info.volumeId ? [await api.volume(app.info.volumeId)] : api.volumes();
    },
    selectJob(id) { remember('job', app.lastJob = id); },
  };
  session = app;
  const feedback = h('div', { class: 'feedback', id: 'feedback', 'aria-live': 'polite' });
  const recovery = h('div', { class: 'feedback', 'aria-live': 'polite' });
  const title = h('h1', { tabindex: '-1' });
  const server = button('', 'server', () => serverInfo(app.info), 'plain server');
  const refresh = button('', null, async () => {
    const current = await api.info();
    if (app !== session) return;
    app.info = current;
    app.go(app.page, app.options);
  }, 'plain');
  const host = h('div', {});
  const scope = h('div', { class: 'feedback' });
  main.className = 'wrap console stack';
  main.replaceChildren(h('div', { class: 'between page-title' }, title, row(server, refresh)), recovery, feedback, scope, host);

  app.flash = text => {
    if (session === app) feedback.replaceChildren(notice(text));
  };
  app.go = async (page, options = {}) => {
    if (session !== app) return;
    app.view?.abort();
    app.view = new AbortController();
    app.page = page;
    app.options = options;
    const [render, en, zh] = pages[page];
    const root = h('div', { class: 'stack' }, loading());
    host.replaceChildren(root);
    feedback.replaceChildren();
    title.textContent = t(en, zh);
    document.title = title.textContent + ' · Ramulus Sandbox';
    refresh.replaceChildren(icon('refresh'), t('Refresh', '刷新'));
    scope.replaceChildren();
    if (app.info.volumeId) scope.append(notice(t('Workspace access limited to ', '仅可访问工作区 ') + app.info.volumeId));
    server.replaceChildren(h('span', { class: 'dot ' + (app.info.runnerReady ? 'ready' : 'offline') }),
      app.info.runnerReady ? t('Runner ready', '运行器就绪') : t('Runner unavailable', '运行器不可用'));
    server.title = t('Server details', '服务器详情');
    for (const tab of header.querySelectorAll('[data-page]')) {
      if (tab.dataset.page === page) tab.setAttribute('aria-current', 'page');
      else tab.removeAttribute('aria-current');
    }
    title.focus({ preventScroll: true });
    window.scrollTo(0, 0);
    try {
      await render(app, root, app.view.signal);
    } catch (error) {
      root.replaceChildren(alertBox(error), row(button(t('Try again', '重试'), 'refresh', () => app.go(page, options))));
    }
  };
  api.expired = () => { if (app === session) login(true); };
  trackChanges(app, remember, recovery);
  chrome();
  app.go('tasks');
}

function trackChanges(app, remember, host) {
  const pending = new Map();
  const panels = new Map();
  app.translateRecovery = () => panels.forEach(render => render());
  const persist = () => remember('pending', JSON.stringify([...pending.values()]));
  function forget(key) {
    pending.delete(key);
    persist();
  }

  // A lookup is safe even for creation of a device credential, whose token
  // is only present on the original response.
  function follow(entry) {
    const { key, kind } = entry;
    const panel = h('div', { class: 'notice stack' });
    host.append(panel);
    async function check(attempt = 0) {
      if (session !== app || !panel.isConnected) return;
      panels.set(key, () => panel.replaceChildren(t('Checking the original operation…', '正在查询原操作…'), code(key)));
      panels.get(key)();
      let op, problem;
      try {
        op = await app.api.byKey(key);
      } catch (error) {
        problem = error;
      }
      if (session !== app || !panel.isConnected) return;
      const waiting = !op || op.state === 'running';
      if (waiting && attempt < 3) {
        setTimeout(() => check(attempt + 1), 1200 * 2 ** attempt);
        return;
      }
      if (!waiting) forget(key);
      panels.set(key, () => render(op, problem, waiting));
      panels.get(key)();
    }
    function render(op, problem, waiting) {
      const actions = row();
      panel.replaceChildren(
        waiting ? t('No final result yet. Check before repeating this action.', '结果待确认，请查询后再决定是否重复操作。')
          : t('Recovered operation', '已找回操作记录'),
        code(op?.id || key), actions);
      if (op) actions.append(status(op.state));
      if (op?.error) panel.append(warning(op.error));
      if (problem) panel.append(alertBox(problem));
      if (waiting) actions.append(button(t('Check again', '重新查询'), 'refresh', () => check()));
      if (kind === 'issue' && op?.state === 'succeeded') {
        panel.append(warning(t('The token cannot be shown again. Revoke the credential before replacing it.',
          '令牌无法再次显示，请先撤销该凭据再创建新凭据。')));
      }
      if ((kind === 'run' || kind === 'cancel') && op?.resourceId) {
        actions.append(button(t('Open task', '查看任务'), 'tasks',
          () => app.go('tasks', { jobId: op.resourceId })));
      } else if (kind === 'volume' && op?.resourceId && op.state === 'succeeded') {
        actions.append(button(t('Open workspace', '打开工作区'), 'workspaces',
          () => app.go('workspaces', { volumeId: op.resourceId })));
      }
      actions.append(button(t('Dismiss', '忽略'), 'close', () => {
        forget(key);
        panels.delete(key);
        panel.remove();
      }, 'plain'));
    }
    check();
  }
  app.api.track = (stage, entry) => {
    if (app !== session) return;
    if (stage === 'pending') {
      pending.set(entry.key, entry);
      persist();
    } else if (stage === 'unknown') {
      follow(entry);
    } else {
      if (stage === 'accepted') app.receipt = entry.id;
      forget(entry.key);
    }
  };
  try {
    for (const entry of JSON.parse(remember('pending') || '[]')) {
      if (/^[0-9a-f]{32}$/.test(entry.key)) {
        pending.set(entry.key, entry);
        follow(entry);
      }
    }
  } catch {
    remember('pending', null);
  }
}

async function restoreDevice() {
  const saved = deviceToken();
  if (!saved) return login();
  const pending = loading();
  main.className = 'welcome wrap';
  main.replaceChildren(pending);
  try {
    await connect(saved, true, () => pending.isConnected, true);
  } catch (error) {
    if (!pending.isConnected) return;
    if (error instanceof TypeError || error instanceof DOMException || error.status >= 500 || error.status === 429) {
      chrome();
      main.replaceChildren(h('section', { class: 'card stack' },
        h('h1', {}, t('Reconnect this device', '重新连接此设备')), alertBox(error),
        row(button(t('Try again', '重试'), 'refresh', restoreDevice, 'primary'),
          button(t('Sign out', '退出登录'), 'logout', () => login()))));
      return;
    }
    login();
    main.querySelector('.feedback').replaceChildren(alertBox(error));
  }
}

restoreDevice();
