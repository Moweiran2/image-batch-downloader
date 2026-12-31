// 已启用恢复的公开同源点播才使用这里的分片。只复用服务器仍确认有效的原始分片，
// 重新运行原有的 MP4 校验和转封装，确保索引、时间线和最终摘要从头生成。
import {available} from './video-controls.js';

const MiB=1024*1024,MAX_ROWS=4098,MAX_AGE=7*86400000;
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const HASH=/^[0-9a-f]{64}$/;
const pieceName=file=>file+'.segment';
const listName=id=>id+'.pieces';
const erase=(dir,name)=>dir.removeEntry(name).catch(e=>{if(e.name!=='NotFoundError')throw e;});
const hash=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),
  n=>n.toString(16).padStart(2,'0')).join('');
const key=({url,span})=>hash(new TextEncoder().encode(JSON.stringify([url,span?.start,span?.end])));
const valid=row=>row&&UUID.test(row.file)&&HASH.test(row.key)&&HASH.test(row.tag)&&HASH.test(row.digest)
  &&Number.isSafeInteger(row.size)&&row.size>0&&row.size<=32*MiB;

async function readList(dir,id){
  try{
    const file=await (await dir.getFileHandle(listName(id))).getFile();
    if(file.size>2*MiB)return;
    const data=JSON.parse(await file.text());
    if(!data||!HASH.test(data.identity)||!Number.isSafeInteger(data.expires)||
       data.expires<=Date.now()||data.expires>Date.now()+MAX_AGE||
       !Array.isArray(data.rows)||data.rows.length>MAX_ROWS||!data.rows.every(valid))return;
    return data;
  }catch(e){
    if(e.name!=='NotFoundError'&&!(e instanceof SyntaxError))throw e;
  }
}

async function write(dir,name,data){
  const writer=await (await dir.getFileHandle(name,{create:true})).createWritable();
  try{await writer.write(data);await writer.close();}
  catch(e){await writer.abort().catch(()=>{});throw e;}
}

// 与普通视频断点共用同一个串行锁。未读到全部索引时不回收任何候选文件。
export async function sweepPieces(dir,remove,busy,stats){
  const files=new Set(),retain=new Set(),obsolete=[];
  for await(const name of dir.keys()){
    if(name.endsWith('.segment')&&UUID.test(name.slice(0,-8)))files.add(name);
    if(!name.endsWith('.pieces')||!UUID.test(name.slice(0,-7)))continue;
    const id=name.slice(0,-7);
    if(remove(id)){obsolete.push(name);continue;}
    const meta=await readList(dir,id);
    if(!meta){if(!busy.has(name))obsolete.push(name);continue;}
    let total=0;
    for(const row of meta.rows){
      const file=pieceName(row.file);
      retain.add(file);total+=row.size;
    }
    if(total){stats.partialCount++;stats.partialBytes+=total;}
  }
  for(const name of files)if(!busy.has(name)&&!retain.has(name))obsolete.push(name);
  let failure;
  for(const name of obsolete){
    try{await erase(dir,name);}catch(e){failure??=e;}
  }
  if(failure)throw failure;
}

// records 位于浏览器私有文件系统。只写入随机名、摘要、长度和到期时间，绝不写网址或 ETag 原文。
export async function openPieces({dir,group,identity,busy,serialized,cacheTTL,validator,requestAllowed,safe,tick}){
  const id=group.resumeId,name=listName(id);
  const signal=group.controller.signal;
  const meta=await serialized(()=>readList(dir,id));
  const expires=Math.min(group.msg.media.expires,Date.now()+MAX_AGE,meta?.expires??Infinity);
  const records=new Map(),files=new Set();
  busy.add(name);
  for(const row of meta?.rows||[]){
    if(meta.identity===identity)records.set(row.key,row);
    const file=pieceName(row.file);
    busy.add(file);files.add(file);
  }
  let enabled=true,writing=true,dirty=0,resumed=0,disposed=false;
  const active=()=>enabled&&!group.revoked&&expires>Date.now();
  const manifest=(url,res)=>{if(!cacheTTL(res)||!safe(url))enabled=false;};
  function prepare(tracks){
    for(const track of tracks){
      if((track.init&&!safe(track.init.url))||track.parts.some(part=>!safe(part.url)))enabled=false;
    }
  }

  async function lookup(part){
    if(!active())return;
    const token=await key(part);
    const row=records.get(token);
    if(!row)return;
    const request=await fetch(part.url,{method:'HEAD',credentials:'omit',redirect:'error',
      cache:'no-store',referrerPolicy:'no-referrer',signal});
    tick();
    // 禁止回传此前记录的强校验器，且不把 429 限流当成普通回退。
    if(!request.ok&&![405,501].includes(request.status))requestAllowed(request);
    records.delete(token);
    const span=part.span,length=Number(request.headers.get('content-length'));
    if(request.status!==200||!cacheTTL(request)||await validator(request)!==row.tag||
       (span?length<=span.end||row.size!==span.end-span.start+1:length!==row.size))return;
    let bytes;
    try{
      const file=await (await dir.getFileHandle(pieceName(row.file))).getFile();
      if(file.size!==row.size)return;
      bytes=new Uint8Array(await file.arrayBuffer());
    }catch(e){
      if(e.name==='NotFoundError')return;
      records.set(token,row);
      throw e;
    }
    if(await hash(bytes)!==row.digest||!active())return;
    records.set(token,row);
    resumed+=bytes.length;
    return bytes;
  }

  async function flush(){
    if(!active())return;
    await write(dir,name,JSON.stringify({identity,expires,rows:[...records.values()]}));
    dirty=0;
  }
  async function remember(part,res,bytes){
    if(!active()||!writing||records.size>=MAX_ROWS||!cacheTTL(res))return;
    const tag=await validator(res);
    if(!tag)return;
    const row={file:crypto.randomUUID(),key:await key(part),size:bytes.length,tag,digest:await hash(bytes)};
    const file=pieceName(row.file);
    await serialized(async()=>{
      if(!active())return;
      // 缓存是可选项，优先给正在合并的成品保留写入空间。
      if(await available()<2*bytes.length+32*MiB){writing=false;return;}
      busy.add(file);files.add(file);
      try{
        await write(dir,file,bytes);
        records.set(row.key,row);
        if(++dirty>=8||records.size===1)await flush();
      }catch{writing=false;}
    });
  }
  async function finish(retain){
    await serialized(async()=>{
      if(disposed)return;
      try{
        const keep=retain&&active()&&records.size;
        if(keep)await flush();
        else await erase(dir,name);
        const used=new Set(keep?[...records.values()].map(row=>pieceName(row.file)):[]);
        for(const file of files)if(!used.has(file))await erase(dir,file);
        if(!keep)disposed=true;
      }finally{
        for(const file of files)busy.delete(file);
        busy.delete(name);
      }
    });
  }
  return {manifest,prepare,lookup,remember,finish,get resumed(){return resumed;}};
}
