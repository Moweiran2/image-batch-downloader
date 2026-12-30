// 普通模式的两个可选本机功能。历史库不存原始链接、文件名和文件夹。
// 恢复库仅保留没有完成的任务。它与会话存储和登录授权相互独立。
import {imagePolicy,pixiv,xPage,onLoopback} from './network.js';
import {sanitizePart} from './lib.js';

export const retention=7*24*60*60*1000;
let opening;
function open(){
  if(!opening)opening=new Promise((resolve,reject)=>{
    const r=indexedDB.open('media-downloads-local',1);
    r.onupgradeneeded=()=>{
      r.result.createObjectStore('history');
      r.result.createObjectStore('queue');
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
  const names=[...(history?['history']:[]),...(queue?['queue']:[])];
  return names.length?access(names,true,(...stores)=>{for(const s of stores)s.clear();}):Promise.resolve();
};
export function counts(){
  return access(['history','queue'],false,(h,q)=>{
    const a=h.count(),b=q.count();
    return ()=>({historyCount:a.result,recoveryCount:b.result});
  });
}
export function known(key){
  return access(['history'],false,h=>{
    const check=h.count(key);
    return ()=>check.result>0;
  });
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
    if(/(?:token|secret|signature|authorization|password|sessionid|bearer|oauth)[/=:]/i.test(decodeURIComponent(u.pathname)))return false;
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
 'retries','strict','minWidth','minHeight','history','resume','originalOnly','pixivId','pixivNumber'
];
function pack(job){
  const row={};
  for(const k of queuedFields)if(job[k]!==undefined)row[k]=job[k];
  row.name=sensitive(job.name)?'media-'+job.index:sanitizePart(job.name,'media',100);
  if(job.kind==='work'||job.kind==='page'){
    row.title=sensitive(job.title)?job.workId:sanitizePart(job.title,job.workId,100);
    if(job.userName&&!sensitive(job.userName))row.userName=sanitizePart(job.userName,'',70);
  }
  row.alternatives=(job.alternatives||[]).filter(u=>safeAsset(u,new URL(job.page).origin));
  row.expires=job.expires;
  row.state=job.state==='saving'?'saving':job.state==='failed'?'failed':'queued';
  if(row.state==='saving'){
    row.downloadId=job.downloadId;
    row.historyKey=job.historyKey;
    row.fellBack=!!(job.used&&job.used!==job.url);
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
      histories.push(j.historyKey);
    if(j.resume){
      const retain=!['done','duplicate','cancelled'].includes(j.state)&&eligible(j);
      changes.push([j.id,retain?pack(j):null]);
    }
  }
  if(!changes.length&&!histories.length)return Promise.resolve();
  return access(['history','queue'],true,(h,q)=>{
    for(const k of histories)h.put(Date.now(),k);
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
