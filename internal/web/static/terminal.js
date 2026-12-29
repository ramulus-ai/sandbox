// SPDX-License-Identifier: AGPL-3.0-only
import { Unconfirmed } from './client.js';
import { t, h, note, stack, row, button, form, input, field, submit, warning, alertBox } from './ui.js';

// A cursor counts bytes, not displayed characters. UTF-8 sequences may span
// polls, and a server-side truncation breaks any partial sequence.
export class TerminalLog {
  cursor = 0;
  text = '';
  truncated = false;
  #decoder = new TextDecoder();

  append(frame) {
    const bytes = Uint8Array.from(atob(frame.data || ''), c => c.charCodeAt(0));
    if (frame.truncated) {
      this.#decoder = new TextDecoder();
      this.text = '';
      this.truncated = true;
    }
    this.text += this.#decoder.decode(bytes, { stream: !frame.closed });
    if (this.text.length > 65536) {
      this.text = this.text.slice(-65536);
      this.truncated = true;
    }
    this.cursor = frame.cursor;
  }
}

export function shellPanel(api, id) {
  const log = new TerminalLog();
  const panel = stack();
  const controls = row();
  const feedback = h('div', { class: 'feedback', role: 'status' });
  const output = h('pre', { tabindex: 0, dir: 'ltr', 'aria-label': t('Shell output', 'Shell 输出') });
  const truncated = warning(t('Earlier output was truncated.', '较早的输出已被截断。'));
  const line = input({ required: false, autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', dir: 'ltr' });
  let timer, generation = 0, opened = false, finished = false;

  const send = form([field(t('Shell input', 'Shell 输入'), line)], async () => {
    const value = line.value;
    try {
      await api.writeTerminal(id, value + '\n');
    } catch (error) {
      if (error instanceof RangeError) {
        throw new Error(t('The line including its newline must fit in 4,096 bytes.', '含换行符的输入不能超过 4,096 字节。'));
      }
      if (error instanceof Unconfirmed && line.value === value) line.value = '';
      throw error;
    }
    if (line.value === value) line.value = '';
    line.focus();
  }, submit(t('Send line', '发送一行'), 'arrow'));
  send.classList.add('shell-form');

  function pause() {
    generation++;
    clearTimeout(timer);
    send.hidden = true;
    controls.replaceChildren(button(opened ? t('Reconnect shell', '重新连接 Shell') : t('Open shell', '打开 Shell'),
      'tasks', open));
  }

  function close() {
    if (finished) return;
    finished = true;
    pause();
    line.value = '';
    controls.replaceChildren();
    if (!opened) panel.hidden = true;
    else feedback.replaceChildren(note(t('Shell closed.', 'Shell 已关闭。')));
  }

  async function read(current) {
    if (generation !== current) return;
    try {
      const frame = await api.terminal(id, log.cursor);
      if (generation !== current) return;
      log.append(frame);
      feedback.replaceChildren();
      truncated.hidden = !log.truncated;
      if (output.textContent !== log.text) {
        const atEnd = output.scrollTop + output.clientHeight >= output.scrollHeight - 8;
        output.textContent = log.text;
        if (atEnd) output.scrollTop = output.scrollHeight;
      }
      if (frame.closed) return close();
      send.hidden = false;
      timer = setTimeout(() => read(current), 1200);
    } catch (error) {
      if (generation !== current) return;
      if (error.status === 409) return close();
      if ([401, 403, 404].includes(error.status)) {
        opened = false;
        pause();
        feedback.replaceChildren(alertBox(error));
        return;
      }
      send.hidden = true;
      feedback.replaceChildren(note(t('Reconnecting to the shell…', '正在重新连接 Shell…')));
      timer = setTimeout(() => read(current), 3000);
    }
  }

  async function open() {
    const current = ++generation;
    if (!opened) {
      await api.writeTerminal(id, '');
      if (generation !== current) return;
      opened = true;
    }
    output.hidden = false;
    controls.replaceChildren(button(t('Disconnect', '断开连接'), 'stop', () => {
      pause();
      feedback.replaceChildren(note(t('Disconnected. The shell continues in the sandbox.', '连接已断开，Shell 仍在沙箱中运行。')));
    }, 'plain'));
    await read(current);
  }

  output.hidden = truncated.hidden = true;
  panel.append(h('hr'), controls,
    note(t('Plain sh, without a TTY. The server retains the latest 64 KiB while the task runs.',
      '普通 sh，无 TTY。任务运行时服务器保留最近 64 KiB 的输出。')),
    feedback, truncated, output, send);
  pause();
  return { panel, close };
}
