// SPDX-License-Identifier: AGPL-3.0-only

export class APIError extends Error {
  constructor(status, result) {
    super(result?.error?.message || 'HTTP ' + status);
    this.status = status;
    this.code = result?.error?.code;
    this.operationId = result?.operationId;
  }
}

// A transport failure does not mean the server rejected the change. The
// console follows the receipt by key and never resubmits a mutation on retry.
export class Unconfirmed extends Error {}

function segment(id) {
  if (!id || id === '.' || id === '..' || /[/\\?#\s]/.test(id)) {
    throw new TypeError('Invalid ID');
  }
  return encodeURIComponent(id);
}

function newKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
}

export const uploadLimit = 16 * 1024 * 1024;
export const minMemoryMB = 32;

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', cancel, { once: true });
  });
}

// Pairing is anonymous. Only the short code and expiry are shared with the
// view. Never put the verifier in a URL, storage or a recovery receipt.
export async function pairDevice(signal, display, pause = wait) {
  async function post(route, data) {
    signal.throwIfAborted();
    const response = await fetch('/v1/pairing/' + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data), cache: 'no-store', mode: 'same-origin',
      credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    });
    if (!response.ok) throw new APIError(response.status);
    return [response.status, await response.json()];
  }
  const [, { code, verifier, expiresAt }] = await post('start', {});
  if (!/^[A-F0-9]{8}$/.test(code) || !verifier) throw new APIError(502);
  signal.throwIfAborted();
  display(code, expiresAt);
  for (;;) {
    signal.throwIfAborted();
    await pause(2000, signal);
    const [status, value] = await post('poll', { verifier });
    signal.throwIfAborted();
    if (status === 202 && value.pending) continue;
    if (status === 200 && value.token) return value.token;
    throw new APIError(502);
  }
}

export class Sandbox {
  #token;
  #session = new AbortController();

  constructor(token, { expired, track } = {}) {
    this.#token = token;
    this.expired = expired;
    this.track = track;
  }

  close() {
    this.#session.abort();
    this.#token = '';
  }

  async #request(path, { key, method = 'GET', data, binary } = {}) {
    const headers = { Authorization: 'Bearer ' + this.#token };
    let body;
    if (key) {
      headers['Idempotency-Key'] = key;
      const raw = data instanceof Blob;
      headers['Content-Type'] = raw ? 'application/octet-stream' : 'application/json';
      body = raw ? data : JSON.stringify(data);
    }
    const signal = AbortSignal.any([
      this.#session.signal, AbortSignal.timeout(key || binary ? 120000 : 15000),
    ]);
    const response = await fetch('/v1' + path, {
      method, headers, body, signal, cache: 'no-store', credentials: 'omit',
      mode: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer',
    });
    const operationId = response.headers.get('X-Operation-Id');
    if (!response.ok) {
      const error = new APIError(response.status, await response.json().catch(() => null));
      error.operationId ||= operationId;
      if (response.status === 401) this.expired?.();
      throw error;
    }
    const value = binary ? await response.blob() : await response.json();
    return { value, operationId };
  }

  async #get(path, binary = false) {
    return (await this.#request(path, { binary })).value;
  }

  async #list(path) {
    return (await this.#get(path)).items ?? [];
  }

  async #change(kind, path, data = {}, method = 'POST') {
    const entry = { key: newKey(), kind };
    this.track?.('pending', entry);
    let result;
    try {
      result = await this.#request(path, { key: entry.key, method, data });
    } catch (error) {
      if (error instanceof APIError && error.status < 500 && error.status !== 408) {
        this.track?.('rejected', entry);
        throw error;
      }
      if (this.#session.signal.aborted) throw error;
      this.track?.('unknown', entry);
      throw new Unconfirmed(entry.key);
    }
    this.track?.('accepted', { ...entry, id: result.operationId });
    return result.value;
  }

  info() { return this.#get('/info'); }
  volumes() { return this.#list('/volumes'); }
  volume(id) { return this.#get('/volumes/' + segment(id)); }
  create(name) { return this.#change('volume', '/volumes', { name }); }
  wake(id) { return this.#change('volume', '/volumes/' + segment(id) + '/wake'); }
  stop(id) { return this.#change('volume', '/volumes/' + segment(id) + '/stop'); }
  removeVolume(id) { return this.#change('delete', '/volumes/' + segment(id) + '/delete', { confirm: id }); }
  files(id) { return this.#list('/volumes/' + segment(id) + '/files'); }
  download(id, path) { return this.#get('/volumes/' + segment(id) + '/file?path=' + encodeURIComponent(path), true); }
  upload(id, path, file) {
    if (file.size > uploadLimit) throw new RangeError('16 MiB');
    return this.#change('file', '/volumes/' + segment(id) + '/file?path=' + encodeURIComponent(path), file, 'PUT');
  }

  jobs() { return this.#list('/jobs'); }
  job(id) { return this.#get('/jobs/' + segment(id)); }
  run(spec) { return this.#change('run', '/jobs', spec); }
  cancel(id) { return this.#change('cancel', '/jobs/' + segment(id) + '/cancel'); }
  terminal(id, cursor) {
    return this.#get('/jobs/' + segment(id) + '/terminal?cursor=' + encodeURIComponent(cursor));
  }
  writeTerminal(id, input) {
    if (new TextEncoder().encode(input).length > 4096) throw new RangeError('4096 bytes');
    return this.#change('terminal', '/jobs/' + segment(id) + '/terminal', { input });
  }

  snapshots() { return this.#list('/snapshots'); }
  backup(id) { return this.#change('backup', '/volumes/' + segment(id) + '/snapshots'); }
  restore(id, name) { return this.#change('volume', '/snapshots/' + segment(id) + '/restore', { name }); }
  removeSnapshot(id) { return this.#change('delete', '/snapshots/' + segment(id) + '/delete', { confirm: id }); }
  exportVolume(id) { return this.#get('/volumes/' + segment(id) + '/export', true); }
  importVolume(name, file) { return this.#change('volume', '/volumes/import?name=' + encodeURIComponent(name), file); }

  operations() { return this.#list('/operations'); }
  operation(id) { return this.#get('/operations/' + segment(id)); }
  byKey(key) { return this.#get('/operations/by-key/' + segment(key)); }
  credentials() { return this.#list('/credentials'); }
  issue(name, ttlSeconds, volumeId) {
    const spec = { name, ttlSeconds };
    if (volumeId) spec.volumeId = volumeId;
    return this.#change('issue', '/credentials', spec);
  }
  approve(code, name, ttlSeconds, volumeId) {
    const spec = { code, name, ttlSeconds };
    if (volumeId) spec.volumeId = volumeId;
    return this.#change('approve', '/pairing/approve', spec);
  }
  revoke(id) { return this.#change('revoke', '/credentials/' + segment(id) + '/revoke'); }
}

// Split a command line into argv without expanding variables, globbing or
// starting a shell. A quoted empty argument is significant.
export function parseCommand(line) {
  const args = [];
  let word = '', quote = '', escaped = false, started = false;
  for (const char of line) {
    if (escaped) {
      word += char;
      escaped = false;
    } else if (char === '\\' && quote !== "'") {
      escaped = true;
    } else if (quote) {
      if (char === quote) quote = '';
      else word += char;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (/\s/.test(char)) {
      if (started) args.push(word);
      word = '';
      started = false;
      continue;
    } else {
      word += char;
    }
    started = true;
  }
  if (started) args.push(word);
  if (quote || escaped || !args[0]) throw new SyntaxError('Invalid command');
  return args;
}

export function jobSpec(values) {
  const spec = { command: parseCommand(values.command) };
  if (values.volumeId) spec.volumeId = values.volumeId;
  for (const field of ['cpus', 'memoryMB', 'timeoutSeconds']) {
    if (values[field]) spec[field] = Number(values[field]);
  }
  if (spec.memoryMB !== undefined && (!Number.isInteger(spec.memoryMB) || spec.memoryMB < minMemoryMB)) {
    throw new RangeError('memoryMB');
  }
  return spec;
}

// Only the selected job is polled. An offline tab keeps its last result while
// waiting, and a late response cannot replace the next selection.
export function followJob(api, id, { update, failed }, initial, clock = globalThis) {
  let timer, stopped = false, failures = 0;
  function accept(job) {
    failures = 0;
    update(job);
    if (job.state === 'running') timer = clock.setTimeout(read, 1500);
  }
  async function read() {
    let job;
    try {
      job = await api.job(id);
    } catch (error) {
      if (stopped) return;
      const retry = !(error instanceof APIError && [400, 401, 403, 404].includes(error.status));
      failed(error, retry);
      if (retry) timer = clock.setTimeout(read, Math.min(15000, 1000 * 2 ** failures++));
      return;
    }
    if (!stopped) accept(job);
  }
  if (initial) accept(initial);
  else read();
  return () => {
    stopped = true;
    clock.clearTimeout(timer);
  };
}
