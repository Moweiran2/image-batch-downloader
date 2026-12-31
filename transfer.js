import {imagePolicy,matchesSite} from './network.js';
import {invalid} from './media-format.js';
import {mergeStream, streamType} from './streams.js';
import {available,flow,preferences} from './video-controls.js';
import {openPieces,sweepPieces} from './transfer-parts.js';

const MiB=1024*1024;
const CACHE_LIMIT=64*MiB, CACHE_TTL=5*60*1000;
const MAX_AGE=7*86400000;
const MEMORY_LIMIT=256*MiB;
const ID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const cache=new Map(), groups=new Set(), busy=new Set();
let queued=Promise.resolve(), storageOps=Promise.resolve();
const serialized=fn=>storageOps=storageOps.then(fn,fn);
const erase=(dir,name)=>dir.removeEntry(name).catch(e=>{if(e.name!=='NotFoundError')throw e;});
const size=async(dir,name)=>(await (await dir.getFileHandle(name)).getFile()).size;
function error(text){return Object.assign(invalid(text),{invalidContent:true});}
async function fingerprint(value){
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).join('');
}
async function folder(create=false){
  const root=await navigator.storage.getDirectory();
  return root.getDirectoryHandle('video-transfer-v1',{create});
}
async function metadata(dir,id){
  try{
    const file=await (await dir.getFileHandle(id+'.json')).getFile();
    if(file.size>1024)return;
    const data=JSON.parse(await file.text());
    if(!data||!ID.test(data.file)||!(data.expires>Date.now())||data.expires>Date.now()+MAX_AGE||
       !Number.isSafeInteger(data.total)||data.total>2048*MiB||
       !/^[0-9a-f]{64}$/.test(data.identity)||!/^[0-9a-f]{64}$/.test(data.validator))return;
    const offset=await size(dir,data.file+'.part');
    if(offset>0 && offset<data.total)return {...data,offset};
  }catch(e){
    // 只有确定丢失或格式损坏的记录才可回收，暂时读不到时中止本轮扫描。
    if(e.name!=='NotFoundError'&&!(e instanceof SyntaxError))throw e;
  }
}
// 侧录只有随机标识、散列、大小和到期时间，原网址与服务器的 ETag 都不会写入文件。
async function checkpoint(dir,id,info){
  const handle=await dir.getFileHandle(id+'.json',{create:true});
  const writer=await handle.createWritable();
  try{await writer.write(JSON.stringify(info));await writer.close();}
  catch(e){await writer.abort().catch(()=>{});throw e;}
}
async function sweep(remove=()=>false){
  const stats={partialBytes:0,partialCount:0};
  let dir;
  try{dir=await folder();}
  catch(e){if(e.name==='NotFoundError')return stats;throw e;}
  await sweepPieces(dir,remove,busy,stats);
  const parts=[],retain=new Set(),obsolete=[];
  for await(const name of dir.keys()){
    if(name.endsWith('.part')&&ID.test(name.slice(0,-5)))parts.push(name);
    if(!name.endsWith('.json')||!ID.test(name.slice(0,-5)))continue;
    const id=name.slice(0,-5);
    // 主动清理不依赖被删除记录能否读取。先读完其他元数据，再判断哪些片段未被引用。
    if(remove(id)){obsolete.push(name);continue;}
    const row=await metadata(dir,id);
    if(!row&&!busy.has(name)){obsolete.push(name);continue;}
    if(row){retain.add(row.file+'.part');stats.partialBytes+=row.offset;stats.partialCount++;}
  }
  for(const name of parts)if(!busy.has(name)&&!retain.has(name))obsolete.push(name);
  let failure;
  for(const name of obsolete){
    try{await erase(dir,name);}catch(e){failure??=e;}
  }
  if(failure)throw failure;
  return stats;
}
function forgetFile(stage){
  if(!stage)return;
  const {dir,name}=stage;
  busy.delete(name);
  serialized(()=>erase(dir,name)).catch(()=>{});
}
function discard(record){
  if(cache.get(record.key)===record)cache.delete(record.key);
  if(!record.refs)forgetFile(record.stage);
}
function trim(){
  const now=Date.now();
  for(const item of cache.values())if(item.expires<=now)discard(item);
  let bytes=cacheSize();
  for(const item of cache.values()){
    if(bytes<=CACHE_LIMIT)break;
    bytes-=item.value.bytes;
    discard(item);
  }
}
function cacheSize(){
  let n=0;
  for(const item of cache.values())n+=item.value.bytes;
  return n;
}
setInterval(trim,15000);
setInterval(()=>serialized(()=>sweep()).catch(()=>{}),15*60000);
export async function manageTransfers(msg){
  if(msg.type==='transfer-pause'){
    if(typeof msg.paused!=='boolean')return {ok:false};
    let count=0;
    for(const group of groups){
      if(![...group.listeners].some(item=>item.id))continue;
      group.control.pause(msg.paused);count++;
    }
    return {ok:true,count};
  }
  if(msg.type==='transfer-cancel'){
    if(msg.id&&typeof msg.id==='string')for(const group of groups){
      const listener=[...group.listeners].find(item=>item.id===msg.id);
      if(!listener)continue;
      group.listeners.delete(listener);
      if(!group.listeners.size){
        group.revoked=true;
        group.controller.abort();
      }else if(![...group.listeners].some(item=>item.id))group.control.pause(false);
      listener.end({ok:false,cancelled:true,retryable:false,error:'视频任务已取消'});
      if(group.revoked&&group.resumeId)await serialized(()=>sweep(id=>id===group.resumeId));
      return {ok:true,cancelled:true};
    }
    return {ok:true,cancelled:false};
  }
  if(!['purge-transfer','transfer-stats'].includes(msg.type))return {ok:false};
  trim();
  const stats=msg.type==='transfer-stats';
  const ids=Array.isArray(msg.ids)?new Set(msg.ids):null;
  const keep=Array.isArray(msg.keepIds)?new Set(msg.keepIds):null;
  const sites=!stats&&Array.isArray(msg.origins)?msg.origins:null;
  const affected=item=>sites&&(matchesSite(sites,item.url)||matchesSite(sites,item.source));
  const full=!stats&&!ids&&!keep&&!sites;
  const remove=id=>!stats&&(ids?ids.has(id):keep?!keep.has(id):full);
  const discardPieces=[];
  if(full||sites)for(const entry of cache.values()){
    if(full||affected(entry))discard(entry);
  }
  for(const group of groups){
    // 服务线程重启时此前的下载调用者已经失效，保留仍属于存活任务的断点。
    if(keep&&[...group.listeners].some(item=>item.id))group.controller.abort();
    if(full||affected(group.msg)||group.resumeId&&remove(group.resumeId)){
      group.revoked=true;
      if(group.pieces)discardPieces.push(group.pieces);
      if(msg.abort)group.controller.abort();
    }
  }
  // 即使传输仍处于暂停中，也立即清除原始分片，避免只删索引而留下临时副本。
  await Promise.all(discardPieces.map(parts=>parts.finish(false)));
  const counts=await serialized(()=>sweep(remove));
  return {ok:true,...counts,cacheBytes:cacheSize()};
}

// 一次只允许一个写入操作。转移分块所有权，避免多份大缓冲区并存。
function openWorker(){
  const worker=new Worker(new URL('./transfer-worker.js',import.meta.url),{type:'module'});
  let failed=false;
  function call(op,data={},transfer=[]){
    if(failed)throw invalid('视频处理线程意外中止');
    return new Promise((resolve,reject)=>{
      const stop=()=>{failed=true;reject(invalid('视频处理线程意外中止'));};
      worker.onerror=stop;
      worker.onmessageerror=stop;
      worker.onmessage=({data})=>{
        if(data.ok)return resolve(data.result);
        if(op==='open'&&data.retryRead)return reject(new Error(data.error));
        reject(error(data.error));
      };
      worker.postMessage({op,...data},transfer);
    });
  }
  return {
    call,append:chunk=>call('append',{chunk},[chunk.buffer]),
    close:async()=>{try{if(!failed)await call('close');}finally{worker.terminate();}}
  };
}
function requestAllowed(response){
  if(!response.ok){
    const header=response.headers.get('retry-after');
    const ms=header&&(/^\d+$/.test(header)?Number(header)*1000:Date.parse(header)-Date.now());
    throw Object.assign(new Error('HTTP '+response.status),{
      status:response.status,retryAfter:ms>0?Math.min(ms,86400000):0,
      retryable:[408,429,500,502,503,504].includes(response.status)
    });
  }
  if(!response.body)throw error('视频响应为空');
}
function cacheTTL(response){
  const control=response.headers.get('cache-control')||'';
  if(/\b(?:private|no-store|no-cache)\b/i.test(control)||
     /\*|\bcookie\b|\bauthorization\b/i.test(response.headers.get('vary')||''))return 0;
  const seconds=control.match(/\bmax-age\s*=\s*"?(\d+)/i)?.[1];
  const age=Number(response.headers.get('age'))||0;
  const expires=Date.parse(response.headers.get('expires'));
  const ttl=seconds!==undefined?(Number(seconds)-age)*1000:
    Number.isFinite(expires)?expires-Date.now():CACHE_TTL;
  return Math.max(0,Math.min(CACHE_TTL,ttl));
}
async function validator(response){
  const etag=response.headers.get('etag');
  return !response.headers.has('content-encoding')&&/^"[^"\r\n]{1,512}"$/.test(etag)?fingerprint(etag):'';
}
function safeVideo(url){
  const u=new URL(url);
  if(u.hash||u.search&&!(u.origin==='https://video.twimg.com'&&/^\?tag=\d{1,5}$/.test(u.search)))return false;
  try{
    let path=u.pathname;
    for(let i=0;i<3;i++)path=decodeURIComponent(path);
    return !/%[a-f0-9]{2}|token|auth|secret|passw|session|signature|cookie|bearer|api[_-]?key|ticket|jwt|eyJ[\w-]{10,}\.[\w.-]+/i.test(path);
  }
  catch{return false;}
}
function report(group,bytes,total){
  const now=performance.now();
  const elapsed=now-group.last;
  if(elapsed<350)return;
  const speed=Math.round(1000*(bytes-group.baseline)/elapsed);
  group.last=now;group.baseline=bytes;
  for(const {id} of group.listeners)if(id)
    chrome.runtime.sendMessage({type:'transfer-progress',id,bytes,total,speed}).catch(()=>{});
}
async function directResponse({msg,controller,credentials},row){
  const request=offset=>fetch(msg.url,{
    credentials,signal:controller.signal,cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',
    headers:offset?{Range:'bytes='+offset+'-'}:undefined
  });
  const offset=row?.offset||0;
  let response=await request(offset);
  // 不保存或回发可识别用户的 ETag 原文。只在范围、长度和强校验标识全部相符时追加。
  if(offset && response.status===206 &&
     response.headers.get('content-range')==='bytes '+offset+'-'+(row.total-1)+'/'+row.total &&
     (!response.headers.has('content-length')||Number(response.headers.get('content-length'))===row.total-offset)&&
     response.body&&await validator(response)===row.validator&&cacheTTL(response)){
    return {response,offset,total:row.total};
  }
  if(offset&&[206,412,416].includes(response.status)){
    await response.body?.cancel().catch(()=>{});
    response=await request(0);
  }
  requestAllowed(response);
  if(response.status!==200||response.headers.has('content-range'))throw error('只获取到部分内容，请选择完整视频直链');
  const total=response.headers.has('content-encoding')?0:Number(response.headers.get('content-length'))||0;
  return {response,total,offset:0};
}

async function download(group){
  const {msg,controller,limit,resumeId}=group;
  const {signal}=controller;
  let stage,dir,row,worker,parts,complete=false,keep=false;
  const {control,prefs}=group;
  let last=performance.now(),deadline=last+60000,activeMs=0;
  const tick=()=>{deadline=performance.now()+60000;signal.throwIfAborted();};
  const timer=setInterval(()=>{
    const now=performance.now();
    if(control.paused||control.throttled)deadline=now+60000;
    else activeMs+=now-last;
    last=now;
    if(now>deadline||activeMs>2*3600000){group.timedOut=true;controller.abort();}
  },3000);
  let identity;
  try{
    await control.gate();
    if(resumeId&&!group.revoked){
      identity=await fingerprint(JSON.stringify([msg.source,msg.url]));
      await serialized(async()=>{
        dir=await folder(true);
        row=await metadata(dir,resumeId);
        if(row&&(row.identity!==identity||row.total>limit))row=null;
        if(row)busy.add(row.file+'.part');
        busy.add(resumeId+'.json');
      });
    }
    await control.gate();
    const {response,total,offset}=await directResponse(group,row);
    tick();
    const mime=response.headers.get('content-type')||'';
    if(/json|html/i.test(mime))throw error('该视频地址返回了网页或接口数据');
    const format=streamType(msg.url,msg.media.stream,mime);
    if(format&&group.credentials!=='omit')throw error('仅支持无需登录的公开点播清单');
    if(format&&offset)throw error('视频地址变成了播放清单，请重新扫描');
    const ttl=group.share?cacheTTL(response):0;
    const disk=group.disk&&(format||!total||total>8*MiB||resumeId);
    const maximum=disk?limit:Math.min(limit,MEMORY_LIMIT);
    const tooLarge=()=>error('视频超过 '+maximum/MiB+' MiB'+(maximum<limit?'，当前模式不写入视频临时文件':''));
    if(!format&&total>maximum)throw tooLarge();
    const tag=!format&&resumeId&&ttl&&total&&await validator(response);
    if(disk){
      if(!format&&total>offset&&total-offset>await available()){
        throw Object.assign(new Error('浏览器存储配额不足，请先清理本机空间'),{retryable:false,quota:true});
      }
      await serialized(async()=>{
        dir??=await folder(true);
        const file=offset?row.file:crypto.randomUUID();
        const name=file+'.part';
        const handle=await dir.getFileHandle(name,{create:!offset});
        busy.add(name);
        stage={name,dir,handle};
        if(tag&&!group.revoked&&msg.media.expires>Date.now()){
          const expires=Math.min(msg.media.expires,Date.now()+MAX_AGE);
          // 已验证的续传沿用原记录及其有效期，避免配额不足时重写并丢失断点。
          if(!offset||expires<row.expires)await checkpoint(dir,resumeId,{identity,file,validator:tag,total,expires});
          keep=true;
        }
      });
    }
    if(format&&resumeId&&disk&&!group.revoked){
      parts=await openPieces({dir,group,identity,busy,serialized,cacheTTL,validator,requestAllowed,safe:safeVideo,tick});
      group.pieces=parts;
      if(group.revoked)await parts.finish(false);
    }
    worker=openWorker();
    await worker.call('open',{file:stage?.handle,offset,limit:maximum});
    tick();
    group.last=performance.now();group.baseline=offset;
    let bytes=offset;
    async function append(chunk){
      await control.gate();
      tick();
      bytes+=chunk.length;
      if(bytes>maximum)throw tooLarge();
      if(!format&&total&&bytes>total)throw error('视频实际字节数超过响应长度');
      await worker.append(chunk);
      report(group,bytes,format?0:total);
    }
    if(format){
      await mergeStream({url:msg.url,format,response,append,limit:maximum,signal,tick,requestAllowed,
        prefs,parts,gate:control.gate});
    }else{
      const reader=response.body.getReader();
      for(;;){
        await control.gate();
        const {done,value}=await reader.read();
        if(done)break;
        tick();
        await control.gate(value.length);
        await append(value);
      }
      if(total&&total!==bytes)throw new Error('视频传输中断，实际长度不足');
    }
    tick();
    await control.gate();
    const result=await worker.call('finish',{motionVideo:!!msg.media.motionVideo});
    tick();
    if(result.bytes!==bytes||format&&result.ext!=='mp4')throw error('视频完整性校验失败');
    complete=true;
    return {stage,refs:0,key:group.key,ttl:format?0:ttl,
      value:{...result,ok:true,width:0,height:0,resumedBytes:offset+(parts?.resumed||0),stream:format||''}};
  }catch(e){
    if(e.retryable===false&&!e.quota){keep=false;group.invalid=true;}
    throw e;
  }finally{
    clearInterval(timer);
    controller.abort();
    if(parts)await parts.finish(!complete&&!group.invalid).catch(()=>{});
    if(worker)await worker.close().catch(()=>{});
    if(dir)await serialized(async()=>{
      if(resumeId)busy.delete(resumeId+'.json');
      if(row&&stage?.name!==row.file+'.part'){
        busy.delete(row.file+'.part');
        if(stage||group.invalid||group.revoked)await erase(dir,row.file+'.part');
      }
      if(!complete&&stage)busy.delete(stage.name);
      if(complete||!keep||group.revoked){
        if(resumeId&&(stage||group.invalid||group.revoked))await erase(dir,resumeId+'.json');
        if(!complete&&stage)await erase(dir,stage.name);
      }
    }).catch(()=>{});
  }
}

function borrow(record,reused){
  record.refs++;
  const release=()=>{
    if(--record.refs===0&&cache.get(record.key)!==record)forgetFile(record.stage);
  };
  return {...record.value,reused,resumedBytes:reused?0:record.value.resumedBytes,release};
}
async function run(group){
  if(!group.listeners.size){groups.delete(group);return;}
  try{
    const record=await download(group);
    const {listeners}=group;
    // 只为“刚预览过、马上保存”保留短期副本。普通下载结束即随保存句柄释放。
    if([...listeners].some(item=>!item.id)&&!group.revoked&&record.ttl&&record.value.bytes<=CACHE_LIMIT){
      record.source=group.msg.source;
      record.url=group.msg.url;
      record.expires=Date.now()+record.ttl;
      cache.set(group.key,record);
      trim();
    }
    let reused=false;
    for(const listener of listeners){listener.end(borrow(record,reused));reused=true;}
    if(!record.refs)discard(record);
  }catch(e){
    const result={ok:false,error:group.timedOut?'请求超时':e.name==='TypeError'?'视频请求失败，请检查授权或是否存在跳转':
      e.name==='AbortError'?'视频请求已取消':e instanceof DOMException?'本机临时存储不可用':e.message,
      status:e.status||0,invalidContent:!!e.invalidContent,retryAfter:e.retryAfter||0,
      retryable:group.timedOut||e.name!=='AbortError'&&(e.retryable??true)};
    for(const listener of group.listeners)listener.end(result);
  }finally{groups.delete(group);}
}

// 只共享同源、同网址、同类别和同一上限的公开内容。每位调用者独立持有和释放预览地址。
export async function fetchVideo(msg,signal){
  if(signal.aborted)return {ok:false,cancelled:true};
  const {media,url,source}=msg;
  const kind=media.motionVideo?'animation':'video';
  if(msg.expected||media.minWidth||media.minHeight||media.mediaKinds&&!media.mediaKinds.includes(kind))
    return {ok:false,error:'视频与本次选择不符，未保存',retryable:false};
  const stream=streamType(url,media.stream);
  const policy=imagePolicy(url,source,stream?'':msg.authorized);
  const prefs=preferences(media);
  const disk=msg.privateMode===false&&policy.credentials==='omit'&&!msg.authorized;
  const share=disk&&safeVideo(url);
  const limit=Math.max(32,Math.min(2048,Math.floor(+media.maxVideoMiB||256)))*MiB;
  const key=share?JSON.stringify([source,url,kind,stream,limit,prefs.height,prefs.language]):crypto.randomUUID();
  trim();
  if(cache.has(key))return borrow(cache.get(key),true);
  const resumeId=share&&ID.test(media.resumeId)&&media.expires>Date.now()?media.resumeId:'';
  // 已经在传输的预览没有持久断点。需要续传的下载只能跟随属于同一任务的传输。
  let group=[...groups].find(item=>item.key===key&&!item.revoked&&!item.controller.signal.aborted&&
    (!resumeId||item.resumeId===resumeId)&&item.prefs.rate===prefs.rate&&
    (!!media.transfer===!!item.msg.media.transfer));
  if(!group){
    const controller=new AbortController();
    const control=flow(controller.signal,prefs.rate,!!(media.transfer&&media.transferPaused));
    group={msg,credentials:policy.credentials,disk,share,key,limit,resumeId,prefs,
      controller,control,listeners:new Set()};
    groups.add(group);
    queued=queued.then(()=>run(group),()=>run(group));
  }
  return new Promise(resolve=>{
    function cancel(){
      group.listeners.delete(listener);
      if(!group.listeners.size)group.controller.abort();
      resolve({ok:false,cancelled:true});
    }
    const listener={id:media.transfer,end:result=>{
      signal.removeEventListener('abort',cancel);
      resolve(result);
    }};
    group.listeners.add(listener);
    signal.addEventListener('abort',cancel,{once:true});
  });
}
