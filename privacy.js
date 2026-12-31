import {listContext,overlayKey} from './pixiv-list.js';
// 此模块只在扩展自身的服务工作者中运行。清理范围限于本插件。
import {removeEntries} from './directory.js';
import {canSignIn,pattern,pixiv,matchesSite} from './network.js';
import {clearWatches} from './pixiv-watch.js';

const session=chrome.storage.session;
// 浏览器设置也能撤销授权。再次授予站点访问时，要求重新确认登录例外。
chrome.permissions?.onRemoved?.addListener(removed=>{
  if(!removed.origins?.length)return;
  session.get('signedOrigin').then(({signedOrigin})=>{
    if(signedOrigin && matchesSite(removed.origins,signedOrigin))return session.remove('signedOrigin');
  }).catch(()=>{});
});
export async function loginFor(source,privateMode){
  if(privateMode||!canSignIn(source))return '';
  const {signedOrigin}=await session.get('signedOrigin');
  if(signedOrigin!==source)return '';
  const granted=await chrome.permissions.contains({origins:[pattern(source)]});
  return granted?source:'';
}
export async function assertCanClearActivity(){
  const keys=typeof session.getKeys==='function'?await session.getKeys():Object.keys(await session.get(null));
  if(keys.some(k=>k.startsWith('choice:')))throw Error('请先完成或取消待确认的保存位置');
  return keys;
}
export async function clearActivity(){
  const keys=await assertCanClearActivity();
  const views=keys.filter(k=>/^(tool:|artist:|governor$|view:|pixiv-picks:|pixiv-overlay:|signedOrigin$|choice-tab:)/.test(k));
  await session.remove(views);
  await removeEntries(['last']);
  await chrome.storage.local.remove(['ui','pixivProCheckpoint','artistDraft']);
  // 先废止仍在等待响应的旧操作，然后等已进入订阅写入区的操作退出并清空列表。
  await chrome.storage.local.set({clearedAt:crypto.randomUUID()});
  await clearWatches();
  for(const k of views.filter(k=>k.startsWith('pixiv-overlay:'))){
    const tabId=Number(k.slice('pixiv-overlay:'.length));
    chrome.tabs.sendMessage(tabId,{type:'clear-private-data'}).catch(()=>{});
  }
}
export async function clearPrivateSelection(key,tab,context){
  if(!key||!key.startsWith('pixiv-picks:'))return;
  const overlay=overlayKey(tab);
  if((await session.get(overlay))[overlay]!==context)return session.remove(key);
  await session.remove([key,overlay]);
  await chrome.tabs.sendMessage(tab,{type:'clear-private-data'}).catch(()=>{});
}
export function fromExtension(sender){
  return typeof sender?.url==='string'&&sender.url.startsWith(chrome.runtime.getURL(''));
}
export async function requireTrusted(msg,sender){
  if(fromExtension(sender))return;
  if(sender.url?.startsWith(pixiv+'/')&&sender.tab?.id&&sender.frameId===0){
    if(msg.type==='pixiv-picker')return;
    if(msg.type==='enqueue'&&msg.items?.length&&msg.items.every(x=>x.workId)){
      // 站内翻页后，脚本来源 URL 可能保留初始路径，使用标签页的当前 URL 和已开启的勾选范围确认。
      const ctx=listContext(msg.pageUrl),id=sender.tab.id,key=overlayKey(id);
      const [tab,basket]=await Promise.all([chrome.tabs.get(id),session.get(key)]);
      if(ctx && tab.url===msg.pageUrl && ctx.key===basket[key])return;
      throw Error('页面已变化，请重新打开网页勾选');
    }
  }
  throw Error('请从本扩展的界面操作');
}
