import {listContext,readList,pause,basketKey,selectionRows} from './pixiv-list.js';

// 选中的作品按标签页与当前搜索条件或作者分开。仅在本次浏览器会话内保留。
const writer=crypto.randomUUID();
export function openList(page,tabId,saved){
  const ctx=listContext(page.url);
  if(!ctx)return null;
  const cursor=saved?.next||ctx.start;
  return {ctx,tabId,key:basketKey(tabId,ctx),next:cursor,last:saved?.last||0,end:!!saved?.end,
    tokens:new Set(saved?.tokens||[]),omitted:saved?.omitted||0,control:null,
    saving:Promise.resolve(),error:'',note:'',paused:false};
}
export function snapshotList(pager){
  if(!pager)return null;
  const {next,last,end,tokens,omitted}=pager;
  return {next,last,end,tokens:[...tokens],omitted};
}
export async function savedItems(pager){
  return (await chrome.storage.session.get(pager.key))[pager.key]?.items;
}
export function saveItems(pager,items){
  if(!pager)return Promise.resolve();
  const rows=selectionRows(items);
  const value={items:rows,writer};
  pager.saving=pager.saving.catch(()=>{}).then(async()=>{
    if(rows.length)await chrome.storage.session.set({[pager.key]:value});
    else await chrome.storage.session.remove(pager.key);
    // 同一个标签页里已激活的网页勾选也要更新。
    const tab=await chrome.tabs.get(pager.tabId).catch(()=>null);
    if(tab && listContext(tab.url)?.key===pager.ctx.key){
      await chrome.tabs.sendMessage(pager.tabId,{type:'pixiv-picks',items:rows}).catch(()=>{});
    }
  });
  return pager.saving;
}
export function listenSelection(current,apply){
  chrome.storage.onChanged.addListener((changes,area)=>{
    const pager=current();
    if(area!=='session'||!pager)return;
    const update=changes[pager.key]?.newValue;
    if(changes[pager.key]&&!update)apply([]);
    else if(update && update.writer!==writer)apply(update.items||[]);
  });
}
export function description(pager){
  if(pager.error)return pager.error;
  if(pager.note)return pager.note;
  const {next,last,end,ctx,omitted}=pager;
  if(next===ctx.start)return '第 '+ctx.start+' 页 · 跨页保留勾选';
  const span=(next-1===ctx.start?String(ctx.start):ctx.start+'–'+(next-1))+(last?' / '+last:'');
  return (end?'已到底 · ':'')+'第 '+span+' 页'+(omitted?' · 跳过 '+omitted+' 部':'');
}
// 网页卡片数量可能少于接口的分页大小。首次先补齐起始页，避免跨页时留下空档。
export async function advance(pager,auto,limit,append,paint){
  if(pager.control || pager.end)return;
  const control=pager.control=new AbortController();
  const signal=control.signal;
  const oneStep=pager.next===pager.ctx.start?pager.next+1:pager.next;
  let count=0;
  pager.error='';pager.paused=false;
  try{
    while(!pager.end){
      const n=pager.next;
      pager.note='正在读取第 '+n+(pager.last?' / '+pager.last:'')+' 页…';
      paint();
      const part=await readList(pager.ctx,n,signal);
      signal.throwIfAborted();
      if(part.token && pager.tokens.has(part.token)){
        throw Error('站点重复返回同一页，已停止翻页。请检查登录状态');
      }
      if(part.token)pager.tokens.add(part.token);
      pager.last=part.last;
      pager.omitted+=part.animated.length+part.missing;
      pager.next=n+1;
      // 中间页可能只返回广告或受限占位卡片，有明确后页时继续加载。
      pager.end=part.last?n>=part.last:!part.token&&!part.items.length;
      count+=part.items.length;
      append(part.items,part.animated,n);
      if(pager.end || (!auto && n>=oneStep))break;
      if(auto && count>=limit){
        pager.paused=true;
        break;
      }
      await pause(850,signal);
    }
  }catch(e){
    if(!signal.aborted)pager.error=e.message||'列表获取失败，请重试';
    pager.paused=true;
  }finally{
    pager.note='';
    pager.control=null;
    paint();
  }
}
