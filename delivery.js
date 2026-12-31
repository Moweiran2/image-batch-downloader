// 所有下载入口在这里确定本批位置，之后的任务不会重新读取当前目录。
import {loadLocation,permission,readEntry,putEntry,removeEntries,bindDirectory,locationLabel} from './directory.js';
import {loadSettings,baseFolder} from './lib.js';

const session=chrome.storage.session;
const ticketKey=id=>'choice:'+id;
const tabKey=id=>'choice-tab:'+id;
const page=id=>chrome.runtime.getURL('choose.html#'+id);
const locked=new Set();

async function discard(id,tabId){
  await session.remove([ticketKey(id),tabKey(tabId)]);
  await removeEntries(['hint:'+id,'selection:'+id]).catch(()=>{});
}
chrome.tabs?.onRemoved?.addListener(tabId=>{
  const key=tabKey(tabId);
  session.get(key).then(async saved=>{
    const id=saved[key];
    if(id&&!locked.has(id))await discard(id,tabId);
  }).catch(()=>{});
});
async function openChoice(request,suggested){
  const id=crypto.randomUUID();
  let tab;
  try{
    if(suggested)await putEntry('hint:'+id,suggested);
    await session.set({[ticketKey(id)]:request});
    tab=await chrome.tabs.create({url:page(id)});
    await session.set({[tabKey(tab.id)]:id});
    // 标签页可能在目录选择请求与标签页编号完成关联之前就被关闭。
    await chrome.tabs.get(tab.id);
    return {ok:true,choosing:true};
  }catch(e){
    await discard(id,tab?.id);
    throw Error('无法打开目录选择页，请减少本批项目数后再试。'+e.message);
  }
}

export async function prepare(msg,sender,submit){
  const [opts,location]=await Promise.all([loadSettings(),loadLocation()]);
  const target={privateMode:!!location.privateMode,base:baseFolder(opts,location,msg.pageUrl),named:!!location.namedPixiv,label:locationLabel(location)};
  const fromWeb=sender.url?.startsWith('https://www.pixiv.net/')?sender.tab?.id:null;
  const request={msg,opts,target,fromWeb};
  if(location.mode==='browser')return submit(request);
  const fixed=location.mode==='fixed';
  if(!fixed || await permission(location.fixed)!=='granted'){
    request.reason=fixed?'grant':'ask';
    return openChoice(request,fixed?location.fixed:location.privateMode?null:await readEntry('last'));
  }
  target.directory=crypto.randomUUID();
  await bindDirectory(target.directory,location.fixed);
  try{return await submit(request);}
  catch(e){await removeEntries(['batch:'+target.directory]).catch(()=>{});throw e;}
}

// 失败项按原批次重试。目录失效时只为对应批次重新授权，避免改变其他批次的位置。
export async function retryLocation(rows){
  const ids=new Set(rows.map(row=>row.directory).filter(Boolean));
  for(const id of ids){
    const handle=await readEntry('batch:'+id);
    const failed=rows.filter(row=>row.directory===id);
    if(!failed.some(row=>row.chooseAgain) && await permission(handle)==='granted')continue;
    const request={reason:'retry',msg:{type:'retry'},retryIds:failed.map(r=>r.id),target:{base:'',label:handle?.name||'原目录'}};
    if(failed.some(row=>row.keepReceipt))request.receiptDirectory=id;
    return openChoice(request,handle);
  }
  return null;
}

export async function finishChoice(msg,sender,submit){
  const id=msg.id;
  if(!/^[a-f0-9-]{36}$/.test(id)||sender.url!==page(id)||!Number.isInteger(sender.tab?.id))throw Error('请从本扩展的保存页面操作');
  if(locked.has(id))throw Error('该批次正在提交');
  locked.add(id);
  let bound=false;
  try{
    const request=(await session.get(ticketKey(id)))[ticketKey(id)];
    if(!request)throw Error('批次已关闭，请重新发起下载');
    if(msg.cancel){await discard(id,sender.tab.id);return {ok:true,cancelled:true};}
    const handle=await readEntry('selection:'+id);
    // 已经提交的任务沿用原设置。等待确认期间开启无痕时，新批次也按无痕提交。
    const privateNow=(await loadLocation()).privateMode;
    if(privateNow&&request.reason!=='retry')request.target.privateMode=true;
    // 回执绑定的是原批次。用户重新授权同一目录时要更新句柄并沿用该批次，不能仅按目录名判断。
    let directory=id;
    if(request.reason==='retry'&&request.receiptDirectory&&handle){
      const original=await readEntry('batch:'+request.receiptDirectory);
      if(original&&await handle.isSameEntry(original))directory=request.receiptDirectory;
    }
    await bindDirectory(directory,handle);
    bound=directory===id; // 提交失败仅回收本次新建的绑定，不删除已经恢复授权的原目录。
    request.target.directory=directory;
    request.target.label=handle.name;
    const result=await submit(request);
    bound=false;
    if(!privateNow&&!request.target.privateMode&&(result.queued||result.count)){
      // 未提交成功的目录不替换上次记录。保存偏好失败时也不能重复提交下载。
      await putEntry('last',handle).catch(()=>{});
    }
    await discard(id,sender.tab.id).catch(()=>{});
    if(request.fromWeb && result.queued){
      chrome.tabs.sendMessage(request.fromWeb,{type:'location-submitted',pageUrl:request.msg.pageUrl,
        ids:request.msg.items.map(w=>w.workId),count:result.queued}).catch(()=>{});
    }
    return result;
  }catch(e){
    if(bound)await removeEntries(['batch:'+id]).catch(()=>{});
    throw e;
  }finally{
    locked.delete(id);
    const stillOpen=await chrome.tabs.get(sender.tab.id).catch(()=>null);
    if(!stillOpen)await discard(id,sender.tab.id).catch(()=>{});
  }
}
