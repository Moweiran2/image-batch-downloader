// v1.9.0 仅使用内存响应，禁止访问网站、浏览器凭据和文件系统。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readPage,readKeys,artistKeys,source,workKey,publicLatest,validKey} from '../pixiv-catalog.js';
import {exportWork,runMixed,metadata} from '../pixiv-export.js';
import {readFile} from 'node:fs/promises';

globalThis.fetch=async()=>{throw Error('测试未授权联网');};
const signal=()=>new AbortController().signal;
const row=(id='13',illustType=0)=>({id,userId:'8',illustType,title:'案例',userName:'作者'});
const book={...row('13'),content:'第一节[newpage]第二节',title:'M & N <文本>'};
const works={illusts:{13:null,14:null},manga:{12:null},novels:{13:null,10:null}};
const story={id:'13',title:'M & N <文本>',userName:'作者',kind:'novel',owner:'8',tags:[]};
const drawing={...story,kind:'illust'};
const motion={...story,kind:'ugoira',id:'16'};
function fake(t,...answers){
  const requests=[];
  t.mock.method(globalThis,'fetch',async(raw,init)=>{
    const url=new URL(raw);
    requests.push({url,init});
    assert.equal(url.origin,'https://www.pixiv.net');
    assert.equal(init.redirect,'error');
    assert.equal(init.referrerPolicy,'no-referrer');
    assert.equal(init.cache,'no-store');
    assert.ok(answers.length,'不应发出额外请求');
    const body=answers.shift();
    if(typeof body==='number')return new Response(null,{status:body});
    if(body instanceof Response)return body;
    return Response.json({error:false,body});
  });
  return requests;
}

test('小说编号第 2 条失效，保留前后正常条目，仅重读失效编号',async t=>{
  const calls=fake(t,book,404,{...book,id:'15'},{...book,id:'14'});
  const got=await readPage(source({type:'novel',q:'13 14 15'}),1,signal());
  assert.deepEqual(got.items.map(workKey),['n13','n15']);
  assert.deepEqual(got.failures,['n14']);
  assert.equal(got.missing,1);
  assert.equal(got.stopped,'');
  assert.equal(got.last,true);
  assert.equal(JSON.stringify(got).includes('第一节'),false);
  const retry=await readKeys(got.failures,signal());
  assert.deepEqual(retry.items.map(workKey),['n14']);
  assert.deepEqual(calls.map(({url})=>url.pathname),['/ajax/novel/13','/ajax/novel/14','/ajax/novel/15','/ajax/novel/14']);
});
test('失效作品、返回错误和已隐藏作品不会阻塞下一项',async t=>{
  const restricted=Response.json({error:true,message:'unknown?token=must-not-leak'});
  fake(t,restricted,{...row('12'),isDeleted:true},row());
  const got=await readPage(source({type:'artworks',q:'11 12 13'}),1,signal());
  assert.deepEqual(got.failures,['11','12']);
  assert.deepEqual(got.items.map(workKey),['13']);
  assert.ok(!JSON.stringify(got).includes('must-not-leak'));
});
for(const code of [429,401,403,503])test('HTTP '+code+' 暂停后续请求并保留成功项和未尝试编号',async t=>{
  const calls=fake(t,row(),code);
  const got=await readKeys(['13','14','15'],signal());
  assert.equal(calls.length,2);
  assert.deepEqual(got.failures,['14','15']);
  assert.deepEqual(got.items.map(workKey),['13']);
  assert.ok(got.stopped);
});
test('用户停止后不继续读取，也不伪造失败编号',async t=>{
  const calls=fake(t,row());
  const c=new AbortController();
  c.abort();
  await assert.rejects(readKeys(['13'],c.signal),{name:'AbortError'});
  assert.equal(calls.length,0);
});
test('拒绝无效键、外部网址和超量重试',async t=>{
  const calls=fake(t);
  for(const key of ['0','n0','n-1','../13','13?token=secret','https://www.example.org/13',13]){
    assert.equal(validKey(key),false);
    await assert.rejects(readKeys([key],signal()),/编号/);
  }
  await assert.rejects(readKeys(Array(11).fill('13'),signal()),/编号/);
  assert.equal(calls.length,0);
});
test('画师清单默认不读取小说，来源处理不保留地址参数和密钥',async t=>{
  const calls=fake(t,works,{works:{13:row('13'),12:row('12',1),14:row('14',2)}});
  const ctx=source({type:'users',q:'https://www.pixiv.net/users/8?token=secret'});
  const result=await readPage(ctx,1,signal());
  assert.deepEqual(result.items.map(r=>r.kind),['ugoira','illust','manga']);
  assert.equal(calls.length,2);
  assert.equal(JSON.stringify(source(ctx)).includes('secret'),false);
  assert.equal(JSON.stringify(source(ctx)).includes('ids'),false);
});
test('画师混合清单可并列保存同号图作和小说，排除作者不符的条目，失败项按类型重试',async t=>{
  const calls=fake(t,works,{works:{13:row(),14:row('14',2),12:{...row('12'),userId:'9'}}},
    {works:{13:book,10:{...book,id:'10'}}},row('12',1));
  const ctx=source({type:'users',q:'8',novels:'on'});
  const result=await readPage(ctx,1,signal());
  assert.deepEqual(result.items.map(workKey),['14','13','n13','n10']);
  assert.deepEqual(result.failures,['12']);
  assert.equal(calls[2].url.pathname,'/ajax/user/8/profile/novels');
  assert.deepEqual(calls[2].url.searchParams.getAll('ids[]'),['13','10']);
  assert.deepEqual((await readKeys(result.failures,signal(),'8')).items.map(workKey),['12']);
});
test('同一页小说接口限流，已读取的图作仍然可用',async t=>{
  fake(t,works,{works:{13:row(),14:row('14',2),12:row('12',1)}},429);
  const ctx=source({type:'users',q:'8',novels:true});
  const result=await readPage(ctx,1,signal());
  assert.equal(result.items.length,3);
  assert.deepEqual(result.failures,['n13','n10']);
  assert.match(result.stopped,/频繁/);
});
test('画师比对只请求清单中缺少的编号，订阅检查仍然不带凭据',async t=>{
  const calls=fake(t,works,{works:{12:row('12',1)}},works);
  const ctx=source({type:'users',q:'8'});
  const seen=new Set(['13','14']);
  ctx.ids=(await artistKeys(ctx,signal())).filter(k=>!seen.has(k));
  const result=await readPage(ctx,1,signal());
  assert.deepEqual(result.items.map(workKey),['12']);
  assert.deepEqual(calls[1].url.searchParams.getAll('ids[]'),['12']);
  await publicLatest('8',signal());
  assert.equal(calls[2].init.credentials,'omit');
  assert.ok(calls.every(r=>!r.init.headers));
});
test('混合任务先提交静态原图，动图限流时不触发小说读取，保留剩余勾选',async()=>{
  const events=[],accepted=[];
  const state=await runMixed({list:[motion,story,drawing],animation:'zip',novel:'epub',signal:signal(),
    prepare:async()=>()=>{},enqueue:async msg=>{
      assert.equal(msg.quality,'strict');
      assert.deepEqual(msg.items.map(w=>w.workId),['13']);
      events.push('enqueue');return {queued:1};
    },write:async(row,fmt)=>{events.push(fmt);throw Error('HTTP 429');},
    accepted:id=>accepted.push(id),progress:()=>{}});
  assert.deepEqual(events,['enqueue','zip']);
  assert.deepEqual(accepted,['13']);
  assert.equal(state.stopped,true);
  assert.deepEqual(state.failed,['16']);
});
test('目录确认前不把图作标记为已下载，小说正常独立导出',async()=>{
  const accepted=[];
  const state=await runMixed({list:[story,drawing],animation:'webp',novel:'epub',signal:signal(),
    prepare:async()=>()=>{},enqueue:async()=>({choosing:true}),
    write:async(row,fmt)=>assert.equal(fmt,'epub'),
    accepted:id=>accepted.push(id),progress:()=>{}});
  assert.deepEqual(accepted,['n13']);
  assert.equal(state.choosing,1);
  assert.equal(state.queued,0);
  assert.equal(state.exported,1);
});
test('磁盘故障暂停本地导出，摘要不显示浏览器异常原文',async()=>{
  const accepted=[];
  const state=await runMixed({list:[story,motion],animation:'webp',novel:'epub',signal:signal(),
    prepare:async()=>()=>{},write:async()=>{throw new DOMException('private-path','QuotaExceededError');},
    accepted:id=>accepted.push(id),progress:()=>{}});
  assert.deepEqual(accepted,[]);
  assert.equal(state.stopped,true);
  assert.deepEqual(state.failed,['n13']);
  assert.equal(JSON.stringify(state).includes('private-path'),false);
});
test('纯文本 EPUB 包采用无压缩 mimetype 首条目，无脚本和远程媒体',async t=>{
  fake(t,{...book,content:'<script>abc</script>\u0000[newpage]第三页\nA&B'});
  let blob;
  await exportWork(story,'epub',async(file,name)=>{blob=file;assert.equal(name,'novel_13.epub');},signal());
  assert.equal(blob.type,'application/epub+zip');
  const bytes=new DataView(await blob.arrayBuffer());
  assert.equal(bytes.getUint32(0,true),0x04034b50);
  assert.equal(bytes.getUint16(8,true),0);
  assert.equal(bytes.getUint16(28,true),0);
  assert.equal(await blob.slice(30,58).text(),'mimetypeapplication/epub+zip');
  const data=await blob.text();
  assert.match(data,/META-INF\/container.xml/);
  assert.match(data,/package.opf/);
  assert.match(data,/epub:type="toc"/);
  assert.match(data,/M &amp; N &lt;文本&gt;/);
  assert.match(data,/&lt;script&gt;abc&lt;\/script&gt;<\/p>/);
  assert.match(data,/第三页<br\/>A&amp;B/);
  assert.doesNotMatch(data,/<script>|<img\b/);
  const list=await metadata([{...story,thumb:'?token=secret'}],'json').text();
  assert.ok(!list.includes('secret'));
});
test('工作台保持断点手动保存，清空记录时同时清理内存里的新增及待重试标识',async()=>{
  const js=await readFile(new URL('../pixiv-pro.js',import.meta.url),'utf8');
  const handler=js.slice(js.indexOf("on('save',"),js.indexOf("on('restore',"));
  assert.equal(js.match(/local\.set\(/g)?.length,1);
  assert.match(handler,/if\(!confirm\(/);
  assert.match(handler,/privateMode/);
  assert.match(handler,/thumb,\.\.\.r/);
  assert.match(handler,/local\.set\(/);
  assert.match(js,/missed\.clear\(\);recent\.clear\(\)/);
});

test('HTTP 200 返回登录要求时暂停且不回显网站提示',async t=>{
  const calls=fake(t,Response.json({error:true,message:'Please log in https://example.invalid/?token=secret'}));
  const result=await readKeys(['13','14'],signal());
  assert.equal(calls.length,1);
  assert.match(result.stopped,/登录/);
  assert.doesNotMatch(result.stopped,/secret/);
  assert.deepEqual(result.failures,['13','14']);
});
test('静态作品已在队列时仍能导出本批其余作品',async()=>{
  const accepted=[];
  const state=await runMixed({list:[story,drawing],animation:'zip',novel:'txt',signal:signal(),
    prepare:async()=>()=>{},enqueue:async()=>{throw Error('所选作品都在队列中');},
    write:async(row,fmt)=>assert.equal(fmt,'txt'),
    accepted:id=>accepted.push(id),progress:()=>{}});
  assert.deepEqual(accepted,['13','n13']);
  assert.equal(state.existing,1);
  assert.equal(state.queued,0);
  assert.equal(state.exported,1);
});
