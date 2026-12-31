// Node 24. 使用真实清单选择、分片校验、传输队列和断点代码。
// 仅替代浏览器提供的 OPFS、Worker 和请求，不访问个人配置或第三方站点。
import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {preferences,flow} from '../video-controls.js';

const origin='https://media.example';
const media=origin+'/movie.m3u8',direct=origin+'/movie.mp4';
const id='01234567-89ab-cdef-0123-456789abcdef';
const validator='"local-validator-0001"';
const options={resumeId:id,expires:Date.now()+360000};
let instance=0;
const HLS='#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:1,\na.m4s\n#EXTINF:1,\nb.m4s\n#EXT-X-ENDLIST';
const master='#EXTM3U\n'+
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="en",DEFAULT=YES,URI="en.m3u8"\n'+
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",LANGUAGE="zh-CN",URI="zh.m3u8"\n'+
  '#EXT-X-STREAM-INF:AUDIO="a",RESOLUTION=1920x1080,BANDWIDTH=5000\nhigh.m3u8\n'+
  '#EXT-X-STREAM-INF:AUDIO="a",RESOLUTION=1280x720,BANDWIDTH=3000\nsmall.m3u8';

// 合成符合现有校验器结构的 fMP4。没有真实音频、视频或账号数据。
function words(...values){
  const bytes=Buffer.alloc(4*values.length);
  values.forEach((n,i)=>bytes.writeUInt32BE(n,i*4));
  return bytes;
}
const box=(tag,...parts)=>Buffer.concat([words(8+parts.reduce((n,p)=>n+p.length,0)),Buffer.from(tag),...parts]);
const init=Buffer.concat([box('ftyp',Buffer.from('isom')),box('moov',
  box('trak',box('tkhd',words(0,0,0,1)),
    box('mdia',box('hdlr',words(0,0,0x76696465)),
      box('minf',box('stbl',box('stsd',words(0,1),box('avc1',Buffer.alloc(78))))))),
  box('mvex',box('trex',words(0,1,0,0,4))))]);
function segment(t){
  const moof=offset=>box('moof',box('mfhd',words(0,0)),box('traf',
    box('tfhd',words(0,1)),box('tfdt',words(0,t)),box('trun',words(1,1,offset))));
  return Buffer.concat([moof(moof(0).length+8),box('mdat',words(1+t))]);
}
function response(data,headers={},status=200,head=false){
  return new Response(head?null:data,{status,headers:{
    'Content-Type':typeof data==='string'?'application/vnd.apple.mpegurl':'video/mp4',
    'Content-Length':String(data.length),'ETag':validator,...headers
  }});
}

class Directory {
  files=new Map();
  async removeEntry(name){this.files.delete(name);}
  async getDirectoryHandle(){return this;}
  keys(){return this.files.keys();}
  async getFileHandle(name,{create}={}){
    if(!this.files.has(name)){
      if(!create)throw new DOMException('missing','NotFoundError');
      this.files.set(name,new Blob());
    }
    return {
      getFile:async()=>this.files.get(name),
      set:blob=>this.files.set(name,blob),
      createWritable:async()=>{
        let pending;
        return {write:async data=>{pending=new Blob([data]);},close:async()=>this.files.set(name,pending),abort:async()=>{}};
      }
    };
  }
}
class Worker {
  postMessage({op,file,chunk}){
    let result;
    if(op==='open'){this.file=file;this.blob=new Blob();}
    if(op==='append'){this.blob=new Blob([this.blob,chunk]);this.file?.set(this.blob);}
    if(op==='finish')result={blob:this.blob,bytes:this.blob.size,ext:'mp4'};
    this.onmessage({data:{ok:true,result}});
  }
  terminate(){}
}

function replace(t,obj,key,value){
  const old=Object.getOwnPropertyDescriptor(obj,key);
  Object.defineProperty(obj,key,{value,configurable:true});
  t.after(()=>old?Object.defineProperty(obj,key,old):Reflect.deleteProperty(obj,key));
}
async function setup(t){
  const dir=new Directory(),calls=[],intervals=[];
  const env={dir,calls,manifest:HLS,free:1024**3};
  replace(t,navigator,'storage',{getDirectory:async()=>dir,estimate:async()=>({quota:env.free,usage:0})});
  replace(t,globalThis,'Worker',Worker);
  replace(t,globalThis,'chrome',{runtime:{sendMessage:async()=>{}}});
  const set=globalThis.setInterval;
  replace(t,globalThis,'setInterval',(...args)=>{const i=set(...args);intervals.push(i);return i;});
  t.after(()=>intervals.forEach(clearInterval));
  let api;
  env.restart=async()=>{
    intervals.splice(0).forEach(clearInterval);
    api=await import('../transfer.js?video190='+(++instance));
  };
  env.manage=(type='transfer-stats',params={})=>api.manageTransfers({type,...params});
  env.download=(extra={},url=media,privateMode=false)=>api.fetchVideo({
    url,privateMode,source:origin,media:{video:true,transfer:'download',...options,...extra}
  },new AbortController().signal);
  t.mock.method(globalThis,'fetch',async(raw,opts)=>{
    const url=new URL(raw),name=url.pathname.slice(1),head=opts.method==='HEAD';
    calls.push((head?'HEAD ':'GET ')+name);
    assert.equal(url.origin,origin);
    assert.equal(opts.credentials,'omit');assert.equal(opts.redirect,'error');
    assert.equal(opts.referrerPolicy,'no-referrer');assert.equal(opts.cache,'no-store');
    assert.deepEqual([...new Headers(opts.headers).keys()],[]);
    const data={'movie.m3u8':env.manifest,'small.m3u8':HLS,'high.m3u8':HLS,
      'init.mp4':init,'a.m4s':segment(0),'b.m4s':segment(1),'movie.mp4':init}[name];
    return (await env.hook?.(name,head,opts))??response(data,{},200,head);
  });
  await env.restart();
  return env;
}
const finish=async result=>{
  assert.ok(result.ok,result.error);
  const data=Buffer.from(await result.blob.arrayBuffer());result.release();return data;
};
const missing=()=>response('',{'Retry-After':'5'},429);

test('a transient segment failure repeats only that part and produces identical MP4 bytes',async t=>{
  const e=await setup(t);
  const expected=await finish(await e.download());
  e.calls.length=0;
  let count=0;
  e.hook=name=>name==='b.m4s'&&!count++?response('',{},503):undefined;
  assert.deepEqual(await finish(await e.download()),expected);
  assert.deepEqual(e.calls,['GET movie.m3u8','GET init.mp4','GET a.m4s','GET b.m4s','GET b.m4s']);
});

test('429 is propagated immediately and strong public segments survive a restart without raw URLs or tags',async t=>{
  const e=await setup(t);
  e.hook=name=>name==='b.m4s'?missing():undefined;
  const fail=await e.download();
  assert.equal(fail.status,429);assert.equal(fail.retryAfter,5000);
  assert.equal(e.calls.filter(n=>n==='GET b.m4s').length,1);
  const text=await e.dir.files.get(id+'.pieces').text();
  assert.doesNotMatch(text,/media\.example|\.m3u8|\.m4s|local-validator-0001|https:/);
  await e.restart();
  const want=init.length+segment(0).length;
  assert.equal((await e.manage()).partialBytes,want);
  e.hook=null;e.calls.length=0;
  const good=await e.download(),bytes=await finish(good);
  assert.equal(good.resumedBytes,want);
  assert.deepEqual(e.calls,['GET movie.m3u8','HEAD init.mp4','HEAD a.m4s','GET b.m4s']);
  assert.equal((await e.manage()).partialBytes,0);
  assert.equal(e.dir.files.size,0);
  assert.deepEqual(await finish(await e.download()),bytes);
});

for(const fault of ['validator changed','corrupt local bytes','missing file','unsupported HEAD']){
  test('a stale segment is downloaded again on '+fault,async t=>{
    const e=await setup(t);
    e.hook=name=>name==='b.m4s'?missing():undefined;
    await e.download();
    const key=JSON.parse(await e.dir.files.get(id+'.pieces').text()).rows[1].file+'.segment';
    if(fault==='corrupt local bytes')e.dir.files.set(key,new Blob([Buffer.alloc(segment(0).length)]));
    if(fault==='missing file')e.dir.files.delete(key);
    e.hook=(name,head)=>{
      if(name!=='a.m4s'||!head)return;
      if(fault==='validator changed')return response(segment(0),{ETag:'"different"'},200,true);
      if(fault==='unsupported HEAD')return response('',{},405,true);
    };
    e.calls.length=0;
    const good=await e.download();
    await finish(good);
    assert.equal(good.resumedBytes,init.length);
    assert.deepEqual(e.calls,['GET movie.m3u8','HEAD init.mp4','HEAD a.m4s','GET a.m4s','GET b.m4s']);
  });
}

for(const reason of ['private mode','signed manifest','signed segment','weak tag','private cache','vary cookie','disabled']){
  test('no persistent segment recovery for '+reason,async t=>{
    const e=await setup(t);
    if(reason==='signed segment')e.manifest=HLS.replace('b.m4s','b.m4s?token=never-save');
    e.hook=name=>{
      if(name==='b.m4s')return missing();
      if(name==='movie.m3u8'&&reason==='private cache')return response(HLS,{'Cache-Control':'private'});
      if(name==='movie.m3u8'&&reason==='vary cookie')return response(HLS,{'Vary':'Cookie'});
      if(reason==='weak tag'&&name!=='movie.m3u8')return response(name==='init.mp4'?init:segment(0),{ETag:'W/"weak"'});
    };
    const result=await e.download(reason==='disabled'?{resumeId:undefined}:{},
      media+(reason==='signed manifest'?'?ticket=never-save':''),reason==='private mode');
    assert.equal(result.status,429);
    assert.equal(e.dir.files.size,0);
  });
}

test('selective purge removes only the requested segment set',async t=>{
  const e=await setup(t);e.hook=name=>name==='b.m4s'?missing():undefined;
  await e.download();
  e.dir.files.set('unrelated.txt',new Blob(['keep']));
  assert.equal((await e.manage('purge-transfer',{ids:[]})).partialCount,1);
  assert.equal((await e.manage('purge-transfer',{ids:[id]})).partialCount,0);
  assert.deepEqual([...e.dir.files.keys()],['unrelated.txt']);
});

for(const [height,language,expected] of [
  [720,'zh',['small','zh']],[0,'ja',['high','en']],[480,'zh',['small','zh']],
  [1080,'en',['high','en']]
]){
  test('HLS selects requested height and language, with defaults '+height+'/'+language,async t=>{
    const e=await setup(t);e.manifest=master;
    e.hook=name=>['zh.m3u8','en.m3u8'].includes(name)?missing():undefined;
    const result=await e.download({streamHeight:height,audioLanguage:language});
    assert.equal(result.status,429);
    assert.deepEqual(e.calls,['GET movie.m3u8',...expected.map(n=>'GET '+n+'.m3u8')]);
  });
}

for(const [type,manifest] of [
  ['live',HLS.replace('#EXT-X-ENDLIST','')],
  ['encrypted',HLS.replace('#EXTM3U','#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.dat"')],
  ['cross-origin',HLS.replace('b.m4s','https://other.example/b.m4s')]
]){
  test('reject '+type+' content before fetching any segment',async t=>{
    const e=await setup(t);e.manifest=manifest;
    const result=await e.download();
    assert.equal(result.ok,false);assert.equal(result.retryable,false);
    assert.deepEqual(e.calls,['GET movie.m3u8']);
    assert.equal(e.dir.files.size,0);
  });
}

test('pause while a stream is active blocks the next segment, resume continues without starting over',async t=>{
  const e=await setup(t);
  const paused=Promise.withResolvers();
  e.hook=async name=>{
    if(name==='a.m4s')paused.resolve(await e.manage('transfer-pause',{paused:true}));
  };
  const pending=e.download();
  assert.equal((await paused.promise).count,1);
  await sleep(60);
  assert.equal(e.calls.at(-1),'GET a.m4s');
  await e.manage('transfer-pause',{paused:false});
  await finish(await pending);
  assert.deepEqual(e.calls,['GET movie.m3u8','GET init.mp4','GET a.m4s','GET b.m4s']);
});

test('pause before first fetch, ignore unrelated cancel, cancel while paused and run next transfer',async t=>{
  const e=await setup(t);
  const pending=e.download({transferPaused:true},direct);
  await sleep(30);
  assert.deepEqual(e.calls,[]);
  assert.equal((await e.manage('transfer-cancel',{id:'other'})).cancelled,false);
  assert.equal((await e.manage('transfer-cancel',{id:'download'})).cancelled,true);
  assert.equal((await pending).cancelled,true);
  assert.deepEqual(await finish(await e.download({},direct)),init);
  assert.deepEqual(e.calls,['GET movie.mp4']);
});

test('revocation interrupts a paused transfer before a media request can start',async t=>{
  const e=await setup(t);
  const pending=e.download({transferPaused:true},direct);
  await e.manage('purge-transfer',{origins:[origin+'/*'],ids:[id],abort:true});
  const result=await pending;
  assert.equal(result.ok,false);
  assert.deepEqual(e.calls,[]);
});

test('insufficient estimated quota stops a direct download without leaving files',async t=>{
  const e=await setup(t);e.free=1;
  const result=await e.download({},direct);
  assert.equal(result.ok,false);assert.match(result.error,/配额/);
  assert.equal(e.dir.files.size,0);
});

test('rate setting is bounded and preview requests remain unlimited',async()=>{
  assert.deepEqual(preferences({streamHeight:-1,audioLanguage:'?token=foo',rateKiB:1}),
    {height:0,language:'',rate:0});
  assert.equal(preferences({transfer:'x',rateKiB:5}).rate,128);
  assert.equal(preferences({transfer:'x',rateKiB:1e10}).rate,102400);
  const controller=new AbortController(),state=flow(controller.signal,128);
  const t=performance.now();
  await state.gate(32*1024);
  assert.ok(performance.now()-t>=150);
  const pending=state.gate(1024*1024);
  controller.abort();
  await assert.rejects(pending,{name:'AbortError'});
});

test('service worker restart detaches a stale paused listener and preserves its recovery files',async t=>{
  const e=await setup(t);
  e.hook=name=>name==='b.m4s'?missing():undefined;
  await e.download();
  const pending=e.download({transferPaused:true});
  const stats=await e.manage('purge-transfer',{keepIds:[id]});
  assert.equal(stats.partialCount,1);
  assert.equal((await pending).ok,false);
  e.hook=null;
  const finished=await e.download();
  assert.ok(finished.resumedBytes>0);await finish(finished);
});

test('HEAD rate limit on recovery never falls through to a GET or drops the checkpoint',async t=>{
  const e=await setup(t);
  e.hook=name=>name==='b.m4s'?missing():undefined;
  await e.download();
  const before=await e.manage();
  e.hook=(name,head)=>head?missing():undefined;
  e.calls.length=0;
  assert.equal((await e.download()).status,429);
  assert.deepEqual(e.calls,['GET movie.m3u8','HEAD init.mp4']);
  assert.equal((await e.manage()).partialBytes,before.partialBytes);
});

test('an active stream can be cancelled while paused and leaves no resumable fragments',async t=>{
  const e=await setup(t),paused=Promise.withResolvers();
  e.hook=async name=>{
    if(name==='a.m4s')paused.resolve(await e.manage('transfer-pause',{paused:true}));
  };
  const pending=e.download();
  await paused.promise;
  assert.equal((await e.manage('transfer-cancel',{id:'download'})).cancelled,true);
  assert.equal((await pending).cancelled,true);
  e.hook=null;
  await finish(await e.download({},direct));
  assert.equal((await e.manage()).partialCount,0);
  assert.equal(e.dir.files.size,0);
});

test('clearing recovery while paused removes segment copies immediately without aborting the transfer',async t=>{
  const e=await setup(t),paused=Promise.withResolvers();
  e.hook=async name=>{
    if(name==='a.m4s')paused.resolve(await e.manage('transfer-pause',{paused:true}));
  };
  const pending=e.download();
  await paused.promise;
  assert.ok([...e.dir.files.keys()].some(n=>n.endsWith('.segment')));
  const stats=await e.manage('purge-transfer');
  assert.equal(stats.partialCount,0);
  assert.ok(![...e.dir.files.keys()].some(n=>/\.(segment|pieces)$/.test(n)));
  await e.manage('transfer-pause',{paused:false});
  await finish(await pending);
});

test('a changed or disabled cache policy removes earlier segment recovery',async t=>{
  const e=await setup(t);
  e.hook=name=>name==='b.m4s'?missing():undefined;
  await e.download();
  assert.equal((await e.manage()).partialCount,1);
  e.hook=name=>name==='movie.m3u8'?response(HLS,{'Cache-Control':'no-store'}):name==='b.m4s'?missing():undefined;
  e.calls.length=0;
  await e.download();
  assert.ok(!e.calls.some(call=>call.startsWith('HEAD ')));
  assert.equal(e.dir.files.size,0);
});

// Windows 可选真实浏览器回归。只向本地测试服务器开放固定的模块白名单和内存样本。
if(process.env.VIDEO190_EDGE==='1')test('real Edge: interrupted HLS and paused WebM use OPFS without sending a site cookie',{timeout:45000},async t=>{
  const {createServer}=await import('node:http');
  const {once}=await import('node:events');
  const {readFileSync}=await import('node:fs');
  const {createRequire}=await import('node:module');
  const {chromium}=createRequire(import.meta.url)('playwright-core');
  const modules=new Map(['transfer.js','transfer-worker.js','transfer-parts.js','streams.js','media-format.js',
    'video-controls.js','network.js','vendor/sha256.min.js'].map(file=>['/'+file,readFileSync(new URL('../'+file,import.meta.url))]));
  const calls=[];
  const dash='<MPD type="static" mediaPresentationDuration="PT2S"><Period><AdaptationSet mimeType="video/mp4">'+
    '<Representation id="high" height="1080" bandwidth="3200"/>'+
    '<Representation id="small" height="720" bandwidth="2000">'+
      '<SegmentList duration="1"><Initialization sourceURL="init.mp4"/><SegmentURL media="a.m4s"/>'+
        '<SegmentURL media="b.m4s"/></SegmentList></Representation></AdaptationSet></Period></MPD>';
  let browser,webm,fail=true;
  const server=createServer((req,res)=>{
    const path=req.url;
    if(path==='/')return res.writeHead(200,{'Content-Type':'text/html','Set-Cookie':'fixtureOnly=unused; Path=/; HttpOnly'}).end('<!doctype html><title>local</title>');
    if(modules.has(path))return res.writeHead(200,{'Content-Type':'application/javascript'}).end(modules.get(path));
    const data={'/movie.m3u8':HLS,'/movie.mpd':dash,'/protected.mpd':dash.replace('<Period>','<Period><ContentProtection/>'),'/init.mp4':init,'/a.m4s':segment(0),'/b.m4s':segment(1),'/real.webm':webm}[path];
    if(!data)return res.writeHead(404).end();
    calls.push({path,method:req.method,cookie:!!req.headers.cookie,referrer:!!req.headers.referer});
    if(fail&&path==='/b.m4s')return res.writeHead(429,{'Retry-After':'5'}).end();
    res.writeHead(200,{'Content-Type':path.endsWith('m3u8')?'application/vnd.apple.mpegurl':
      path.endsWith('mpd')?'application/dash+xml':path.endsWith('webm')?'video/webm':'video/mp4','Content-Length':data.length,'ETag':validator,'Cache-Control':'public,max-age=300'}).end(data);
  });
  t.after(async()=>{try{await browser?.close();}finally{server.close();server.closeAllConnections();}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port;
  browser=await chromium.launch({channel:'msedge',headless:true,args:[
    '--disable-sync','--disable-background-networking','--no-proxy-server','--disable-background-mode',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'
  ]});
  const page=await browser.newPage();
  await page.goto(base);
  const connect=()=>page.evaluate(async({id})=>{
    window.chrome??={};window.chrome.runtime??={sendMessage:async()=>{}};
    window.api=await import('./transfer.js');
    window.request=(name,meta={})=>api.fetchVideo({url:location.origin+'/'+name,source:location.origin,
      privateMode:false,media:{video:true,transfer:'local',resumeId:id,expires:Date.now()+60000,...meta}},new AbortController().signal);
  },{id});
  await connect();
  const failed=await page.evaluate(async()=>{
    const res=await request('movie.m3u8');
    return [res.status,res.error,await api.manageTransfers({type:'transfer-stats'})];
  });
  assert.equal(failed[0],429,failed[1]);
  assert.equal(failed[2].partialBytes,init.length+segment(0).length);
  fail=false;
  await page.reload();await connect();
  const resumed=await page.evaluate(async()=>{
    const {ok,blob,resumedBytes,error,release}=await request('movie.m3u8');
    release?.();
    return {ok,error,resumedBytes,bytes:blob?.size,count:(await api.manageTransfers({type:'transfer-stats'})).partialCount};
  });
  assert.ok(resumed.ok,resumed.error);
  assert.equal(resumed.resumedBytes,failed[2].partialBytes);
  assert.equal(resumed.bytes,init.length+segment(0).length+segment(1).length);
  assert.equal(resumed.count,0);
  assert.deepEqual(calls.map(c=>c.method+' '+c.path),['GET /movie.m3u8','GET /init.mp4','GET /a.m4s','GET /b.m4s',
    'GET /movie.m3u8','HEAD /init.mp4','HEAD /a.m4s','GET /b.m4s']);

  const dashResult=await page.evaluate(async()=>{
    const good=await request('movie.mpd',{streamHeight:720});good.release?.();
    const bad=await request('protected.mpd',{streamHeight:720});
    return [good.ok,good.stream,good.bytes,bad.ok,bad.retryable];
  });
  assert.deepEqual(dashResult,[true,'dash',resumed.bytes,false,false]);
  assert.equal(calls.at(-1).path,'/protected.mpd');

  // 用 Edge 本地编码生成可实际解码的短片，暂停后核对帧宽、高及所有字节。
  webm=Buffer.from(await page.evaluate(async()=>{
    const canvas=document.createElement('canvas');
    canvas.width=144;canvas.height=80;
    const context=canvas.getContext('2d'),stream=canvas.captureStream(12);
    const recorder=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8'}),chunks=[];
    recorder.ondataavailable=e=>chunks.push(e.data);
    const done=new Promise((resolve,reject)=>{recorder.onstop=resolve;recorder.onerror=reject;});
    recorder.start();
    for(let i=0;i<5;i++){
      context.fillStyle=i%2?'#1c644a':'#0a275c';context.fillRect(0,0,144,80);
      await new Promise(r=>setTimeout(r,110));
    }
    recorder.stop();await done;stream.getTracks().forEach(t=>t.stop());
    return [...new Uint8Array(await new Blob(chunks).arrayBuffer())];
  }));
  await page.evaluate(()=>{window.pending=request('real.webm',{transferPaused:true});});
  await sleep(100);
  assert.ok(!calls.some(c=>c.path==='/real.webm'));
  const result=await page.evaluate(async()=>{
    await api.manageTransfers({type:'transfer-pause',paused:false});
    const res=await window.pending;
    if(!res.ok)throw Error(res.error);
    const video=document.createElement('video');
    const loaded=new Promise((resolve,reject)=>{video.onloadeddata=resolve;video.onerror=reject;});
    video.src=URL.createObjectURL(res.blob);await loaded;
    const bytes=[...new Uint8Array(await res.blob.arrayBuffer())];
    URL.revokeObjectURL(video.src);res.release();
    return {bytes,width:video.videoWidth,height:video.videoHeight};
  });
  assert.deepEqual([result.width,result.height],[144,80]);
  assert.deepEqual(Buffer.from(result.bytes),webm);
  assert.ok(calls.every(c=>!c.cookie&&!c.referrer));
});
