// 真实 Edge、专用线程与临时 OPFS。测试目录、浏览器配置和素材均为本次创建。
const assert = require('node:assert/strict');
const {test} = require('node:test');
const {createServer} = require('node:http');
const {once} = require('node:events');
const {createHash} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {chromium} = require('playwright-core');

const project = path.resolve(__dirname, '..');
const MiB = 1024 * 1024;
const cut = 5 * MiB;
const sha = data => createHash('sha256').update(data).digest('hex');
async function eventually(check, what) {
  const end = Date.now() + 20000;
  do {
    const result = await check();
    if (result) return result;
    await delay(100);
  } while (Date.now() < end);
  assert.fail('等待超时，' + what);
}

// 用浏览器编码自己绘制的帧。合法的 EBML Void 让断点跨过工作线程的首个刷盘边界。
async function makeVideo(page) {
  const sample = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 90;
    const ctx = canvas.getContext('2d');
    const stream = canvas.captureStream(12);
    const recorder = new MediaRecorder(stream, {mimeType: 'video/webm;codecs=vp8'});
    const parts = [];
    recorder.ondataavailable = event => parts.push(event.data);
    const stopped = new Promise((resolve,reject) => {
      recorder.onstop = resolve;
      recorder.onerror = event => reject(event.error);
    });
    recorder.start();
    for (let i = 0; i < 8; i++) {
      ctx.fillStyle = i % 2 ? '#1656bd' : '#008272';
      ctx.fillRect(0, 0, 160, 90);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    recorder.stop();
    await stopped;
    stream.getTracks().forEach(track => track.stop());
    return Array.from(new Uint8Array(await new Blob(parts).arrayBuffer()));
  });
  assert.ok(sample.length > 100);
  const padding = Buffer.alloc(9 * MiB, 0x5a);
  return Buffer.concat([Buffer.from(sample), Buffer.from([0xec, 0x10, 0x90, 0, 0]), padding]);
}

async function setup(t, fault='') {
  const scratch = fs.mkdtempDisposableSync(path.join(process.env.RESUME_TEST_TMP || os.tmpdir(), 'resume-edge-'));
  const extension = path.join(scratch.path, 'extension');
  const profile = path.join(scratch.path, 'profile');
  let browser, page, video, origin, held;
  const calls = [];
  const server = createServer((req, res) => {
    const name = new URL(req.url, origin).pathname;
    if(name==='/full.png'||name==='/small.png')calls.push({name});
    if (!video || !/^\/[a-z]+\.webm$/.test(name)) return res.writeHead(404).end();
    const first = !calls.some(row => row.name === name);
    const range = req.headers.range || '';
    calls.push({name, range, cookie: !!req.headers.cookie});
    const from = Number(/^bytes=(\d+)-$/.exec(range)?.[1] || 0);
    const headers = {
      'content-type': 'video/webm',
      'content-length': video.length - from,
      'cache-control': 'public, max-age=120',
      'accept-ranges': 'bytes',
      etag: '"synthetic-resume-validator"'
    };
    if (range) headers['content-range'] = 'bytes ' + from + '-' + (video.length - 1) + '/' + video.length;
    res.writeHead(range ? 206 : 200, headers);
    if (first && name !== '/private.webm') {
      held = res;
      res.write(video.subarray(0, cut));
      return; // 不发 EOF，不靠超时或失败后的手工重试制造断点。
    }
    res.end(video.subarray(from));
  });
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      server.close();
      server.closeAllConnections();
      assert.equal(path.dirname(fs.realpathSync.native(scratch.path)), fs.realpathSync.native(path.dirname(scratch.path)));
      scratch.remove();
    }
  });

  fs.mkdirSync(extension);
  for (const item of fs.readdirSync(project, {withFileTypes:true})) {
    if (item.isFile() && /\.(html|css|js)$/.test(item.name) ||
        item.isDirectory() && ['vendor', 'icons'].includes(item.name)) {
      fs.cpSync(path.join(project, item.name), path.join(extension, item.name), {recursive:true});
    }
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(project,'manifest.json'), 'utf8'));
  assert.ok(!manifest.permissions.includes('cookies'));
  manifest.host_permissions.push('http://127.0.0.1/*');
  fs.writeFileSync(path.join(extension, 'manifest.json'), JSON.stringify(manifest));
  // 只在临时副本替换队列读入口，使测试故障跨浏览器重启仍可控。
  if (fault === 'read') {
    const journal = path.join(extension, 'journal.js');
    fs.renameSync(journal, path.join(extension, 'journal-real.js'));
    fs.writeFileSync(journal, journalAdapter);
  }
  if (fault === 'worker') {
    const file = path.join(extension, 'transfer-worker.js');
    fs.writeFileSync(file, workerAdapter + fs.readFileSync(file, 'utf8'));
  }
  if (fault === 'delete') {
    const offscreen = path.join(extension, 'offscreen.js');
    fs.writeFileSync(offscreen, deletionAdapter + fs.readFileSync(offscreen, 'utf8'));
  }
  if (fault === 'receipt') {
    const file=path.join(extension,'background.js');
    fs.writeFileSync(file, receiptAdapter + fs.readFileSync(file,'utf8'));
  }
  if (fault === 'cancel') {
    const file=path.join(extension,'pixiv.js');
    fs.renameSync(file, path.join(extension,'pixiv-real.js'));
    fs.writeFileSync(file, latePageAdapter);
  }
  if (fault === 'site') {
    // 在临时后台捕获真实的撤销处理器，仅替换事件源。网络和磁盘仍使用浏览器。
    const file = path.join(extension, 'background.js');
    const code = fs.readFileSync(file, 'utf8');
    const event = 'chrome.permissions.onRemoved.addListener(';
    assert.ok(code.includes(event));
    fs.writeFileSync(file, code.replace(event, '(fn => globalThis.testRemoveOrigin = fn)('));
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port + '/';

  const send = (type, args={}) => page.evaluate(message => chrome.runtime.sendMessage(message), {...args,type});
  const status = () => send('status', {details:true});
  const snapshot = () => page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    let dir;
    try { dir = await root.getDirectoryHandle('video-transfer-v1'); }
    catch (e) { if (e.name === 'NotFoundError') return []; throw e; }
    const files = [];
    for await (const [name, entry] of dir) {
      const file = await entry.getFile();
      files.push({name, size:file.size, text:name.endsWith('.json') ? await file.text() : ''});
    }
    return files;
  });
  // 枚举时可能正好赶上清理或元数据的原子替换。重读完整快照，持续故障仍应报错。
  async function parts() {
    for (let i=0; ; i++) {
      try { return await snapshot(); }
      catch (e) {
        if (i>=4 || !/\b(NotReadableError|NotFoundError)\b/.test(e.name+' '+e.message)) throw e;
        await delay(50);
      }
    }
  }
  async function open() {
    browser = await chromium.launchPersistentContext(profile, {
      channel: 'msedge', headless: true, ignoreDefaultArgs: ['--disable-extensions'],
      args: [
        '--no-first-run', '--disable-background-mode', '--disable-sync', '--disable-background-networking',
        '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--disable-extensions-except=' + extension, '--load-extension=' + extension
      ]
    });
    browser.setDefaultTimeout(15000);
    const worker = browser.serviceWorkers().find(w => w.url().endsWith('/background.js')) ||
      await browser.waitForEvent('serviceworker', w => w.url().endsWith('/background.js'));
    const optionsUrl = worker.url().replace(/background\.js$/, 'options.html');
    // 扩展首次安装时也会打开设置页。复用已有页，两个导航撞在一起时只接受同一目标。
    page = browser.pages().find(tab => tab.url() === optionsUrl) || await browser.newPage();
    if (page.url() !== optionsUrl) {
      try {
        await page.goto(optionsUrl, {waitUntil: 'commit'});
      } catch (err) {
        if (!err.message.includes(`is interrupted by another navigation to "${optionsUrl}"`)) throw err;
      }
    }
    await page.waitForURL(optionsUrl, {waitUntil: 'load'});
    assert.equal(page.url(), optionsUrl);
    await page.bringToFront();
    await browser.addCookies([{name:'synthetic', value:'must-not-be-sent', url:origin, httpOnly:true}]);
    assert.equal((await status()).ok, true);
  }
  async function close() {
    await browser.close();
    browser = null;
  }
  await open();
  t.diagnostic('Edge ' + browser.browser().version());
  video = await makeVideo(page);
  await page.evaluate(async () => {
    const {saveLocation} = await import('./directory.js');
    const fixed = await (await navigator.storage.getDirectory()).getDirectoryHandle('out', {create:true});
    await saveLocation({fixed,mode:'fixed',privateMode:false,useTemplate:false});
    await chrome.storage.local.set({resumeEnabled:true,preferences:{indexPrefix:false,retries:0,concurrency:1}});
  });
  await eventually(async () => (await status()).resumeEnabled, '启用恢复');
  return {
    calls, parts, status, send, open, close, origin,
    evaluate: (fn,...args) => page.evaluate(fn,...args),
    async revoke(pattern) {
      const worker = browser.serviceWorkers().find(w => w.url().endsWith('/background.js'));
      await worker.evaluate(async origin => {
        await globalThis.testRemoveOrigin({origins:[origin]});
      }, pattern);
    },
    async interrupt(name) {
      if (fault === 'read') await page.evaluate(() => chrome.storage.local.set({failQueueRead:true}));
      const item = {kind:'video', name, url:origin+name+'.webm'};
      assert.equal((await send('enqueue', {pageUrl:origin,items:[item],mediaKinds:['video']})).queued, 1);
      const files = await eventually(async () => {
        const rows = await parts();
        return rows.some(f => f.name.endsWith('.part') && f.size === cut) && rows;
      }, '等待未结束的下载刷盘');
      assert.equal(files.length,2);
      const meta = files.find(f => f.name.endsWith('.json'));
      assert.ok(meta);
      assert.doesNotMatch(meta.text, /https?:|webm|127\.0\.0\.1|synthetic|must-not-be-sent/);
      assert.equal((await status()).fetching, 1);
      if (['delete','choice'].includes(fault)) {
        held.destroy();
        await eventually(async () => (await status()).failed === 1, '网络中断后等待失败任务');
      } else {
        await close();
      }
    },
    async resume(name) {
      const state = await status();
      assert.equal(state.paused,true);
      assert.equal(state.recovered,1);
      assert.equal(state.pending,1);
      const list = () => calls.filter(row => row.name === '/'+name+'.webm').map(row => row.range);
      await delay(250);
      assert.deepEqual(list(), ['']);
      const offset = (await send('transfer-stats')).partialBytes;
      assert.equal(offset,cut);
      if (fault === 'worker') {
        await page.evaluate(async () => {
          const root = await navigator.storage.getDirectory();
          await root.getFileHandle('deny-open-once', {create:true});
        });
      }
      assert.equal((await send('resume-queue')).ok,true);
      if (fault === 'worker') {
        await eventually(async () => (await status()).failed===1,'模拟读取旧片段失败');
        assert.equal((await send('transfer-stats')).partialBytes,cut);
        assert.deepEqual(list(),['','bytes='+offset+'-']);
        assert.equal((await send('retry')).count,1);
      }
      const done = await eventually(async () => {
        const s=await status();
        return !s.pending && s;
      }, '等待续传完成');
      assert.equal(done.done,1,JSON.stringify(done.errors));
      assert.equal(done.failed,0);
      const range = 'bytes='+offset+'-';
      assert.deepEqual(list(),fault === 'worker' ? ['',range,range] : ['',range]);
      const saved = await page.evaluate(async name => {
        const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('out');
        const file=await (await dir.getFileHandle(name+'.webm')).getFile();
        const hash = await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
        return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2,'0')).join('');
      }, name);
      assert.equal(saved,sha(video));
      assert.equal((await send('storage-stats')).recoveryCount,0);
      await eventually(async () => (await parts()).length===0,'完成后清理断点');
    },
    async privacy() {
      await page.evaluate(async () => {
        const {loadLocation, saveLocation} = await import('./directory.js');
        await saveLocation({...await loadLocation(),privateMode:true});
      });
      await eventually(async () => !(await status()).resumeEnabled, '切换无痕模式');
      for (let i=0; i<2; i++) {
        const preview = await send('preview',{large:true,kind:'video',pageUrl:origin,url:origin+'private.webm'});
        assert.equal(preview.ok,true,preview.error);
        assert.equal(preview.reused,false);
        const dimensions = await page.evaluate(url => new Promise((resolve,reject) => {
          const player = document.createElement('video');
          player.onloadeddata = () => {
            resolve([player.videoWidth,player.videoHeight]);
            player.removeAttribute('src');
            player.load();
          };
          player.onerror = () => reject(new Error('测试视频无法解码'));
          player.src = url;
        }), preview.url);
        assert.deepEqual(dimensions,[160,90]);
        assert.deepEqual(await parts(), []);
        await send('release-preview',{url:preview.url});
      }
      assert.equal(calls.filter(c=>c.name==='/private.webm').length,2);
      assert.equal((await send('storage-stats')).recoveryCount,0);
      assert.ok(!calls.some(c=>c.cookie));
    }
  };
}

// 首次读取恢复库时模拟 I/O 故障，启动时必须保留可在下次重启使用的片段和目录。
const journalAdapter = `
export * from './journal-real.js';
import {pendingRows as readQueue} from './journal-real.js';
export async function pendingRows() {
  if ((await chrome.storage.local.get('failQueueRead')).failQueueRead) {
    await chrome.storage.local.remove('failQueueRead');
    throw new DOMException('test-only read failure','NotReadableError');
  }
  return readQueue();
}
`;

test('活动传输重启后等待人工确认，Range 和保存文件逐字节吻合，无痕预览不落盘', {timeout:90000}, async t => {
  const app = await setup(t);
  await app.interrupt('active');
  await app.open();
  await app.resume('active');
  await app.privacy();
});

test('重启读取恢复库异常时保留断点和目录，下次重启仍能恢复', {timeout:90000}, async t => {
  const app = await setup(t, 'read');
  await app.interrupt('disk');
  await app.open();
  assert.match((await app.status()).warning, /恢复/);
  assert.equal(app.calls.length,1);
  assert.equal((await app.parts()).length,2);
  await app.close();
  await app.open();
  await app.resume('disk');
});

// 只在清理用例的临时离屏页中拒绝第一次删除片段，第二次走真实文件系统。
const deletionAdapter = `
const removeEntryReal = FileSystemDirectoryHandle.prototype.removeEntry;
let denyOnce = true;
FileSystemDirectoryHandle.prototype.removeEntry = async function(name, ...rest) {
  if (denyOnce && this.name === 'video-transfer-v1' && name.endsWith('.part')) {
    denyOnce = false;
    throw new DOMException('test-only delete failure','NotAllowedError');
  }
  return removeEntryReal.call(this, name, ...rest);
};
`;

test('清理片段失败时返回错误并保留任务，重试可删除残留片段', {timeout:90000}, async t => {
  const app = await setup(t, 'delete');
  await app.interrupt('cleanup');
  const denied = await app.send('clear');
  assert.equal(denied.ok,false);
  assert.match(denied.error,/清理/);
  assert.equal((await app.status()).failed,1);
  assert.ok((await app.parts()).some(f=>f.name.endsWith('.part')));
  assert.equal((await app.send('clear')).ok,true);
  assert.equal((await app.status()).failed,0);
  assert.deepEqual(await app.parts(),[]);
});

// 仅替换测试副本中一次独占句柄的打开，其余操作仍在实际的 Edge 专用线程中进行。
const workerAdapter = `
const openFileReal = FileSystemFileHandle.prototype.createSyncAccessHandle;
FileSystemFileHandle.prototype.createSyncAccessHandle = async function(...args) {
  const root = await navigator.storage.getDirectory();
  try {
    await root.removeEntry('deny-open-once');
    throw new DOMException('test-only read failure','NotReadableError');
  } catch(e) {
    if(e.name !== 'NotFoundError') throw e;
  }
  return openFileReal.apply(this, args);
};
`;

test('工作线程暂时打不开片段时保留字节，重试仍从同一位置续传', {timeout:90000}, async t => {
  const app = await setup(t, 'worker');
  await app.interrupt('worker');
  await app.open();
  await app.resume('worker');
});

test('保存位置待确认时拒绝清理，原有续传片段不应先被删除', {timeout:90000}, async t => {
  const app=await setup(t, 'choice');
  await app.interrupt('choice');
  assert.equal((await app.send('transfer-stats')).partialBytes,cut);
  await app.evaluate(() => chrome.storage.session.set({'choice:pending':{}}));
  const blocked=await app.send('clear-activity');
  assert.equal(blocked.ok,false);
  assert.match(blocked.error,/保存位置/);
  assert.equal((await app.send('transfer-stats')).partialBytes,cut);
  assert.equal((await app.status()).failed,1);
  await app.evaluate(() => chrome.storage.session.remove('choice:pending'));
  assert.equal((await app.send('clear-activity')).ok,true);
  assert.deepEqual(await app.parts(),[]);
  assert.equal((await app.send('storage-stats')).recoveryCount,0);
});

test('撤销其他网站权限不影响已暂停的视频，本网站撤销才清除片段', {timeout:90000}, async t => {
  const app=await setup(t, 'site');
  await app.interrupt('grants');
  await app.open();
  assert.equal((await app.send('transfer-stats')).partialBytes,cut);
  await app.revoke('https://unrelated.test/*');
  assert.equal((await app.send('transfer-stats')).partialBytes,cut);
  assert.equal((await app.status()).recovered,1);
  await app.revoke('http://127.0.0.1/*');
  await eventually(async () => !(await app.parts()).length, '移除被撤销站点的视频片段');
  assert.equal(app.calls.length,1);
});

test('重启时逐项核对旧写入回执，文件已删除或大小改变不能标成成功', {timeout:90000}, async t => {
  const app=await setup(t);
  await app.evaluate(async origin => {
    const {checkpoint,retention}=await import('./journal.js');
    const {bindDirectory,putEntry}=await import('./directory.js');
    const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('out');
    const directory=crypto.randomUUID();
    await bindDirectory(directory,dir);
    const rows=[];
    for(const name of ['missing','short','ok']){
      const id=crypto.randomUUID();
      const filename=name+'.webm';
      if(name!=='missing'){
        const w=await (await dir.getFileHandle(filename,{create:true})).createWritable();
        await w.write(new Uint8Array(name==='short'?3:9));
        await w.close();
      }
      await putEntry('receipt:'+id,filename);
      rows.push({id,batch:directory,directory,bytes:9,state:'saving',name,
        url:origin+filename,page:origin,mediaKind:'video',index:rows.length+1,total:3,
        expires:Date.now()+retention,resume:true,alternatives:[]});
    }
    await checkpoint(rows);
  },app.origin);
  assert.equal((await app.send('storage-stats')).recoveryCount,3);
  await app.close();
  await app.open();
  const state=await app.status();
  assert.equal(state.done,1);
  assert.equal(state.failed,2);
  assert.deepEqual(state.errors.map(e=>e.name).sort(),['missing','short']);
  assert.equal(app.calls.length,0);
  assert.equal((await app.send('storage-stats')).recoveryCount,2);
});

// 只在临时后台使一次回执核验遇到暂时读错，不影响文件本身与下一次手动核验。
const receiptAdapter = `
const originalGet = FileSystemDirectoryHandle.prototype.getFileHandle;
FileSystemDirectoryHandle.prototype.getFileHandle = async function(name, ...rest) {
  if((name==='checked.webm'||name==='checked.png')&&(await chrome.storage.local.get('denyReceipt')).denyReceipt){
    await chrome.storage.local.remove('denyReceipt');
    throw new DOMException('fixture only','NotReadableError');
  }
  return originalGet.call(this,name,...rest);
};
`;

test('回执暂时不可核验时允许重试，恢复访问后应直接确认且不重新下载', {timeout:90000}, async t => {
  const app=await setup(t,'receipt');
  await app.evaluate(async origin => {
    const {checkpoint,retention}=await import('./journal.js');
    const {bindDirectory}=await import('./directory.js');
    const {writeImage}=await import('./writer.js');
    const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('out');
    const directory=crypto.randomUUID(), id=crypto.randomUUID();
    await bindDirectory(directory,dir);
    const data=new Blob([new Uint8Array(9)]);
    const result=await writeImage({id,batch:directory,filename:'checked.webm'},data);
    if(!result.ok)throw Error(result.error);
    await checkpoint([{id,batch:directory,directory,bytes:data.size,state:'saving',name:'checked',
      url:origin+'checked.webm',page:origin,mediaKind:'video',index:1,total:1,
      expires:Date.now()+retention,resume:true,alternatives:[]}]);
    await chrome.storage.local.set({denyReceipt:true});
  },app.origin);
  await app.close();
  await app.open();
  const state=await app.status();
  assert.equal(state.done,0);
  assert.equal(state.failed,1);
  assert.match(state.errors[0].error,/回执/);
  assert.equal((await app.send('storage-stats')).recoveryCount,1);
  assert.equal((await app.send('retry')).count,1);
  await eventually(async () => (await app.status()).done===1,'再次核验保存成功');
  assert.equal((await app.send('storage-stats')).recoveryCount,0);
  assert.equal(app.calls.length,0);
});

test('备用图回执暂时不可读，连续重启后仍显示回退且可以补下首选图', {timeout:90000}, async t => {
  const app=await setup(t,'receipt');
  const id=await app.evaluate(async origin=>{
    const {checkpoint,retention}=await import('./journal.js');
    const {bindDirectory}=await import('./directory.js');
    const {writeImage}=await import('./writer.js');
    const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('out');
    const directory=crypto.randomUUID(),id=crypto.randomUUID();
    await bindDirectory(directory,dir);
    const canvas=new OffscreenCanvas(64,36);
    canvas.getContext('2d').fillRect(0,0,64,36);
    const data=await canvas.convertToBlob({type:'image/png'});
    const result=await writeImage({id,batch:directory,filename:'checked.png'},data);
    if(!result.ok)throw Error(result.error);
    await checkpoint([{id,batch:directory,directory,bytes:data.size,state:'saving',name:'cover',
      page:origin,url:origin+'full.png',used:origin+'small.png',alternatives:[origin+'small.png'],
      actualWidth:64,actualHeight:36,mediaKind:'image',index:1,total:1,retries:0,
      expires:Date.now()+retention,resume:true}]);
    await chrome.storage.local.set({denyReceipt:true});
    return id;
  },app.origin);
  await app.close();
  await app.open();
  const first=await app.status();
  assert.equal(first.done,0);
  assert.equal(first.failed,1);
  assert.match(first.errors[0].error,/回执/);
  assert.equal((await app.send('storage-stats')).recoveryCount,1);
  await app.close();
  await app.open();
  const restored=await app.status();
  assert.equal(restored.done,1);
  assert.equal(restored.failed,0);
  assert.equal(restored.fallback,1);
  assert.deepEqual(restored.fallbacks,[{id,name:'cover',width:64,height:36}]);
  assert.equal((await app.send('report')).rows.find(r=>r.id===id).fallback,true);
  assert.equal((await app.send('storage-stats')).recoveryCount,0);
  assert.equal((await app.send('pause-queue')).ok,true);
  assert.equal((await app.send('retry-original',{id})).count,1);
  assert.equal((await app.status()).queued,1);
  const upgrade=await app.evaluate(async()=>Object.values(await chrome.storage.session.get(null))
    .find(job=>job?.originalOnly===true));
  assert.equal(upgrade.url,app.origin+'full.png');
  assert.deepEqual(upgrade.alternatives,[]);
  assert.equal(app.calls.length,0);
});

// 合成一个尚未完成的作品清单请求，等任务已取消，再返回限流错误。没有站点请求。
const latePageAdapter = `
export * from './pixiv-real.js';
export async function pagesFor() {
  const session=chrome.storage.session;
  await session.set({readingPages:true});
  while(!(await session.get('replyNow')).replyNow)await new Promise(r=>setTimeout(r,25));
  await session.set({replied:true});
  throw Object.assign(Error('fixture 429'),{status:429,retryAfter:60000});
}
`;

test('取消 Pixiv 作品后迟到的限流响应不能重新排队', {timeout:90000}, async t => {
  const app=await setup(t,'cancel');
  await app.evaluate(() => chrome.storage.local.set({preferences:{retries:1,concurrency:1}}));
  const item={workId:'81234',name:'fixture',url:'https://www.pixiv.net/artworks/81234'};
  const result=await app.send('enqueue',{pageUrl:'https://www.pixiv.net/users/123/artworks',items:[item]});
  assert.equal(result.queued,1);
  const flag=k=>app.evaluate(async k=>(await chrome.storage.session.get(k))[k],k);
  await eventually(()=>flag('readingPages'),'等待模拟分图请求');
  assert.equal((await app.send('cancel')).count,1);
  await app.evaluate(()=>chrome.storage.session.set({replyNow:true}));
  await eventually(()=>flag('replied'),'模拟限流响应已返回');
  await delay(150);
  const state=await app.status();
  assert.equal(state.pending,0);
  assert.equal(state.cancelled,1);
  assert.equal((await app.send('storage-stats')).recoveryCount,0);
});
