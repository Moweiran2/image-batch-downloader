import test from 'node:test';
import assert from 'node:assert/strict';
import {previewImage} from '../preview.js';
import {remapSelection} from '../gallery-plus.js';

const url='https://fixture.test/original.jpg';
const thumb='https://fixture.test/tile.avif';
const other='https://fixture.test/other.webp';
const image={url,thumb,kind:'image',alternatives:[other,thumb]};
const success={ok:true,ext:'jpg'};
const timeout={ok:false,error:'请求超时',retryable:true};
const retry503={ok:false,status:503,retryable:true};
const missing={ok:false,status:404};
function run(results,options={}){
  const requests=[],stages=[],controller=new AbortController();
  const complete=previewImage({url,backups:[thumb,other],retry:true,signal:controller.signal,online:()=>true,
    load:async target=>{requests.push(target);assert.ok(results.length,'多余的预览请求');return results.shift();},
    stage:t=>stages.push(t),...options});
  return {requests,stages,controller,complete};
}

test('切换画质按新条目迁移勾选，合并同一张图的两个小图',()=>{
  const result=remapSelection(new Set([thumb,other]),[image]);
  assert.deepEqual(result,{selected:new Set([url]),dropped:0});
  assert.deepEqual(remapSelection(new Set([thumb]),[image,{url:thumb,kind:'image'}]).selected,new Set([thumb]));
});
test('共享占位图、跨域、未知签名和不同媒体类型无法唯一匹配时不猜测',()=>{
  const signed=thumb+'?sig=hidden';
  const foreign='https://other.test/tile.avif';
  const rows=[image,{...image,url:url+'2'},{...image,url:url+'3',kind:'video',thumb:other},
    {url:url+'4',kind:'image',thumb:signed},{url:url+'5',kind:'image',thumb:foreign}];
  assert.deepEqual(remapSelection(new Set([thumb,other,signed,foreign]),rows),{selected:new Set(),dropped:4});
});
test('原图超时仅重试一次，恢复后不请求备用图',async()=>{
  const r=run([timeout,success]);
  assert.equal((await r.complete).ok,true);
  assert.deepEqual(r.requests,[url,url]);assert.equal(r.stages.length,1);
});
test('临时错误连续出现后才回退，首个备用失效后可以尝试第二个',async()=>{
  const r=run([retry503,retry503,missing,success]);
  assert.equal((await r.complete).backup,other);
  assert.deepEqual(r.requests,[url,url,thumb,other]);
});
test('等待期间取消、网络断开或用户选择仅原图时不使用备用资源',async()=>{
  const r=run([retry503]);
  r.controller.abort();
  assert.ok((await r.complete).cancelled);assert.deepEqual(r.requests,[url]);
  assert.equal(await run([retry503],{online:()=>false}).complete,retry503);
  assert.equal(await run([missing],{backups:[]}).complete,missing);
});
test('权限、拒绝访问和限流响应立即结束，不重试或降级',async()=>{
  for(const denied of [{status:401},{status:403},{status:429,retryable:true},{...retry503,retryAfter:4500},
    {...missing,permission:true},{...timeout,cancelled:true}]){
    const r=run([denied]);assert.equal(await r.complete,denied);
    assert.deepEqual(r.requests,[url]);
  }
});
test('HTML 和失效图片可以使用备用图，备用地址拒绝访问时停止',async()=>{
  const denied={status:403};
  const r=run([{invalidContent:true,status:200},denied]);assert.equal(await r.complete,denied);
  assert.deepEqual(r.requests,[url,thumb]);
});
test('备用视频的像素和格式不污染原片，重新打开后能显示原片实际尺寸',async t=>{
  const player={videoWidth:640,videoHeight:360,hasAttribute:()=>true,pause(){},removeAttribute(){},load(){}};
  const replies=[missing,{ok:true,url:'blob:backup',ext:'webm'},{ok:true,url:'blob:main',ext:'mp4'}];
  const chrome={runtime:{sendMessage:async()=>{},connect:()=>{
    let send;
    return {onDisconnect:{addListener(){}},onMessage:{addListener(f){send=f;}},
      disconnect(){},postMessage(){send(replies.shift());}};
  }}};
  const env={document:{getElementById:()=>player},window:{addEventListener(){}},chrome,navigator:{onLine:true}};
  for(const [key,value] of Object.entries(env)){
    const prop=Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(()=>{if(prop)Object.defineProperty(globalThis,key,prop);else delete globalThis[key];});
  }
  const {showVideo,stopVideo}=await import('../media-ui.js');
  const item={kind:'video',url:'https://fixture.test/a.mp4',alternatives:['https://fixture.test/b.webm'],ext:'mp4'};
  let preview;
  const opts={signal:new AbortController().signal,ready:value=>{preview=value;},failed:assert.fail};
  await showVideo(item,url,opts);player.onloadedmetadata();
  assert.deepEqual(preview,{width:640,height:360,ext:'webm'});
  assert.equal(item.naturalWidth,undefined);assert.equal(item.ext,'mp4');
  stopVideo();
  player.videoWidth=1920;player.videoHeight=1080;
  await showVideo(item,url,opts);player.onloadedmetadata();
  assert.equal(preview,null);assert.deepEqual([item.naturalWidth,item.naturalHeight,item.ext],[1920,1080,'mp4']);
  stopVideo();
});
