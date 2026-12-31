// 在一次性空配置中测试完整扩展，不添加站点权限，也不访问任何外部网站。
const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path'),fs=require('node:fs'),os=require('node:os');
const {chromium}=require('playwright-core');
test('工作台与本机记录管理',{timeout:75000},async t=>{
  const dir=fs.mkdtempDisposableSync(path.join(process.env.RESUME_TEST_TMP||os.tmpdir(),'desk-check-'));
  const ext=path.resolve(__dirname,'..');
  let ctx;
  t.after(async()=>{
    try{await ctx?.close();}
    finally{
      assert.equal(path.dirname(fs.realpathSync.native(dir.path)),fs.realpathSync.native(path.dirname(dir.path)));
      dir.remove();
    }
  });
  ctx=await chromium.launchPersistentContext(path.join(dir.path,'profile'),{
    channel:'msedge',headless:true,viewport:{width:1240,height:840},ignoreDefaultArgs:['--disable-extensions'],
    args:['--no-first-run','--disable-background-networking','--disable-sync','--host-resolver-rules=MAP * ~NOTFOUND',
      '--disable-extensions-except='+ext,'--load-extension='+ext]
  });
  ctx.setDefaultTimeout(10000);
  const match=w=>w.url().endsWith('/background.js');
  const w=ctx.serviceWorkers().find(match)||await ctx.waitForEvent('serviceworker',match);
  const base=w.url().split('/background.js')[0],p=await ctx.newPage(),errors=[],external=[];
  p.on('pageerror',e=>errors.push(e.message));
  p.on('request',r=>{if(/^https?:/.test(r.url()))external.push(new URL(r.url()).hostname);});
  p.on('dialog',dialog=>dialog.accept());
  async function go(file){await p.goto(base+'/'+file);await p.waitForTimeout(210);}
  await t.test('各工作台无脚本异常、隐式外连或横向溢出',async()=>{
    for(const route of ['trust.html','tabs.html','bili.html','pixiv-pro.html','center.html#tasks','center.html#library','center.html#settings']){
      await go(route);
      for(const width of [390,1260]){
        await p.setViewportSize({width,height:820});
        const overflow=await p.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
        assert.ok(overflow<=2,route+' at '+width+' width overflow '+overflow);
      }
    }
    assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
  });
  await t.test('高级视频设置与保留期限可保存，隐私开关不跟随开启',async()=>{
    await go('center.html#settings');
    await p.selectOption('#streamHeight','720');await p.selectOption('#audioLanguage','ja');
    await p.fill('#rateKiB','640');await p.selectOption('#historyDays','7');
    await p.click('#apply');
    await p.waitForFunction(async()=>Number((await chrome.storage.local.get('preferences')).preferences?.rateKiB)===640);
    await p.reload();await p.waitForFunction(()=>document.querySelector('#streamHeight').value==='720');
    const opts=await p.evaluate(async()=> (await import('./lib.js')).loadSettings());
    assert.deepEqual([opts.rateKiB,opts.historyDays,opts.audioLanguage,opts.resumeEnabled,opts.historyEnabled],[640,7,'ja',false,false]);
  });
  await t.test('自选目录同名等长替换不误跳过，到期历史清理不删除磁盘文件',async()=>{
    const result=await p.evaluate(async()=>{
      const {checkpoint,known,scopedIdentity,expireHistory}=await import('./journal.js');
      const {bindDirectory}=await import('./directory.js');
      const root=await (await navigator.storage.getDirectory()).getDirectoryHandle('compare',{create:true});
      const file=await root.getFileHandle('art.jpg',{create:true});
      const write=async bytes=>{const out=await file.createWritable();await out.write(bytes);await out.close();};
      await write('abcd');
      await bindDirectory('unit',root);
      const content=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode('abcd'))),n=>n.toString(16).padStart(2,'0')).join('');
      const j={id:'entry',directory:'unit',scope:'smart',state:'done',history:true,filename:'art.jpg',content,bytes:4,page:'https://example.invalid/',url:'https://example.invalid/a.jpg'};
      j.historyKey=await scopedIdentity(j,'b:'+content);
      await checkpoint([j]);
      const first=await known(j.historyKey,true);
      await write('dcba');
      const replaced=await known(j.historyKey,true);
      const now=Date.now;
      try{Date.now=()=>now()+8*86400000;await expireHistory(7);}
      finally{Date.now=now;}
      return [first,replaced,await known(j.historyKey),await (await file.getFile()).text()];
    });
    assert.deepEqual(result,[true,false,false,'dcba']);
  });
  await t.test('任务中心可暂停、恢复与取消单条等待项',async()=>{
    const send=(type,args={})=>p.evaluate(m=>chrome.runtime.sendMessage(m),{type,...args});
    assert.ok((await send('pause-queue')).ok);
    const q=await send('enqueue',{items:[{url:'https://example.invalid/a.png'}],pageUrl:'https://example.invalid/'});
    assert.equal(q.queued,1);
    const item=(await send('report')).rows[0];
    for(const action of ['hold','start','cancel']){
      const res=await send('job-control',{id:item.id,action});assert.ok(res.ok,res.error);
      const row=(await send('report')).rows[0];
      if(action==='cancel')assert.equal(row.state,'cancelled');else assert.equal(row.held,action==='hold');
    }
    assert.equal((await send('status')).pending,0);
    assert.ok((await send('resume-queue')).ok);
  });
  assert.deepEqual(errors,[]);
});
