// node --test tests/worker.test.mjs
// 每个用例独立运行实际写入线程。仅模拟浏览器文件接口，不读写本机视频目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createContext, runInContext} from 'node:vm';
import {describeVideo, invalid} from '../media-format.js';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const sha = read('../vendor/sha256.min.js');
// vm.Script 不解析 ESM。仅把这两个导入替换为上下文中加载的同一组依赖。
const source = read('../transfer-worker.js')
  .replace(/^import\s+['"]\.\/vendor\/sha256\.min\.js['"];?/m, '')
  .replace(/^import\s*\{[^}]+\}\s*from\s*['"]\.\/media-format\.js['"];?/m, '');

function worker() {
  const replies = [];
  const self = {postMessage: msg => replies.push(msg)};
  const context = createContext({
    self, describeVideo, invalid, Blob,
    FileReaderSync: class {
      readAsArrayBuffer(bytes) { return Uint8Array.from(bytes).buffer; }
    },
  });
  runInContext(sha, context, {filename:'vendor/sha256.min.js'});
  runInContext(source, context, {filename:'transfer-worker.js'});
  return async (op, data = {}) => {
    context.message = {data:{op, ...data}};
    // 磁盘返回 0 时若错误地无限重试，超时也会令测试失败。
    await runInContext('self.onmessage(message)', context, {timeout:3000});
    assert.equal(replies.length, 1, op);
    return replies.pop();
  };
}

// 合成的 WebM 容器结构，仅供检查文件索引、长度和散列，不用作解码样本。
const sample = Buffer.from('1a45dfa3874282847765626d18538067ff1654ae6b8dae8b838101e086b08140ba81401f43b6758100', 'hex');
const MiB = 1024 * 1024;

function disk(initial = Buffer.alloc(0)) {
  const state = {bytes:Buffer.from(initial), writes:[], closes:0, snapshots:0};
  const handle = {
    getSize: () => state.bytes.length,
    truncate(n) { state.bytes = state.bytes.subarray(0, n); },
    read(dst, {at}) { return state.bytes.copy(dst, 0, at, at + dst.length); },
    write(src, {at}) {
      assert.equal(state.closes, 0);
      assert.equal(at, state.bytes.length, '必须紧接上一块数据写入');
      const count = Math.min(src.length, state.maxWrite ?? src.length);
      state.writes.push(at);
      state.bytes = Buffer.concat([state.bytes, src.subarray(0, count)]);
      return count;
    },
    flush() {},
    close() { state.closes++; },
  };
  const file = {
    async createSyncAccessHandle() { return handle; },
    async getFile() {
      assert.equal(state.closes, 1, '读取最终文件前应先释放独占句柄');
      state.snapshots++;
      return {
        size:state.bytes.length,
        slice(start, end, type) {
          const bytes = state.bytes.subarray(start, end);
          return type ? new Blob([bytes], {type}) : bytes;
        },
      };
    },
  };
  const send = worker();
  const open = (offset = initial.length) => send('open', {file, offset, limit:8 * MiB});
  const append = chunk => send('append', {chunk});
  return {state, handle, open, append, send};
}

async function failure(d, reply, message) {
  assert.equal(reply.ok, false);
  assert.match(reply.error, message);
  assert.equal(reply.result, undefined);
  assert.equal(d.state.closes, 1, '异常后应释放独占句柄');
  assert.equal((await d.send('close')).ok, true);
  assert.equal(d.state.closes, 1, '重复清理不应再次关闭句柄');
}

test('续传遇到短写时从实际写入位置继续，最终字节与散列一致', async () => {
  const cut = 11;
  const d = disk(sample.subarray(0, cut));
  d.state.maxWrite = 3;
  assert.ok((await d.open()).ok);
  assert.ok((await d.append(sample.subarray(cut))).ok);
  assert.ok(d.state.writes.length > 1);
  const {ok, result, error} = await d.send('finish');
  assert.ok(ok, error);
  assert.equal(result.bytes, sample.length);
  assert.equal(result.digest, createHash('sha256').update(sample).digest('hex'));
  assert.deepEqual(Buffer.from(await result.blob.arrayBuffer()), sample);
  assert.equal(d.state.closes, 1);
});

test('部分写入后磁盘返回零时立即停止，不返回成品', async () => {
  const d = disk();
  assert.ok((await d.open()).ok);
  d.state.maxWrite = 4;
  const write = d.handle.write;
  d.handle.write = (src, pos) => {
    const n = write(src, pos);
    d.state.maxWrite = 0;
    return n;
  };
  await failure(d, await d.append(sample), /空间不足/);
  assert.deepEqual(d.state.writes, [0, 4]);
  assert.equal(d.state.snapshots, 0);
});

test('磁盘配额耗尽时报告空间不足并释放句柄', async () => {
  const d = disk();
  assert.ok((await d.open()).ok);
  d.handle.write = () => { throw new DOMException('quota', 'QuotaExceededError'); };
  await failure(d, await d.append(sample), /空间不足/);
  assert.equal(d.state.snapshots, 0);
});

for (const phase of ['append', 'finish']) {
  test(phase + ' 刷盘失败时不报告成功且仍然关闭句柄', async () => {
    const d = disk();
    assert.ok((await d.open()).ok);
    assert.ok((await d.append(sample)).ok);
    d.handle.flush = () => { throw new DOMException('flush', 'UnknownError'); };
    const reply = phase === 'append' ? await d.append(Buffer.alloc(4 * MiB)) : await d.send('finish');
    await failure(d, reply, /无法读写/);
    assert.equal(d.state.snapshots, 0);
  });
}

for (const fault of ['短读', '不可读', '长度改变']) {
  test('断点' + fault + '时拒绝追加并保留原有字节', async () => {
    const d = disk(sample);
    if (fault === '短读') d.handle.read = dst => dst.length - 1;
    if (fault === '不可读') d.handle.read = () => { throw new DOMException('read', 'NotReadableError'); };
    const expected = {'短读':/断点无法读取/, '不可读':/无法读写/, '长度改变':/断点大小已改变/};
    const offset = sample.length + (fault === '长度改变' ? 1 : 0);
    const reply = await d.open(offset);
    await failure(d, reply, expected[fault]);
    assert.equal(reply.retryRead, fault !== '长度改变');
    assert.deepEqual(d.state.bytes, sample);
    assert.equal(d.state.writes.length, 0);
  });
}

test('写完后文件长度变化时拒绝返回成品', async () => {
  const d = disk();
  assert.ok((await d.open()).ok);
  assert.ok((await d.append(sample)).ok);
  d.state.bytes = d.state.bytes.subarray(0, -1);
  await failure(d, await d.send('finish'), /文件不完整/);
  assert.equal(d.state.snapshots, 1);
});
