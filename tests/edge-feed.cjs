// Real Edge in a disposable profile. Every HTTP(S) URL is synthetic, intercepted and DNS-blocked.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {chromium}=require('playwright-core');

const site='https://tabs.example.org',home='https://x.com/home';
const pages=new Map([
  [site+'/one','<img src="/one.jpg"><img src="/private.jpg?signature=fixture">'],
  [site+'/two','<img src="/two.png"><img src="/one.jpg">'],
  [site+'/inbox','<img src="/hidden.jpg">'],
  [site+'/quality', Array.from({length:65},(_,i)=>'<img src="/s'+i+'.jpg" data-original="/l'+i+'.jpg?signature=fixture">').join('')],
  [home,'<body style="height:170vh"><article><a href="/tester/status/101/photo/1"><img src="https://pbs.twimg.com/media/a.jpg?format=jpg&name=small"></a></article><div id="post"></div></body>']
]);

test('隔离 Edge 图库与多标签采集', {timeout:90000}, async t=>{
  const dir=fs.mkdtempDisposableSync(path.join(process.env.RESUME_TEST_TMP||os.tmpdir(),'edge-feed-'));
  const root=path.resolve(__dirname,'..'),extension=path.join(dir.path,'app');
  let ctx;
  t.after(async()=>{
    try{await ctx?.close();}
    finally{
      assert.equal(path.dirname(fs.realpathSync.native(dir.path)),fs.realpathSync.native(path.dirname(dir.path)));
      dir.remove();
    }
  });
  fs.mkdirSync(extension);
  for(const item of fs.readdirSync(root,{withFileTypes:true})){
    if(item.isFile()&&/\.(html|css|js)$/.test(item.name)||item.isDirectory()&&['icons','vendor'].includes(item.name)){
      fs.cpSync(path.join(root,item.name),path.join(extension,item.name),{recursive:true});
    }
  }
  const manifest=JSON.parse(fs.readFileSync(path.join(root,'manifest.json'),'utf8'));
  assert(!manifest.permissions.includes('cookies'));
  manifest.host_permissions.push(site+'/*','https://x.com/*','https://pbs.twimg.com/*','https://video.twimg.com/*');
  fs.writeFileSync(path.join(extension,'manifest.json'),JSON.stringify(manifest));
  ctx=await chromium.launchPersistentContext(path.join(dir.path,'profile'),{
    channel:'msedge',headless:true,ignoreDefaultArgs:['--disable-extensions'],
    args:['--disable-sync','--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND',
      '--disable-extensions-except='+extension,'--load-extension='+extension]
  });
  ctx.setDefaultTimeout(18000);
  await ctx.route(/^https?:/,route=>{
    const html=pages.get(route.request().url());
    return html?route.fulfill({contentType:'text/html',body:'<!doctype html>'+html}):route.fulfill({status:404,body:''});
  });
  const bg=ctx.serviceWorkers().find(w=>w.url().endsWith('/background.js'))||
    await ctx.waitForEvent('serviceworker',w=>w.url().endsWith('/background.js'));
  const base=bg.url().replace(/background\.js$/,'');
  const errors=[];
  const open=async url=>{
    const page=await ctx.newPage();
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(url);
    return page;
  };
  const gallery=async url=>{
    const id=await bg.evaluate(async raw=>(await chrome.tabs.query({})).find(tab=>tab.url===raw).id,url);
    return open(base+'popup.html?tab='+id);
  };
  const x=await open(home);
  await open(site+'/one');
  await open(site+'/two');
  await open(site+'/inbox');
  await t.test('只展示两个已授权普通标签，合并去重后同一目录选择页等待确认',async()=>{
    const prefs=await open(base+'tabs.html');
    await prefs.evaluate(async()=>{
      const {saveLocation}=await import('./directory.js');
      await saveLocation({mode:'ask',privateMode:false},{});
    });
    await prefs.reload();
    await prefs.waitForSelector('#sources input');
    const checks=prefs.locator('#sources input');
    assert.equal(await checks.count(),2);
    await checks.nth(0).check();
    await checks.nth(1).check();
    await prefs.click('#scan');
    await prefs.waitForSelector('#results details');
    assert.equal(await prefs.locator('#results details').count(),2);
    assert.equal(await prefs.locator('#results input').count(),2);
    await prefs.click('#toggle');
    const popup=ctx.waitForEvent('page');
    await prefs.click('#save');
    const choice=await popup;
    await choice.waitForURL(base+'choose.html#*');
    const data=await choice.evaluate(async()=>{
      const key='choice:'+location.hash.slice(1);
      return (await chrome.storage.session.get(key))[key].msg;
    });
    assert.equal(data.items.length,2);
    assert.equal(data.imported,true);
    assert(!JSON.stringify(data).includes('signature'));
    await choice.click('#cancel');
    await prefs.close();
  });
  await t.test('65 张无法核验的候选全部标记，重试入口独立',async()=>{
    await open(site+'/quality');
    const page=await gallery(site+'/quality');
    await page.waitForSelector('#grid .card');
    await page.click('#toolsBtn');
    assert.match(await page.textContent('#verifyQuality'),/65/);
    page.once('dialog',d=>d.accept());
    await page.click('#verifyQuality');
    await page.waitForSelector('#runBar',{state:'hidden'});
    await page.click('#toolsBtn');
    assert.match(await page.textContent('#retryQuality'),/65/);
    assert(await page.isDisabled('#verifyQuality'));
    await page.close();
  });
  await t.test('X 虚拟时间线后屏漏项计入提示，回到原屏补扫后核销',async()=>{
    await x.evaluate(()=>{
      addEventListener('scroll',()=>{
        const poster='https://pbs.twimg.com/ext_tw_video_thumb/123/img/a.jpg';
        const clip='<video poster="'+poster+'" data-src="https://video.twimg.com/ext_tw_video/123/vid/640x360/fixture.mp4"></video>';
        const thumb='<img src="'+poster+'">';
        document.querySelector('#post').innerHTML=scrollY?
          '<article><a href="/tester/status/202/video/1">'+(window.loaded?clip:thumb)+'</a></article>':'';
      });
    });
    const page=await gallery(home);
    await page.waitForSelector('#grid .card');
    await page.click('#toolsBtn');
    await page.click('#continuous');
    await page.waitForSelector('#runBar',{state:'hidden'});
    await page.click('#toolsBtn');
    assert(await page.isVisible('#resumeCapture'));
    assert(await page.isVisible('#retryMissing'));
    assert.match(await page.textContent('#collectHint'),/1 帖/);
    await x.evaluate(()=>{window.loaded=true});
    await page.click('#retryMissing');
    await page.waitForSelector('#runBar',{state:'hidden'});
    await page.click('#toolsBtn');
    assert(await page.isHidden('#retryMissing'));
    assert(await page.isVisible('#resumeCapture'));
    assert.equal(await x.evaluate(()=>scrollY),0);
    await page.close();
  });
  assert.deepEqual(errors,[]);
});
