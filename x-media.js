// 在 X 当前已渲染的播放器中读取文件选项，不发起站外解析请求。
// 注入函数自包含，不传扩展状态，只返回严格限定的媒体字段。
async function playerFiles(snapshot,scrollDelay){
  if(location.href!==snapshot||!/^https:\/\/(?:(?:www|mobile|platform)\.)?(?:x|twitter)\.com$/.test(location.origin))return [];
  if(/^\/(?:i\/)?(?:messages|chat|settings|compose|login|flow)(?:\/|$)/i.test(location.pathname))return [];
  // 在首页，私信抽屉和发帖编辑器可以与帖子同时存在。
  const privateUI='[data-testid^="DMDrawer" i],[data-testid^="DMConversation" i],[data-testid^="DMComposer" i],[data-testid^="messageEntry" i],[data-testid^="conversationTimeline" i],[data-testid="chatDrawer" i],[data-testid="chatConversation" i],[data-testid="tweetComposer" i],[data-testid="tweetTextarea_0"],[data-testid="tweetButtonInline"],[data-testid="toolBar"],[contenteditable="true"]';
  function excluded(el){
    for(let node=el;node;node=node.getRootNode?.()?.host){
      if(node.closest(privateUI))return true;
      if(node.closest('[data-testid="attachments"]')&&!node.closest('article,[data-testid="tweet"]'))return true;
      const dialog=node.closest('[role="dialog"]');
      if(dialog?.querySelector('[data-testid="tweetTextarea_0"],[data-testid="DMComposer"]')&&!node.closest('article,[data-testid="tweet"]'))return true;
    }
    return false;
  }
  const result=[];
  const links=new Map();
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
    for(const el of document.querySelectorAll('video, [data-testid="videoPlayer"], [data-testid="gifPlayer"], [data-testid="videoComponent"], article, [data-testid="tweet"]')){
      if(result.length>=300)break;
      if(excluded(el))continue;
      const article=el.closest('article, [data-testid="tweet"]')||
        el.closest('[data-testid="mediaGridItem"],[data-testid="cellInnerDiv"]');
      const direct=el.closest('[data-testid="tweetText"]')?null:el.closest('a[href]')?.href;
      const stamp=article?.querySelector('a[href*="/status/"] time')?.closest('a')?.href;
      const link=article?.querySelector('a[href*="/status/"]');
      const context=status(direct)||status(stamp)||(!link?.closest('[data-testid="tweetText"]')&&status(link?.href))||current;
      if(!context)continue;
      const position=Number(direct?.match(/\/video\/([1-4])(?:[/?#]|$)/)?.[1])||0;
      const poster=el.getAttribute('poster')||(el!==article&&el.querySelector('video')?.getAttribute('poster'))||'';
      const take=(item,id=context,index=0)=>{
        if(!item||!/^\d{1,20}$/.test(id))return;
        const variants=item.video_info?.variants||item.videoInfo?.variants||item.variants;
        if(!Array.isArray(variants)||result.length>=300)return;
        const thumb=item.media_url_https||item.poster||poster;
        const files=[];
        for(const variant of variants.slice(0,20)){
          const src=variant?.url||variant?.src;
          if(typeof src!=='string'||src.length>2048||!/^https:\/\/video\.twimg\.com\/[\w.\/-]+\.mp4(?:\?|$)/i.test(src))continue;
          const marker=id+'|'+src;
          const bitrate=Math.max(0,Number(variant.bitrate)||0);
          if(links.has(marker)&&links.get(marker)>=bitrate)continue;
          links.set(marker,bitrate);
          files.push({url:src,bitrate});
        }
        if(files.length)result.push({id,index:index||position,files,thumb:typeof thumb==='string'&&thumb.startsWith('https://pbs.twimg.com/')?thumb.slice(0,1024):'',
          animation:item.type==='animated_gif'||item.isGif===true||el.matches('[data-testid="gifPlayer"]')});
      };
      const collect=(rows,id)=>{
        if(Array.isArray(rows))rows.slice(0,4).forEach((m,i)=>take(m,id,i+1));
        else take(rows,id);
      };
      // 新版 X 有时把 video 动态插入外层容器。文件选项在容器上，video.src 只用于分段播放。
      const hosts=el.localName==='video'&&el.parentElement?[el,el.parentElement]:[el];
      for(const host of hosts)for(const key of Object.keys(host)){
        if(!key.startsWith('__reactFiber$')&&!key.startsWith('__reactInternalInstance$'))continue;
        let f=host[key];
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
          if(el.localName==='video'&&(p.progressiveSrc||p.downloadUrl)){
            const variants=[p.downloadUrl,p.progressiveSrc].flatMap(v=>Array.isArray(v)?v.slice(0,20):[v]).slice(0,20)
              .map(v=>typeof v==='string'?{url:v}:v);
            take({variants,poster:p.poster||poster,isGif:p.isGif});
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
      let idle,frame,late,finished=false;
      const sample=()=>{if(!finished&&location.href===snapshot&&result.length<300)capture();};
      const end=()=>{
        if(finished)return;
        sample();
        finished=true;
        clearTimeout(idle); clearTimeout(cap); clearTimeout(late);
        cancelAnimationFrame(frame);
        window.removeEventListener('scroll',tick);
        resolve();
      };
      const tick=()=>{
        clearTimeout(idle);
        idle=setTimeout(end,scrollDelay+360);
        // 虚拟列表的首帧常是占位符。在下一次滚动前再读取渲染完成的播放器。
        clearTimeout(late);
        late=setTimeout(sample,Math.max(36,Math.floor(scrollDelay*.83)));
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
export function videoIdentity(item){
  if(!item.postId||!(item.kind==='video'||item.motionVideo)||!item.url.startsWith('https://video.twimg.com/'))return '';
  const key=mediaKey(item.url);
  return key?item.postId+'|'+key:'';
}
function file(row){
  const url=row?.url;
  if(typeof url!=='string'||url.length>2048||!/^https:\/\/video\.twimg\.com\/[\w.\/-]+\.mp4(?:\?|$)/.test(url))return null;
  const path=pathOf(url);
  if(!path.endsWith('.mp4')||/\/(?:hls|dash|segment|init|aud)(?:[_.-]|\/)/i.test(path))return null;
  const size=path.match(/\/(\d{2,5})x(\d{2,5})\//);
  return {url,width:Number(size?.[1])||0,height:Number(size?.[2])||0,bitrate:Math.max(0,Number(row.bitrate)||0)};
}
// 仅在当前图库的内存里记住缺项和滚动位置。页面快照、下载消息与报告不携带这些标记。
const ledgers=new WeakMap();
export function feedRecord(page){
  return ledgers.get(page);
}
export function reconcileFeed(page,items,previous,update={}){
  const current=ledgers.get(page);
  const state={...previous,...current,...update};
  const found=new Map();
  for(const item of items){
    if(!item.postId||!(item.kind==='video'||item.motionVideo))continue;
    if(!found.has(item.postId))found.set(item.postId,new Set());
    const keys=found.get(item.postId);
    const media=mediaKey(item.url);
    if(media)keys.add('k'+media);
    if(item.mediaIndex)keys.add('i'+item.mediaIndex);
  }
  const pending=new Map(previous?.pending);
  for(const [key,hint] of current?.pending||[]){
    pending.set(key,hint.position==null&&pending.has(key)?pending.get(key):hint);
  }
  const missing=new Set();
  for(const [key,hint] of pending){
    const keys=found.get(hint.id);
    if(keys&&(!hint.token||keys.has(hint.token)))pending.delete(key);
    else missing.add(hint.id);
  }
  state.pending=pending;
  if(state.x){
    page.xUnresolved=missing.size;
    delete page.xFallback;
    if(state.detail&&missing.has(state.detail))page.xFallback=state.detail;
  }
  ledgers.set(page,state);
  return state;
}
export function mergeX(scan,extra,quality,position){
  const {page,items}=scan;
  const posts=Array.isArray(page.xPosts)?page.xPosts:[];
  const seen=new Set(items.map(item=>item.url));
  const movies=item=>item.kind==='video'||item.motionVideo;
  // 同一媒体的码率列表可能分散在多个组件里，不能让后到的低清行覆盖原片。
  const groups=new Map();
  for(const row of extra.slice(0,300)){
    if(!Array.isArray(row?.files))continue;
    const hints=posts.filter(p=>p.id===row.id);
    if(!hints.length)continue;
    const index=Number.isInteger(row.index)&&row.index>0&&row.index<=4?row.index:0;
    const image=typeof row.thumb==='string'&&/^https:\/\/pbs\.twimg\.com\/(?:ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb|media)\//.test(row.thumb)?row.thumb:'';
    for(const variant of row.files.slice(0,20)){
      const choice=file(variant);
      if(!choice)continue;
      const key=mediaKey(choice.url);
      const hint=hints.find(p=>key&&mediaKey(p.thumb)===key)||
        hints.find(p=>!mediaKey(p.thumb)&&(!p.index||!index||p.index===index));
      // 已有明确的封面编号时，拒绝来自其他帖子或推荐位的播放器。
      if(!hint)continue;
      const thumb=hint.thumb||(key&&mediaKey(image)&&mediaKey(image)!==key?'':image);
      const number=hint.index||index;
      const groupId=row.id+'|'+(key||pathOf(thumb)||number||pathOf(choice.url));
      let group=groups.get(groupId);
      if(!group){
        group={id:row.id,key,thumb,index:number,choices:new Map(),motion:false,
          authorName:hint.authorName||'',publishedAt:hint.publishedAt||0,secondary:!!hint.secondary};
        groups.set(groupId,group);
      }
      group.thumb||=thumb;
      group.index||=number;
      group.motion||=row.animation===true||choice.url.includes('/tweet_video/')||hint.kind==='animation';
      const prev=group.choices.get(choice.url);
      if(!prev||prev.bitrate<choice.bitrate)group.choices.set(choice.url,choice);
    }
  }
  for(const {id,key,thumb,index,choices,motion,authorName,publishedAt,secondary} of groups.values()){
    const found=items.find(entry=>entry.postId===id&&movies(entry)&&
      (choices.has(entry.url)||(key&&mediaKey(entry.url)===key)||
      (!key&&!mediaKey(entry.url)&&thumb&&pathOf(thumb)===pathOf(entry.thumb))));
    if(found){
      for(const url of [found.url,...(found.alternatives||[])]){
        if(choices.has(url)||(key&&mediaKey(url)!==key))continue;
        const direct=file({url});
        if(!direct)continue;
        if(url===found.url){
          direct.width||=found.width||0;
          direct.height||=found.height||0;
        }
        choices.set(url,direct);
      }
    }
    const variants=[...choices.values()].sort((a,b)=>{
      const pixels=b.width*b.height-a.width*a.height;
      return a.bitrate&&b.bitrate?b.bitrate-a.bitrate||pixels:pixels||b.bitrate-a.bitrate;
    });
    const best=variants[0];
    const animation=motion||!!found?.motionVideo;
    const meta={kind:animation?'animation':'video',motionVideo:animation,ext:'mp4',postId:id,
      secondary:secondary||!!found?.secondary,authorName:authorName||found?.authorName||'',publishedAt:publishedAt||found?.publishedAt||0,
      mediaIndex:index||found?.mediaIndex||0,from:'video',thumb:thumb||found?.thumb||''};
    if(found){
      Object.assign(found,meta);
      if(quality==='current')continue;
      if(quality!=='all'){
        Object.assign(found,best,{hd:true,alternatives:variants.slice(1,3).map(c=>c.url)});
        seen.add(best.url);
        continue;
      }
    }
    for(const variant of quality==='all'?variants:[best]){
      if(seen.has(variant.url))continue;
      seen.add(variant.url);
      items.push({...meta,...variant,origin:new URL(page.url).origin,name:'X-'+id+'-'+(animation?'GIF':'video')+'-'+(index||key||1),
        hd:variant===best,alternatives:quality==='all'?[]:variants.slice(1,3).map(c=>c.url)});
    }
  }
  // 按每个媒体核对尚未解析的项，最后按帖子数提示用户。
  const pending=new Map();
  for(const post of posts){
    if(!post.kind||!/^[1-9]\d{0,19}$/.test(post.id))continue;
    const key=mediaKey(post.thumb);
    const token=key?'k'+key:post.index?'i'+post.index:'';
    pending.set(post.id+'|'+token,{id:post.id,token,position});
  }
  const detail=new URL(page.url).pathname.match(/^\/(?:\w+|i\/web)\/status(?:es)?\/(\d{1,20})(?:\/|$)/)?.[1];
  ledgers.set(page,{pending,x:true,detail});
  reconcileFeed(page,items);
  delete page.xPosts;
  // 识别完成后，传给图库、预览和任务队列的来源只保留站点。
  page.url=new URL(page.url).origin+'/';
  page.title='X';
  delete page.base;
  scan.total=items.length;
}
