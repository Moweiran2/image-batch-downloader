// 在 X 当前已渲染的播放器中读取文件选项，不发起站外解析请求。
// 注入函数自包含，不传扩展状态，只返回严格限定的媒体字段。
async function playerFiles(snapshot,scrollDelay){
  if(location.href!==snapshot||!/^https:\/\/(?:(?:www|mobile|platform)\.)?(?:x|twitter)\.com$/.test(location.origin))return [];
  if(/^\/(?:i\/)?(?:messages|chat|settings)(?:\/|$)/i.test(location.pathname))return [];
  const result=[];
  const links=new Set();
  function status(raw){
    try{
      const u=new URL(raw);
      if(!/^https:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/.test(u.origin))return '';
      return u.pathname.match(/^\/(?:\w+|i\/web)\/status(?:es)?\/(\d{1,20})(?:\/|$)/)?.[1]||'';
    }catch{return '';}
  }
  const current=status(snapshot)||(/^\/embed\/Tweet\.html$/i.test(location.pathname)?new URL(snapshot).searchParams.get('id'):'');
  function capture(){
    const seen=new Set();
    for(const el of document.querySelectorAll('video, [data-testid="videoPlayer"], [data-testid="gifPlayer"], [data-testid="videoComponent"], article[data-testid="tweet"]')){
      if(result.length>=300)break;
      const article=el.closest('article, [data-testid="tweet"]');
      const url=article?.querySelector('a[href*="/status/"] time')?.closest('a')?.href||article?.querySelector('a[href*="/status/"]')?.href;
      const context=status(url)||current;
      const poster=el.getAttribute('poster')||el.querySelector('video')?.getAttribute('poster')||'';
      const take=(item,id=context,index=0)=>{
        if(!item||!/^\d{1,20}$/.test(id))return;
        const variants=item.video_info?.variants||item.videoInfo?.variants||item.variants;
        if(!Array.isArray(variants))return;
        const thumb=item.media_url_https||item.poster||poster;
        const files=[];
        for(const variant of variants.slice(0,20)){
          const src=variant?.url||variant?.src;
          if(typeof src!=='string'||src.length>2048||!/^https:\/\/video\.twimg\.com\/[\w.\/-]+\.mp4(?:\?|$)/i.test(src))continue;
          if(links.has(src))continue;
          links.add(src);
          files.push({url:src,bitrate:Number(variant.bitrate)||0});
        }
        if(files.length)result.push({id,index,files,thumb:typeof thumb==='string'?thumb.slice(0,1024):'',
          animation:item.type==='animated_gif'||item.isGif===true||el.matches('[data-testid="gifPlayer"]')});
      };
      const collect=(rows,id)=>{
        if(Array.isArray(rows))rows.slice(0,4).forEach((m,i)=>take(m,id,i+1));
        else take(rows,id);
      };
      for(const key of Object.keys(el)){
        if(!key.startsWith('__reactFiber$')&&!key.startsWith('__reactInternalInstance$'))continue;
        let f=el[key];
        for(let depth=0;f&&depth<36&&!seen.has(f);depth++,f=f.return){
          seen.add(f);
          const p=f.memoizedProps;
          if(!p||typeof p!=='object')continue;
          const t=p.tweet;
          if(t?.id_str&&String(t.id_str)!==context)continue;
          if(t){
            collect(t.extended_entities?.media||t.mediaDetails||t.legacy?.extended_entities?.media||t.entities?.media,context);
            take(t.video);
          }
          collect(p.media,context);
          collect(p.mediaDetails,context);
          take(p.mediaItem);take(p.mediaEntity);take(p.video);take(p.videoInfo);take(p.mediaInfo);take(p);
          if(f.stateNode===article&&el!==article)break;
        }
      }
    }
  }
  capture();
  // 虚拟列表滚动时，刚才的帖子随时会从 DOM 消失。仅在本次滚动扫描中采样。
  if(scrollDelay>0){
    await new Promise(resolve=>{
      let idle,frame;
      const end=()=>{
        clearTimeout(idle); clearTimeout(cap);
        cancelAnimationFrame(frame);
        window.removeEventListener('scroll',tick);
        resolve();
      };
      const tick=()=>{
        clearTimeout(idle);
        idle=setTimeout(end,scrollDelay+360);
        if(frame)return;
        frame=requestAnimationFrame(()=>{
          frame=0;
          if(location.href!==snapshot||result.length>=300)return end();
          capture();
        });
      };
      const cap=setTimeout(end,Math.min(180000,82*(scrollDelay+150)));
      window.addEventListener('scroll',tick,{passive:true});
      tick();
    });
  }
  return location.href===snapshot?result:[];
}

export async function readX(tabId,url,scrollDelay=0){
  const [frame]=await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:playerFiles,args:[url,scrollDelay]});
  return Array.isArray(frame?.result)?frame.result:[];
}

// 把页面视为不可信输入。只采用本次扫描看到的帖子与 X 视频 CDN 完整 MP4。
const pathOf=raw=>{try{return new URL(raw).pathname;}catch{return '';}};
const mediaKey=raw=>pathOf(raw).match(/\/(?:ext_tw_video|amplify_video|tweet_video)(?:_thumb)?\/([^./]+)/)?.[1];
function file(row){
  const url=row?.url;
  if(typeof url!=='string'||url.length>2048||!/^https:\/\/video\.twimg\.com\/[\w.\/-]+\.mp4(?:\?|$)/.test(url))return null;
  const path=pathOf(url);
  if(!path.endsWith('.mp4')||/\/(?:hls|dash|segment|init|aud)(?:[_.-]|\/)/i.test(path))return null;
  const size=path.match(/\/(\d{2,5})x(\d{2,5})\//);
  return {url,width:Number(size?.[1])||0,height:Number(size?.[2])||0,bitrate:Math.max(0,Number(row.bitrate)||0)};
}
export function mergeX(scan,extra,quality){
  const {page}=scan;
  const posts=Array.isArray(page.xPosts)?page.xPosts:[];
  const ids=new Set(posts.map(p=>p.id));
  const pending=new Set(ids);
  const items=scan.items;
  const seen=new Set(items.map(item=>item.url));
  for(const item of items)if(item.kind==='video'||item.motionVideo)pending.delete(item.postId);
  for(const row of extra.slice(0,300)){
    if(!ids.has(row?.id)||!Array.isArray(row.files))continue;
    const choices=row.files.slice(0,20).map(file).filter(Boolean).sort((a,b)=>b.bitrate-a.bitrate||b.width*b.height-a.width*a.height);
    if(!choices.length)continue;
    const best=choices[0];
    const key=mediaKey(best.url);
    const hint=posts.find(p=>p.id===row.id&&key&&mediaKey(p.thumb)===key)
      ||posts.find(p=>p.id===row.id&&p.index&&p.index===row.index)||posts.find(p=>p.id===row.id);
    const image=typeof row.thumb==='string'&&/^https:\/\/pbs\.twimg\.com\/(?:ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb|media)\//.test(row.thumb)?row.thumb:'';
    const thumb=image||hint?.thumb||'';
    const motion=row.animation===true||best.url.includes('/tweet_video/')||
      (hint?.kind==='animation'&&(!key||mediaKey(hint.thumb)===key));
    const found=items.find(entry=>entry.postId===row.id&&(entry.kind==='video'||entry.motionVideo)&&
      (choices.some(c=>entry.url===c.url)||(key&&mediaKey(entry.url)===key)||(entry.thumb&&pathOf(thumb)===pathOf(entry.thumb))));
    const index=Number.isInteger(row.index)&&row.index>0&&row.index<=4?row.index:hint?.index||0;
    const meta={kind:motion?'animation':'video',motionVideo:motion,ext:'mp4',postId:row.id,mediaIndex:index,from:'video',thumb};
    pending.delete(row.id);
    if(found){
      Object.assign(found,meta);
      if(quality==='current')continue;
      if(quality!=='all'){
        Object.assign(found,best,{hd:true,alternatives:choices.slice(1,3).map(c=>c.url)});
        seen.add(best.url);
        continue;
      }
    }
    for(const variant of quality==='all'?choices:[best]){
      if(seen.has(variant.url))continue;
      seen.add(variant.url);
      items.push({...meta,...variant,origin:new URL(page.url).origin,name:'X-'+row.id+'-'+(motion?'GIF':'video')+'-'+(index||mediaKey(variant.url)||1),
        hd:variant===best,alternatives:quality==='all'?[]:choices.slice(1,3).map(c=>c.url)});
    }
  }
  const unresolved=new Set(posts.filter(p=>pending.has(p.id)&&p.kind).map(p=>p.id));
  page.xUnresolved=unresolved.size;
  const current=new URL(page.url).pathname.match(/^\/(?:\w+|i\/web)\/status(?:es)?\/(\d{1,20})(?:\/|$)/)?.[1];
  if(current&&unresolved.has(current))page.xFallback=current;
  delete page.xPosts;
  scan.total=items.length;
}
