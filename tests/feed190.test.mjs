import test from 'node:test';
import assert from 'node:assert/strict';
import {capturePlan,scanFeed,finishCapture,imageQueue,matchesPost,measureCandidates,pixelLabel} from '../gallery-plus.js';
import {mergeX} from '../x-media.js';

const home='https://x.com/home', opts={maxItems:800,quality:'hd'};
const post=(id,key,index=1)=>({id,kind:'video',thumb:'https://pbs.twimg.com/ext_tw_video_thumb/'+key+'/img/fixture.jpg',index});
const movie=(postId,key)=>({url:'https://video.twimg.com/ext_tw_video/'+key+'/vid/640x360/example.mp4',kind:'video',postId,mediaIndex:1});
function install(t,rows){
  let y=0,documentId='fixture';
  const positions=[],waits=[];
  globalThis.chrome={scripting:{executeScript:async({target,func,args})=>{
    const [url,method,value]=args;
    if(target.documentIds&&target.documentIds[0]!==documentId)throw Error('different document');
    const wrap=result=>[{documentId,result}];
    if(func.name==='playerFiles')return wrap([]);
    if(func.name==='scanPage'){
      positions.push(y);
      waits.push(url.waitForCovers);
      const [xPosts=[],items=[],pageUrl=home]=rows.shift();
      return wrap({page:{url:pageUrl,xPosts},items,frame:'top'});
    }
    const start=y;
    if(method==='restore')y=value;
    if(method==='next')y+=400;
    return wrap({start,end:y,bottom:false});
  }}};
  t.mock.method(globalThis,'setTimeout',fn=>{queueMicrotask(fn);return 1});
  t.after(()=>{delete globalThis.chrome});
  return {positions,waits,y:()=>y,leave:()=>{documentId='other'}};
}
const run=async(n,plan,url=home)=>
  (await scanFeed(2,url,opts,n,new AbortController().signal,()=>{},plan)).frames[0].result;
test('X 后屏漏项不能消失，跨屏按媒体标识核销并按帖子计数',async t=>{
  const f=install(t,[[[]],[[post('22','100'),post('22','101',2)]],[[],[movie('22','100')]]]);
  const {page}=await run(3);
  assert.equal(page.xUnresolved,1);
  assert.equal(page.url,'https://x.com/');
  assert.equal(page.xPosts,undefined);
  assert(!JSON.stringify(page).includes('101'));
  assert.equal(capturePlan(page).seek,800);
  assert.equal(capturePlan(page,true).points[0][0],400);
  assert.equal(f.y(),0);
});
test('X 先识别再见占位符，或先见封面再识别，均视为完成',async t=>{
  install(t,[[[post('22','100')],[movie('30','103')]],[[post('30','103')],[movie('22','100')]]]);
  const {page}=await run(2);
  assert.equal(page.xUnresolved,0);
  assert.equal(capturePlan(page,true),undefined);
});
test('同一个 X 视频跨屏出现不同清晰度时，优先高清只保留最高规格',async t=>{
  const low={...movie('22','456'),width:640,height:360};
  const high={...low,width:1280,height:720,url:low.url.replace('640x360','1280x720')};
  install(t,[[[],[low]],[[],[high]]]);
  const {items}=await run(2);
  assert.equal(items.length,1);
  assert.equal(items[0].url,high.url);
  assert.deepEqual(items[0].alternatives,[low.url]);
});
test('补扫只保留目标帖视频，恢复开始位置且不移动续采位置',async t=>{
  const f=install(t,[[[]],[[post('22','100')]],[[post('22','100'),post('33','555')],[movie('22','100'),movie('33','555')]]]);
  const first=await run(2);
  const second=await run(1,capturePlan(first.page,true));
  finishCapture(second.page,second.items,first.page,first.items,true);
  assert.deepEqual(f.positions,[0,400,400]);
  assert.equal(second.items.length,1);
  assert.equal(second.page.xUnresolved,0);
  assert.equal(capturePlan(second.page).seek,400);
  assert.equal(f.y(),0);
});
test('从上次停止的屏幕继续，原标签刷新后旧定位不可复用',async t=>{
  const f=install(t,[[[]],[[]],[[]],[[]]]);
  const first=await run(2),plan=capturePlan(first.page);
  await run(2,plan);
  assert.deepEqual(f.positions,[0,400,400,800]);
  f.leave();
  await assert.rejects(()=>run(1,plan));
});
test('B站后续各屏均启用可见空图短等待',async t=>{
  const site='https://www.bilibili.com/';
  const f=install(t,[[[],[],site],[[],[],site]]);
  await run(2,null,site);
  assert.deepEqual(f.waits,[true,true]);
});
test('X 详情页原有漏项追加识别后取消嵌入页入口',()=>{
  const url='https://x.com/example/status/22';
  const first={page:{url,xPosts:[post('22','100')]},items:[]};
  mergeX(first,[],'hd');
  assert.equal(first.page.xFallback,'22');
  const next={page:{url,xPosts:[]},items:[movie('22','100')]};
  mergeX(next,[],'hd');
  finishCapture(next.page,next.items,first.page,[],true);
  assert.equal(next.page.xUnresolved,0);
  assert.equal(next.page.xFallback,undefined);
});
test('X 增量与作者过滤不误删旧选项或在媒体上写入临时标志',()=>{
  const old=movie('22','100'),extra={...movie('31','209'),authorName:'Sample',secondary:true};
  finishCapture({url:home},[old,extra],{url:home},[old],true);
  assert(!matchesPost(old,{fresh:true}));
  assert(matchesPost(extra,{fresh:true,author:'sample'}));
  assert(!matchesPost(extra,{originals:true}));
  assert.equal(extra.fresh,undefined);
});
const candidate=n=>({kind:'image',url:'https://demo.invalid/'+n+'.jpg',alternatives:['https://demo.invalid/'+n+'-hd.jpg']});
function response(t,handler){
  globalThis.chrome={runtime:{connect(){
    let reply;
    return {onDisconnect:{addListener(){}},onMessage:{addListener(fn){reply=fn}},
      postMessage(m){reply(handler(m))},disconnect(){}};
  }}};
  t.after(()=>{delete globalThis.chrome});
}
test('前60张均失败后可继续其余图片，失败项仅手动重试，支持已选优先',async t=>{
  const items=Array.from({length:65},(_,i)=>candidate(i)),selected=new Set([items[64].url]);
  const calls=[];
  response(t,m=>{calls.push(m.url);return {ok:false,status:404}});
  const result=await measureCandidates(items.slice(0,60),home,new AbortController().signal,()=>{});
  assert.equal(result.skipped,60);
  const next=imageQueue(items,selected);
  assert.equal(next.length,5);
  assert.equal(next[0],items[64]);
  assert.equal(imageQueue(items,selected,{retry:true}).length,60);
  assert.deepEqual(imageQueue(items,selected,{only:true}),[items[64]]);
  assert.equal(pixelLabel(items[0]),'读取失败');
  assert.equal(calls.length,120);
});
test('触发限流即停止核验，不把未处理图片加入失败组',async t=>{
  let count=0;
  response(t,()=>{count++;return {ok:false,status:429}});
  const items=[candidate(1),candidate(2)];
  const result=await measureCandidates(items,home,new AbortController().signal,()=>{});
  assert(result.blocked);
  assert.equal(count,1);
  assert.equal(imageQueue(items,new Set()).length,2);
});
test('跳过签名链接或带未知参数的候选，不提交跨域请求',async t=>{
  const items=[candidate(1),candidate(2),candidate(3)],calls=[];
  items[2].url='https://demo.invalid/%2574oken/fixture.jpg';
  items[0].url+='?token=fixture';
  items[1].alternatives=['https://cdn.invalid/1.jpg','https://demo.invalid/2.jpg?unknown=1'];
  response(t,m=>{calls.push(m.url);return {ok:false}});
  await measureCandidates(items,home,new AbortController().signal,()=>{});
  assert.deepEqual(calls,[items[1].url]);
});

import {ordinary,matchingTab,acceptedTab,tabRequest} from '../tabs-policy.js';
import {scanPage} from '../scanner.js';
const approved=['https://tabs.example.org/*','https://cdn.example.org/*'];
const source={id:22,index:6,windowId:3,status:'complete',url:'https://tabs.example.org/gallery?page=2',incognito:false};
const media='https://cdn.example.org/small.jpeg';
test('多标签采集限定当前普通窗口、完整载入的已授权网页',()=>{
  assert(acceptedTab(source,3,approved));
  assert(!acceptedTab(source,4,approved));
  assert(!acceptedTab(source,3,[]));
  for(const delta of [{incognito:true},{status:'loading'},{discarded:true},{pendingUrl:'https://x.com/home'},{url:'https://unknown.example.org/'}]){
    assert(!acceptedTab({...source,...delta},3,approved));
  }
  assert(!matchingTab({...source,url:'https://tabs.example.org/gallery'},source,3,approved));
});
test('多标签始终排除 X、Pixiv 及敏感来源，已授权也不例外',()=>{
  for(const link of ['https://www.pixiv.net/','https://i.pximg.net/1.jpg','https://x.com/home',
    'https://pbs.twimg.com/media/1.jpg','https://video.twimg.com/file.mp4','https://mobile.twitter.com/',
    'chrome://settings','https://x.com.:443/','https://accounts.example.org/','https://tabs.example.org/messages',
    'https://tabs.example.org/login/','https://tabs.example.org/?signature=1','https://tabs.example.org/#token',
    'https://tabs.example.org/%2574oken/fixture.jpg','https://tabs.example.org/@/oauth/secret',
    'https://example:password@tabs.example.org/','https://192.168.1.1/photo.jpg','https://localhost/photos/']){
    assert(!ordinary(link,['<all_urls>']));
    assert(!ordinary(link,['<all_urls>'],true));
  }
});
test('多标签媒体仅允许已授权直链，拒绝未知参数、签名、深层编码与网页入口',()=>{
  assert(ordinary(media,approved,true));
  assert(ordinary(media+'?w=400',approved,true));
  for(const suffix of ['?X-Amz-Signature=abc','?ticket=demo','?token=abc','#secret','/cookie/a.jpg','/%2574oken/b.jpg','/get.html','?session=2']){
    assert(!ordinary(media+suffix,approved,true));
  }
  assert(!ordinary(media,[approved[0]],true));
});
test('多标签合并为单次无登录例外导入，类型过滤、去重、不复制网页标题与备选地址',()=>{
  const row={entry:{kind:'image',url:media,name:'sensitive',alternatives:[media+'?token=1']},tab:source,index:0};
  const second={entry:{kind:'video',url:'https://cdn.example.org/ex.mp4'},tab:{...source,url:'https://cdn.example.org/'},index:2};
  const r=tabRequest([row,row,second],['image','video'],approved,'strict');
  assert.equal(r.items.length,2);
  assert.equal(r.pageUrl,'');
  assert.equal(r.imported,true);
  assert.equal(r.quality,'strict');
  assert.equal(r.type,'enqueue');
  assert(!/sensitive|token|page=/.test(JSON.stringify(r)));
  assert.equal(tabRequest([row,second],['video'],approved,'hd').items.length,1);
  assert.throws(()=>tabRequest([row],['image'],[approved[0]],'hd'));
});
test('标签注入前已切换到其他页面时直接退出，不读取新页面内容或请求 Pixiv 数据',async t=>{
  globalThis.location=new URL('https://www.pixiv.net/artworks/42');
  t.after(()=>{delete globalThis.location});
  assert.equal(await scanPage({tabGuard:source.url}),null);
});
