import {retention,identity,eligible,checkpoint,known,counts,forget,pendingRows,removeRows} from './journal.js';
import {xPage,pattern} from './network.js';
import {imagePolicy,matchesSite} from './network.js';
import {loginFor,clearActivity,clearPrivateSelection,requireTrusted,assertCanClearActivity} from './privacy.js';
import {pickerMessage} from './pixiv-picker.js';
import {listContext,basketKey,authorIds,authorSize,readList,pause} from './pixiv-list.js';
import {pagesFor,resolveNames,clearPixivCache} from './pixiv.js';
import {loadSettings,loadUi,buildFilename,pixivPath,joinPath,webUrl,basenameFromUrl} from './lib.js';
import {loadLocation,readReceipt,removeEntries,collectLocations} from './directory.js';
import {prepare,finishChoice,retryLocation} from './delivery.js';

import {initPixivWatch,clearWatches} from './pixiv-watch.js';
import {rememberSites,expireSites,untrackSites,retryAlarm} from './permissions.js';
import {allowed,health,boot,cooling,blocked,resetLimits} from './governor.js';
import {scopedIdentity,historyList,removeHistory,expireHistory} from './journal.js';
initPixivWatch();
let adaptive=true,videoMiB=256;
function cleanupWarning(){
  warning='本机临时文件清理未完成，请在高级设置中重试';
}
async function purge(options={}){
  await ensureDocument();
  const res=await chrome.runtime.sendMessage({target:'offscreen',type:'purge-transfer',...options});
  if(!res?.ok)throw Error('临时文件清理未完成');
}
chrome.permissions.onRemoved.addListener(change=>{
  const {origins}=change;
  if(!origins?.length)return;
  untrackSites(origins).catch(()=>{});
  // 启动时临时授权可能早于队列恢复被撤销。恢复后按站点查找断点，不波及其他来源。
  return ready.then(()=>{
    const ids=[];
    for(const j of jobs.values()){
      if(matchesSite(origins,j.url)||matchesSite(origins,j.page))ids.push(j.id);
    }
    return purge({origins,ids,abort:true});
  }).catch(cleanupWarning);
});
function jobPrefs(o,msg){
  return {scope:o.historyScope,catalogDetails:o.catalogDetails,ignoreHistory:msg.ignoreHistory===true,
    naming:o.naming,subfolders:o.subfolders,createdAt:Date.now(),maxVideoMiB:o.maxVideoMiB};
}
function coolJob(j,ms){
  const until=blocked(j,ms);
  setTimeout(schedule,Math.min(2147483646,until-Date.now()+60));
  j.limited=(j.limited||0)+1;
  if(j.limited>j.retries)return finish(j,'failed','HTTP 429，站点持续限流，请等待 '+Math.ceil((until-Date.now())/1000)+' 秒后重试');
  return requeue(j);
}
function report(){
  const s=summary();
  if(privateUI||s.privateDone)return {ok:true,summary:s,rows:[],private:true};
  const rows=[];
  for(const j of jobs.values()){
    if(j.privateMode)continue;
    const {id,batch,state,index,total,mediaKind,original,strict,actualWidth,actualHeight,bytes,resumedBytes,
      historySkipped,error,workId,pixivId,postId,kind}=j;
    rows.push({id,batch,state,index,total,kind:mediaKind||kind||'image',original,strict,actualWidth,actualHeight,
      bytes,resumedBytes,historySkipped,error,work:workId||pixivId||postId||'',name:j.name||j.title,
      held:!!j.held,activeVideo:currentVideo.has(id),transfer:transfers.get(currentVideo.get(id)),
      fallback:fellBack(j),retryAfter:Math.ceil(cooling(j)/1000),attempt:j.attempt||0,
      verified:!!(j.original&&j.width===actualWidth&&j.height===actualHeight),upgraded:jobs.get(j.upgradeId)?.state==='done'});
  }
  return {ok:true,summary:s,rows};
}

const jobs = new Map();
let privateSummary=null,pruning=false;
const live = new Set();
const urlLocks = new Map();
// 扩展页与服务工作线程可以访问偏好。注入网页的勾选/扫描代码只通过受检消息通信。
async function restrictStorage(){
  try{
    await Promise.all(['local','sync','session'].map(k=>chrome.storage[k].setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'})));
  }catch{warning='未能限制网页脚本读取本机偏好，请重新加载扩展';}
}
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
    const {bytes,actualWidth,actualHeight,original,width,height}=j;
    return {id,workId,batch,kind,state,total,title,index,directory,privateMode,bytes,actualWidth,actualHeight,original,width,height};
  }
  return j;
}
let paused=false,historyEnabled=false,resumeEnabled=false,privateUI=false;
const transfers=new Map(), currentVideo=new Map();
let videoPrefs={};
const historyAlarm='expire-download-history';
async function historyPolicy(opts){
  const days=opts.historyEnabled&&opts.historyDays;
  if(!days){await chrome.alarms.clear(historyAlarm);return;}
  if(!await chrome.alarms.get(historyAlarm))await chrome.alarms.create(historyAlarm,{periodInMinutes:360});
  await expireHistory(days);
}
const offline=()=>globalThis.navigator?.onLine===false;
let writing=Promise.resolve();
function saveInOrder(task){
  const run=writing.then(task,task);
  writing=run.catch(()=>{});
  return run;
}
const persist=(...rows)=>{
  // 串行提交状态快照，避免延迟写入覆盖下一步的完成或取消状态。
  const copies=rows.map(j=>{
    if(j.resume&&!j.expires)j.expires=Date.now()+retention;
    j.recoverable=!!j.resume&&eligible(j);
    return {...j};
  });
  return saveInOrder(async()=>{
    await storage.set(Object.fromEntries(copies.map(j=>[key(j),stored(j)])));
    try{
      for(const j of copies){
        if(!resumeEnabled)j.resume=false;
        if(!historyEnabled)j.history=false;
      }
      await checkpoint(copies);
    }catch{warning='本机记录写入失败，部分任务可能无法恢复或去重';}
  });
};

function showProgress(s){
  let speed=0,seconds=0,unknown=false;
  for(const data of transfers.values()){
    if(!data.speed||Date.now()-data.time>3500){unknown=true;continue;}
    speed+=data.speed;
    if(data.total>data.bytes)seconds=Math.max(seconds,(data.total-data.bytes)/data.speed);
    else unknown=true;
  }
  s.transferring=transfers.size;
  s.bytesPerSecond=speed;
  s.etaSeconds=unknown||!seconds?null:Math.ceil(seconds);
}

function planFor(opts,target){
  return {history:!target.privateMode&&historyEnabled&&opts.historyEnabled===true,
    resume:!target.privateMode&&resumeEnabled&&opts.resumeEnabled===true};
}
async function syncPrefs(){
  const [opts,place]=await Promise.all([loadSettings({requireLocal:true}),loadLocation()]);
  historyEnabled=!!opts.historyEnabled;
  resumeEnabled=!!opts.resumeEnabled;
  privateUI=!!place.privateMode;
  limit=opts.concurrency;
  adaptive=opts.adaptive;videoMiB=opts.maxVideoMiB;
  videoPrefs={audioLanguage:opts.audioLanguage,streamHeight:opts.streamHeight,rateKiB:opts.rateKiB};
  historyPolicy(opts).catch(()=>{warning='下载历史自动清理暂不可用，请手动核对。';});
  for(const j of jobs.values()){
    if(!historyEnabled){j.history=false;delete j.historyKey;}
    if(!resumeEnabled){j.resume=false;j.recoverable=false;}
  }
  if(!historyEnabled||!resumeEnabled){
    await saveInOrder(()=>forget(!historyEnabled,!resumeEnabled)).catch(()=>{warning='本机记录清理未完成，请在设置中重试';});
  }
}
function networkChanged(){
  if(!offline())schedule();
}
globalThis.addEventListener?.('online',networkChanged);

let artistController=null, artistInfo=null;
let creating, nextRule = 1, limit = 4, ticking = false, warning = '';
const sendOffscreen = (type,url,expected) => chrome.runtime.sendMessage({target:'offscreen', type, url, expected});
const release = url => url && sendOffscreen('release',url).catch(()=>{});

async function ensureDocument() {
  if (!creating) creating = (async()=>{
    const contexts = await chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']});
    if (!contexts.length) await chrome.offscreen.createDocument({
      url:'offscreen.html', reasons:['BLOBS','WORKERS'], justification:'检查媒体格式并生成临时预览和下载链接'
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
  const playlist=media.stream||/\.(m3u8|mpd)$/i.test(new URL(url).pathname);
  if(playlist)policy.referrer='';
  if((media.imported||xPage(source)||media.video&&new URL(url).origin!==source)&&
     !await chrome.permissions.contains({origins:[pattern(new URL(url).origin)]}))
    return {ok:false,error:'该媒体站点未授权或已撤销，请重新授权',permission:true,retryable:false};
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
    const authorized=playlist||media.imported?'':await loginFor(source,privateMode);
    signal?.throwIfAborted();
    if(media.video)Object.assign(media,videoPrefs,{transferPaused:!!(media.transfer&&paused)});
    const id=signal?crypto.randomUUID():null;
    const cancel=()=>chrome.runtime.sendMessage({target:'offscreen',type:'cancel-preview',id}).catch(()=>{});
    signal?.addEventListener('abort',cancel,{once:true});
    try{
      const result=await chrome.runtime.sendMessage({target:'offscreen',type:'fetch',url,expected,source,authorized,media,id,privateMode});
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

const hasUpgrade=j=>jobs.has(j.upgradeId)&&jobs.get(j.upgradeId).state!=='cancelled';
function summary(details=false,rows=null) {
  if(!rows&&!jobs.size&&privateSummary&&!artistController)return {...privateSummary,paused,offline:offline(),historyEnabled:historyEnabled&&!privateUI,resumeEnabled:resumeEnabled&&!privateUI};
  const groups=new Map(),busyAuthors=new Set();
  const s = {ok:true,unresolved:0,workCount:0,works:[],queued:0,fetching:0,saving:0,done:0,failed:0,duplicate:0,cancelled:0,fallback:0,
    total:rows?rows.length:jobs.size, warning, errors:[],running:[]};
  Object.assign(s,{paused,offline:offline(),recovered:0,historySkipped:0,notRecoverable:0,
    historyEnabled:historyEnabled&&!privateUI,resumeEnabled:resumeEnabled&&!privateUI});
  if(details)s.fallbacks=[];
  showProgress(s);
  for (const j of rows||jobs.values()) {
    if(j.recovered&&paused&&pending(j))s.recovered++;
    if(j.historySkipped&&j.state==='duplicate')s.historySkipped++;
    if(s.resumeEnabled&&pending(j)&&!j.privateMode&&!j.recoverable)s.notRecoverable++;
    if(j.artistId && pending(j))busyAuthors.add(j.artistId);
    if(j.workId){
      const id=j.batch+':'+j.workId;
      let group=groups.get(id);
      if(!group) {
        group={id:j.workId,name:j.title,done:0,failed:0,cancelled:0,duplicate:0,total:j.kind==='work'?0:j.total};
        groups.set(id,group);
      }
      if(j.kind==='work' && pending(j))s.unresolved++;
      if(['done','failed','cancelled','duplicate'].includes(j.state))group[j.state]++;
    }
    s[j.state==='waiting'?'queued':j.state]++;
    if(j.state==='done'&&fellBack(j)&&jobs.get(j.upgradeId)?.state!=='done'){
      s.fallback++;
      if(details&&!j.privateMode&&!privateUI&&!hasUpgrade(j))
        s.fallbacks.push({id:j.id,name:j.name,width:j.actualWidth||0,height:j.actualHeight||0});
    }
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
  const text = s.pending&&paused?'Ⅱ':artistController?'…':s.pending ? String(s.pending) : s.failed ? '!' : '';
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
  if (state!=='done'){delete j.digest;delete j.historyKey;}
  try {
    await persist(j);
    if(j.resume&&videoJob(j)&&state!=='failed')await purge({ids:[j.id]}).catch(cleanupWarning);
    if(j.directory&&!j.keepReceipt)await removeEntries(['receipt:'+j.id]).catch(cleanupWarning);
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
  const receipt=await readReceipt(j).catch(e=>{j.keepReceipt=true;throw e;});
  delete j.keepReceipt;
  if(receipt){j.filename=receipt;return finish(j,'done');}
  if(receipt===null)throw Error('上次保存的文件已移动或更改，请核对后重试');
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

function strictSource(url,source,isVideo){
  if(!xPage(source)||isVideo)return url;
  const u=new URL(url);
  if(u.origin!=='https://pbs.twimg.com'||!u.pathname.startsWith('/media/'))
    throw Error('此项无法确认 X 原图，请重新扫描');
  if(/\.(?:jpe?g|png|webp|gif)(?::\w+)?$/i.test(u.pathname)&&!u.searchParams.has('format')){
    u.pathname=u.pathname.replace(/:\w+$/,'')+':orig';
    u.searchParams.delete('name');
  }else u.searchParams.set('name','orig');
  return u.href;
}
const fellBack=j=>!!(j.fellBack||(j.used&&j.used!==j.url));
async function alreadySaved(j,k){
  if(!j.history||!historyEnabled||!k||j.privateMode)return false;
  // 只复用已经成功的记录。另一个同键任务正在保存时，让后来的任务等待结果。
  k=await scopedIdentity(j,k);
  const found=!j.ignoreHistory&&await known(k,j.scope==='smart').catch(()=>false);
  if(!j.history||!historyEnabled)return false;
  if(found){
    j.historySkipped=true;
    await finish(j,'duplicate');
    return true;
  }
  const owner=Array.from(jobs.values()).find(other=>other!==j&&(!j.ignoreHistory||j.batch===other.batch)&&other.historyKey===k&&!fellBack(other)&&
    (live.has(other.id)&&['done','fetching','saving'].includes(other.state)));
  if(owner){
    if(owner.state==='done'){
      j.historySkipped=owner.batch!==j.batch;
      await finish(j,'duplicate');
    }else{
      if(j.blob)await release(j.blob);
      delete j.blob;
      j.state='waiting';j.sameAs=owner.id;
      live.delete(j.id);
      await persist(j);
      schedule();
    }
    return true;
  }
  j.historyKey=k;
  return false;
}
async function processJob(j) {
  j.state='fetching';
  delete j.historySkipped;
  if(j.keepReceipt){
    const receipt=await readReceipt(j);
    if(receipt){
      j.filename=receipt;
      delete j.keepReceipt;
      return finish(j,'done');
    }
    // 用户主动重试且已确定旧回执失效，才允许再次写入。
    if(receipt===null)await removeEntries(['receipt:'+j.id]);
    delete j.keepReceipt;
  }
  delete j.used;
  delete j.fellBack;
  delete j.historyKey;
  await persist(j);
  if(j.missing||j.refreshPage){
    const id=j.workId||j.pixivId;
    const page=j.pixivNumber||j.index;
    const updated=await pagesFor(id,true,!!j.missing);
    const entry=updated[page-1];
    if(!entry?.url)throw new Error('P'+page+' 仍无可确认的原图');
    Object.assign(j,{url:entry.url,width:entry.width,height:entry.height,missing:false,refreshPage:false});
    await persist(j);
  }
  const keyBefore=j.history&&historyEnabled?await identity(j):'';
  const confirmPixels=keyBefore&&j.strict&&!j.original&&!videoJob(j)&&(j.minWidth||j.minHeight);
  if(keyBefore&&!confirmPixels&&await alreadySaved(j,keyBefore))return;
  const video=videoJob(j);
  const media={
    stream:j.stream,imported:j.imported,maxVideoMiB:j.maxVideoMiB||videoMiB,
    video,motionVideo:j.motionVideo,animation:j.mediaKind==='animation',
    mediaKinds:j.mediaKinds,digest:!!(j.dedupe||j.history&&(!keyBefore||j.scope==='smart'&&j.directory)),
    minWidth:!video&&j.strict?j.minWidth:0,minHeight:!video&&j.strict?j.minHeight:0
  };
  let img;
  const errors=[];
  const mainOnly=j.original||j.strict||j.originalOnly;
  for(const url of (mainOnly?[j.url]:[j.url,...j.alternatives])){
    if(img?.status===403){
      // X 可能仅拒绝原尺寸。仅允许同一公开媒体已列出的其他尺寸，不跨来源或文件。
      if(video||!xPage(j.page))break;
      try{
        if(strictSource(url,j.page,false)!==strictSource(j.url,j.page,false))break;
      }catch{break;}
    }
    for(let attempt=0;attempt<=j.retries;attempt++){
      j.attempt=attempt+1;
      if(attempt)await wait(700*2**(attempt-1));
      if(offline()){img={ok:false,retryable:true};break;}
      media.measure=!video;
      media.resumeId=j.resume&&j.recoverable&&j.url===url?j.id:undefined;
      media.expires=j.expires;
      media.transfer=crypto.randomUUID();
      transfers.set(media.transfer,{time:Date.now()});
      if(video)currentVideo.set(j.id,media.transfer);
      try{
        img=await retrieve(url,j.page,j.original?{width:j.width,height:j.height}:null,j.privateMode,media);
      }catch(e){img={ok:false,error:e.message,retryable:true};}
      finally{transfers.delete(media.transfer);if(video)currentVideo.delete(j.id);}
      if(img?.cancelled)return finish(j,'cancelled');
      if(img?.status===429||img?.retryAfter){
        return coolJob(j,img.retryAfter);
      }
      if(adaptive&&(img?.ok||img?.retryable))health(j,!!img?.ok,limit);
      if(img?.ok||!img?.retryable||offline())break;
    }
    if(img?.ok){j.used=url;break;}
    if(offline())return requeue(j);
    errors.push(img?.error||'没有收到抓取结果');
    if(img?.permission||img?.cancelled||img?.status===401)break;
  }
  if(!img?.ok)return finish(j,'failed',(mainOnly?'未保存原始文件 · ':'')+[...new Set(errors)].join(' / '));
  j.blob=img.url;
  delete j.content;
  if(j.history&&j.scope==='smart'&&j.directory&&!video&&img.digest)j.content=img.digest;
  j.bytes=img.bytes||img.size||0;
  j.reused=!!img.reused;j.stream=img.stream||j.stream;
  j.resumedBytes=img.resumedBytes||0;
  j.actualWidth=img.width||0;
  j.actualHeight=img.height||0;
  if(j.used!==j.url)delete j.historyKey;
  if(confirmPixels&&await alreadySaved(j,keyBefore))return;
  if(j.used===j.url&&!keyBefore&&img.digest&&await alreadySaved(j,'b:'+img.digest))return;
  if (j.dedupe && img.digest) {
    const same = Array.from(jobs.values()).find(other=>other.batch===j.batch && other.digest===img.digest);
    if (same) {
      // 等待首份文件落盘。若首份保存失败，重复项可以接替保存。
      await release(j.blob);
      delete j.blob;
      j.sameAs=same.id;
      j.sameBytes=true;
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
    totals.fallbacks=[];totals.transferring=0;totals.bytesPerSecond=0;totals.etaSeconds=null;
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
      // 字节相同即去重，等待首选地址的任务则不能把回退文件视为原件。
      j.state=original?.state==='done'&&(j.sameBytes||!fellBack(original))?'duplicate':'queued';
      delete j.sameBytes;
      if(j.state==='duplicate'&&j.batch!==original.batch)j.historySkipped=true;
      delete j.sameAs;
      persist(j).catch(()=>{warning='状态保存失败';});
    }
    if(paused||offline()){badge();prunePrivate();return;}
    let resolving=[...live].some(id=>jobs.get(id)?.kind==='work');
    let videoBusy=[...live].some(id=>videoJob(jobs.get(id)));
    for (const j of jobs.values()) {
      if (live.size>=limit) break;
      if (j.state!=='queued'||j.held||!allowed(j,live,jobs,adaptive)) continue;
      if (j.kind==='work' && resolving) continue;
      // 每次只保存一个视频，排队中的其他视频不占用图片并发名额。
      if (videoJob(j)) {
        if(videoBusy)continue;
        videoBusy=true;
      }
      live.add(j.id);
      if (j.kind==='work') resolving=true;
      (j.kind==='work'? expandWork(j) : processJob(j)).catch(e=>interrupted(j,e));
    }
    badge();
    prunePrivate();
  });
}

// 同一会话的工作者重启沿用会话状态。仅当缺失对应会话任务时，
// 将本机保存的未完成文件以待确认状态恢复，启动扩展不会自动访问原站。
async function restoreCheckpoints(){
  if(!resumeEnabled)return true;
  const rows=await pendingRows().catch(()=>null);
  if(!rows){
    warning='恢复库暂时不可读，已保留断点和保存目录，请重新加载扩展后重试';
    return false;
  }
  const imported=[];
  for(const j of rows){
    if(jobs.has(j.id))continue;
    if(!historyEnabled){j.history=false;delete j.historyKey;}
    if(j.state==='saving'){
      // 落盘确认优先于再次下载。缺少回执时不擅自重复写入。
      if(j.directory){
        let receipt;
        try{receipt=await readReceipt(j);}
        catch{
          // 文件暂不可读时仍显示任务，用户可重新授权后核验。保留原回执以便下次启动复查。
          j.keepReceipt=true;
        }
        if(receipt){j.filename=receipt;j.state='done';}
        else j.state='failed';
      }else if(!j.downloadId)j.state='failed';
    }
    if(j.state==='failed')j.error=j.keepReceipt?'暂时无法核对保存结果，已保留回执，请检查目录权限后重试':
      '上次下载未完成或无法确认写入结果，请核对后重试';
    if(j.state==='queued'){
      paused=true;
      j.recovered=true;
    }
    if(j.original&&(j.workId||j.pixivId)&&j.state!=='done')j.refreshPage=true;
    imported.push(j);
  }
  if(!imported.length)return true;
  if(paused)await storage.set({queuePaused:true});
  await persist(...imported);
  for(const j of imported){
    jobs.set(j.id,j);
    if(j.state==='saving')live.add(j.id);
  }
  return true;
}
async function requeue(j){
  j.state='queued';
  delete j.historyKey;
  await persist(j);
  live.delete(j.id);
  schedule();
}
function interrupted(j,e){
  // 等待作品清单时用户可能取消了任务，迟到的限流或离线错误不能把任务重新入队。
  if(jobs.get(j.id)!==j||!pending(j))return;
  if(e.status===429)return coolJob(j,e.retryAfter);
  if(offline()&&j.state==='fetching'&&!j.blob)
    return requeue(j).catch(err=>finish(j,'failed',err.message));
  return finish(j,'failed',e.message);
}
async function controlQueue(stop){
  paused=stop;
  await storage.set({queuePaused:paused});
  if(currentVideo.size){
    const res=await chrome.runtime.sendMessage({target:'offscreen',type:'transfer-pause',paused}).catch(()=>null);
    if(!res?.ok&&currentVideo.size)warning='视频暂停状态暂无法确认，请查看传输进度';
  }
  if(!paused){
    const confirmed=[];
    for(const j of jobs.values())if(j.recovered){delete j.recovered;confirmed.push(j);}
    if(confirmed.length)await persist(...confirmed);
  }
  schedule();badge();
  return {ok:true,paused,count:summary().pending};
}
async function retryOriginal(id){
  const rows=[];
  for(const j of jobs.values()){
    if(j.privateMode||j.state!=='done'||!fellBack(j)||id&&id!==j.id||hasUpgrade(j))continue;
    const copy={...j,id:crypto.randomUUID(),batch:crypto.randomUUID(),originalOnly:true,alternatives:[],state:'queued'};
    for(const k of ['used','fellBack','downloadId','filename','error','digest','upgradeId','actualWidth','actualHeight','historyKey'])delete copy[k];
    copy.url=strictSource(copy.url,copy.page,videoJob(copy));
    rows.push([j,copy]);
  }
  if(!rows.length)throw Error('没有可补下的回退项');
  for(const [j,copy] of rows)j.upgradeId=copy.id;
  try{await persist(...rows.flat());}catch(e){for(const [j] of rows)delete j.upgradeId;throw e;}
  for(const [,copy] of rows)jobs.set(copy.id,copy);
  schedule();
  return {ok:true,count:rows.length};
}

let restoring=true;
const grantWarning='临时授权未移除，请在高级设置检查';
async function endGrants(now=false){
  try{
    await expireSites(now);
    if(warning===grantWarning)warning='';
  }catch(e){
    if(!warning)warning=grantWarning;
    throw e;
  }
}
async function restore() {
  const rules = await dnr.getSessionRules();
  const obsolete=rules.filter(r=>r.id<1900000000);
  if (obsolete.length) await dnr.updateSessionRules({removeRuleIds:obsolete.map(r=>r.id)});
  await endGrants().catch(()=>{});
  await loadUi();
  await syncPrefs();
  const saved=await storage.get(null);
  boot(saved.governor,schedule);
  paused=!!saved.queuePaused;
  const stale=Object.keys(saved).filter(k=>k.startsWith('tool:')&&!(saved[k]?.at>Date.now()-600000));
  if(stale.length)await storage.remove(stale);
  const {artistDraft}=await chrome.storage.local.get('artistDraft');
  if(artistDraft&&(!resumeEnabled||privateUI||artistDraft.until<Date.now()))await chrome.storage.local.remove('artistDraft');
  for (const [id,j] of Object.entries(saved)) {
    if (!id.startsWith('job:')) continue;
    if(!historyEnabled){j.history=false;delete j.historyKey;}
    if(!resumeEnabled)j.resume=false;
    if(j.recovered&&paused===false)delete j.recovered;
    jobs.set(j.id,j);
    if (j.state==='fetching') j.state='queued';
    if (j.state==='saving') live.add(j.id);
  }
  const queueRead=await restoreCheckpoints();
  for(const j of jobs.values())j.recoverable=!!j.resume&&eligible(j);
  // 未读到完整队列时，不能仅凭会话中的任务判断哪些断点和目录已失效。
  if(queueRead){
    await purge({keepIds:[...jobs.values()].filter(j=>j.recoverable).map(j=>j.id)}).catch(cleanupWarning);
    const keep=new Set();
    for(const j of jobs.values()){
      if(j.directory)keep.add('batch:'+j.directory);
      if((j.state==='saving'||j.keepReceipt)&&j.directory)keep.add('receipt:'+j.id);
    }
    for(const k of Object.keys(saved)){
      if(k.startsWith('choice:')){
        const id=k.slice(7);
        for(const prefix of ['batch:','hint:','selection:'])keep.add(prefix+id);
      }
    }
    await collectLocations(keep).catch(cleanupWarning);
  }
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
const ready = restrictStorage().then(restore).catch(e=>{warning='队列恢复失败：'+e.message; console.error(warning);});
let mutating=Promise.resolve(),prefsReady=Promise.resolve();
chrome.storage.onChanged.addListener((changes,area)=>{
  if(area!=='local'||!['historyEnabled','resumeEnabled','locationRevision','preferences'].some(k=>changes[k]))return;
  prefsReady=prefsReady.then(()=>ready).then(syncPrefs).then(async()=>{
    if(changes.resumeEnabled&&!resumeEnabled){await chrome.storage.local.remove('artistDraft');await purge();}
    if(changes.locationRevision&&privateUI){
      await chrome.storage.local.remove(['artistDraft','pixivProCheckpoint']);
      await clearWatches();
      await purge();
    }
  }).catch(()=>{warning='设置更新失败，请重新打开设置保存';});
});
function serialize(fn) {
  mutating=mutating.then(fn,fn);
  return mutating;
}
async function clear() {
  if (summary().pending) throw new Error('仍有进行中的任务');
  const old=[...jobs.values()];
  // 先确认磁盘清理完成，失败时仍可在原队列上重复操作。
  if(old.some(j=>j.resume))await purge({ids:old.map(j=>j.id)});
  await saveInOrder(()=>removeRows(old.filter(j=>j.resume).map(j=>j.id)));
  await storage.remove(old.map(key));
  jobs.clear();
  privateSummary=null;
  if(!artistController)artistInfo=null;
  warning='';
  const handles=old.filter(j=>j.directory);
  await removeEntries([...new Set(handles.map(j=>'batch:'+j.directory)),...handles.map(j=>'receipt:'+j.id)]).catch(cleanupWarning);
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
    rows.push({...planFor(opts,target),...jobPrefs(opts,msg),id:crypto.randomUUID(),batch,kind:'work',workId:id,name:id+' · '+name,title:name,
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
  const j={id,scope:work.scope,catalogDetails:work.catalogDetails,ignoreHistory:work.ignoreHistory,naming:work.naming,
    subfolders:work.subfolders,createdAt:work.createdAt,userName:work.userName,owner:work.owner,history:work.history,resume:work.resume,batch:work.batch,workId:work.workId,artistId:work.artistId,kind:'page',title:work.title,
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
  if(work.named||work.catalogDetails||/\{(author|authorId|title)\}/.test(work.naming+work.subfolders))
    Object.assign(work,await resolveNames(work));
  const folder=work.named?pixivPath(work.folder,work):work.folder;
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
  let meta={};
  if((target.named||opts.catalogDetails||/\{(author|authorId|title)\}/.test(opts.naming+opts.subfolders)) && page && valid.every(v=>v.original===true)){
    const u=new URL(page);
    const art=u.origin==='https://www.pixiv.net' && u.pathname.match(/^\/(?:[a-z]{2}(?:-[a-z]+)?\/)?artworks\/([1-9]\d{0,14})\/?$/i);
    if(art){
      const {workId,...names}=await resolveNames({workId:art[1]});
      meta=names;
      if(target.named)folder=pixivPath(folder,{...meta,workId});
    }
  }
  const batch=crypto.randomUUID();
  const strict=(['strict','hd','all','current'].includes(msg.quality)?msg.quality:opts.quality)==='strict';
  const threshold=n=>Math.max(0,Math.min(100000,Math.floor(Number(n)||0)));
  const minWidth=threshold(msg.minWidth??opts.minWidth),minHeight=threshold(msg.minHeight??opts.minHeight);
  const signed=(await storage.get('signedOrigin')).signedOrigin;
  const rows=valid.map((v,i)=>{
    let url=webUrl(v.url);
    // 登录例外只按扫描时的顶层页面判断，不接受跨域子框架声明的来源。
    const origin=msg.imported?new URL(url).origin+'/':page;
    const original=v.original===true;
    const mediaKind=supportedKinds.includes(v.kind)?v.kind:'image';
    const motionVideo=mediaKind==='animation' && v.motionVideo===true;
    if(original && mediaKind!=='image')throw Error('原图类别无效，请重新扫描');
    if (original && (!Number.isSafeInteger(v.width) || !Number.isSafeInteger(v.height) || v.width<=0 || v.height<=0)) {
      throw new Error('原图尺寸无效，请重新扫描');
    }
    if(strict)url=strictSource(url,origin,mediaKind==='video'||motionVideo);
    const pix=original&&new URL(url).pathname.match(/\/(\d+)_p(\d+)\.[a-z0-9]+$/i);
    const alternatives=original||strict ? [] : [...new Set((v.alternatives||[]).map(webUrl).filter(u=>u && u!==url))].slice(0,2);
    const x=xPage(origin);
    return {...planFor(opts,target),...jobPrefs(opts,msg),...meta,imported:!!msg.imported,
      ...x?{authorName:/^[a-z0-9_]{1,15}$/i.test(v.authorName||'')?v.authorName:'',
        postId:/^\d{1,22}$/.test(v.postId)?String(v.postId):'',mediaIndex:threshold(v.mediaIndex),publishedAt:Number(v.publishedAt)||0}:{},
      stream:['hls','dash'].includes(v.stream)?v.stream:undefined,id:crypto.randomUUID(),batch,url,alternatives,original,mediaKind,mediaKinds,motionVideo,
      ...pix?{pixivId:pix[1],pixivNumber:Number(pix[2])+1}:{},
      noRecovery:!!(signed&&page&&new URL(page).origin===signed),strict,minWidth,minHeight,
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
  if(redirect){
    // 旧式回执只有相对路径。换了实际目录时不能用新目录的同名文件证明旧任务成功。
    const moved=rows.filter(j=>j.keepReceipt&&j.directory!==redirect.target.directory);
    if(moved.length)await removeEntries(moved.map(j=>'receipt:'+j.id));
    for(const j of moved)delete j.keepReceipt;
  }
  for (const j of rows) {
    if(redirect)j.directory=redirect.target.directory;
    if(j.kind==='work'){
      if(!retry)live.delete(j.id);
      else j.reload=true;
    }
    j.state=retry ? 'queued':'cancelled';
    delete j.limited;
    delete j.held;
    delete j.chooseAgain;
    delete j.recovered;
    delete j.downloadId;
    delete j.sameAs;
    delete j.sameBytes;
    delete j.error;
  }
  if(rows.length)await persist(...rows);
  if(!retry&&rows.length)await purge({ids:rows.map(j=>j.id)}).catch(cleanupWarning);
  if(!retry&&paused&&!summary().pending)return controlQueue(false);
  schedule();
  return {ok:true,count:rows.length};
}

// 画师全部作品独立于弹窗的存活时间。清单读取未完成时不提交半份批次。
async function downloadAuthor(raw,settings,target,ignoreHistory){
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
    const canSave=settings.resumeEnabled&&!target.privateMode;
    const saved=canSave?(await chrome.storage.local.get('artistDraft')).artistDraft:null;
    const draft=saved?.author===author&&saved.until>Date.now()?saved:null;
    ctx.ids=draft?.ids||await authorIds(ctx,signal);
    if(draft){info.animated=draft.animated;info.missing=draft.missing;}
    info.total=ctx.ids.length;
    if(!info.total)throw Error('未找到可访问的插画或漫画');
    const items=draft?.items||[];
    const last=Math.ceil(info.total/authorSize);
    for(let n=draft?.next||1;n<=last;n++){
      info.message='画师 '+author+' · 读取清单 '+n+' / '+last+' 页 · 共 '+info.total+' 部';
      if(n>1)await pause(850,signal);
      const part=await readList(ctx,n,signal);
      info.animated+=part.animated.length;
      info.missing+=part.missing;
      info.processed=Math.min(n*authorSize,info.total);
      items.push(...part.items);
      if(canSave&&resumeEnabled&&!privateUI){
        const artistDraft={author,ids:ctx.ids,next:n+1,items:items.map(({workId,url,owner})=>({workId,url,owner})),
          missing:info.missing,animated:info.animated,until:Date.now()+retention};
        await chrome.storage.local.set({artistDraft}).catch(()=>{warning='画师清单过大，无法完整记录断点';});
      }
    }
    if(!items.length)throw Error('没有可下载的静态作品，请检查访问权限');
    const result=await serialize(async()=>{
      signal.throwIfAborted();
      limit=settings.concurrency;
      return enqueueWorks({pageUrl:raw,wholeAuthor:author,items,ignoreHistory},settings,target);
    });
    if(canSave)await chrome.storage.local.remove('artistDraft').catch(()=>{});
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
  const result=msg.type==='download-author' ? await downloadAuthor(msg.pageUrl,opts,target,msg.ignoreHistory) :
    await serialize(()=>enqueue(msg,opts,target));
  if(target.privateMode&&result.queued){
    const ctx=listContext(msg.pageUrl);
    const tab=request.fromWeb??msg.tabId;
    if(ctx&&Number.isInteger(tab))await clearPrivateSelection(basketKey(tab,ctx),tab,ctx.key).catch(()=>{warning='请关闭原网页以清除勾选';});
  }
  return {...result,location:target.label};
}
const messages=new Set(['job-control','report','tool-media','temporary-grants','expire-grants','history-list','remove-history','transfer-stats','purge-cache','pause-queue','resume-queue','retry-original','clear-history','storage-stats','clear-activity','finish-choice','pixiv-picker','download-author','stop-author','work-pages','enqueue','status','retry','cancel','clear','preview','probe-kind','release-preview']);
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
  await prefsReady;
  if (msg.type==='status') return summary(msg.details);
  if (restoring) throw new Error(warning);
  if(msg.type==='temporary-grants')return serialize(()=>rememberSites(msg.origins));
  if(msg.type==='expire-grants'){await endGrants(true);return {ok:true};}
  if(msg.type==='report')return report();
  if(msg.type==='job-control')return serialize(async()=>{
    const j=jobs.get(msg.id);
    if(!j||privateUI||j.privateMode)throw Error('任务不可用');
    if(msg.action==='cancel'&&currentVideo.has(j.id)){
      const result=await chrome.runtime.sendMessage({target:'offscreen',type:'transfer-cancel',id:currentVideo.get(j.id)});
      if(!result?.cancelled)throw Error('当前文件已结束读取或尚未连接，请刷新状态');
      return {ok:true};
    }
    if(!['queued','waiting'].includes(j.state))throw Error('任务状态已更新，请重新选择');
    if(msg.action==='cancel'){
      delete j.held;
      await finish(j,'cancelled');
    }else if(['hold','start'].includes(msg.action)&&j.state==='queued'){
      if(msg.action==='hold')j.held=true;else delete j.held;
      await persist(j);schedule();
    }else throw Error('请重新选择任务');
    return {ok:true};
  });
  if(msg.type==='history-list'){
    await writing;return {ok:true,rows:historyEnabled&&!privateUI?await historyList():[],enabled:historyEnabled&&!privateUI};
  }
  if(msg.type==='remove-history')return serialize(async()=>{
    if(summary().pending||privateUI)throw Error('请先结束下载并退出无痕模式');
    const keys=new Set(msg.keys);
    await saveInOrder(()=>removeHistory([...keys]));
    const changed=[...jobs.values()].filter(j=>keys.has(j.historyKey));
    for(const j of changed)delete j.historyKey;
    if(changed.length)await persist(...changed);
    return {ok:true};
  });
  if(msg.type==='transfer-stats'){await ensureDocument();return chrome.runtime.sendMessage({target:'offscreen',type:'transfer-stats'});}
  if(msg.type==='purge-cache'){
    if(summary().pending||live.size||previews)throw Error('请先结束所有传输');
    await purge();return {ok:true};
  }
  if(msg.type==='pause-queue'||msg.type==='resume-queue')return serialize(()=>controlQueue(msg.type==='pause-queue'));
  if(msg.type==='retry-original'&&privateUI)throw Error('无痕模式不使用此前的回退记录');
  if(msg.type==='retry-original')return serialize(()=>retryOriginal(msg.id));
  if(msg.type==='storage-stats'){
    await writing;
    return {ok:true,...await counts()};
  }
  if(msg.type==='clear-history'){
    if(!sender.url.startsWith(chrome.runtime.getURL('options.html')))throw Error('请从设置页操作');
    return serialize(async()=>{
      if(summary().pending||live.size||artistController)throw Error('请等待下载结束再清除历史');
      await saveInOrder(()=>forget(true,false));
      const changed=[...jobs.values()].filter(j=>j.historyKey);
      for(const j of changed)delete j.historyKey;
      if(changed.length)await persist(...changed);
      return {ok:true};
    });
  }
  if(msg.type==='clear-activity'){
    if(!sender.url.startsWith(chrome.runtime.getURL('options.html')))throw Error('请从设置页操作');
    return serialize(async()=>{
      if(artistController||summary().pending||live.size)throw Error('请等待当前下载完成，再清理记录');
      await assertCanClearActivity();
      await purge();await endGrants(true);resetLimits();
      await clearActivity();
      await clear();
      await saveInOrder(()=>forget(true,true));
      await controlQueue(false);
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
  if(msg.type==='tool-media'){
    if(!sender.url.startsWith(chrome.runtime.getURL('center.html')))throw Error('请从工具页操作');
    const url=webUrl(msg.url),page=webUrl(msg.pageUrl);
    if(!url||!page)throw Error('媒体网址无效');
    const video=msg.kind==='video'||msg.motionVideo===true;
    const expected=msg.original?{width:Number(msg.width),height:Number(msg.height)}:null;
    return retrieve(url,page,expected,privateUI,{video,animation:msg.kind==='animation',motionVideo:msg.motionVideo,
      stream:msg.stream,maxVideoMiB:videoMiB,measure:!video,digest:false});
  }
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
      const media={video,motionVideo,probe,thumbnail,maxVideoMiB:videoMiB,stream:msg.stream};
      // 图库显示可省去摘要；其他调用方仍按原有协议接收完整文件摘要。
      if(thumbnail||(!video&&msg.digest===false))media.digest=false;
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
  if(sender.id!==chrome.runtime.id)return false;
  if(sender.url===chrome.runtime.getURL('offscreen.html')&&!sender.tab){
    if(msg?.type==='transfer-progress'&&transfers.has(msg.id)){
      transfers.set(msg.id,{time:Date.now(),bytes:msg.bytes,total:msg.total,speed:msg.speed});
    }
    if(msg?.type==='network-change')networkChanged();
    return false;
  }
  if(msg?.target==='offscreen'||!messages.has(msg?.type))return false;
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
  if(restoring)return;
  if(!live.size&&!artistController&&!previews){
    if(paused||![...jobs.values()].some(j=>j.state==='queued'))return;
    networkChanged();
  }
  await chrome.runtime.getPlatformInfo();
  for (const id of live) {
    const job=jobs.get(id);
    if (job?.state==='saving') await reconcile(job).catch(console.error);
  }
},15000);
chrome.runtime.onInstalled.addListener(d=>{
  if (d.reason==='install') chrome.runtime.openOptionsPage().catch(()=>{});
});

const retryGrants=()=>ready.then(()=>endGrants()).catch(()=>{});
chrome.runtime.onStartup.addListener(retryGrants);
chrome.alarms.onAlarm.addListener(alarm=>{
  if(alarm.name===retryAlarm)retryGrants();
  if(alarm.name===historyAlarm)ready.then(()=>loadSettings({requireLocal:true})).then(historyPolicy).catch(()=>{warning='下载历史自动清理未完成';});
});
