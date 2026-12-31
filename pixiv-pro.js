import {names,kinds,source,matches,parseId,site,detail,readPage,workLink,workKey,validKey,artistKeys,readKeys,stopBatch} from './pixiv-catalog.js';
import {idOk,pause} from './pixiv-list.js';
import {loadLocation,locationLabel} from './directory.js';
import {openMotion,renderMotion} from './pixiv-motion.js';
import {startExport,metadata,runMixed} from './pixiv-export.js';
import {watchKey,listWatch,addWatch,markWatchRead,removeWatch,checkWatch} from './pixiv-watch.js';

const $=id=>document.getElementById(id);
const on=(id,fn)=>$(id).addEventListener('click',fn);
const form=id=>Object.fromEntries(new FormData($(id)));
const element=(name,text='',style='')=>{
  const node=document.createElement(name);
  node.textContent=text;
  node.className=style;
  return node;
};
const key='pixivProCheckpoint',local=chrome.storage.local;
let active='users',ctx=null,rows=[],cursor=1,ended=false,offset=0,filtered=[],snapshot=false,missing=0;
let op=null,privateMode=true,watchOp=null,viewOp=null;
const selected=new Set(),visible=40,seen=new Set(),missed=new Set(),recent=new Set();
const statics=row=>!['ugoira','novel'].includes(row.kind);
const matched=()=>filtered.filter(row=>selected.has(workKey(row)));

function status(message,error=false){
  $('status').textContent=message;
  $('status').parentElement.classList.toggle('error',error);
}
function message(e){
  if(e.name==='AbortError')return '操作已停止，已读取的作品和保存的文件会保留。';
  if(e.name==='TimeoutError')return '连接超时，请稍后再试。';
  if(e.name==='NotAllowedError')return '没有写入权限，请重新选择保存位置。';
  return e.message||'无法完成操作，请稍后再试。';
}
function busy(){
  const locked=!!op;
  for(const control of document.querySelectorAll('#sources button,#query input,#query select,#grid input,#format,#book'))control.disabled=locked;
  $('stop').hidden=!locked;
  for(const id of ['clear','save','next','fresh','all','invert','none','meta','download','enrich','restore','scan','forget','watch','retryWorks','pickNew']){
    $(id).disabled=locked;
  }
  if(locked)return;
  $('watch').disabled=privateMode;
  $('watch').title=privateMode?'无痕模式下不保留订阅':'管理画师新作提醒';
  $('save').disabled=!ctx||privateMode||(!rows.length&&!missed.size);
  $('restore').disabled=!snapshot||privateMode;
  $('forget').hidden=!snapshot||privateMode;
  $('next').disabled=!ctx||ended;
  $('fresh').disabled=!ctx||['artworks','novel'].includes(ctx.type);
  $('retryWorks').disabled=!missed.size;
  $('pickNew').disabled=!filtered.some(r=>recent.has(workKey(r)));
  $('clear').disabled=!ctx;
  $('none').disabled=!selected.size;
  $('all').disabled=$('invert').disabled=!filtered.length;
  $('download').disabled=$('meta').disabled=!matched().length;
}
async function run(fn){
  if(op)return;
  const task=new AbortController();
  op=task;
  busy();
  try{return await fn(task.signal);}
  catch(e){if(op===task)status(message(e),e.name!=='AbortError');}
  finally{if(op===task){op=null;render(false);}}
}
on('stop',()=>op?.abort());
on('settings',()=>chrome.runtime.openOptionsPage());
function setSource(type,q){
  if(!Object.hasOwn(names,type))return;
  if(active!==type)$('q').value='';
  active=type;
  document.querySelectorAll('[data-source]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.source===type)));
  for(const id of ['bookmarks','ranking','following'])$(id).hidden=id!==type;
  $('withNovels').hidden=type!=='users';
  $('novels').checked=false;
  $('q').hidden=['following','ranking'].includes(type);
  $('q').placeholder=({users:'画师编号或 Pixiv 个人主页链接',bookmarks:'收藏者编号或 Pixiv 个人主页链接',
    artworks:'作品编号或链接，多个用空格隔开',novel:'小说编号或链接，多个用空格隔开',search:'搜索作品标签'})[type]||'';
  $('hint').textContent=({users:'按投稿顺序读取插画、漫画和动图。勾选「包含小说」后在图作之后读取小说，读到末页可归档全部可见作品。',bookmarks:'请输入个人主页中的用户编号。查看自己的非公开收藏需要登录 Pixiv。',
    following:'使用浏览器当前 Pixiv 登录状态，仅访问你有权查看的动态。',ranking:'日期留空时显示最新一期。榜单范围以 Pixiv 返回为准。',
    search:'按 Pixiv 标签搜索，更多条件可在下方筛选。',artworks:'每页读取 10 件。动图可在底部选择本机转换格式。',novel:'每页读取 10 篇。可导出 TXT 或纯文本 EPUB。'})[type];
  if(q!==undefined)$('q').value=q;
  $('start').value=1;
}
document.querySelectorAll('[data-source]').forEach(b=>b.addEventListener('click',()=>setSource(b.dataset.source)));
function reset(){
  ctx=null;rows=[];cursor=1;offset=0;missing=0;ended=false;
  seen.clear();selected.clear();missed.clear();recent.clear();
  $('batch').hidden=true;$('batchTitle').textContent=$('batchNote').textContent='';
}
function replaceList(){
  return !selected.size||confirm('开始新清单将替换当前勾选。继续吗？');
}
function addResults(result,front=false,index=0,mark=false){
  const more=[];
  for(const row of result.items){
    const key=workKey(row);
    missed.delete(key);
    if(seen.has(key))continue;
    if(mark)recent.add(key);
    seen.add(key);more.push(row);
  }
  for(const key of result.failures||[])if(!seen.has(key))missed.add(key);
  if(front&&more.length){rows.splice(index,0,...more);offset=0;}
  else rows.push(...more);
  return more.length;
}
function read(mode){
  const query=mode==='first'?{type:active,...form('query')}:null;
  return run(async signal=>{
    const fresh=mode==='fresh',first=mode==='first';
    const temp=first?source(query):fresh?source(ctx):ctx;
    if(!temp)return;
    if(!first&&rows.length>=10000)throw Error('本段已达上限，清空清单后从第 '+cursor+' 页继续。');
    const compare=fresh&&temp.type==='users';
    const count=compare?10000:fresh?20:Number($('span').value)||10000;
    let n=first?Number($('start').value):fresh?1:cursor;
    if(first&&!replaceList())return;
    if(compare){
      status('核对画师当前清单，寻找新增与遗漏的编号…');
      const keys=await artistKeys(temp,signal);
      signal.throwIfAborted();
      temp.ids=keys.filter(key=>!seen.has(key));
      if(!temp.ids.length){recent.clear();status('已核对画师的当前编号，本清单没有缺少可见作品。');return;}
      await pause(480,signal);
    }
    let added=0,previous='',full=true;
    for(let step=0;step<count;step++){
      status((fresh?'检查新作':'正在读取')+' · '+names[temp.type]+' 第 '+n+' 页 · 已新增 '+added+' 件');
      const result=await readPage(temp,n,signal);
      signal.throwIfAborted();
      const token=result.items.map(workKey).join(',');
      if(token&&token===previous)throw Error('站点重复返回同一页，已停止。');
      previous=token;
      if(first&&!step){reset();ctx=temp;}
      if(fresh&&!step)recent.clear();
      const overlap=result.items.length&&result.items.every(row=>seen.has(workKey(row)));
      added+=addResults(result,fresh,added,fresh);
      if(!fresh){
        if(!result.failures)missing+=result.missing;
        cursor=n+1;ended=result.last;
      }
      render(false);
      if(result.stopped){
        status(result.stopped+' · 已保留成功项，请稍后重试漏项'+(!ended?'或继续翻页':''),true);
        return;
      }
      if(result.last||(fresh&&!compare&&overlap)){full=false;break;}
      if(rows.length>=10000){
        status('已达本段上限。请先完成本批，分段读取后续作品。');
        return;
      }
      n++;
      if(step+1<count)await pause(620,signal);
    }
    status((fresh?'查新完成':'读取完成')+' · 新增 '+added+' 件'+(missed.size?' · 待重试 '+missed.size+' 件':'')+
      (missing?' · 累计跳过 '+missing+' 个广告或受限条目':'')+
      (fresh&&full?' · 只检查了前 20 页，可重新读取更多页':!fresh&&!ended?' · 可从第 '+cursor+' 页继续':''),!!missed.size);
    return true;
  });
}
$('query').addEventListener('submit',e=>{e.preventDefault();read('first');});
on('next',()=>read('next'));
on('fresh',()=>read('fresh'));
on('pickNew',()=>{
  selected.clear();
  for(const row of filtered)if(recent.has(workKey(row)))selected.add(workKey(row));
  render(false);
  status('已仅勾选本次查新或补漏中符合筛选条件的新增作品。');
});
on('retryWorks',()=>run(async signal=>{
  const keys=[...missed].slice(0,10);
  status('正在重试 '+keys.length+' 个编号…');
  const result=await readKeys(keys,signal,ctx?.type==='users'?ctx.q:'');
  signal.throwIfAborted();
  for(const key of keys)missed.delete(key);
  recent.clear();
  const count=addResults(result,true,0,true);
  status((result.stopped?result.stopped+' · ':'')+'已补回 '+count+' 件 · 剩余 '+missed.size+' 件',!!missed.size);
}));
on('clear',()=>{
  if(!replaceList())return;
  reset();render();status('已清空当前清单。');
});
on('enrich',()=>run(async signal=>{
  const targets=rows.filter(r=>!r.checked&&(r.bookmarks===null||r.kind==='unknown'||!r.date||!r.ai));
  const segment=targets.slice(0,100);
  let skipped=0;
  for(const [index,row] of segment.entries()){
    status('补全资料 '+(index+1)+' / '+segment.length+' · 正在读取收藏数与标签');
    try{
      const updated=(await detail(row.id,row.kind==='novel',signal)).row;
      Object.assign(row,updated,{thumb:updated.thumb||row.thumb,checked:true});
    }catch(e){
      if(stopBatch(e)||!/权限/.test(e.message))throw e;
      row.checked=true;skipped++;
    }
    if(index+1<segment.length)await pause(620,signal);
  }
  render();
  status('本次已检查 '+segment.length+' 件'+(skipped?'，跳过 '+skipped+' 件受限作品':'')+'。缺失字段不参与对应筛选。');
}));
async function send(msg){
  const result=await chrome.runtime.sendMessage(msg);
  if(!result?.ok)throw Error(result?.error||'无法连接下载队列');
  return result;
}
async function preview(url,large){
  const res=await send({type:'preview',pageUrl:site+'/',url,large,thumbnail:!large});
  try{
    if(!res.url?.startsWith('blob:'+chrome.runtime.getURL('')))throw Error('未获取到本地预览');
    const img=new Image();
    img.alt='';
    img.src=res.url;
    await img.decode();
    return img;
  }finally{chrome.runtime.sendMessage({type:'release-preview',url:res.url}).catch(()=>{});}
}
function putImage(host,blob){
  if(blob instanceof HTMLImageElement){host.replaceChildren(blob);return;}
  const img=new Image(),url=URL.createObjectURL(blob);
  img.onload=img.onerror=()=>URL.revokeObjectURL(url);
  img.alt='';img.src=url;
  host.replaceChildren(img);
}
const waiting=[];
let loading=0;
async function loadCover(host,row){
  try{
    if(!host.isConnected)return;
    if(row.thumb){
      try{
        const image=await preview(row.thumb,false);
        if(host.isConnected)putImage(host,image);
        return;
      }catch{/* 站点小图失效时仅尝试作品清单内受信任的备用图 */}
    }
    if(!host.isConnected||!statics(row))return;
    const cover=await send({type:'work-pages',workId:row.id,cover:true});
    for(const url of new Set([cover.thumb,cover.preview])){
      if(!host.isConnected||!url||url===row.thumb)continue;
      try{
        const image=await preview(url,false);
        row.thumb=url;
        if(host.isConnected)putImage(host,image);
        return;
      }catch{}
    }
  }catch{if(host.isConnected)host.textContent='点击预览';}
}
function drain(){
  while(waiting.length&&loading<3){
    const host=waiting.shift();
    if(!host.isConnected)continue;
    loading++;
    loadCover(host,host.row).finally(()=>{loading--;drain();});
  }
}
const observer=new IntersectionObserver(entries=>{
  for(const entry of entries)if(entry.isIntersecting){
    observer.unobserve(entry.target);
    waiting.push(entry.target);
  }
  drain();
},{rootMargin:'100px'});
function description(row){
  return [row.width&&row.height?row.width+' × '+row.height:'',row.bookmarks!==null?'♥ '+row.bookmarks:'',row.date].filter(Boolean).join(' · ');
}
function card(row){
  const node=element('article'),thumb=element('button','点击预览','thumb');
  thumb.title='预览 '+row.title;
  thumb.row=row;
  thumb.addEventListener('click',()=>view(row));
  const label=element('label'),input=element('input');
  input.type='checkbox';input.value=workKey(row);input.checked=selected.has(workKey(row));
  input.setAttribute('aria-label','选择 '+row.title);
  input.addEventListener('change',()=>{
    if(input.checked)selected.add(workKey(row));else selected.delete(workKey(row));
    totals();
  });
  const tag=element('span',[kinds[row.kind],row.pages>1?row.pages+'P':'',row.ai===2?'AI':''].filter(Boolean).join(' · '),'badge');
  const link=element('a');
  link.href=workLink(row);link.target='_blank';link.rel='noopener noreferrer';link.dataset.icon='external';
  link.title='在 Pixiv 查看作品';link.setAttribute('aria-label',link.title);
  label.title=[row.title,row.userName,description(row),row.tags.join(' ')].join('\n');
  label.append(input,element('strong',row.title),element('small',row.userName||'作品 '+row.id),element('small',description(row)||row.id));
  node.append(thumb,label,tag,link);
  observer.observe(thumb);
  return node;
}
function totals(){
  const rows=matched(),hidden=selected.size-rows.length;
  const count=rows.filter(statics).reduce((n,r)=>n+r.pages,0),motion=rows.filter(r=>r.kind==='ugoira').length,novels=rows.filter(r=>r.kind==='novel').length;
  $('book').hidden=!novels;
  $('format').hidden=!!novels&&!motion;
  $('picked').textContent='已选 '+rows.length+' 件'+(hidden?' · 另有 '+hidden+' 件被筛除':'');
  $('breakdown').textContent=[count?'静态约 '+count+' 页':'',motion?'动图 '+motion+' 件':'',novels?'小说 '+novels+' 篇':'',hidden?'仅下载匹配项':''].filter(Boolean).join(' · ');
  busy();
}
function render(draw=true){
  const f=form('filters'),sort=$('sort').value;
  filtered=rows.filter(row=>matches(row,f));
  if(sort==='date')filtered.sort((a,b)=>b.date.localeCompare(a.date));
  if(sort==='bookmarks'||sort==='pages')filtered.sort((a,b)=>(b[sort]??-1)-(a[sort]??-1));
  if(sort==='size')filtered.sort((a,b)=>b.width*b.height-a.width*a.height);
  if(offset>=filtered.length)offset=0;
  $('range').textContent=ctx?names[ctx.type]+' · '+(ended?'已到末页':'下次第 '+cursor+' 页'):'作品清单';
  $('fresh').textContent=ctx?.type==='users'?'查新补漏':'查新';
  $('fresh').title=ctx?.type==='users'?'与当前画师清单比对，只读出缺少的作品编号。不会重复检查同编号的文件。':'从第一页开始，遇到整页已有作品或超过 20 页时停止。';
  $('pickNew').hidden=!recent.size;
  $('missingWorks').hidden=!missed.size;
  const labels=[...missed].slice(0,6).map(k=>k.startsWith('n')?'小说 '+k.slice(1):k);
  $('missingWorks').querySelector('span').textContent=missed.size?missed.size+' 件未读取 · '+labels.join('、')+(missed.size>6?'…':'')+' · 每次重试最多 10 件':'';
  $('tally').textContent=filtered.length+' 件匹配 / 共 '+rows.length+' 件';
  $('pages').hidden=filtered.length<=visible;
  $('pages').querySelector('span').textContent=(offset+1)+' – '+Math.min(filtered.length,offset+visible)+' / '+filtered.length;
  $('prev').disabled=!offset;
  $('more').disabled=offset+visible>=filtered.length;
  const unknown=rows.filter(r=>!r.checked&&(r.bookmarks===null||!r.date||!r.ai||r.kind==='unknown')).length;
  $('unknown').hidden=!unknown;
  $('unknown').querySelector('span').textContent=unknown+' 件缺少收藏数等资料，暂不参与相应筛选。补全每次最多读取 100 件。';
  $('empty').hidden=!!filtered.length;
  $('empty').querySelector('h2').textContent=ctx?'暂无匹配作品':'从喜欢的作品开始';
  $('empty').querySelector('p').textContent=ctx?'可调整筛选条件，或更换来源及起始页。':'选择来源并读取作品。插画和漫画默认保存全部原图。';
  const screen=filtered.slice(offset,offset+visible);
  const same=$('grid').children.length===screen.length&&screen.every((r,i)=>$('grid').children[i]?.firstChild?.row===r);
  if(draw||!same){
    observer.disconnect();waiting.length=0;
    $('grid').replaceChildren(...screen.map(card));
  }
  for(const el of $('grid').querySelectorAll('input'))el.checked=selected.has(el.value);
  totals();
}
$('filters').addEventListener('submit',e=>e.preventDefault());
$('filters').addEventListener('input',()=>{offset=0;render();});
$('filters').addEventListener('reset',()=>setTimeout(()=>{offset=0;render();},0));
$('sort').addEventListener('change',()=>{offset=0;render();});
for(const id of ['prev','more'])on(id,()=>{
  offset+=id==='prev'?-visible:visible;render();
  $('range').scrollIntoView({block:'start'});
});
for(const action of ['all','none','invert'])on(action,()=>{
  if(action==='none')selected.clear();
  else for(const row of filtered){
    if(action==='invert'&&selected.has(workKey(row)))selected.delete(workKey(row));else selected.add(workKey(row));
  }
  for(const el of $('grid').querySelectorAll('input'))el.checked=selected.has(el.value);
  totals();
});

on('save',()=>run(async signal=>{
  if((await loadLocation()).privateMode)throw Error('无痕模式不保存断点');
  if(!confirm('保存到本机将记录来源、编号、搜索词、作品资料、筛选、待重试编号、格式和剩余勾选，并替换已有断点。不会保存原图链接或正文。继续吗？'))return;
  const checkpoint={v:2,ctx:source(ctx),cursor,ended,missing,missed:[...missed],recent:[...recent],
    book:$('book').value,format:$('format').value,rows:rows.map(({thumb,...r})=>r),filters:form('filters'),selected:[...selected]};
  if(new Blob([JSON.stringify(checkpoint)]).size>4*1024**2)throw Error('清单超过 4 MB，请分段读取后保存断点');
  signal.throwIfAborted();
  await local.set({[key]:checkpoint});
  if((await loadLocation()).privateMode||signal.aborted){await local.remove(key);return;}
  snapshot=true;status('已保存本机断点，含 '+rows.length+' 件作品。下一次从第 '+cursor+' 页继续。');
}));
on('restore',()=>run(async signal=>{
  if(!replaceList()||(await loadLocation()).privateMode)return;
  const saved=(await local.get(key))[key];
  if(![1,2].includes(saved?.v)||!Array.isArray(saved.rows)||!Array.isArray(saved.selected))throw Error('没有可恢复的断点');
  const src=source(saved.ctx);
  const list=saved.rows.filter(r=>idOk(r.id)&&Object.hasOwn(kinds,r.kind)&&Array.isArray(r.tags)).map(r=>({...r,thumb:''}));
  signal.throwIfAborted();
  reset();ctx=src;rows=list;ended=saved.ended;cursor=saved.cursor;missing=saved.missing||0;
  rows.forEach(r=>seen.add(workKey(r)));
  for(let id of saved.selected){
    if(saved.v===1&&ctx.type==='novel')id='n'+id;
    if(seen.has(id))selected.add(id);
  }
  for(const id of saved.missed||[])if(validKey(id)&&!seen.has(id))missed.add(id);
  for(const id of saved.recent||[])if(seen.has(id))recent.add(id);
  for(const k of ['book','format'])if(Array.from($(k).options).some(o=>o.value===saved[k]))$(k).value=saved[k];
  setSource(ctx.type,ctx.q||'');
  for(const [k,v] of Object.entries(ctx)){
    const control=$('query').elements.namedItem(k);
    if(control?.type==='checkbox')control.checked=!!v;
    else if(control)control.value=v;
  }
  for(const control of $('filters').elements)if(control.name)control.value=saved.filters[control.name]||'';
  render();status('已恢复 '+rows.length+' 件，请先核对当前账号和剩余勾选。动态列表可能已变化，可先查新。');
}));
on('forget',()=>run(async()=>{
  await local.remove(key);snapshot=false;status('已移除本机断点，当前清单不变。');
}));
function updateStorage(){
  return Promise.all([loadLocation(),local.getBytesInUse(key)]).then(async([place,size])=>{
    privateMode=!!place.privateMode;
    snapshot=!!size&&!privateMode;
    $('place').textContent=locationLabel(place);
    if(privateMode){
      if(size)await local.remove(key);
      $('watcher').close();$('unread').hidden=true;
    }else await showWatch();
    busy();
  });
}
function clearPrivate(){
  op?.abort();watchOp?.abort();viewOp?.abort();
  for(const d of document.querySelectorAll('dialog[open]'))d.close();
  for(const el of ['artist','q'])$(el).value='';
  $('query').reset();$('filters').reset();$('artists').replaceChildren();
  $('stage').replaceChildren();$('caption').textContent='';$('details').textContent='';
  $('watchNote').textContent='';
  history.replaceState(null,'',location.pathname);
  reset();render();status('已清空工作台的临时清单。');
}
chrome.storage.onChanged.addListener((changes,area)=>{
  if(area!=='local')return;
  if(changes.clearedAt)clearPrivate();
  if(changes.locationRevision||changes.clearedAt||changes[watchKey]||changes[key]){
    updateStorage().then(()=>{
      if(privateMode&&changes.locationRevision)clearPrivate();
    }).catch(()=>status('本机设置暂时不可用',true));
  }
});
async function showWatch(){
  if(privateMode)return;
  const items=await listWatch();
  const unread=items.filter(w=>w.unread).length;
  $('unread').textContent=unread;$('unread').hidden=!unread;
  if(!$('watcher').open)return;
  $('check').disabled=!items.length||!!watchOp;
  $('artists').replaceChildren();
  for(const w of items){
    const row=element('div','','flex');
    const label='画师 '+w.id+' · '+(w.days===1?'每天':'每周')+(w.unread?' · 有新作':'')+(w.failed?' · 上次检查失败':'');
    const open=element('button','查看'),remove=element('button','退订');
    open.onclick=async()=>{
      if(watchOp||!replaceList())return;
      $('watcher').close();
      setSource('users',w.id);
      $('span').value='1';
      if(await read('first')&&ctx?.q===w.id)await markWatchRead(w.id);
    };
    remove.onclick=()=>watchAction(async()=>{await removeWatch(w.id);return '已退订';});
    row.append(element('span',label,'grow'),open,remove);
    $('artists').append(row);
  }
}
async function watchAction(fn){
  if(watchOp||privateMode)return;
  const note=$('watchNote'),task=new AbortController();
  watchOp=task;
  note.textContent='正在检查公开作品…';note.classList.remove('error');
  $('check').disabled=$('subscribe').disabled=true;
  try{note.textContent=await fn(task.signal);}
  catch(e){note.textContent=message(e);note.classList.add('error');}
  finally{watchOp=null;$('subscribe').disabled=false;await showWatch();}
}
on('watch',()=>{
  $('artist').value=active==='users'?parseId($('q').value,true):'';
  $('watchNote').textContent='';
  $('watcher').showModal();
  showWatch();
});
on('subscribe',()=>watchAction(async signal=>{
  const id=parseId($('artist').value.trim(),true);
  if(!id)throw Error('请输入有效的画师编号');
  await addWatch(id,Number($('period').value),signal);
  $('artist').value='';
  return '已添加，出现新作后将在工作台提醒。';
}));
on('check',()=>watchAction(async signal=>{
  await checkWatch(true,signal);
  return '检查结束，请查看列表。';
}));
$('watcher').addEventListener('close',()=>watchOp?.abort());
document.querySelectorAll('.dismiss').forEach(b=>b.onclick=()=>b.closest('dialog').close());

let pages=[],index=0,viewRow=null,previewSeq=0;
const stage=$('stage');
function closeViewer(){
  viewOp?.abort();viewOp=null;viewRow=null;previewSeq++;
  pages=[];stage.replaceChildren();
}
$('viewer').addEventListener('close',closeViewer);
async function showPage(n,original=false){
  if(!viewOp||n<0||n>=pages.length)return;
  const page=pages[n],seq=++previewSeq;
  index=n;
  $('left').disabled=n===0;$('right').disabled=n===pages.length-1;
  $('single').disabled=$('original').disabled=!!page.error;
  $('index').textContent=(n+1)+' / '+pages.length+(page.error?'':' · '+page.width+' × '+page.height);
  stage.textContent='正在加载…';
  try{
    if(page.error)throw Error(page.error);
    const img=await preview(original?page.url:page.preview||page.url,true);
    if(seq===previewSeq){
      if(original&&(img.naturalWidth!==page.width||img.naturalHeight!==page.height))throw Error('预览尺寸与原图不一致');
      putImage(stage,img);
      if(original)$('index').textContent+=' · 原图';
    }
  }catch(e){if(seq===previewSeq)stage.textContent=message(e);}
}
async function view(row){
  if(op||viewOp)return;
  const task=new AbortController(),signal=task.signal;
  viewOp=task;viewRow=row;
  $('caption').textContent=row.title;
  $('details').textContent=[row.userName,description(row),row.tags.map(t=>'#'+t).join(' ')].filter(Boolean).join(' · ');
  $('controls').hidden=true;
  stage.textContent='正在读取作品…';
  $('viewer').showModal();
  try{
    if(row.kind==='ugoira'){
      const progress=text=>{if(!signal.aborted)stage.textContent=text;};
      const motion=await openMotion(row.id,signal,progress);
      const blob=await renderMotion(motion.frames,'webp',signal,progress);
      signal.throwIfAborted();
      putImage(stage,blob);
    }else if(row.kind==='novel'){
      const {text}=await detail(row.id,true,signal);
      signal.throwIfAborted();
      stage.replaceChildren(element('pre',text.replaceAll('[newpage]','\n\n')||'正文不可读'));
    }else{
      const data=await send({type:'work-pages',workId:row.id});
      signal.throwIfAborted();
      pages=data.pages;
      $('controls').hidden=false;
      await showPage(0);
    }
  }catch(e){if(!signal.aborted)stage.textContent=message(e);}
}
on('left',()=>showPage(index-1));
on('right',()=>showPage(index+1));
on('original',()=>showPage(index,true));
$('viewer').addEventListener('keydown',e=>{
  if(e.key==='ArrowLeft')showPage(index-1);
  if(e.key==='ArrowRight')showPage(index+1);
});
on('single',()=>{
  const page=pages[index],row=viewRow;
  if(!page||page.error)return;
  $('viewer').close();
  run(async()=>{
    const result=await send({type:'enqueue',pageUrl:workLink(row),items:[page],quality:'strict',minWidth:0,minHeight:0});
    status(result.choosing?'请在新页面选择保存位置':'已将所选单页原图提交到下载队列。');
  });
});
on('meta',()=>$('exporter').showModal());
document.querySelectorAll('[data-export]').forEach(b=>b.onclick=()=>{
  $('exporter').close();
  run(async signal=>{
    const list=matched(),format=b.dataset.export;
    const save=await startExport(signal);
    await save(metadata(list,format),'Pixiv_'+Date.now()+'.'+format);
    status('已导出 '+list.length+' 件作品的资料。');
  });
});
function batchProgress(state,phase){
  const {queued,existing,choosing,exported,total,failed,reason}=state;
  const processed=queued+existing+exported;
  const stats=[queued?'静态已入队 '+queued:'',existing?'已在队列 '+existing:'',choosing?'待选目录 '+choosing:'',
    exported?'已本地导出 '+exported:'',failed.length?'失败 '+failed.length:''].filter(Boolean);
  const caption='本批 '+processed+' / '+total+' 件'+(stats.length?' · '+stats.join(' · '):'');
  const note=[phase,reason,choosing?'请在新页面为静态作品选择目录，确认后手动取消对应勾选。':'',
    queued||existing?'静态文件保存结果见任务中心。':'',
    processed+choosing<total&&!phase?'未完成项保留勾选，可保存断点后继续。':''].filter(Boolean).join(' ');
  $('batch').hidden=false;
  $('batchTitle').textContent=caption;
  $('batchNote').textContent=note;
  $('batchProgress').max=total;
  $('batchProgress').value=processed;
  status([caption,phase,reason].filter(Boolean).join(' · '),!!failed.length);
}
on('download',()=>run(async signal=>{
  const list=matched(),animation=$('format').value,novel=$('book').value;
  if(list.some(r=>r.kind==='ugoira')&&animation==='frames'&&!confirm('逐帧保存可能生成数百个文件。确认继续吗？'))return;
  try{
    await runMixed({list,animation,novel,signal,enqueue:send,progress:batchProgress,
      accepted:key=>selected.delete(key)});
  }catch(e){
    if(!$('batch').hidden)$('batchNote').textContent='未提交或未导出项保留勾选，可手动保存断点。静态作品保存结果见任务中心。';
    throw e;
  }
}));

async function initial(){
  if(innerWidth<781)document.querySelector('aside details').open=false;
  const artist=/^#artist=([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.exec(location.hash);
  const match=/^#([a-z]+)(?:\/(.*))?$/.exec(location.hash);
  let q='';
  try{q=decodeURIComponent(match?.[2]||'').slice(0,120);}catch{}
  if(location.hash)history.replaceState(null,'',location.pathname);
  if(artist){
    const k='artist:'+artist[1];
    try{
      const record=(await chrome.storage.session.get(k))[k];
      await chrome.storage.session.remove(k);
      if(typeof record==='string'&&idOk(record))q=record;
    }catch{status('未能读取画师编号，请手动输入。',true);}
  }
  const type=match&&Object.hasOwn(names,match[1])?match[1]:'users';
  setSource(type,q);
  render();
  updateStorage().catch(()=>status('无法读取本机设置，请重新打开工作台。',true));
}
initial();
