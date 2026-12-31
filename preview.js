import {xPage} from './network.js';

// 连接只属于当前预览。关闭弹窗或翻页时，后台可据此取消正在进行的请求。
export function requestPreview(message,signal){
  const cancelled={ok:false,cancelled:true};
  if(signal?.aborted)return Promise.resolve(cancelled);
  return new Promise(resolve=>{
    let port,done=false;
    function abort(){finish(cancelled);}
    function finish(result){
      if(done)return;
      done=true;
      signal?.removeEventListener('abort',abort);
      port?.disconnect();
      resolve(result || {ok:false,error:'预览连接中断',retryable:true});
    }
    try{
      port=chrome.runtime.connect({name:'media-preview'});
      port.onDisconnect.addListener(()=>{void chrome.runtime.lastError;finish();});
      port.onMessage.addListener(finish);
      signal?.addEventListener('abort',abort,{once:true});
      port.postMessage({...message,type:'preview'});
    }catch{finish();}
  });
}

// 只为 X 自有图片和播放器封面派生小图，绝不改写媒体 URL、下载备用地址或分类。
export function xThumbChoices(raw,pageUrl){
  if(!raw||!xPage(pageUrl))return raw?[raw]:[];
  let u;
  try{u=new URL(raw);}catch{return [];}
  if(u.origin!=='https://pbs.twimg.com'||u.username||u.password||
     !/^\/(?:media|tweet_video_thumb|ext_tw_video_thumb|amplify_video_thumb)\//.test(u.pathname))return [];
  const size=u.searchParams.get('name')||'';
  const old=/\.(?:jpe?g|webp|png|gif)(?::[\w-]+)?$/i.test(u.pathname)&&!u.searchParams.has('format');
  const original=size==='orig'||/:orig$/i.test(u.pathname);
  if(old&&!size)u.pathname=u.pathname.replace(/:[\w-]+$/,'')+':small';
  else u.searchParams.set('name','small');
  const tiny=['thumb','small','360x360','240x240','120x120'].includes(size)||/:(?:thumb|small)$/.test(u.pathname)&&raw===u.href;
  if(tiny){
    const backup=new URL(u);
    if(old&&!size)backup.pathname=backup.pathname.replace(/:small$/,':thumb');
    else backup.searchParams.set('name',size==='small'?'360x360':'small');
    return [...new Set([raw,backup.href])];
  }
  if(original){
    const fallback=new URL(u);
    if(old&&!size)fallback.pathname=fallback.pathname.replace(/:small$/,':thumb');
    else fallback.searchParams.set('name','360x360');
    return [u.href,fallback.href];
  }
  return [...new Set([u.href,raw])];
}

export function missingImage(res){
  if(!res||res.cancelled||res.permission||res.retryAfter)return false;
  if([400,404,410].includes(res.status))return true;
  return !!res.invalidContent&&(!res.status||res.status>=200&&res.status<300);
}

// 只重试一次明确的瞬时错误。登录、授权、冷却或离线时不继续请求。
function transientImage(res){
  return res?.retryable&&!res.cancelled&&!res.permission&&!res.retryAfter&&
    ([408,500,502,503,504].includes(res.status)||!res.status&&
      (res.error==='请求超时'||res.error==='预览连接中断'));
}
function retryDelay(signal){
  return new Promise(resolve=>{
    const id=setTimeout(finish,800);
    function finish(){
      clearTimeout(id);
      signal.removeEventListener('abort',finish);
      resolve();
    }
    if(signal.aborted)finish();
    else signal.addEventListener('abort',finish,{once:true});
  });
}
export async function previewImage({url,backups=[],retry,signal,load,stage,online=()=>navigator.onLine}){
  const cancelled={cancelled:true};
  if(signal.aborted)return cancelled;
  let res=await load(url);
  if(signal.aborted)return cancelled;
  if(!res.ok&&retry&&transientImage(res)&&online()){
    stage('正在重试原图…');
    await retryDelay(signal);
    if(signal.aborted)return cancelled;
    if(!online())return res;
    res=await load(url);
  }
  if(signal.aborted)return cancelled;
  if(res.ok||!(missingImage(res)||retry&&transientImage(res)))return res;
  for(const candidate of backups){
    if(signal.aborted||!online())break;
    stage('正在加载备用预览…');
    res=await load(candidate);
    if(signal.aborted)return cancelled;
    if(res.ok)return {...res,backup:candidate};
    if(!missingImage(res))break;
  }
  return res;
}

export function failureText(result){
  if(result?.permission)return result.error;
  if(!navigator.onLine)return '网络已断开，连接后可重试';
  if(result?.status===429)return '请求过于频繁，请稍后重试';
  if(result?.status===403||result?.status===401)return '站点拒绝访问，请核对原帖权限';
  if(result?.status===404||result?.status===410)return '媒体链接失效，请重新扫描';
  if(result?.error==='请求超时')return '加载超时，请重试';
  if(result?.status>=500)return '媒体服务器暂时不可用';
  if(result?.retryable===false&&result.error)return result.error;
  return '加载失败，请检查网络和来源授权';
}

// 只排队当前视口及相邻卡片。每次刷新释放旧任务，不留下跨页的缩略图缓存。
export function createThumbnails(grid){
  const active=new Map(),pending=new Set(),failed=new Map(),backoff=new Map(),nearby=new Set();
  const bar=document.getElementById('thumbNotice');
  const label=document.getElementById('thumbStatus');
  const retry=document.getElementById('thumbRetry');
  let slowTimer,slow=false;
  function update(){
    const count=pending.size+active.size+backoff.size;
    if(!count){clearTimeout(slowTimer);slowTimer=null;slow=false;}
    else if(!slowTimer)slowTimer=setTimeout(()=>{slow=true;update();},1400);
    bar.hidden=!failed.size&&!(slow&&count);
    retry.hidden=!failed.size;
    const parts=[];
    if(failed.size)parts.push(failed.size+' 张缩略图未加载');
    if(slow&&count)parts.push('正在加载 '+count+' 张');
    label.textContent=parts.join(' · ');
    label.title=failed.size?[...new Set([...failed.values()].map(failureText))].join(' · '):'';
  }
  function mark(img,state){
    const box=img.parentElement;
    if(!box)return;
    box.dataset.state=state;
    box.setAttribute('aria-busy',String(['queued','loading','retrying'].includes(state)));
  }
  function reset(){
    observer.disconnect();
    for(const c of active.values())c.abort();
    for(const id of backoff.values())clearTimeout(id);
    active.clear();pending.clear();backoff.clear();failed.clear();nearby.clear();
    update();
  }
  function enqueue(img,attempt=0){
    if(!img.isConnected||active.has(img)||pending.has(img))return;
    if(!attempt){
      failed.delete(img);
      img.parentElement.querySelector('.thumb-retry')?.remove();
      img.parentElement.title=img.titleText;
      // 一键重试也优先照顾当前屏幕。已滚走的失败项等再次靠近时才请求。
      if(!nearby.has(img)){img.attempt=0;mark(img,'idle');return;}
    }
    img.attempt=attempt;
    pending.add(img);mark(img,attempt?'retrying':'queued');
  }
  function retryFailures(automatic=false){
    for(const [img,res] of failed){
      if(!automatic||(res.retryable&&res.status!==429&&!res.retryAfter))enqueue(img);
    }
    pump();
  }
  retry.onclick=()=>retryFailures();
  window.addEventListener('online',()=>retryFailures(true));
  window.addEventListener('pagehide',reset);
  function fail(img,res){
    failed.set(img,res);
    mark(img,'failed');
    const button=document.createElement('button');
    button.type='button';button.className='thumb-retry';button.dataset.icon='refresh';
    button.title=failureText(res);
    button.textContent=img.parentElement.classList.contains('playable')?'重试封面':'重试';
    button.setAttribute('aria-label','重新加载缩略图，'+button.title);
    button.onclick=e=>{e.stopPropagation();enqueue(img);pump();};
    img.parentElement.title=button.title+' · 仍可点击空白处预览';
    img.parentElement.append(button);
  }
  async function run(img,controller){
    const attempt=img.attempt;
    let res;
    try{
      res=await img.loadThumbnail(attempt,controller.signal);
    }catch{res={ok:false,retryable:true};}
    if(active.get(img)!==controller)return;
    active.delete(img);
    if(!img.isConnected||controller.signal.aborted){pump();return;}
    if(res?.ok){
      mark(img,'ready');observer.unobserve(img);nearby.delete(img);img.loadThumbnail=null;
    }else if(res?.permission){
      mark(img,'permission');observer.unobserve(img);nearby.delete(img);
    }else if(!attempt&&res?.retryable&&res.status!==429&&!res.retryAfter&&navigator.onLine){
      mark(img,'retrying');
      backoff.set(img,setTimeout(()=>{
        backoff.delete(img);enqueue(img,1);pump();
      },550+Math.random()*300));
    }else fail(img,res||{});
    pump();
  }
  function pump(){
    const connection=navigator.connection;
    const constrained=connection?.saveData||['slow-2g','2g'].includes(connection?.effectiveType);
    const limit=constrained?1:3;
    const bounds=grid.getBoundingClientRect();
    while(active.size<limit&&pending.size){
      // 滚动后优先载入屏幕内项目，避免挂起的小图挤占全部连接。
      let img;
      for(const candidate of pending){
        img??=candidate;
        const rect=candidate.getBoundingClientRect();
        if(rect.bottom>bounds.top&&rect.top<bounds.bottom){img=candidate;break;}
      }
      pending.delete(img);
      if(!img.isConnected)continue;
      const controller=new AbortController();
      active.set(img,controller);
      mark(img,img.attempt?'retrying':'loading');
      run(img,controller);
    }
    update();
  }
  const observer=new IntersectionObserver(entries=>{
    for(const {target:img,isIntersecting} of entries){
      if(!img.isConnected)continue;
      if(isIntersecting)nearby.add(img);else nearby.delete(img);
      if(failed.has(img))continue;
      if(isIntersecting){
        if(!backoff.has(img)&&!['ready','permission'].includes(img.parentElement.dataset.state))enqueue(img,img.attempt);
      }else if(pending.has(img)||active.has(img)||backoff.has(img)){
        pending.delete(img);
        active.get(img)?.abort();active.delete(img);
        clearTimeout(backoff.get(img));backoff.delete(img);
        mark(img,'idle');
      }
    }
    pump();
  },{root:grid,rootMargin:'150px'});
  function observe(img,box,load){
    img.loading='eager';
    img.titleText=box.title;
    img.loadThumbnail=load;
    box.dataset.state='idle';
    observer.observe(img);
  }
  return {observe,reset};
}
