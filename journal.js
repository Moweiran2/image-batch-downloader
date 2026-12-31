// 普通模式的两个可选本机功能。历史默认只存摘要和时间，按需扩展目录校验和作品信息。
// 恢复库仅保留没有完成的任务。它与会话存储和登录授权相互独立。
import {imagePolicy,pixiv,xPage,onLoopback} from './network.js';
import {readEntry} from './directory.js';
import {sanitizePart,jobFolder} from './lib.js';

export const retention=7*24*60*60*1000;
let opening;
function open(){
  if(!opening)opening=new Promise((resolve,reject)=>{
    const r=indexedDB.open('media-downloads-local',2);
    r.onupgradeneeded=()=>{
      for(const key of ['history','queue','roots'])if(!r.result.objectStoreNames.contains(key))r.result.createObjectStore(key);
    };
    r.onerror=()=>reject(r.error);
    r.onsuccess=()=>{
      const db=r.result;
      db.onversionchange=()=>{opening=null;db.close();};
      db.onclose=()=>{opening=null;};
      resolve(db);
    };
  }).catch(e=>{opening=null;throw e;});
  return opening;
}
async function access(names,write,run){
  const db=await open();
  return new Promise((resolve,reject)=>{
    const t=db.transaction(names,write?'readwrite':'readonly');
    let result;
    t.oncomplete=()=>resolve(result?.());
    t.onabort=()=>reject(t.error||Error('本机任务库不可用'));
    try{result=run(...names.map(n=>t.objectStore(n)));}
    catch(e){t.abort();reject(e);}
  });
}
export const forget=(history,queue)=>{
  const names=[...(history?['history','roots']:[]),...(queue?['queue']:[])];
  return names.length?access(names,true,(...stores)=>{for(const s of stores)s.clear();}):Promise.resolve();
};
export function counts(){
  return access(['history','queue'],false,(h,q)=>{
    const a=h.count(),b=q.count();
    return ()=>({historyCount:a.result,recoveryCount:b.result});
  });
}

const hash=async v=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(v))),n=>n.toString(16).padStart(2,'0')).join('');
// 文件夹本身无稳定路径。仅在用户启用目录模式时，使用浏览器的本地句柄对比实际位置。
let locks=Promise.resolve();
async function rootId(dir){
  const binding=await readEntry('batch:'+dir);
  if(!binding)throw Error('请重新授权目录');
  const roots=await access(['roots'],false,s=>{const r=s.getAll();return ()=>r.result;});
  for(const row of roots)if(await binding.isSameEntry(row.handle).catch(()=>false))return row.id;
  const id=crypto.randomUUID();
  await access(['roots'],true,s=>{s.put({handle:binding,id},id);});
  return id;
}
export async function scopedIdentity(j,key){
  if(!key||!j.scope||j.scope==='global')return key;
  let root='browser';
  if(j.directory){
    const task=()=>rootId(j.directory);
    root=await (locks=locks.then(task,task));
    j.rootId=root;
  }
  return key+'|'+await hash(root+'/'+jobFolder(j));
}
async function isPresent(entry){
  if(entry?.dl){
    const [item]=await chrome.downloads.search({id:entry.dl});
    return !!item&&item.state==='complete'&&item.exists!==false&&(!entry.bytes||item.fileSize===entry.bytes);
  }
  if(!entry?.root||!entry?.path)return false;
  const row=await access(['roots'],false,s=>{const r=s.get(entry.root);return ()=>r.result;});
  if(!row?.handle||await row.handle.queryPermission({mode:'read'})!=='granted')return false;
  let dir=row.handle;
  const parts=entry.path.split('/'),last=parts.pop();
  for(const p of parts)dir=await dir.getDirectoryHandle(p);
  const f=await (await dir.getFileHandle(last)).getFile();
  if(!f.size||entry.bytes&&entry.bytes!==f.size)return false;
  if(!entry.content)return true;
  if(f.size>64*1024*1024)return false;
  const bytes=new Uint8Array(await crypto.subtle.digest('SHA-256',await f.arrayBuffer()));
  return Array.from(bytes,v=>v.toString(16).padStart(2,'0')).join('')===entry.content;
}
export async function known(key,verify=false){
  const value=await access(['history'],false,h=>{const check=h.get(key);return ()=>check.result;});
  return verify?isPresent(value).catch(()=>false):!!value;
}
function receipt(j){
  if(!j.catalogDetails&&j.scope!=='smart')return Date.now();
  const r={at:Date.now(),bytes:j.bytes||0};
  if(j.catalogDetails){
    r.site=new URL(j.page||j.url).hostname;
    r.artist=sanitizePart(j.userName||j.authorName||j.owner||j.artistId,'',64);
    r.work=String(j.workId||j.pixivId||j.postId||'').replace(/\D/g,'').slice(0,22);
    r.kind=j.mediaKind||'image';
    r.width=j.actualWidth||j.width||0;
    r.height=j.actualHeight||j.height||0;
  }
  if(j.scope==='smart'){
    if(j.directory){
      r.root=j.rootId;r.path=j.filename;
      if(/^[0-9a-f]{64}$/.test(j.content||''))r.content=j.content;
    }
    else r.dl=j.downloadId;
  }
  return r;
}
export async function historyList(){
  return access(['history'],false,h=>{
    const rows=[],r=h.openCursor();
    r.onsuccess=()=>{
      const c=r.result;
      if(!c)return;
      const {at,site,artist,work,kind,width,height,bytes}=c.value;
      rows.push({key:c.key,at:at||Number(c.value),site,artist,work,kind,width,height,bytes});
      c.continue();
    };
    return ()=>rows.sort((a,b)=>b.at-a.at);
  });
}
export async function expireHistory(days){
  if(![1,7,30,90].includes(days))return;
  const cutoff=Date.now()-days*86400000;
  // 只删除过期的去重记录，不触及实际文件、恢复任务和订阅。
  await access(['history'],true,h=>{
    const r=h.openCursor();
    r.onsuccess=()=>{
      const c=r.result;if(!c)return;
      if(Number(c.value?.at??c.value)<cutoff)c.delete();
      c.continue();
    };
  });
}
export async function removeHistory(keys){
  await access(['history'],true,h=>{for(const k of keys)h.delete(k);});
}
export async function identity(j){
  if(!j.url)return '';
  const u=new URL(j.url);
  let token;
  if(j.original&&u.hostname.endsWith('.pximg.net')){
    // 作品每页独立。重新上传、分辨率改变不应误判为已下载。
    token='pixiv|'+u.pathname+'|'+j.width+'x'+j.height;
  }else if(xPage(j.page)&&['https://pbs.twimg.com','https://video.twimg.com'].includes(u.origin)){
    const size=u.searchParams.get('name')||'';
    const format=u.searchParams.get('format')||'';
    token=['x',j.mediaKind,u.origin,u.pathname,size,format].join('|');
  }else return '';
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token));
  return 'm:'+Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('');
}

// 仅允许来源明确、可再次安全请求的地址。未知参数、临时签名链接仅留在本次会话。
function safeAsset(raw,source){
  try{
    if(!raw||raw.length>2048)return false;
    const u=new URL(raw);
    imagePolicy(raw,source);
    if(u.hash||u.username||u.password||u.protocol!=='https:'&&!onLoopback(u))return false;
    let path=u.pathname;
    for(let i=0;i<3;i++){
      const decoded=decodeURIComponent(path);
      if(decoded===path)break;
      path=decoded;
    }
    if(/%(?:[a-f0-9]{2})|(?:^|[\/;])(?:access[_-]?token|session(?:id)?|jwt|secret|signature|api[_-]?key|auth(?:orization)?|ticket|token|password|bearer|oauth|cookie)[\/=;:_-]|eyJ[\w-]{10,}\.[\w.-]+/i.test(path))return false;
    for(const [key,v] of u.searchParams){
      if(u.origin==='https://pbs.twimg.com'&&
        ((key==='format'&&/^(jpe?g|webp|png|gif|avif)$/i.test(v))||
         (key==='name'&&/^(orig|small|thumb|medium|large|[0-9]{1,5}x[0-9]{1,5})$/.test(v))))continue;
      if(u.origin==='https://video.twimg.com'&&key==='tag'&&/^\d{1,5}$/.test(v))continue;
      return false;
    }
    return true;
  }catch{return false;}
}
export function eligible(j){
  if(j.privateMode||j.noRecovery||!j.page||j.expires<=Date.now())return false;
  try{
    const origin=new URL(j.page).origin;
    if(j.page!==origin+'/'||sensitive(j.folder))return false;
    if(j.kind==='work'||j.missing)return origin===pixiv&&/^[1-9]\d{0,14}$/.test(j.workId);
    return safeAsset(j.url,origin);
  }catch{return false;}
}
// 标题、替代文本也可能含有从页面复制的签名网址。
function sensitive(value){
  return /https?:|(?:[?&]|^)(?:[^=&\s]{1,40})=|(?:access[_-]?token|token|cookie|password|signature|bearer|sessionid|authorization)[\s_:=]+/i.test(value||'');
}
const queuedFields=[
 'id','batch','kind','workId','artistId','owner','named','folder','directory','index','total','indexPrefix',
 'page','url','original','width','height','missing','mediaKind','mediaKinds','motionVideo','dedupe',
 'imported','maxVideoMiB','scope','stream','ignoreHistory','authorName','postId','mediaIndex','publishedAt','createdAt','catalogDetails',
 'retries','strict','minWidth','minHeight','history','resume','originalOnly','pixivId','pixivNumber'
];
function pack(job){
  const row={};
  for(const k of queuedFields)if(job[k]!==undefined)row[k]=job[k];
  for(const key of ['subfolders','naming','userName'])if(job[key]&&!sensitive(job[key]))row[key]=String(job[key]).slice(0,120);
  row.name=sensitive(job.name)?'media-'+job.index:sanitizePart(job.name,'media',100);
  if(job.kind==='work'||job.kind==='page'){
    row.title=sensitive(job.title)?job.workId:sanitizePart(job.title,job.workId,100);
    if(job.userName&&!sensitive(job.userName))row.userName=sanitizePart(job.userName,'',70);
  }
  row.alternatives=(job.alternatives||[]).filter(u=>safeAsset(u,new URL(job.page).origin));
  row.expires=job.expires;
  // 读取回执暂时失败时保留保存阶段的字节数和目录，下次启动只核验，不自动重复下载。
  row.state=job.state==='saving'||job.keepReceipt?'saving':job.state==='failed'?'failed':'queued';
  if(row.state==='saving'){
    row.downloadId=job.downloadId;
    row.historyKey=job.historyKey;
    row.rootId=job.rootId;row.bytes=job.bytes;
    if(/^[0-9a-f]{64}$/.test(job.content||''))row.content=job.content;
    // 恢复记录不存实际使用的地址。回执暂不可读时再次写入，沿用已确认的回退标记。
    row.fellBack=!!(job.fellBack||(job.used&&job.used!==job.url));
    row.actualWidth=job.actualWidth;
    row.actualHeight=job.actualHeight;
  }
  return row;
}
// 在同一个事务中确认保存并移除恢复项。写失败或暂停绝不能写入成功历史。
export function checkpoint(rows){
  const changes=[];
  const histories=[];
  for(const j of rows){
    if(j.privateMode)continue;
    if(j.history&&j.state==='done'&&j.historyKey&&(!j.used||j.used===j.url)&&!j.fellBack)
      histories.push([j.historyKey,receipt(j)]);
    if(j.resume){
      const retain=!['done','duplicate','cancelled'].includes(j.state)&&eligible(j);
      changes.push([j.id,retain?pack(j):null]);
    }
  }
  if(!changes.length&&!histories.length)return Promise.resolve();
  return access(['history','queue'],true,(h,q)=>{
    for(const [k,value] of histories)h.put(value,k);
    for(const [id,row] of changes)row?q.put(row,id):q.delete(id);
  });
}
export function pendingRows(){
  return access(['queue'],true,q=>{
    const rows=[],r=q.openCursor();
    r.onsuccess=()=>{
      const c=r.result;
      if(!c)return;
      const j=c.value;
      if(j.expires>Date.now()&&j.id===c.key&&eligible(j)&&j.resume===true)rows.push(j);
      else c.delete();
      c.continue();
    };
    return ()=>rows;
  });
}
export function removeRows(ids){
  return ids.length?access(['queue'],true,q=>{for(const id of ids)q.delete(id);}):Promise.resolve();
}
