// Node 24 runs the shipped transfer module. Only browser I/O is replaced.
// The worker double concatenates bytes. Container parsing is tested separately.
import assert from 'node:assert/strict';
import test from 'node:test';

const source = 'https://video.test';
const url = source + '/sample.mp4';
const resumeId = '01234567-89ab-cdef-0123-456789abcdef';
const video = 'abcdefghij';
const original = '"unique-strong-test-validator"';
const stats = { type: 'transfer-stats' };
let instance = 0;

function response(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'video/mp4',
      'Content-Length': String(body.length),
      ETag: original,
      ...headers
    }
  });
}

// A stream that ends before the advertised length models a dropped connection.
const interrupted = (headers = {}) => response(video.slice(0, 4), 200, { 'Content-Length': '10', ...headers });
const tail = () => response(video.slice(4), 206, { 'Content-Range': 'bytes 4-9/10' });

class MemoryDirectory {
  files = new Map();
  fault = '';
  accesses = 0;
  faults = 0;
  denied = '';

  async getDirectoryHandle() {
    this.accesses++;
    return this;
  }

  keys() { return this.files.keys(); }
  async removeEntry(name) {
    if (this.denied && name.endsWith(this.denied)) throw new DOMException('blocked', 'NotAllowedError');
    this.files.delete(name);
  }

  async getFileHandle(name, { create = false } = {}) {
    if (!this.files.has(name)) {
      if (!create) throw new DOMException('missing', 'NotFoundError');
      this.files.set(name, new Blob());
    }
    return {
      getFile: async () => {
        if (this.fault && name.endsWith(this.fault)) {
          this.faults++;
          throw new DOMException('fixture-only-disk-error', 'NotReadableError');
        }
        return this.files.get(name);
      },
      createWritable: async () => {
        if (this.noMetadataSpace) throw new DOMException('quota', 'QuotaExceededError');
        let bytes;
        return {
          async write(data) { bytes = new Blob([data]); },
          close: async () => { this.files.set(name, bytes); },
          async abort() {}
        };
      },
      failOpen: () => this.failOpen,
      writeChunk: bytes => this.files.set(name, bytes)
    };
  }
}

class MemoryWorker {
  async postMessage({ op, file, offset, chunk }) {
    let result;
    try {
      switch (op) {
        case 'open':
          if (offset && file.failOpen()) {
            this.onmessage({ data: { ok:false, retryRead:true, error:'无法读写本机视频临时文件' } });
            return;
          }
          this.file = file;
          this.data = offset ? await file.getFile() : new Blob();
          break;
        case 'append':
          this.data = new Blob([this.data, chunk]);
          this.file?.writeChunk(this.data);
          break;
        case 'finish':
          result = { bytes: this.data.size, blob: this.data, kind: 'video', ext: 'mp4' };
          break;
        case 'close': break;
        default: throw Error('Unexpected worker operation ' + op);
      }
      this.onmessage({ data: { ok: true, result } });
    } catch (err) {
      this.onmessage({ data: { ok: false, error: err.message } });
    }
  }
  terminate() {}
}

function replace(t, obj, key, value) {
  const before = Object.getOwnPropertyDescriptor(obj, key);
  Object.defineProperty(obj, key, { value, configurable: true });
  t.after(() => {
    if (before) Object.defineProperty(obj, key, before);
    else Reflect.deleteProperty(obj, key);
  });
}

async function setup(t, ...replies) {
  const dir = new MemoryDirectory();
  const ranges = [], calls = [];
  replace(t, navigator, 'storage', { getDirectory: async () => dir });
  replace(t, globalThis, 'Worker', MemoryWorker);
  replace(t, globalThis, 'chrome', { runtime: { sendMessage: async () => {} } });
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    ranges.push(new Headers(options.headers).get('Range'));
    calls.push(options);
    if (!replies.length) throw Error('Unexpected request');
    return replies.shift();
  });
  t.after(() => {
    for (const opts of calls) {
      assert.equal(opts.credentials, 'omit');
      assert.equal(opts.referrerPolicy, 'no-referrer');
      assert.equal(opts.redirect, 'error');
    }
  });

  // Import a fresh module to simulate an offscreen document restart. Only the
  // directory survives. Stop periodic housekeeping when this test finishes.
  const timers = new Set();
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (...args) => {
    const id = interval(...args);
    timers.add(id);
    return id;
  });
  function stopTimers() {
    for (const id of timers) clearInterval(id);
    timers.clear();
  }
  t.after(stopTimers);
  let api;
  async function restart() {
    stopTimers();
    api = await import('../transfer.js?test=' + (++instance));
  }
  await restart();

  function request(media, overrides = {}) {
    const msg = { source, url, privateMode: false, media: { video: true, ...media }, ...overrides };
    return api.fetchVideo(msg, new AbortController().signal);
  }
  return {
    dir, ranges, restart,
    preview: overrides => request({}, overrides),
    download: overrides => request({ transfer: 'test', resumeId, expires: Date.now() + 60_000 }, overrides),
    manage: (command = stats) => api.manageTransfers(command)
  };
}

async function verifyFile(result, expected, offset) {
  assert.equal(result.ok, true, result.error);
  try {
    assert.equal(result.resumedBytes, offset);
    assert.equal(await result.blob.text(), expected);
  } finally {
    result.release();
  }
}

test('an active preview cannot swallow the checkpoint of a later download', async t => {
  const gate = Promise.withResolvers();
  const env = await setup(t, gate.promise, interrupted(), tail());
  const preview = env.preview();
  await new Promise(setImmediate);
  const pending = [...env.ranges];
  const download = env.download();
  gate.resolve(interrupted());
  assert.deepEqual(pending, [null]); // The preview had already requested data.
  assert.equal((await preview).ok, false);
  assert.equal((await download).ok, false);
  assert.equal((await env.manage()).partialBytes, 4);
  await verifyFile(await env.download(), video, 4);
  assert.deepEqual(env.ranges, [null, null, 'bytes=4-']);
});

for (const suffix of ['.json', '.part']) {
  test('a transient read failure preserves the checkpoint and its data ' + suffix, async t => {
    const env = await setup(t, interrupted(), tail());
    assert.equal((await env.download()).ok, false);
    assert.equal((await env.manage()).partialBytes, 4);
    const saved = [...env.dir.files.keys()];
    env.dir.fault = suffix;
    await assert.rejects(env.manage(), { name: 'NotReadableError' });
    env.dir.fault = '';
    assert.ok(env.dir.faults > 0);
    assert.deepEqual([...env.dir.files.keys()], saved);
    assert.equal((await env.manage()).partialBytes, 4);
    await verifyFile(await env.download(), video, 4);
    assert.deepEqual(env.ranges, [null, 'bytes=4-']);
  });
}

test('restart uses the verified prefix and omits the raw URL and ETag from disk metadata', async t => {
  const env = await setup(t, interrupted(), tail());
  const failure = await env.download();
  assert.equal(failure.ok, false);
  assert.equal(failure.retryable, true);
  const meta = await env.dir.files.get(resumeId + '.json').text();
  assert.doesNotMatch(meta, /video\.test|sample\.mp4|unique-strong-test-validator/);
  assert.equal((await env.manage()).partialBytes, 4);
  await env.restart();
  assert.equal((await env.manage({ type: 'purge-transfer', keepIds: [resumeId] })).partialCount, 1);
  assert.deepEqual(env.ranges, [null]);
  await verifyFile(await env.download(), video, 4);
  assert.deepEqual(env.ranges, [null, 'bytes=4-']);
  assert.equal((await env.manage()).partialBytes, 0);
  assert.equal(env.dir.files.size, 0);
});

const changed = 'ABCDEFGHIJ';
const changedTail = (headers = {}) => response(changed.slice(4), 206, {
  'Content-Range': 'bytes 4-9/10',
  ...headers
});

for (const [reason, reply] of [
  ['changed ETag', () => changedTail({ ETag: '"new-version"' })],
  ['weak ETag', () => changedTail({ ETag: 'W/' + original })],
  ['different range', () => changedTail({ 'Content-Range': 'bytes 3-8/10' })],
  ['changed total length', () => changedTail({ 'Content-Range': 'bytes 4-9/11' })],
  ['wrong segment length', () => changedTail({ 'Content-Length': '7' })],
  ['412', () => response('', 412)],
  ['416', () => response('', 416, { 'Content-Range': 'bytes */10' })]
]) {
  test('restart from byte zero on ' + reason, async t => {
    const env = await setup(t, interrupted(), reply(), response(changed));
    assert.equal((await env.download()).ok, false);
    await verifyFile(await env.download(), changed, 0);
    assert.deepEqual(env.ranges, [null, 'bytes=4-', null]);
    assert.equal((await env.manage()).partialCount, 0);
    assert.equal(env.dir.files.size, 0);
  });
}

test('a 200 response to Range replaces the prefix without an extra request', async t => {
  const env = await setup(t, interrupted(), response(changed));
  assert.equal((await env.download()).ok, false);
  await verifyFile(await env.download(), changed, 0);
  assert.deepEqual(env.ranges, [null, 'bytes=4-']);
  assert.equal((await env.manage()).partialCount, 0);
  assert.equal(env.dir.files.size, 0);
});

for (const [reason, headers, overrides] of [
  ['a private download', {}, { privateMode: true }],
  ['a weak validator', { ETag: 'W/' + original }],
  ['a no-store response', { 'Cache-Control': 'no-store' }],
  ['a private response', { 'Cache-Control': 'private' }],
  ['a cookie-dependent response', { Vary: 'Cookie' }],
  ['a signed URL', {}, { url: url + '?token=test-only' }]
]) {
  test('no recovery record for ' + reason, async t => {
    const env = await setup(t, interrupted(headers), response(video));
    assert.equal((await env.download(overrides)).ok, false);
    assert.equal(env.dir.files.size, 0);
    await verifyFile(await env.download(overrides), video, 0);
    assert.deepEqual(env.ranges, [null, null]);
  });
}

test('private requests bypass preview cache and never open disk storage', async t => {
  // No Content-Length normally selects disk storage even for a short response.
  const env = await setup(t, response(video), new Response(changed), new Response(changed));
  await verifyFile(await env.preview(), video, 0);
  const cached = await env.preview();
  assert.equal(cached.reused, true);
  await verifyFile(cached, video, 0);
  for (let i = 0; i < 2; i++) {
    const restricted = await env.download({ privateMode: true });
    assert.equal(restricted.reused, false);
    await verifyFile(restricted, changed, 0);
  }
  assert.equal(env.dir.accesses, 0);
  assert.deepEqual(env.ranges, [null, null, null]);
});

test('explicit queue cleanup removes both files and prevents a later range request', async t => {
  const env = await setup(t, interrupted(), response(video));
  assert.equal((await env.download()).ok, false);
  assert.equal((await env.manage()).partialBytes, 4);
  await env.manage({ type: 'purge-transfer', ids: [resumeId] });
  assert.equal(env.dir.files.size, 0);
  await verifyFile(await env.download(), video, 0);
  assert.deepEqual(env.ranges, [null, null]);
});

test('a temporary HTTP error does not drop an existing prefix', async t => {
  const env = await setup(t, interrupted(), response('', 503), tail());
  assert.equal((await env.download()).ok, false);
  const unavailable = await env.download();
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.retryable, true);
  assert.equal((await env.manage()).partialBytes, 4);
  await verifyFile(await env.download(), video, 4);
  assert.deepEqual(env.ranges, [null, 'bytes=4-', 'bytes=4-']);
});

for (const defect of ['malformed', 'expired']) {
  test('sweep removes a confirmed ' + defect + ' checkpoint', async t => {
    const env = await setup(t, interrupted(), response(video));
    assert.equal((await env.download()).ok, false);
    const key = resumeId + '.json';
    const saved = JSON.parse(await env.dir.files.get(key).text());
    const text = defect === 'malformed' ? '{' : JSON.stringify({ ...saved, expires: Date.now() - 1 });
    env.dir.files.set(key, new Blob([text]));
    await env.restart();
    assert.equal((await env.manage()).partialCount, 0);
    assert.equal(env.dir.files.size, 0);
    await verifyFile(await env.download(), video, 0);
    assert.deepEqual(env.ranges, [null, null]);
  });
}

test('a failed disk read is retryable and keeps the storage error out of user messages', async t => {
  const env = await setup(t, interrupted(), tail());
  assert.equal((await env.download()).ok, false);
  env.dir.fault = '.json';
  const failure = await env.download();
  assert.equal(failure.ok, false);
  assert.equal(failure.retryable, true);
  assert.doesNotMatch(JSON.stringify(failure), /fixture-only-disk-error|video\.test|unique-strong/);
  assert.deepEqual(env.ranges, [null]);
  env.dir.fault = '';
  await verifyFile(await env.download(), video, 4);
  assert.deepEqual(env.ranges, [null, 'bytes=4-']);
});

for (const suffix of ['.json', '.part']) {
  test('cleanup reports denied deletion and a retry removes just the leftover ' + suffix, async t => {
    const env = await setup(t, interrupted());
    assert.equal((await env.download()).ok, false);
    const other = 'unrelated-file.txt';
    env.dir.files.set(other, new Blob(['keep']));
    const purge = { type: 'purge-transfer', ids: [resumeId] };
    const blocked = [...env.dir.files.keys()].find(name => name.endsWith(suffix));
    assert.ok(blocked);
    env.dir.denied = suffix;
    await assert.rejects(env.manage(purge), { name: 'NotAllowedError' });
    assert.deepEqual([...env.dir.files.keys()], [blocked, other]);
    env.dir.denied = '';
    assert.equal((await env.manage(purge)).ok, true);
    assert.deepEqual([...env.dir.files.keys()], [other]);
  });
}

test('a verified resume does not rewrite an existing checkpoint when metadata storage is full', async t => {
  const env = await setup(t, interrupted(), tail());
  assert.equal((await env.download()).ok, false);
  env.dir.noMetadataSpace = true;
  await verifyFile(await env.download(), video, 4);
  assert.deepEqual(env.ranges, [null, 'bytes=4-']);
});

test('a worker read failure before appending does not discard the existing prefix', async t => {
  const env = await setup(t, interrupted(), tail(), tail());
  assert.equal((await env.download()).ok, false);
  env.dir.failOpen = true;
  const failure = await env.download();
  assert.equal(failure.ok, false);
  assert.equal((await env.manage()).partialBytes, 4);
  assert.equal(failure.retryable, true);
  env.dir.failOpen = false;
  await verifyFile(await env.download(), video, 4);
  assert.deepEqual(env.ranges, [null, 'bytes=4-', 'bytes=4-']);
});

test('an unreadable local preference store cannot authorize removal of recovery data', async t => {
  const {loadSettings} = await import('../lib.js');
  replace(t, globalThis, 'chrome', {storage:{
    local: {get:async () => { throw Error('test-only failure'); }},
    sync: {get:async () => ({resumeEnabled:true, historyEnabled:true})}
  }});
  await assert.rejects(loadSettings({requireLocal:true}), /本机偏好/);
  const fallback = await loadSettings();
  assert.equal(fallback.resumeEnabled,false);
  assert.equal(fallback.historyEnabled,false);
});

test('only local privacy switches activate recovery and history, even if sync fails', async t => {
  const {loadSettings} = await import('../lib.js');
  const storage = {
    local: {get:async () => ({})},
    sync: {get:async () => ({resumeEnabled:true, historyEnabled:true})}
  };
  replace(t, globalThis, 'chrome', {storage});
  const disabled = await loadSettings({requireLocal:true});
  assert.equal(disabled.resumeEnabled,false);
  assert.equal(disabled.historyEnabled,false);
  storage.local.get = async () => ({resumeEnabled:true,historyEnabled:true});
  storage.sync.get = async () => { throw Error('sync unavailable'); };
  const enabled = await loadSettings({requireLocal:true});
  assert.equal(enabled.resumeEnabled,true);
  assert.equal(enabled.historyEnabled,true);
});

test('site permissions match exact hosts and wildcard subdomains without crossing host boundaries', async () => {
  const {matchesSite} = await import('../network.js');
  for (const [rule, raw, expect] of [
    ['https://media.test/*','https://media.test:8443/a.mp4', true],
    ['https://media.test/*','http://media.test/a.mp4', false],
    ['https://*.media.test/*','https://media.test/', true],
    ['https://*.media.test/*','https://video.media.test/', true],
    ['https://*.media.test/*','https://notmedia.test/', false],
    ['https://*.media.test/*','https://media.test.other.test/', false],
    ['*://*/*','https://media.test/', true],
    ['<all_urls>','http://127.0.0.1:40123/', true],
    ['<all_urls>',undefined, false]
  ]) assert.equal(matchesSite([rule],raw),expect,rule+' '+raw);
});

test('site revocation evicts only previews that use that source or media host', async t => {
  const env = await setup(t,response(video),response(changed),response(changed),response(video));
  const first = {source:'https://a.test',url:'https://v.media.test/one.mp4'};
  const second = {source:'https://b.test',url:'https://other.test/two.mp4'};
  await verifyFile(await env.preview(first),video,0);
  await verifyFile(await env.preview(second),changed,0);
  const revoke=site=>env.manage({type:'purge-transfer', origins:[site], ids:[], abort:true});
  await revoke('https://*.media.test/*');
  const keep = await env.preview(second);
  assert.equal(keep.reused,true);
  await verifyFile(keep,changed,0);
  await verifyFile(await env.preview(first),changed,0);
  await revoke('https://b.test/*');
  await verifyFile(await env.preview(second),video,0);
  assert.equal(env.ranges.length,4);
});

test('revoking another website does not abort an active media request', async t => {
  const gate=Promise.withResolvers();
  const env=await setup(t,gate.promise);
  const pending=env.download();
  await new Promise(setImmediate);
  await env.manage({type:'purge-transfer', origins:['https://other.test/*'], ids:[], abort:true});
  gate.resolve(response(video));
  await verifyFile(await pending,video,0);
});
