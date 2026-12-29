import {readEntry,putEntry,browse,permission,authorize,locationError} from './directory.js';
import {joinPath,siteFromUrl} from './lib.js';
function selectionSummary(items=[]){
  const names={image:'图片',video:'视频',animation:'动图'};
  const tally=Object.keys(names).map(kind=>{
    const count=items.filter(i=>(i.kind||'image')===kind).length;
    return count?names[kind]+' '+count:'';
  }).filter(Boolean);
  return tally.join(' · ');
}
const el=id=>document.getElementById(id);
const id=location.hash.slice(1);
let hint,job,submitting=false;
function note(message,bad=false){
  const node=el('feedback');
  node.hidden=!message;
  node.classList.toggle('bad',bad);
  node.textContent=message;
}
function done(title,desc){
  document.querySelector('main').classList.toggle('finished',title==='已提交下载');
  el('heading').textContent=title;
  el('details').textContent=desc;
  for(const key of ['card','cancel','feedback','explain'])el(key).hidden=true;
  el('close').hidden=false;
  el('close').focus();
}
function lock(value){
  submitting=value;
  for(const key of ['browse','useLast','cancel'])el(key).disabled=value;
}
async function boot(){
  const key='choice:'+id;
  job=(await chrome.storage.session.get(key))[key];
  if(!job)return done('本批次已结束','如需再次下载，请回到图库或网页选择媒体。');
  hint=await readEntry('hint:'+id);
  const {reason,msg,target}=job;
  document.querySelector('main').classList.toggle('private',!!target.privateMode);
  const works=msg.items?.some(w=>w.workId);
  const all=msg.type==='download-author';
  const count=all?'这位画师的全部可访问静态作品':works?msg.items.length+' 部作品，包含所有静态原图':selectionSummary(msg.items);
  el('details').textContent=siteFromUrl(msg.pageUrl)+' · '+count;
  if(reason==='retry'){
    el('heading').textContent='重新授权保存目录';
    el('details').textContent='仅重试原目录下的 '+job.retryIds.length+' 个失败项，其他任务会保留原位置。';
  }else if(reason==='grant'){
    el('heading').textContent='允许扩展写入文件夹';
    el('explain').textContent='可以重新授权固定目录，也可以为本批另选一个位置。不会更改固定目录设置。';
  }
  if(target.privateMode)el('explain').textContent='无痕下载 · 此次选择不会记入上次目录。任务结束后自动清理明细，已保存的文件会保留。';
  const granted=await permission(hint)==='granted';
  el('prompt').textContent=reason==='ask'?'上次使用':'原保存位置';
  el('folder').textContent=hint?.name||'请选择文件夹';
  if(!hint)el('prompt').textContent='保存位置';
  const pixiv=all||works||msg.items?.some(w=>w.original&&msg.pageUrl?.startsWith('https://www.pixiv.net/'));
  const sub=target.named&&pixiv?'画师名 [编号] / 作品名 [编号]':all?'画师编号 / 作品编号':works?'作品编号':'';
  const path=joinPath(target.base?.split('/').join(' / '),sub);
  el('relative').textContent=reason==='retry'?'保留原有子目录和文件名':path?'子目录 · '+path:'直接保存到所选文件夹';
  el('useLast').hidden=!hint;
  el('useLast').textContent=granted?'保存到这里':'授权并下载';
  el('browse').textContent=hint?'浏览其他位置并下载':'浏览并下载';
  el('browse').className=hint?'line':'primary';
  el('card').hidden=false;
}
async function confirm(useLast){
  if(submitting||!job)return;
  lock(true);
  try{
    note('');
    const handle=useLast?await authorize(hint):await browse(hint);
    await putEntry('selection:'+id,handle);
    note(job.msg.type==='download-author'?'正在读取画师的作品清单…':'正在提交本批下载…');
    const res=await chrome.runtime.sendMessage({type:'finish-choice',id});
    if(!res?.ok)throw Error(res?.error||'未能提交，请回到图库核对任务');
    const total=res.queued??res.count??0;
    done('已提交下载',total+' 项将保存到「'+handle.name+'」。可以关闭此页，进度和失败原因可在图库的任务栏查看。');
  }catch(e){
    note(locationError(e),e.name!=='AbortError');
    lock(false);
  }
}
el('browse').onclick=()=>confirm(false);
el('useLast').onclick=()=>confirm(true);
el('close').onclick=()=>window.close();
el('cancel').onclick=async()=>{
  if(submitting)return;
  lock(true);
  try{
    const result=await chrome.runtime.sendMessage({type:'finish-choice',id,cancel:true});
    if(!result?.ok)throw Error(result?.error||'请求已结束');
    done('已取消','本次选择没有提交。');
    window.close();
  }catch(e){note(e.message,true);lock(false);}
};
boot().catch(e=>done('无法取得本批内容',locationError(e)));
