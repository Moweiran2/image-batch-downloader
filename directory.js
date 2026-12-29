// 目录句柄只能通过结构化克隆存入本扩展的 IndexedDB，不传给网页或同步存储。
export const defaults={mode:'browser',privateMode:false,useTemplate:false,namedPixiv:true,fixed:null};
const RW={mode:'readwrite'};
let connection;
function db(){
  if(!connection)connection=new Promise((resolve,reject)=>{
    const req=indexedDB.open('image-batch-locations',1);
    req.onupgradeneeded=()=>req.result.createObjectStore('entries');
    req.onerror=()=>reject(req.error);
    req.onsuccess=()=>{
      const database=req.result;
      database.onversionchange=()=>{database.close();connection=null;};
      database.onclose=()=>{connection=null;};
      resolve(database);
    };
  }).catch(e=>{connection=null;throw e;});
  return connection;
}
async function access(mode,action){
  const database=await db();
  return new Promise((resolve,reject)=>{
    const transaction=database.transaction('entries',mode);
    const store=transaction.objectStore('entries');
    let req;
    transaction.oncomplete=()=>resolve(req?.result);
    transaction.onabort=()=>reject(transaction.error||Error('本机目录记录未能保存'));
    try{req=action(store);}
    catch(e){transaction.abort();reject(e);}
  });
}
export const readEntry=key=>access('readonly',s=>s.get(key));
export const putEntry=(key,value)=>access('readwrite',s=>s.put(value,key));
export const removeEntries=keys=>keys.length?access('readwrite',s=>{for(const k of keys)s.delete(k);}):Promise.resolve();
export async function loadLocation(){
  const value=await readEntry('settings');
  const opts={...defaults,...value};
  if(!['browser','fixed','ask'].includes(opts.mode))throw Error('保存位置设置无效，请重新选择文件夹');
  return effectivePlace(opts);
}
export function effectivePlace(opts){
  return opts.privateMode&&opts.mode==='browser'?{...opts,mode:'ask'}:opts;
}
export async function saveLocation(opts,{remember,forget=false}={}){
  if(opts.mode==='fixed'&&!opts.fixed)throw Error('请先浏览并选择固定文件夹');
  await access('readwrite',s=>{
    s.put(opts,'settings');
    if(forget)s.delete('last');
    if(remember)s.put(remember,'last');
  });
  if(opts.privateMode)await chrome.storage.session.remove('signedOrigin');
  await chrome.storage.local.set({locationRevision:crypto.randomUUID()});
}
export async function permission(handle){
  if(!handle)return 'missing';
  try{return await handle.queryPermission(RW);}
  catch{return 'missing';}
}
export async function authorize(handle){
  if(!handle || await handle.requestPermission(RW)!=='granted'){
    throw Error('未获得写入权限。请重新浏览并允许访问文件夹。');
  }
  return handle;
}
export async function browse(start){
  if(typeof window.showDirectoryPicker!=='function')throw Error('当前浏览器不支持选择文件夹，请使用新版桌面 Edge。');
  const opts={id:'image-batch',mode:'readwrite'};
  if(start)opts.startIn=start;
  let handle;
  try{handle=await window.showDirectoryPicker(opts);}
  catch(e){
    // 上一次选中的目录可能已经移动。取消或拒绝授权时不重复弹出。
    if(!start||!['NotFoundError','TypeError'].includes(e?.name))throw e;
    delete opts.startIn;
    handle=await window.showDirectoryPicker(opts);
  }
  if(!handle || handle.kind!=='directory')throw Error('没有选中文件夹');
  if(await permission(handle)!=='granted')throw Error('未取得写入权限，请重新选择并授权。');
  return handle;
}
export function locationError(err){
  if(err?.name==='AbortError')return '已取消选择或该位置受保护，未更改保存位置。';
  if(['NotAllowedError','SecurityError'].includes(err?.name))return '无法访问文件夹。请在扩展页面点击「浏览」，选择可写入的普通目录并授权。';
  if(err?.name==='NotFoundError')return '找不到原文件夹，请重新选择。';
  if(err?.name==='QuotaExceededError')return '可用空间不足。请检查磁盘后再试。';
  if(err?.name==='NoModificationAllowedError')return '无法写入，请检查文件占用或目录权限。';
  return err?.message||'保存位置不可用';
}
export function locationLabel(opts){
  if(opts.mode==='browser')return 'Edge 下载';
  if(opts.mode==='ask')return opts.privateMode?'无痕 · 每批选择':'每批选择文件夹';
  return (opts.privateMode?'无痕 · ':'')+(opts.fixed?.name||'待授权文件夹');
}
// 一次提交只绑定一个目录。后续切换设置以及下一批的选择都不改变进行中的任务。
export async function bindDirectory(id,handle,remember=false){
  if(await permission(handle)!=='granted')throw Error('目录未获写入授权，请重新选择');
  await access('readwrite',s=>{
    s.put(handle,'batch:'+id);
    if(remember)s.put(handle,'last');
  });
}
// 浏览器重启会清空会话队列。只回收没有对应任务的临时句柄与回执。
export async function collectLocations(retain){
  const keys=await access('readonly',s=>s.getAllKeys());
  await removeEntries(keys.filter(k=>/^(batch|receipt|selection|hint):/.test(k)&&!retain.has(k)));
}
