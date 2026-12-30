import {imagePolicy} from './network.js';
import {loginFor,clearActivity,clearPrivateSelection,requireTrusted} from './privacy.js';
import {pickerMessage} from './pixiv-picker.js';
import {listContext,basketKey,authorIds,authorSize,readList,pause} from './pixiv-list.js';
import {pagesFor,resolveNames,clearPixivCache} from './pixiv.js';
import {loadSettings,loadUi,buildFilename,pixivPath,joinPath,webUrl,basenameFromUrl} from './lib.js';
import {loadLocation,readEntry,removeEntries,collectLocations} from './directory.js';
import {prepare,finishChoice,retryLocation} from './delivery.js';

const jobs = new Map();
let privateSummary=null,pruning=false;
const live = new Set();
const urlLocks = new Map();
const storage = chrome.storage.session;
const action = chrome.action;
const dnr = chrome.declarativeNetRequest;
const wait = ms => new Promise(resolve=>setTimeout(resolve,ms));
const pending = j => ['queued','fetching','saving','waiting'].includes(j.state);
const key = j => 'job:' + j.id;
// 大批次保留已完成页的进度，及时释放不会再用到的长 URL 和路径。
function stored(j){
  if(j.kind==='page' && j.state==='done' && jobs.size>1200){
    const {id,workId,batch,kind,state,total,title,index,directory,privateMode}=j;
    return {id,workId,batch,kind,state,total,title,index,directory,privateMode};
  }
  return j;
}
const persist = (...rows) => storage.set(Object.fromEntries(rows.map(j=>[key(j),stored(j)])));
let artistController=null, artistInfo=null;
let creating, nextRule = 1, limit = 4, ticking = false, warning = '';
const sendOffscreen = (type,url,expected) => chrome.runtime.sendMessage({target:'offscreen', type, url, expected});
const release = url => url && sendOffscreen('release',url).catch(()=>{});

async function ensureDocument() {
  if (!creating) creating = (async()=>{
    const contexts = await chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']});
    if (!contexts.length) await chrome.offscreen.createDocument({
      url:'offscreen.html', reasons:['BLOBS'], justification:'检查媒体格式并生成临时预览和下载链接'
    });
  })().finally(()=>{creating=null;});
  return creating;
}

// 临时来源头规则作用于同一 URL 的全部扩展请求。有规则时独占该地址，
// 其余请求可以共享。排队的预览可单独退出，不中断正在下载的文件。
function lockUrl(url,exclusive,signal){
  signal?.throwIfAborted();
  let gate=urlLocks.get(url);
  if(!gate){
    gate={active:0,exclusive:false,queue:[]};
    urlLocks.set(url,gate);
  }
  function drain(){
    while(!gate.exclusive&&gate.queue.length){
      const next=gate.queue[0];
      if(next.exclusive&&gate.active)return;
      gate.queue.shift();
      gate.active++;
      gate.exclusive=next.exclusive;
      next.enter();
    }
    if(!gate.active&&!gate.queue.length)urlLocks.delete(url);
  }
  return new Promise((resolve,reject)=>{
    function cancel(){
      const i=gate.queue.indexOf(job);
      if(i>=0)gate.queue.splice(i,1);
      reject(signal.reason);
      drain();
    }
    const job={exclusive,enter(){
      signal?.removeEventListener('abort',cancel);
      resolve(()=>{
        gate.active--;
        gate.exclusive=false;
        drain();
      });
    }};
    signal?.addEventListener('abort',cancel,{once:true});
    gate.queue.push(job);
    drain();
  });
}

async function retrieve(url, page, expected, privateMode=false, media={}, signal) {
  const source=page?new URL(page).origin:'';
  let policy;
  try{policy=imagePolicy(url,source);}
  catch(e){return {ok:false,error:e.message,retryable:false};}
  const unlock=await lockUrl(url,!!policy.referrer,signal);
  let rule;
  try {
    signal?.throwIfAborted();
    await ensureDocument();
    if (policy.referrer && url.length < 1900 && !/[*^|]/.test(url)) {
      const id = nextRule++;
      const condition = {initiatorDomains:[chrome.runtime.id], urlFilter:'|'+url+'|',
        isUrlFilterCaseSensitive:true, resourceTypes:['xmlhttprequest'], requestMethods:['get']};
      try {
        await dnr.updateSessionRules({addRules:[{id,priority:1,condition,
          action:{type:'modifyHeaders', requestHeaders:[{header:'referer', operation:'set', value:policy.referrer}]}}]});
        rule = id;
      } catch (err) { console.warn('来源规则不可用',err.message); }
    }
    // 同一地址排队期间，用户可能撤销过登录授权。在请求前重新确认。
    const authorized=await loginFor(source,privateMode);
    signal?.throwIfAborted();
    const id=signal?crypto.randomUUID():null;
    const cancel=()=>chrome.runtime.sendMessage({target:'offscreen',type:'cancel-preview',id}).catch(()=>{});
    signal?.addEventListener('abort',cancel,{once:true});
    try{
      const result=await chrome.runtime.sendMessage({target:'offscreen',type:'fetch',url,expected,source,authorized,media,id});
      if(signal?.aborted){
        if(result?.url)await release(result.url);
        return {ok:false,cancelled:true};
      }
      return result;
    }finally{signal?.removeEventListener('abort',cancel);}
  } finally {
    if (rule) await dnr.updateSessionRules({removeRuleIds:[rule]}).catch(()=>{warning='临时规则清理失败，请重新加载扩展';});
    unlock();
  }
}

function summary(details=false,rows=null) {
  if(!rows&&!jobs.size&&privateSummary&&!artistController)return {...privateSummary};
  const groups=new Map(),busyAuthors=new Set();
  const s = {ok:true,unresolved:0,workCount:0,works:[],queued:0,fetching:0,saving:0,done:0,failed:0,duplicate:0,cancelled:0,fallback:0,
    total:rows?rows.length:jobs.size, warning, errors:[],running:[]};
  for (const j of rows||jobs.values()) {
    if(j.artistId && pending(j))busyAuthors.add(j.artistId);
    if(j.workId){
      const id=j.batch+':'+j.workId;
      let group=groups.get(id);
      if(!group) {
        group={id:j.workId,name:j.title,done:0,failed:0,cancelled:0,total:j.kind==='work'?0:j.total};
        groups.set(id,group);
      }
      if(j.kind==='work' && pending(j))s.unresolved++;
      if(['done','failed','cancelled'].includes(j.state))group[j.state]++;
    }
    s[j.state==='waiting'?'queued':j.state]++;
    if (j.state==='done' && j.used && j.used!==j.url) s.fallback++;
    if (details && j.state==='failed') s.errors.push({id:j.privateMode?null:j.id,name:j.name,error:j.error});
    if (details && live.has(j.id) && ['fetching','saving'].includes(j.state)) s.running.push({name:j.name,attempt:j.attempt,state:j.state});
  }
  if(artistInfo)s.artist={...artistInfo};
  s.busyAuthors=[...busyAuthors];
  s.workCount=groups.size;
  if(details)s.works=Array.from(groups.values());
  s.pending = s.queued + s.fetching + s.saving;
  return s;
}
function badge() {
  const s=summary();
  const text = artistController?'…':s.pending ? String(s.pending) : s.failed ? '!' : '';
  action.setBadgeText({text});
  action.setBadgeBackgroundColor({color:!s.pending && s.failed ? '#dc3545':'#405fe5'});
  action.setTitle({title:s.total ? '批量图片下载器 · 剩余 '+s.pending+' · 失败 '+s.failed : '批量图片下载器'});
}
async function finish(j, state, error='') {
  if (!pending(j)) return;
  const blob = j.blob;
  j.state=state;
  j.error=error;
  delete j.blob;
  if (state!=='done') delete j.digest;
  try {
    await persist(j);
    if(j.directory)await removeEntries(['receipt:'+j.id]).catch(()=>{});
  }
  catch { warning='会话存储空间不足，请清理已完成任务'; }
  finally {
    if (blob) await release(blob);
    live.delete(j.id);
    badge();
    schedule();
  }
}

async function reconcile(j) {
  if (j.state!=='saving' || !j.downloadId) return;
  const [item] = await chrome.downloads.search({id:j.downloadId});
  if (j.state!=='saving') return;
  if (item?.state==='complete') await finish(j,'done');
  else if (!item || item.state==='interrupted') await finish(j,'failed',item?.error || '找不到下载记录');
}

async function saveLocal(j){
  const receipt=await readEntry('receipt:'+j.id);
  if(receipt){j.filename=receipt;return finish(j,'done');}
  await ensureDocument();
  const result=await chrome.runtime.sendMessage({target:'offscreen',type:'write-image',url:j.blob,
    job:{id:j.id,batch:j.directory,filename:j.filename}});
  if(!result?.ok){
    if(result?.chooseAgain)j.chooseAgain=true;
    throw Error(result?.error||'保存目录未响应，请打开设置检查文件夹授权');
  }
  j.filename=result.filename;
  await finish(j,'done');
}

const videoJob=j=>j?.mediaKind==='video' || !!j?.motionVideo;
const supportedKinds=['image','animation','video'];

async function processJob(j) {
  j.state='fetching';
  await persist(j);
  if(j.missing) {
    const updated=await pagesFor(j.workId,true,true);
    const entry=updated[j.index-1];
    if (!entry?.url) throw new Error('P'+j.index+' 仍无可确认的原图');
    Object.assign(j,{url:entry.url,width:entry.width,height:entry.height,missing:false});
    await persist(j);
  }
  const media={
    video:videoJob(j),motionVideo:j.motionVideo,animation:j.mediaKind==='animation',
    mediaKinds:j.mediaKinds,digest:!!j.dedupe
  };
  let img;
  const errors = [];
  for (const url of (j.original ? [j.url] : [j.url,...j.alternatives])) {
    for (let attempt=0; attempt<=j.retries; attempt++) {
      j.attempt=attempt+1;
      if (attempt) await wait(700 * 2**(attempt-1));
      try { img=await retrieve(url,j.page,j.original ? {width:j.width,height:j.height}:null,j.privateMode,media); }
      catch (e) { img={ok:false,error:e.message,retryable:true}; }
      // 服务端明确要求等待时，不在同一任务内连续请求或降级为低清文件。
      if(img?.status===429||img?.retryAfter){
        const hint=img.retryAfter?'请至少等待 '+Math.ceil(img.retryAfter/1000)+' 秒后重试':'请求过于频繁，请稍后重试';
        return finish(j,'failed',img.error+'，'+hint);
      }
      if (img?.ok || !img?.retryable) break;
    }
    if (img?.ok) { j.used=url; break; }
    errors.push(img?.error || '没有收到抓取结果');
  }
  if (!img?.ok) return finish(j,'failed',[...new Set(errors)].join(' / '));
  j.blob=img.url;
  if (j.dedupe) {
    const same = Array.from(jobs.values()).find(other=>other.batch===j.batch && other.digest===img.digest);
    if (same) {
      // 等待首份文件落盘。若首份保存失败，重复项可以接替保存。
      await release(j.blob);
      delete j.blob;
      j.sameAs=same.id;
      j.state='waiting';
      live.delete(j.id);
      await persist(j);
      return schedule();
    }
    j.digest=img.digest;
  }
  j.filename=buildFilename({...j,ext:img.ext});
  j.state='saving';
  await persist(j);
  if(j.directory)return saveLocal(j);
  j.downloadId=await chrome.downloads.download({url:j.blob,filename:j.filename,conflictAction:'uniquify',saveAs:false});
  try { await persist(j); } catch { warning='无法持久化本次下载 ID'; }
  await reconcile(j);
}

// 无痕批次只保留本次汇总数字。等待所有写入回执完成，再移除队列明细和目录关联。
function prunePrivate(){
  if(pruning||![...jobs.values()].some(j=>j.privateMode))return;
  const busy=new Set([...jobs.values()].filter(j=>pending(j)||live.has(j.id)).map(j=>j.batch));
  const rows=[...jobs.values()].filter(j=>j.privateMode&&!busy.has(j.batch));
  if(!rows.length)return;
  pruning=true;
  serialize(async()=>{
    const done=rows.filter(j=>jobs.get(j.id)===j&&!pending(j));
    if(!done.length)return;
    const totals=summary(false,done);
    await removeEntries([...new Set(done.map(j=>'batch:'+j.directory)),...done.map(j=>'receipt:'+j.id)]);
    await storage.remove(done.map(key));
    for(const j of done)jobs.delete(j.id);
    delete totals.artist;
    privateSummary={...totals,workCount:0,privateDone:true};
    if(!artistController)artistInfo=null;
    clearPixivCache();
    badge();
  }).then(()=>{pruning=false;prunePrivate();},()=>{pruning=false;warning='无痕任务清理未完成，请在设置中点清理使用记录';});
}
function schedule() {
  if (ticking) return;
  ticking=true;
  queueMicrotask(()=>{
    ticking=false;
    if (restoring) return;
    for (const j of jobs.values()) {
      if (j.state!=='waiting') continue;
      const original = jobs.get(j.sameAs);
      if (original && pending(original)) continue;
      j.state=original?.state==='done'?'duplicate':'queued';
      delete j.sameAs;
      persist(j).catch(()=>{warning='状态保存失败';});
    }
    let resolving=[...live].some(id=>jobs.get(id)?.kind==='work');
    let videoBusy=[...live].some(id=>videoJob(jobs.get(id)));
    for (const j of jobs.values()) {
      if (live.size>=limit) break;
      if (j.state!=='queued') continue;
      if (j.kind==='work' && resolving) continue;
      // 每次只保存一个视频，排队中的其他视频不占用图片并发名额。
      if (videoJob(j)) {
        if(videoBusy)continue;
        videoBusy=true;
      }
      live.add(j.id);
      if (j.kind==='work') resolving=true;
      (j.kind==='work'? expandWork(j) : processJob(j)).catch(e=>finish(j,'failed',e.message));
    }
    badge();
    prunePrivate();
  });
}

let restoring=true;
async function restore() {
  const rules = await dnr.getSessionRules();
  if (rules.length) await dnr.updateSessionRules({removeRuleIds:rules.map(r=>r.id)});
  await loadUi();
  limit=(await loadSettings()).concurrency;
  const saved=await storage.get(null);
  for (const [id,j] of Object.entries(saved)) {
    if (!id.startsWith('job:')) continue;
    jobs.set(j.id,j);
    if (j.state==='fetching') j.state='queued';
    if (j.state==='saving') live.add(j.id);
  }
  const keep=new Set();
  for(const j of jobs.values()){
    if(j.directory)keep.add('batch:'+j.directory);
    if(j.state==='saving'&&j.directory)keep.add('receipt:'+j.id);
  }
  for(const k of Object.keys(saved)){
    if(k.startsWith('choice:')){
      const id=k.slice(7);
      for(const prefix of ['batch:','hint:','selection:'])keep.add(prefix+id);
    }
  }
  await collectLocations(keep).catch(()=>{});
  for (const j of jobs.values()) {
    if (j.state!=='saving') continue;
    if(j.directory){
      await saveLocal(j).catch(e=>finish(j,'failed',e.message));
      continue;
    }
    if (!j.downloadId && j.blob) {
      const items=await chrome.downloads.search({url:j.blob});
      j.downloadId=items[0]?.id;
    }
    if (j.downloadId) await reconcile(j);
    else await finish(j,'failed','后台中断，未确认保存结果，请核对后重试');
  }
  restoring=false;
  schedule();
}
const ready = restore().catch(e=>{warning='队列恢复失败：'+e.message; console.error(warning);});
let mutating=Promise.resolve();
function serialize(fn) {
  mutating=mutating.then(fn,fn);
  return mutating;
}
async function clear() {
  if (summary().pending) throw new Error('仍有进行中的任务');
  const old=[...jobs.values()];
  await storage.remove(old.map(key));
  jobs.clear();
  privateSummary=null;
  if(!artistController)artistInfo=null;
  await removeEntries([...new Set(old.filter(j=>j.directory).map(j=>'batch:'+j.directory))]).catch(()=>{});
  warning='';
  badge();
}
// 先把选中的作品登记到 session，弹窗关闭不会打断后续分图和下载。
async function enqueueWorks(msg,opts,target) {
  const source=new URL(msg.pageUrl);
  if(source.origin!=='https://www.pixiv.net')throw new Error('作品列表来源异常');
  const batch=crypto.randomUUID();
  const folder=!target.named && msg.wholeAuthor ?joinPath(target.base,'画师-'+msg.wholeAuthor):target.base;
  const active=new Set([...jobs.values()].filter(j=>j.workId && pending(j)).map(j=>j.workId));
  const rows=[];
  for(const item of msg.items){
    const id=item.workId;
    if(!/^[1-9]\d{0,14}$/.test(id) || item.url!=='https://www.pixiv.net/artworks/'+id) {
      throw new Error('作品链接无效，请刷新作品列表');
    }
    if(active.has(id))continue;
    active.add(id);
    const name=String(item.name||id).slice(0,100);
    rows.push({id:crypto.randomUUID(),batch,kind:'work',workId:id,name:id+' · '+name,title:name,
      owner:item.owner||msg.wholeAuthor||listContext(msg.pageUrl)?.author||'',userName:String(item.userName||'').slice(0,70),
      named:target.named,privateMode:target.privateMode,directory:target.directory,artistId:msg.wholeAuthor||'',
      folder:target.named?folder:joinPath(folder,id),page:'https://www.pixiv.net/',
      indexPrefix:opts.indexPrefix, retries:opts.retries, state:'queued'});
  }
  if(!rows.length)throw new Error('所选作品都在队列中');
  const previous=summary();
  if(!previous.pending && !previous.failed) await clear();
  if(!artistController)artistInfo=null;
  try { await persist(...rows); } catch {throw new Error('会话存储容量不足，请减少本批作品数');}
  rows.forEach(j=>jobs.set(j.id,j));
  schedule();
  return {ok:true,works:true,queued:rows.length,skipped:msg.items.length-rows.length,folder};
}

function pageTask(work,entry,total,id) {
  const number=entry.number;
  const j={id,batch:work.batch,workId:work.workId,artistId:work.artistId,kind:'page',title:work.title,
    folder:work.folder,privateMode:work.privateMode,directory:work.directory,indexPrefix:work.indexPrefix,index:number,total,
    page:work.page,name:work.workId+'_p'+(number-1),retries:work.retries,
    original:true,alternatives:[],dedupe:false,state:'queued'};
  if(entry.error)return {...j,state:'failed',error:entry.error,missing:true};
  return {...j,url:entry.url,width:entry.width,height:entry.height};
}

async function expandWork(work) {
  work.state='fetching';
  await persist(work);
  if(jobs.size>20)await wait(360);
  if(work.state!=='fetching'||jobs.get(work.id)!==work)return;
  const pages=await pagesFor(work.workId,true,work.reload);
  const folder=work.named?pixivPath(work.folder,await resolveNames(work)):work.folder;
  await serialize(async()=>{
    if(work.state!=='fetching' || jobs.get(work.id)!==work)return;
    // 第 1 页沿用作品任务的存储键，整部作品一次写入，不留下重复的父任务。
    const expanded={...work,folder};
    const rows=pages.map((entry,i)=>pageTask(expanded,entry,pages.length,i?crypto.randomUUID():work.id));
    try { await persist(...rows); }
    catch { throw new Error('会话空间不足，无法展开作品。请清理队列后分批重试'); }
    for(const row of rows) jobs.set(row.id,row);
    live.delete(work.id);
    schedule();
  });
}

async function enqueue(msg,opts,target) {
  limit=opts.concurrency;
  const list=msg.items || [];
  if(list.some(i=>i.workId))return enqueueWorks(msg,opts,target);
  const mediaKinds=Array.isArray(msg.mediaKinds)?supportedKinds.filter(k=>msg.mediaKinds.includes(k)):null;
  if(mediaKinds&&!mediaKinds.length)throw Error('请选择一种或多种媒体类型');
  const valid=list.filter(v=>webUrl(v.url));
  if (!valid.length) return {ok:true,queued:0,skipped:list.length};
  const current=summary();
  if (!current.pending && !current.failed) await clear();
  const page=webUrl(msg.pageUrl);
  let folder=target.base;
  if(target.named && page && valid.every(v=>v.original===true)){
    const u=new URL(page);
    const art=u.origin==='https://www.pixiv.net' && u.pathname.match(/^\/(?:[a-z]{2}(?:-[a-z]+)?\/)?artworks\/([1-9]\d{0,14})\/?$/i);
    if(art)folder=pixivPath(folder,await resolveNames({workId:art[1]}));
  }
  const batch=crypto.randomUUID();
  const rows=valid.map((v,i)=>{
    const url=webUrl(v.url);
    // 登录例外只按扫描时的顶层页面判断，不接受跨域子框架声明的来源。
    const origin=page;
    const original=v.original===true;
    const mediaKind=supportedKinds.includes(v.kind)?v.kind:'image';
    const motionVideo=mediaKind==='animation' && v.motionVideo===true;
    if(original && mediaKind!=='image')throw Error('原图类别无效，请重新扫描');
    if (original && (!Number.isSafeInteger(v.width) || !Number.isSafeInteger(v.height) || v.width<=0 || v.height<=0)) {
      throw new Error('原图尺寸无效，请重新扫描');
    }
    const alternatives=original ? [] : [...new Set((v.alternatives||[]).map(webUrl).filter(u=>u && u!==url))].slice(0,2);
    return {id:crypto.randomUUID(),batch,url,alternatives,original,mediaKind,mediaKinds,motionVideo,
      width:original?v.width:0,height:original?v.height:0,name:v.name||basenameFromUrl(url),
      index:i+1,total:valid.length,folder,privateMode:target.privateMode,directory:target.directory,page:origin ? new URL(origin).origin+'/':'',
      indexPrefix:opts.indexPrefix,dedupe:original?false:opts.dedupe,retries:opts.retries,state:'queued'};
  });
  try { await persist(...rows); } catch { throw new Error('队列超出会话容量，请清理记录或分批下载'); }
  rows.forEach(j=>jobs.set(j.id,j));
  schedule();
  return {ok:true,queued:rows.length,skipped:list.length-valid.length,folder};
}
async function change(msg,redirect=null) {
  if (msg.type==='clear') {
    if(artistController)throw Error('画师清单仍在读取中');
    await clear(); artistInfo=null;return {ok:true};
  }
  if(msg.type==='cancel')artistController?.abort();
  const retry=msg.type==='retry';
  if (retry) limit=(await loadSettings()).concurrency;
  const requested=redirect?new Set(redirect.retryIds):null;
  const rows=Array.from(jobs.values()).filter(j=>retry ? !j.privateMode && j.state==='failed' && (!msg.id || msg.id===j.id) && (!requested||requested.has(j.id))
    : ['queued','waiting'].includes(j.state) || (j.kind==='work' && j.state==='fetching'));
  if(retry&&!redirect){
    const result=await retryLocation(rows);
    if(result)return result;
  }
  if(redirect&&!rows.length)throw Error('原任务已处理或已清除');
  for (const j of rows) {
    if(redirect)j.directory=redirect.target.directory;
    if(j.kind==='work'){
      if(!retry)live.delete(j.id);
      else j.reload=true;
    }
    j.state=retry ? 'queued':'cancelled';
    delete j.chooseAgain;
    delete j.downloadId;
    delete j.sameAs;
    delete j.error;
  }
  if (rows.length) await persist(...rows);
  schedule();
  return {ok:true,count:rows.length};
}

// 画师全部作品独立于弹窗的存活时间。清单读取未完成时不提交半份批次。
async function downloadAuthor(raw,settings,target){
  if(artistController)throw Error('正在读取另一份画师清单');
  const author=listContext(raw)?.author;
  if(!author)throw Error('请在画师主页选择「下载画师全部」');
  if([...jobs.values()].some(j=>j.artistId===author && pending(j)))throw Error('这位画师的全部作品已在队列中');
  const ctx={author,kind:'artworks'};
  const control=artistController=new AbortController();
  const signal=control.signal;
  const info=artistInfo={author,reading:true,processed:0,total:0,animated:0,missing:0,queued:0,
    message:'正在获取画师 '+author+' 的作品清单…'};
  badge();
  try {
    ctx.ids=await authorIds(ctx,signal);
    info.total=ctx.ids.length;
    if(!info.total)throw Error('未找到可访问的插画或漫画');
    const items=[];
    const last=Math.ceil(info.total/authorSize);
    for(let n=1;n<=last;n++){
      info.message='画师 '+author+' · 读取清单 '+n+' / '+last+' 页 · 共 '+info.total+' 部';
      if(n>1)await pause(850,signal);
      const part=await readList(ctx,n,signal);
      info.animated+=part.animated.length;
      info.missing+=part.missing;
      info.processed=Math.min(n*authorSize,info.total);
      items.push(...part.items);
    }
    if(!items.length)throw Error('没有可下载的静态作品，请检查访问权限');
    const result=await serialize(async()=>{
      signal.throwIfAborted();
      limit=settings.concurrency;
      return enqueueWorks({pageUrl:raw,wholeAuthor:author,items},settings,target);
    });
    info.queued=result.queued;
    info.message='画师 '+author+' · 已提交 '+result.queued+' 部'+
      (result.skipped?' · 已在队列 '+result.skipped+' 部':'')+
      (info.animated?' · 跳过动图 '+info.animated+' 部':'')+
      (info.missing?' · 站点未提供 '+info.missing+' 部':'');
    return {...result,message:info.message};
  } catch(e) {
    info.message=signal.aborted?'已停止读取画师清单，未提交下载':('画师清单未提交 · '+e.message);
    throw Error(info.message);
  } finally {
    info.reading=false;artistController=null;badge();
  }
}
async function submit(request){
  const {msg,opts,target}=request;
  if(msg.type==='retry')return serialize(()=>change(msg,request));
  const result=msg.type==='download-author' ? await downloadAuthor(msg.pageUrl,opts,target) :
    await serialize(()=>enqueue(msg,opts,target));
  if(target.privateMode&&result.queued){
    const ctx=listContext(msg.pageUrl);
    const tab=request.fromWeb??msg.tabId;
    if(ctx&&Number.isInteger(tab))await clearPrivateSelection(basketKey(tab,ctx),tab,ctx.key).catch(()=>{warning='请关闭原网页以清除勾选';});
  }
  return {...result,location:target.label};
}
const messages=new Set(['clear-activity','finish-choice','pixiv-picker','download-author','stop-author','work-pages','enqueue','status','retry','cancel','clear','preview','probe-kind','release-preview']);
// 同时最多三个后台预览，另留一个名额给用户主动打开的大图或播放器。
let previews=0;
const previewQueue=[];
function drainPreviews(){
  while(previewQueue.length && previews<4){
    const urgent=previewQueue.findIndex(job=>job.priority);
    if(urgent<0 && previews>=3)break;
    const [job]=previewQueue.splice(Math.max(0,urgent),1);
    job.signal?.removeEventListener('abort',job.cancel);
    previews++;
    job.resolve(true);
  }
}
function enterPreview(priority,signal){
  if(signal?.aborted)return Promise.resolve(false);
  return new Promise(resolve=>{
    const job={priority,signal,resolve,cancel(){
      const n=previewQueue.indexOf(job);
      if(n>=0)previewQueue.splice(n,1);
      resolve(false);
    }};
    signal?.addEventListener('abort',job.cancel,{once:true});
    previewQueue.push(job);
    drainPreviews();
  });
}
async function handle(msg,sender,signal) {
  await ready;
  await requireTrusted(msg,sender);
  if (msg.type==='status') return summary(msg.details);
  if (restoring) throw new Error(warning);
  if(msg.type==='clear-activity'){
    if(!sender.url.startsWith(chrome.runtime.getURL('options.html')))throw Error('请从设置页操作');
    return serialize(async()=>{
      if(artistController||summary().pending||live.size)throw Error('请等待当前下载完成，再清理记录');
      await clearActivity();
      await clear();
      clearPixivCache();
      return {ok:true};
    });
  }
  if (msg.type==='pixiv-picker')return pickerMessage(msg,sender);
  if(msg.type==='stop-author'){artistController?.abort();return {ok:true};}
  if(msg.type==='finish-choice')return finishChoice(msg,sender,submit);
  if(msg.type==='download-author'||msg.type==='enqueue'){
    if(msg.type==='download-author' && sender.url && !sender.url.startsWith(chrome.runtime.getURL('popup.html')))throw Error('请从扩展内操作');
    if(msg.type==='enqueue' && !msg.items?.length)throw Error('没有可供下载的媒体');
    if(msg.type==='enqueue' && msg.items?.some(x=>x.workId) && !msg.items.every(x=>x.workId))throw Error('请按同一来源提交');
    return prepare(msg,sender,submit);
  }
  if (msg.type==='work-pages') {
    const pages=await pagesFor(msg.workId,!msg.cover);
    if (msg.cover) return {ok:true,thumb:pages[0].thumb,preview:pages[0].preview,count:pages.length};
    return {ok:true,pages};
  }
  if (msg.type==='release-preview') { await release(msg.url); return {ok:true}; }
  if (msg.type==='preview'||msg.type==='probe-kind') {
    const probe=msg.type==='probe-kind';
    const url=webUrl(msg.url), page=webUrl(msg.pageUrl);
    if (!url || !page) return {ok:false};
    const motionVideo=msg.motionVideo===true;
    const video=!probe && msg.large===true && (msg.kind==='video'||motionVideo);
    if(!video && /\.(?:mov|mp4|m4v|webm|m3u8|mpd)$/i.test(new URL(url).pathname)) {
      return {ok:false,error:'请点击媒体卡片预览视频'};
    }
    if(!await enterPreview(!probe && msg.large,signal))return {ok:false,cancelled:true};
    try {
      const thumbnail=!video&&!probe&&!msg.large&&msg.thumbnail===true;
      const media={video,motionVideo,probe,thumbnail};
      if(thumbnail)media.digest=false;
      const res=await retrieve(url,new URL(page).origin+'/',null,(await loadLocation()).privateMode,media,signal);
      if (res.ok&&!probe) setTimeout(()=>release(res.url),video?600000:20000);
      return res;
    } finally { previews--;drainPreviews(); }
  }
  return serialize(()=>change(msg));
}
// 每个弹窗请求使用独立连接。页面被关闭、滚走或切换大图时能立即中止对应传输。
chrome.runtime.onConnect.addListener(port=>{
  if(port.name!=='media-preview'||port.sender?.id!==chrome.runtime.id||
     !port.sender.url?.startsWith(chrome.runtime.getURL('popup.html')))return;
  const owner=new AbortController();
  let started=false;
  port.onDisconnect.addListener(()=>owner.abort());
  port.onMessage.addListener(async msg=>{
    if(started||msg?.type!=='preview')return;
    started=true;
    const res=await handle(msg,port.sender,owner.signal).catch(e=>({ok:false,error:e.message}));
    try{
      if(!owner.signal.aborted){port.postMessage(res);return;}
    }catch{/* 弹窗刚刚关闭 */}
    if(res?.url)await release(res.url);
  });
});
chrome.runtime.onMessage.addListener((msg,sender,send)=>{
  if (sender.id!==chrome.runtime.id || !messages.has(msg?.type)) return false;
  handle(msg,sender).then(send,e=>send({ok:false,error:e.message}));
  return true;
});
chrome.downloads.onChanged.addListener(delta=>{
  if (!['complete','interrupted'].includes(delta.state?.current)) return;
  ready.then(()=>{
    const j=Array.from(jobs.values()).find(row=>row.downloadId===delta.id && row.state==='saving');
    if (j) return reconcile(j);
  }).catch(console.error);
});
// 仅在任务进行期间检查浏览器中已提交的任务，处理错过的完成事件。
setInterval(async()=>{
  if ((!live.size && !artistController && !previews) || restoring) return;
  await chrome.runtime.getPlatformInfo();
  for (const id of live) {
    const job=jobs.get(id);
    if (job?.state==='saving') await reconcile(job).catch(console.error);
  }
},15000);
chrome.runtime.onInstalled.addListener(d=>{
  if (d.reason==='install') chrome.runtime.openOptionsPage().catch(()=>{});
});
