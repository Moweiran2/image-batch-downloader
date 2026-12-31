import {requestPreview,failureText} from './preview.js';
import {extFromUrl} from './lib.js';

export const kinds=['image','video','animation'];
export const kindName={image:'图片',video:'视频',animation:'动图'};
export const isMovie=item=>item?.kind==='video'||!!item?.motionVideo;
export function formatOf(item){
  const ext=item.ext||extFromUrl(item.url);
  return ({apng:'png',m4v:'mp4',jpeg:'jpg'})[ext]||ext;
}
export function detect(item){
  if(!kinds.includes(item.kind)){
    const ext=formatOf(item);
    item.kind=/^(mp4|mov|webm)$/.test(ext)?'video':ext==='gif'?'animation':'image';
  }
  return item;
}
export function brief(items){
  const counts=new Map(kinds.map(k=>[k,0]));
  for(const item of items)counts.set(item.kind,(counts.get(item.kind)||0)+1);
  return kinds.filter(k=>counts.get(k)).map(k=>kindName[k]+' '+counts.get(k)).join(' · ');
}

export function mediaLabel(card,item){
  card.dataset.kind=item.kind;
  const thumb=card.querySelector('.thumb');
  thumb.querySelector('.media-tag')?.remove();
  if(!item.kind||item.kind==='image')return;
  const badge=document.createElement('span');
  badge.className='media-tag';
  badge.dataset.icon=item.kind==='video'?'play':'motion';
  badge.textContent=kindName[item.kind]+(item.motionVideo?' MP4':'');
  thumb.append(badge);
}
export function categoryPicker(root,change){
  let active=new Set(kinds);
  const buttons=Array.from(root.querySelectorAll('button[data-kind]'));
  function paint(){
    const all=active.size===kinds.length;
    for(const button of buttons){
      const kind=button.dataset.kind;
      const on=all?kind==='all':active.has(kind);
      button.setAttribute('aria-pressed',String(on));
      button.title=kind==='all'?'查看全部类型':(all?'只看':on?'取消':'同时选择')+kindName[kind]+' · 可多选';
    }
  }
  for(const button of buttons)button.onclick=()=>{
    const kind=button.dataset.kind;
    if(kind==='all')active=new Set(kinds);
    else if(active.size===kinds.length)active=new Set([kind]);
    else if(active.has(kind))active.delete(kind);
    else active.add(kind);
    if(!active.size)active=new Set(kinds);
    paint();
    change();
  };
  return {
    get selected(){return [...active];},
    includes:item=>active.has(item.kind),
    restore(list){
      active=new Set(kinds.filter(k=>list?.includes(k)));
      if(!active.size)active=new Set(kinds);
      paint();
    },
    count(items){
      const counts={all:items.length,image:0,animation:0,video:0};
      for(const item of items)counts[item.kind]++;
      for(const b of buttons){
        const count=b.querySelector('b'),n=counts[b.dataset.kind];
        count.textContent=n;
        count.toggleAttribute('data-long',n>=1000);
      }
      paint();
    }
  };
}

// 只有点击预览时才获取视频。切换或关闭后立即断开播放器，释放临时 URL。
const player=document.getElementById('viewerVideo');
let videoRequest=0;
function release(url){
  if(url)chrome.runtime.sendMessage({type:'release-preview',url}).catch(()=>{});
}
export function stopVideo(){
  videoRequest++;
  if(!player.hasAttribute('src'))return;
  const url=player.src;
  player.onloadedmetadata=player.onerror=null;
  player.pause();
  player.removeAttribute('src');
  player.load();
  player.hidden=true;
  release(url);
}
window.addEventListener('pagehide',stopVideo);
export async function showVideo(item,pageUrl,{ready,failed,signal,strict=false}){
  const token=++videoRequest;
  let backup=false;
  const choices=[item.url];
  if(!strict&&!item.stream){
    // 只有主文件明确不可用或网络超时时才使用同源备选。预览降级绝不覆盖下载地址。
    for(const url of item.alternatives||[]){
      if(choices.length>=2)break;
      if(new URL(url).origin===new URL(item.url).origin&&!choices.includes(url))choices.push(url);
    }
  }
  let response;
  for(const url of choices){
    response=await requestPreview({url,pageUrl,large:true,stream:item.stream,
      kind:item.kind,motionVideo:!!item.motionVideo},signal);
    if(token!==videoRequest||signal.aborted)return release(response?.url);
    if(response?.ok){
      backup=url!==item.url;
      break;
    }
    if(!navigator.onLine||response?.permission||response?.retryAfter||[401,403,429].includes(response?.status)||
      (!response?.retryable&&![404,410].includes(response?.status)))break;
  }
  if(!response?.ok)return failed(failureText(response));
  player.onloadedmetadata=()=>{
    if(token!==videoRequest)return;
    player.hidden=false;
    const {videoWidth:width,videoHeight:height}=player;
    if(!backup){
      item.ext=response.ext;
      item.naturalWidth=width;
      item.naturalHeight=height;
    }
    ready(backup?{width,height,ext:response.ext}:null);
    if(item.motionVideo&&!matchMedia('(prefers-reduced-motion: reduce)').matches)player.play().catch(()=>{});
  };
  player.onerror=()=>{
    if(token!==videoRequest)return;
    stopVideo();
    failed('当前浏览器无法播放此视频。');
  };
  player.playbackRate=1;
  player.loop=player.muted=!!item.motionVideo;
  player.src=response.url;
}
