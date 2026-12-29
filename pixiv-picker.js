import {listContext,basketKey,overlayKey,selectionRows} from './pixiv-list.js';
import {scanPage} from './scanner.js';
import {startSelection} from './pixiv-selection.js';

const session=chrome.storage.session;
const read=async key=>(await session.get(key))[key];
const active=new Map();
async function attach(tabId,url,ctx,items){
  const key=basketKey(tabId,ctx);
  const picked=(await read(key))?.items||[];
  if(await read(overlayKey(tabId))!==ctx.key)return;
  const [result]=await chrome.scripting.executeScript({target:{tabId},func:startSelection,
    args:[url,selectionRows([...picked,...items]),picked.map(w=>w.workId),ctx.author||'']});
  if(!result?.result?.ok)throw Error(result?.result?.error||'当前页面无法启用勾选');
}
export async function pickerMessage(msg,sender){
  const fromTab=sender.tab?.id;
  const fromWeb=sender.url?.startsWith('https://www.pixiv.net/');
  const tabId=fromWeb?fromTab:msg.tabId;
  const source=msg.pageUrl;
  const ctx=listContext(source);
  if(!Number.isInteger(tabId)||!ctx)throw Error('作品列表已切换');
  const overlay=overlayKey(tabId);
  const key=basketKey(tabId,ctx);
  if(msg.op==='open' && !fromWeb){
    const tab=await chrome.tabs.get(tabId);
    if(tab.url!==source)throw Error('页面已变化，请刷新列表后再试');
    await session.set({[overlay]:ctx.key});
    try{await attach(tabId,source,ctx,msg.items);}
    catch(e){await session.remove(overlay);throw e;}
    return {ok:true};
  }
  if(!fromWeb || await read(overlay)!==ctx.key)throw Error('请重新启用网页勾选');
  if(msg.op==='exit'){
    await session.remove(overlay);
  }else if(msg.op==='save'){
    const items=selectionRows(msg.items);
    if(items.length)await session.set({[key]:{items,writer:'page'}});
    else await session.remove(key);
  }else if(msg.op==='auto'){
    const tab=await chrome.tabs.get(tabId);
    if(listContext(tab.url)?.key!==ctx.key)throw Error('当前页面已切换');
    await chrome.tabs.create({url:chrome.runtime.getURL('popup.html?tab='+tabId+'&auto=1')});
  }else throw Error('不支持的操作');
  return {ok:true};
}
// 只有用户显式开启过网页勾选，才在同一标签页、同一搜索或画师下恢复浮层。
async function follow(tabId,tabUrl){
  const overlay=overlayKey(tabId);
  const key=await read(overlay);
  if(!key)return;
  const ctx=listContext(tabUrl);
  if(ctx?.key!==key){
    await session.remove(overlay);
    return;
  }
  const run=Symbol();
  active.set(tabId,run);
  try {
    await new Promise(resolve=>setTimeout(resolve,650));
    if(active.get(tabId)!==run || await read(overlay)!==key)return;
    const [frame]=await chrome.scripting.executeScript({target:{tabId},func:scanPage,
      args:[{quality:'hd',maxItems:3000,autoScroll:false}]});
    if(active.get(tabId)!==run || frame?.result?.page?.url!==tabUrl)return;
    await attach(tabId,tabUrl,ctx,frame.result.items);
  }finally{
    if(active.get(tabId)===run)active.delete(tabId);
  }
}
chrome.tabs?.onUpdated?.addListener((id,delta,tab)=>{
  if(!delta.url && delta.status!=='complete')return;
  const url=delta.url||tab.url;
  if(!url)return;
  if(!url.startsWith('https://www.pixiv.net/')){
    if(delta.url)session.remove(overlayKey(id)).catch(()=>{});
    return;
  }
  follow(id,url).catch(()=>{});
});
chrome.tabs?.onRemoved?.addListener(id=>{
  active.delete(id);
  const prefix='pixiv-picks:'+id+':';
  (async()=>{
    const keys=typeof session.getKeys==='function'?await session.getKeys():Object.keys(await session.get(null));
    const rows=keys.filter(k=>k===overlayKey(id)||k.startsWith(prefix));
    if(rows.length)await session.remove(rows);
  })().catch(()=>{});
});
