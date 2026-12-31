import {canSignIn,matchesSite} from './network.js';
import {copyable} from './gallery-plus.js';

export function ordinary(raw,grants,media=false){
  try{
    if(typeof raw!=='string'||!raw||raw.length>2048||!canSignIn(raw))return false;
    const u=new URL(raw),host=u.hostname;
    if(u.port||u.hash||!matchesSite(grants,raw))return false;
    if(/(^|\.)(?:t\.co|twimg\.com|pixiv\.co\.jp|fanbox\.cc|x\.ai|bsky\.social|localhost|local|internal|test|invalid|example)$/i.test(host)||
       /^(?:accounts?|login|auth|oauth|mail|wallet)\./i.test(host)||!host.includes('.')||
       /^(?:\d+\.){3}\d+$/.test(host))return false;
    let path=u.pathname;
    for(let n=0;n<3&&/%[a-f\d]{2}/i.test(path);n++)path=decodeURIComponent(path);
    if(/%[a-f\d]{2}|(?:^|[\/;])(?:access[_-]?token|session(?:id)?|jwt|secret|signature|signed|api[_-]?key|auth(?:orization)?|ticket|token|password|bearer|oauth|cookie|login|messages?|private|inbox|settings|account|checkout)(?:[\/=;:_.-]|$)|eyJ[\w-]{10,}\.[\w.-]+|[a-z\d_-]{48,}|[?&#=\\]/i.test(path))return false;
    if(!media){
      for(const [key,v] of u.searchParams){
        if(!/^(?:page|p|offset|start)$/i.test(key)||!/^\d{1,7}$/.test(v))return false;
      }
    }else if(!copyable(raw)||!/\.(?:jpe?g|png|webp|gif|apng|avif|bmp|tiff?|svg|ico|jfif|mp4|mov|webm|m4v)$/i.test(path))return false;
    return true;
  }catch{return false;}
}
export function acceptedTab(tab,windowId,grants){
  return Number.isInteger(tab?.id)&&tab.id>=0&&tab.windowId===windowId&&tab.incognito===false&&
    !tab.pendingUrl&&!tab.discarded&&tab.status==='complete'&&ordinary(tab.url,grants);
}
export function matchingTab(current,expected,win,grants){
  return acceptedTab(current,win,grants)&&current.id===expected.id&&current.url===expected.url;
}
export function tabRequest(rows,kinds,grants,quality){
  const items=[],seen=new Set();
  for(const {entry,tab,index} of rows){
    if(!kinds.includes(entry.kind)||seen.has(entry.url))continue;
    if(!ordinary(tab.url,grants)||!ordinary(entry.url,grants,true)||entry.stream)throw Error('来源授权已变化，请重新采集');
    seen.add(entry.url);
    items.push({url:entry.url,kind:entry.kind,motionVideo:!!entry.motionVideo,
      name:new URL(tab.url).hostname+'-'+(tab.index+1)+'-'+(index+1)});
  }
  if(!items.length||items.length>500)throw Error('请选择 1 至 500 项');
  // 一次提交，目录只选择一次。强制沿用手动导入策略，后台逐个检查媒体授权且禁用登录例外。
  return {type:'enqueue',imported:true,pageUrl:rows.every(r=>new URL(r.tab.url).origin===new URL(rows[0].tab.url).origin)?
    new URL(rows[0].tab.url).origin+'/':'',items,quality,mediaKinds:kinds};
}
