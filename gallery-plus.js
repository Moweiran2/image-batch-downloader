import {requestPreview} from './preview.js';
import {xPage} from './network.js';
import {readX,mergeX,feedRecord,reconcileFeed,videoIdentity} from './x-media.js';
import {scanPage} from './scanner.js';

// 允许公开媒体上常见的尺寸与格式参数，不把签名、未知查询或内嵌凭据送入剪贴板。
export function copyable(raw){
  try{
    const u=new URL(raw);
    if(!/^https?:$/.test(u.protocol)||u.username||u.password||u.hash)return false;
    let path=u.pathname;
    for(let n=0;n<3&&/%[a-f\d]{2}/i.test(path);n++)path=decodeURIComponent(path);
    if(/%[a-f\d]{2}|[?&#\\]|(?:^|[\/;])(?:access[_-]?token|session(?:id)?|jwt|secret|signature|api[_-]?key|auth(?:orization)?|ticket|token|password|cookie|bearer|oauth)(?:[\/=;:_.-]|$)|eyJ[\w-]{10,}\.[\w.-]+/i.test(path))return false;
    for(const [name,value] of u.searchParams){
      if(!/^(?:format|fm|ext)$/i.test(name)||!/^(?:jpe?g|webp|avif|gif|png|mp4|webm)$/i.test(value)){
        if(name==='name'&&/^(?:orig|large|medium|small|thumb|\d{1,5}x\d{1,5})$/.test(value))continue;
        if(!/^(?:width|height|w|h|q|quality|dpr|tag)$/i.test(name)||!/^\d{1,6}(?:\.\d{1,2})?$/.test(value))return false;
      }
    }
    return true;
  }catch{return false;}
}
// 仅自动尝试同源、无敏感参数且外观为图片的地址，不能把一般的 data-url 当作接口来访问。
export function imageBackups(item,pageUrl,quality){
  if(quality!=='hd'||item.original||item.workId||item.motionVideo||item.kind==='video'||
    xPage(pageUrl)||!copyable(item.url))return [];
  const origin=new URL(item.url).origin;
  return [...new Set([...(item.alternatives||[]),item.thumb])].filter(url=>{
    if(!url||url===item.url||!copyable(url))return false;
    const u=new URL(url);
    return u.origin===origin&&(url===item.thumb||/\.(?:jpe?g|png|gif|apng|webp|avif|bmp|tiff?|svg)$/i.test(u.pathname));
  }).slice(0,2);
}
// 切换画质时只迁移到本轮实际扫描到的地址。共享占位图或多对多关系需要重新选择。
export function remapSelection(selected,items){
  const direct=new Set(items.map(item=>item.url));
  const selectedNow=new Set(),owners=new Map();
  for(const item of items){
    if(item.workId||item.original||item.kind!=='image'||!copyable(item.url))continue;
    const origin=new URL(item.url).origin;
    for(const url of new Set([item.thumb,...(item.alternatives||[])])){
      if(!selected.has(url)||direct.has(url)||!copyable(url)||new URL(url).origin!==origin)continue;
      owners.set(url,owners.has(url)?null:item.url);
    }
  }
  let dropped=0;
  for(const url of selected){
    const target=direct.has(url)?url:owners.get(url);
    if(target)selectedNow.add(target);else dropped++;
  }
  return {selected:selectedNow,dropped};
}

export function linkLabel(url){
  if(copyable(url))return url;
  try{return new URL(url).origin+' · 已隐藏可能含凭据的链接';}catch{return '';}
}
export function pixelLabel(item){
  if(item.stream)return item.stream.toUpperCase()+' 点播清单';
  if(item.verified)return item.verified;
  if(unmeasured.has(item))return unmeasured.get(item);
  if(item.postId){
    if(item.kind==='video'||item.motionVideo)return item.hd?'优选视频':'视频';
    try{
      const u=new URL(item.url);
      return u.searchParams.get('name')==='orig'||/:orig$/.test(u.pathname)?'原图地址':'显示图';
    }catch{return '';}
  }
  if(item.original)return '原图清单';
  return item.hd?'高清候选':item.kind==='image'&&item.alternatives?.length?'待核验':'';
}

export function dayOf(item){
  if(!item.publishedAt)return '';
  const d=new Date(item.publishedAt);
  return [d.getFullYear(),String(1+d.getMonth()).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
}
const freshItems=new WeakSet();
export function finishCapture(page,items,previous,priorItems,appending){
  if(!appending)return;
  const state=feedRecord(page),last=feedRecord(previous);
  if(last&&(!last.doc||!state?.doc||state.doc===last.doc))reconcileFeed(page,items,last);
  if(!xPage(page.url))return;
  const old=new Set(priorItems.map(i=>i.url));
  for(const item of items){
    if(old.has(item.url))freshItems.delete(item);
    else freshItems.add(item);
  }
}
export function matchesPost(item,{author,since,until,fresh,originals}){
  if(fresh&&!freshItems.has(item)||originals&&item.secondary)return false;
  if(author&&item.authorName?.toLowerCase()!==author.toLowerCase())return false;
  if(!since&&!until)return true;
  const day=dayOf(item);
  return !!day&&(!since||since<=day)&&(!until||day<=until);
}
export function groupByPost(items){
  const groups=new Map();
  for(const item of items){
    const id=item.postId||'';
    if(!groups.has(id))groups.set(id,[]);
    groups.get(id).push(item);
  }
  for(const posts of groups.values())posts.sort((a,b)=>(a.mediaIndex||0)-(b.mediaIndex||0));
  return groups;
}

// 记录当前标签的页面指纹。即便 X 的来源在任务中只剩站点，也能防止跨路由合并。
export async function pageScope(tabId,url){
  if(!url)return '';
  const data=new TextEncoder().encode(tabId+'\n'+url);
  const bits=new Uint8Array(await crypto.subtle.digest('SHA-256',data));
  return Array.from(bits,x=>x.toString(16).padStart(2,'0')).join('');
}

function movePage(snapshot,op,y){
  if(location.href!==snapshot)return null;
  const start=scrollY;
  if(op==='next')window.scrollTo({top:start+Math.max(240,Math.floor(innerHeight*.82)),behavior:'instant'});
  if(op==='restore')window.scrollTo({top:y,behavior:'instant'});
  return {start,end:scrollY,bottom:scrollY+innerHeight>=document.documentElement.scrollHeight-8};
}
function delay(ms,signal){
  return new Promise(resolve=>{
    const finish=()=>{clearTimeout(timer);signal.removeEventListener('abort',finish);resolve();};
    const timer=setTimeout(finish,ms);
    if(signal.aborted)finish();else signal.addEventListener('abort',finish,{once:true});
  });
}
export function capturePlan(page,retry=false){
  const record=feedRecord(page);
  if(!record?.doc)return;
  if(!retry)return Number.isFinite(record.last)?{doc:record.doc,seek:record.last}:undefined;
  const points=new Map();
  for(const {id,position} of record.pending.values()){
    if(!Number.isFinite(position))continue;
    if(!points.has(position))points.set(position,new Set());
    points.get(position).add(id);
  }
  if(!points.size)return;
  const rotate=record.rotate%points.size||0;
  const rows=[...points];
  return {doc:record.doc,rotate,points:rows.slice(rotate).concat(rows.slice(0,rotate))};
}
export async function scanFeed(tabId,snapshot,opts,count,signal,progress,plan){
  const target={tabId};
  let doc=plan?.doc;
  const run=async(func,...args)=>{
    const [frame]=await chrome.scripting.executeScript({
      target:doc?{tabId,documentIds:[doc]}:target,func,args
    });
    if(doc&&frame?.documentId!==doc)throw Error('来源页面已切换，请重新扫描');
    doc=frame?.documentId;
    return frame?.result;
  };
  const position=await run(movePage,snapshot,'position');
  if(!position)throw Error('来源页面已切换，请重新扫描');
  const retry=plan?.points;
  const cap=Math.min(60,retry?.length??60,Math.max(1,Number(count)||10));
  let first,stuck=0,reason=retry?'已补扫待识别位置':'达到屏数上限',steps=0;
  const found=new Map(),bestVideos=new Map();
  const isX=xPage(snapshot);
  let bytes=0,at=position.start,last,ledger;
  try{
    for(let i=0;i<cap&&!signal.aborted;i++){
      const seek=retry?.[i]?.[0]??(!i?plan?.seek:undefined);
      if(i||seek!=null){
        const move=await run(movePage,snapshot,seek!=null?'restore':'next',seek??0);
        if(!move)throw Error('来源页面已切换，请重新扫描');
        at=move.end;
        const reached=move.bottom||move.start===move.end;
        stuck=reached?stuck+1:0;
        await delay(Math.max(reached?1250:680,Math.min(3000,opts.scrollDelay||0)),signal);
        if(signal.aborted)break;
      }
      const result=await run(scanPage,{...opts,autoScroll:false,waitForCovers:true});
      if(!result?.page||result.page.problem||result.page.changed||result.page.url!==snapshot||result.page.artwork||result.page.workList){
        throw Error('此页面暂时无法连续采集，请重新扫描');
      }
      if(isX){
        const only=retry?.[i]?.[1];
        if(only){
          result.page.xPosts=result.page.xPosts.filter(post=>only.has(post.id));
          result.items=result.items.filter(item=>only.has(item.postId)&&(item.kind==='video'||item.motionVideo));
        }
        mergeX(result,await readX(tabId,snapshot).catch(()=>[]),opts.quality,at);
      }
      first??=result;
      const before=found.size;
      for(const item of result.items){
        if(!item.url||found.has(item.url))continue;
        if(item.url.startsWith('data:')&&(bytes+=item.url.length)>1048576){first.limited=true;continue;}
        if(isX&&opts.quality==='hd'){
          const key=videoIdentity(item);
          if(key){
            const old=bestVideos.get(key);
            if(old){
              const pixels=(v)=>(v.width||0)*(v.height||0);
              const preferNew=old.bitrate&&item.bitrate&&old.bitrate!==item.bitrate?
                item.bitrate>old.bitrate:pixels(item)>pixels(old);
              const [best,other]=preferNew?[item,old]:[old,item];
              best.alternatives=[...new Set([...(best.alternatives||[]),other.url,...(other.alternatives||[])])]
                .filter(u=>u!==best.url&&copyable(u)).slice(0,2);
              if(!preferNew)continue;
              found.delete(old.url);
            }
            bestVideos.set(key,item);
          }
        }
        found.set(item.url,item);
        if(found.size>=opts.maxItems)break;
      }
      if(!retry)last=at;
      if(isX)ledger=reconcileFeed(result.page,found.values(),ledger);
      if(found.size>before)stuck=0;
      first.limited||=result.limited;
      progress('第 '+(++steps)+' / '+cap+' 屏 · 已发现 '+found.size+' 项'+
        (result.page.xUnresolved?' · '+result.page.xUnresolved+' 帖待识别':''));
      if(found.size>=opts.maxItems||ledger?.pending.size>=opts.maxItems){first.limited=true;reason='达到媒体上限';break;}
      if(!retry&&stuck>=3){reason='页面末尾暂无新内容';break;}
    }
    if(!first)throw Error('已停止采集');
    if(signal.aborted)reason='已停止采集';
    if(!await run(movePage,snapshot,'position'))throw Error('来源页面已切换，请重新扫描');
    first.items=[...found.values()];
    first.total=found.size;
    reconcileFeed(first.page,first.items,ledger,{doc,...(retry?{rotate:plan.rotate+steps}:{last})});
    return {frames:[{frameId:0,result:first}],reason,steps};
  }finally{
    await run(movePage,snapshot,'restore',position.start).catch(()=>{});
  }
}

const unmeasured=new WeakMap();
export function imageQueue(items,selected,{retry=false,only=false}={}){
  const chosen=[],rest=[];
  for(const item of items){
    if(item.kind!=='image'||item.original||item.workId||!item.alternatives?.length||item.verified||unmeasured.has(item)!==retry)continue;
    if(selected.has(item.url))chosen.push(item);
    else if(!only)rest.push(item);
  }
  return chosen.concat(rest);
}
// 仅响应用户主动核对。串行比较同源候选，校验实际分辨率，拒绝把更小的备用图升为首选。
export async function measureCandidates(items,pageUrl,signal,progress){
  const changes=new Map();
  let done=0,skipped=0,blocked=false;
  for(const item of items){
    if(signal.aborted||blocked)break;
    const urls=[...new Set([item.url,...item.alternatives])].slice(0,3);
    const safe=copyable(item.url);
    let reason=safe?'无可比图':'来源不符';
    const tested=[];
    for(const url of urls){
      if(signal.aborted)break;
      if(!safe||!copyable(url)||new URL(url).origin!==new URL(item.url).origin)continue;
      const res=await requestPreview({url,pageUrl,thumbnail:true},signal);
      if(!res?.ok){
        if(res?.status===429||res?.retryAfter){blocked=true;break;}
        reason=res?.permission||[401,403].includes(res?.status)?'无权读取':'读取失败';
        continue;
      }
      try{
        const image=new Image();
        image.src=res.url;
        await image.decode();
        if(image.naturalWidth&&image.naturalHeight&&res.kind==='image'){
          tested.push({url,width:image.naturalWidth,height:image.naturalHeight,ext:res.ext});
        }
      }catch{reason='解码失败';}
      finally{chrome.runtime.sendMessage({type:'release-preview',url:res.url}).catch(()=>{});}
    }
    if(signal.aborted||blocked)break;
    const prime=tested.find(row=>row.url===item.url);
    if(prime&&tested.length>1){
      // 明显不同的宽高比多为裁剪图或艺术指导的另一画面，保留网页指定来源。
      const ratio=prime.width/prime.height;
      const comparable=tested.filter(t=>Math.abs(t.width/t.height/ratio-1)<.08);
      comparable.sort((a,b)=>b.width*b.height-a.width*a.height);
      const best=comparable[0];
      if(comparable.length>1)changes.set(item.url,{...best,verified:'像素实测',checkedType:true,
        alternatives:urls.filter(url=>url!==best.url)});
      else reason='比例不同';
    }
    if(changes.has(item.url))unmeasured.delete(item);
    else {skipped++;unmeasured.set(item,reason);}
    progress('核验 '+(++done)+' / '+items.length+' 张 · '+skipped+' 张未确认');
  }
  return {changes,skipped,blocked};
}

// 此函数运行在扩展的隔离环境，页面脚本无法获得端口和令牌。只处理当前可见的 X 帖子。
function prepareOverlay(token,snapshot){
  const valid=()=>location.href===snapshot&&/^https:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/.test(location.origin)&&
    !/^\/(?:i\/)?(?:messages|chat|settings|compose|login|flow)(?:\/|$)/i.test(location.pathname);
  if(!valid())return false;
  const privateUI='[data-testid^="DM" i],[data-testid^="message" i],[data-testid^="conversation" i],[data-testid^="chat" i],[data-testid^="tweetComposer" i],[data-testid^="tweetTextarea" i],[role="dialog"],[contenteditable="true"]';
  function receive(port){
    if(port.name!==token||port.sender?.id!==chrome.runtime.id)return;
    cleanup();
    const host=document.createElement('div');
    const root=host.attachShadow({mode:'closed'});
    const button=document.createElement('button');
    button.type='button';
    button.textContent='↓ 下载本帖';
    button.title='下载这条帖子中已识别的全部媒体';
    button.style.cssText='all:initial;display:block;padding:8px 13px;color:#fff;background:#006b60;border:1px solid #ffffff80;box-shadow:0 3px 16px #001b2633;border-radius:20px;font:600 13px/1.3 system-ui;cursor:pointer;white-space:nowrap';
    root.append(button);
    let record,timer,busy=false;
    function dispose(){host.remove();record=null;}
    function end(){
      dispose();
      clearInterval(watch);
      clearTimeout(timer);
      document.removeEventListener('pointerover',show,true);
      window.removeEventListener('scroll',dispose,true);
      window.removeEventListener('pagehide',end);
      port.disconnect();
    }
    function read(article){
      if(!article?.isConnected||!valid()||article.closest(privateUI)||article.querySelector(privateUI))return '';
      if(!article.querySelector('img[src*="pbs.twimg.com/media/"],video,[data-testid="videoPlayer"],[data-testid="gifPlayer"],[data-testid="videoComponent"]'))return '';
      const a=article.querySelector('a[href*="/status/"] time')?.closest('a')||
        article.querySelector('a[href*="/status/"][href*="/photo/"],a[href*="/status/"][href*="/video/"]');
      if(!a||a.closest('[data-testid=tweetText]'))return '';
      const u=new URL(a.href);
      if(!/^https:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/.test(u.origin))return '';
      return u.pathname.match(/^\/(?:\w+|i\/web)\/status\/(\d{1,20})(?:\/|$)/)?.[1]||'';
    }
    function show(e){
      if(!e.isTrusted||e.target===host)return;
      const article=e.target.closest?.('article,[data-testid="tweet"]')||
        e.target.closest?.('[data-testid="mediaGridItem"],[data-testid="cellInnerDiv"]');
      if(!article||e.target.closest(privateUI))return dispose();
      const id=read(article);
      if(!id)return dispose();
      if(record?.id===id&&record.article===article)return;
      const box=article.getBoundingClientRect();
      if(box.width<130||box.height<48||box.bottom<42||box.top>innerHeight-42)return dispose();
      record={id,article};
      const left=Math.max(4,Math.min(innerWidth-112,box.right-112));
      const top=Math.max(4,Math.min(innerHeight-44,box.bottom-44,Math.max(8,box.top+8)));
      host.style.cssText='all:initial!important;display:block!important;position:fixed!important;top:'+top+'px!important;left:'+left+'px!important;z-index:2147483646!important';
      document.documentElement.append(host);
    }
    button.onclick=e=>{
      if(!e.isTrusted||busy||!record||read(record.article)!==record.id)return;
      e.stopPropagation();
      busy=true;
      clearTimeout(timer);
      button.textContent='读取中…';
      port.postMessage({id:record.id});
    };
    port.onMessage.addListener(({ok})=>{
      busy=false;
      button.textContent=ok?'已提交':'请查看图库';
      timer=setTimeout(()=>button.textContent='↓ 下载本帖',2200);
    });
    const watch=setInterval(()=>{
      if(!valid())return end();
      if(record&&read(record.article)!==record.id)dispose();
    },500);
    window.addEventListener('scroll',dispose,true);
    document.addEventListener('pointerover',show,true);
    window.addEventListener('pagehide',end,{once:true});
    port.onDisconnect.addListener(end);
  }
  function cleanup(){
    clearTimeout(expiry);
    chrome.runtime.onConnect.removeListener(receive);
  }
  const expiry=setTimeout(cleanup,5000);
  chrome.runtime.onConnect.addListener(receive);
  return true;
}
export async function enablePostButton(tabId,scope,onPost,disconnected){
  const tab=await chrome.tabs.get(tabId);
  if(!tab.url||!xPage(tab.url)||scope!==await pageScope(tabId,tab.url))throw Error('请刷新当前 X 图库后再开启');
  const token='x-post-'+crypto.randomUUID();
  const frame=(await chrome.scripting.executeScript({target:{tabId},func:prepareOverlay,args:[token,tab.url]}))[0];
  if(!frame?.result)throw Error('请在 X 公开时间线或帖子中开启');
  const port=chrome.tabs.connect(tabId,{name:token,frameId:0});
  port.onDisconnect.addListener(()=>{void chrome.runtime.lastError;disconnected(port);});
  port.onMessage.addListener(async msg=>{
    let ok=false;
    try{
      if(!/^\d{1,20}$/.test(msg?.id))return;
      if((await chrome.tabs.get(tabId)).url!==tab.url)return;
      ok=!!await onPost(msg.id,port);
    }finally{try{port.postMessage({ok});}catch{/* 来源标签页已关闭。 */}}
  });
  return port;
}
