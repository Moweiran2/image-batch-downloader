import {createThumbnails,requestPreview,xThumbChoices,failureText,missingImage,previewImage} from './preview.js';
import {initGalleryLayout} from './layout.js';
import {optionalOrigin,pattern,xPage} from './network.js';
import {readX,mergeX} from './x-media.js';
import {kindName,categoryPicker,detect,isMovie,formatOf,brief,mediaLabel,showVideo,stopVideo} from './media-ui.js';
import {loadLocation,locationLabel} from './directory.js';
import {openList,snapshotList,savedItems,saveItems,listenSelection,description,advance} from './pager.js';
/**
 * 弹出窗：扫描页面图片 → 筛选 / 选择 → 交给后台批量下载。
 */

import {
  loadSettings,
  loadUi,
  saveUi,
  basenameFromUrl,
  siteFromUrl, baseFolder,
} from './lib.js';
import { scanPage } from './scanner.js';
import {grantSites} from './permissions.js';
import {matchesPost,groupByPost,pageScope,scanFeed,pixelLabel,linkLabel,copyable,imageBackups,remapSelection} from './gallery-plus.js';
import {identity,known} from './journal.js';
import {setupTools} from './gallery-tools.js';

const params = new URLSearchParams(location.search);
const manager = params.has('tab');
const side = !manager && params.has('side');
if(side)document.documentElement.classList.add('side');
let tools;
const sourceId = manager ? Number(params.get('tab')) : null;
const PAGE_SIZE = manager ? 180 : 90;
let shownCount = PAGE_SIZE, anchor = null, lastStatus='';
if (manager) {
  document.documentElement.classList.add('manager');
  document.title='媒体管理 · 批量图片下载器';
}
const el = (id) => document.getElementById(id);

const state = {
  settings: null,
  tab: null,
  page: null,
  raw: [],
  workMode:'all',pager:null,artistReading:false,
  view: [],
  selected: new Set(),
  busy: false,
  limited: false,
  statusTimer: 0,
  uiTimer: 0,
  toastTimer: 0,
};

const picker=categoryPicker(el('mediaKinds'),()=>{
  applyFilters();
  render();
  notice();
});
let probing=null;
function message(text,action='',run=null){
  el('mediaNotice').hidden=!text;
  el('mediaMessage').textContent=text;
  const button=el('mediaAction');
  button.hidden=!action;
  button.textContent=action;
  button.onclick=run;
}

function uncertain(item){
  return item.kind==='image'&&!item.checkedType&&!item.original&&allowed(item)&&
    ['png','webp','avif',''].includes(formatOf(item));
}
const xImages='https://pbs.twimg.com/*',xVideos='https://video.twimg.com/*';
async function missingX(origins){
  const grants=await Promise.all(origins.map(origin=>chrome.permissions.contains({origins:[origin]})));
  return origins.filter((origin,i)=>!grants[i]);
}
// 设置页和图库可能同时打开。授权变更后只刷新相关的 X 视图，保留勾选及滚动位置。
async function refreshXAccess(page){
  if(!page?.xOrigins?.length||page!==state.page||!xPage(page.url))return;
  const previous=page.xMissing;
  const missing=await missingX(page.xOrigins);
  if(page!==state.page||previous!==page.xMissing||missing.join()===previous.join())return;
  page.xMissing=missing;
  const imagesChanged=missing.includes(xImages)!==previous.includes(xImages);
  if(!el('viewer').hidden&&(imagesChanged||missing.includes(xVideos)&&isMovie(viewerItem())))closeViewer();
  if(imagesChanged){
    const top=el('grid').scrollTop;
    readyThumbs.clear();
    render();
    el('grid').scrollTop=top;
  }
  notice();
}
function permissionsChanged(){
  refreshXAccess(state.page).catch(()=>toast('来源授权有变化，请重新扫描'));
}
chrome.permissions.onAdded.addListener(permissionsChanged);
chrome.permissions.onRemoved.addListener(permissionsChanged);

function notice(){
  const page=state.page;
  message('');
  if(!page||workMode()||page.artwork)return;
  if(page.xMissing?.length){
    const pending=page.xMissing.filter(p=>p===xImages||p===xVideos);
    message('按需授权 X 媒体服务器。请求不带 Cookie。','启用 X 媒体',async()=>{
      try{
        if(!await grantSites({origins:pending}))return toast('未授权，可继续使用可访问的媒体');
        if(page!==state.page)return;
        await refreshXAccess(page);
        el('siteGrant').hidden=true;
        el('siteOptions').replaceChildren();
        toast('已授权 X 媒体，可在隐私设置中撤销','ok');
      }catch{toast('请在设置里授权 X 媒体来源','error');}
    });
    return;
  }
  if(probing){
    message('正在检查动图格式，已检查 '+probing.done+' / '+probing.total+' 项','停止',()=>{probing=null;notice();});
    return;
  }
  if(picker.selected.includes('animation')&&!picker.selected.includes('image')&&state.raw.some(uncertain)){
    message('部分图片需读取文件才能识别动图。','检测动图',probeAnimations);
    return;
  }
  if(page.xUnresolved){
    const note='有 '+page.xUnresolved+' 条帖子的部分视频或动图尚未识别。请等播放器加载后重新扫描。';
    const id=page.xFallback;
    if(!state.location?.privateMode&&xPage(page.url)&&/^[1-9]\d{0,19}$/.test(id)){
      message(note,'查看公开嵌入页',()=>openOriginal('https://platform.twitter.com/embed/Tweet.html?id='+id));
    }else message(note);
  }else if(page.unsupportedVideoCount)message('跳过 '+page.unsupportedVideoCount+' 个没有完整文件直链的播放器。');
  else if(el('quality').value==='strict'&&state.raw.length)message(strictHint());
}
function strictHint(){
  if(workMode()||state.page?.artwork)return '按作品清单校验每页原图，缺页将标记为失败。';
  return xPage(state.page?.url)?'只取 X 原图和可用的最高画质视频，失败不降级。':'只用首选地址，图片保存前校验最低尺寸。';
}
async function probeAnimations(){
  const queue=state.raw.filter(uncertain);
  const run=probing={total:queue.length,done:0};
  notice();
  async function next(){
    while(probing===run&&queue.length){
      const item=queue.shift();
      const result=await chrome.runtime.sendMessage({type:'probe-kind',url:item.url,pageUrl:state.page.url}).catch(()=>null);
      if(result?.url)chrome.runtime.sendMessage({type:'release-preview',url:result.url}).catch(()=>{});
      if(probing!==run)break;
      if(result?.ok)identifyPreview(item,result);
      else if(result?.needsAccessCheck&&navigator.onLine)await offerSite(item.url,el('mediaRow'));
      run.done++;
      notice();
    }
  }
  await Promise.all([next(),next()]);
  if(probing===run){
    probing=null;
    notice();
    toast('已检查 '+run.done+' 项，识别到 '+state.raw.filter(i=>i.kind==='animation').length+' 个动图');
  }
}

let refreshTypes=false;
function identifyPreview(item,result){
  if(item.checkedType||item.workId||item.original||isMovie(item)||!['image','animation'].includes(result.kind))return;
  item.checkedType=true;
  const before=formatOf(item);
  const changed=result.kind!==item.kind;
  item.kind=result.kind;
  item.ext=result.ext;
  if(changed||before!==formatOf(item)){
    const card=Array.from(el('grid').querySelectorAll('.card')).find(c=>c.dataset.url===item.url);
    if(card){
      mediaLabel(card,item);
      card.querySelector('.dim').textContent=dimensionText(item);
      card.querySelector('.name').textContent=displayName(item);
    }
    picker.count(state.raw);
    if(!picker.includes(item)||!state.view.includes(item)||el('typeSel').value){
      refreshTypes=true;
      queueMicrotask(reconcileTypes);
    }
    updateCounts();
  }
  if(!probing&&picker.selected.length<3)notice();
}
let sizeTimer;
function updatePixels(item,width,height){
  if(!width||!height||item.width===width&&item.height===height)return;
  const minW=parseNum(el('minW').value),minH=parseNum(el('minH').value);
  const matches=(w,h)=>(!w||w>=minW)&&(!h||h>=minH);
  const recheck=matches(item.width,item.height)!==matches(width,height)||
    ['area-desc','area-asc'].includes(el('sortSel').value);
  item.width=width;
  item.height=height;
  if(recheck){
    // 解码可能连续完成。合并重排，正在看大图时延后到关闭再更新列表。
    refreshTypes=true;
    clearTimeout(sizeTimer);
    sizeTimer=setTimeout(reconcileTypes,160);
  }
}
function reconcileTypes(){
  if(!refreshTypes||!el('viewer').hidden)return;
  refreshTypes=false;
  const previous=el('grid').scrollTop,limit=shownCount;
  applyFilters();
  shownCount=Math.max(shownCount,limit);
  render();
  el('grid').scrollTop=previous;
}

// 视图偏好单独存放，不覆盖搜索条件或下载设置。
const narrow=matchMedia('(max-width: 1000px)');
let galleryLayout={},returnTo;
async function initLayout(){
  galleryLayout=(await chrome.storage.local.get('galleryLayout')).galleryLayout||{};
  const info=el('infoBtn');
  function showInfo(on){
    document.documentElement.classList.toggle('show-info',on);
    info.setAttribute('aria-pressed',String(on));
    info.title=on?'仅在悬停时显示信息':'常显名称、尺寸或作者';
  }
  showInfo(galleryLayout.info===true);
  info.onclick=()=>{
    const on=info.getAttribute('aria-pressed')!=='true';
    showInfo(on);
    keepLayout({info:on});
  };
  el('grid').addEventListener('load',event=>{
    if(state.selected.has(event.target.dataset?.item))scheduleStack();
  },true);
  const slider=el('sizeSlider');
  slider.value=String(galleryLayout.tile||192);
  function updateSize(){
    const size=Number(slider.value);
    document.querySelector('.app').style.setProperty('--tile',size+'px');
    slider.style.setProperty('--pos',((size-128)/160*100)+'%');
    slider.setAttribute('aria-valuetext','最小宽度 '+size+' 像素');
  }
  slider.oninput=updateSize;
  slider.onchange=()=>keepLayout({tile:Number(slider.value)});
  updateSize();
  el('fitBtn').onclick=()=>{
    const fit=document.documentElement.dataset.fit==='fill'?'fit':'fill';
    keepLayout({fit});
    updateFit();
  };
  el('filterBtn').onclick=()=>{
    el('filterBtn').setAttribute('aria-expanded',String(document.body.classList.toggle('filters-open')));
  };
  el('resetFilters').onclick=()=>{
    for(const k of ['minW','minH','typeSel'])el(k).value='';
    el('sortSel').value='page';
    onFilterInput();
  };
  const refreshPanel=()=>togglePanel(manager && !narrow.matches && galleryLayout.tasks!==false && !document.documentElement.classList.contains('focused'));
  initGalleryLayout({manager,layout:galleryLayout,save:keepLayout,refreshPanel});
  el('taskToggle').onclick=()=>{
    const open=el('tasks').hidden;
    if(!narrow.matches)keepLayout({tasks:open});
    togglePanel(open);
    if(narrow.matches&&open)el('closeTasks').focus();
  };
  el('closeTasks').onclick=el('taskShade').onclick=()=>{
    togglePanel(false);
    el('taskToggle').focus();
  };
  document.addEventListener('keydown',e=>{
    if(!el('viewer').hidden)return;
    if(e.key==='Escape'&&manager&&narrow.matches&&!el('tasks').hidden){
      e.preventDefault();el('closeTasks').click();
    }
  });
  narrow.addEventListener('change',refreshPanel);
  refreshPanel();
}
function keepLayout(patch){
  Object.assign(galleryLayout,patch);
  chrome.storage.local.set({galleryLayout}).catch(()=>{});
}
function togglePanel(open){
  el('tasks').hidden=!open;
  el('compact').hidden=open||!state.showCompact;
  el('taskToggle').setAttribute('aria-expanded',String(open));
  el('taskShade').hidden=!open||!narrow.matches;
  document.querySelector('.collection').inert=!el('taskShade').hidden;
}
function updateFit(){
  const fill=galleryLayout.fit?galleryLayout.fit==='fill':workMode();
  document.documentElement.dataset.fit=fill?'fill':'fit';
  el('fitBtn').setAttribute('aria-pressed',String(fill));
  el('fitBtn').title=fill?'改为显示完整缩略图':'让缩略图填满画面';
}
function updatePath(){
  const node=el('savePath');
  const safety=el('privacyBtn');
  safety.classList.toggle('private',!!state.location?.privateMode);
  safety.title=state.location?.privateMode?'无痕下载已开启 · 查看隐私设置':'隐私与安全 · 媒体默认不带 Cookie';
  safety.setAttribute('aria-label',safety.title);
  node.hidden=true;
  const place=state.location;
  if(!place||!state.page?.url)return;
  const folder=baseFolder(state.settings,place,state.page.url);
  const suffix=place.namedPixiv&&(workMode()||state.page.artwork)?'画师名 / 作品名':workMode()?'作品编号':'';
  const path=[locationLabel(place),folder.split('/').join(' / '),suffix].filter(Boolean).join(' / ');
  node.textContent=manager?path:locationLabel(place);
  node.title=path+' · 点击修改保存位置';
  node.hidden=false;
}
async function refreshLocation(){
  const [place,settings]=await Promise.all([loadLocation(),loadSettings()]);
  state.location=place;
  state.settings.folderTemplate=settings.folderTemplate;
  updatePath();notice();
  lastStatus='';
  pollStatus();
}
function paintStatus(s,finished){
  const busy=s.pending||s.artist?.reading;
  const waiting=s.paused||s.recovered||(s.pending&&s.offline);
  const kind=waiting?'waiting':busy?'busy':s.failed||s.warning?'error':s.cancelled?'partial':s.total?'done':'idle';
  const text={idle:'下载进度',busy:'正在下载',error:'有未完成的任务',partial:'本轮已结束',done:'下载完成'};
  el('tasks').dataset.status=kind;
  el('tasks').classList.toggle('reading',!waiting&&!!(s.unresolved||s.artist?.reading));
  el('ringIcon').dataset.icon=({done:'check',error:'info',partial:'stop',waiting:'pause'})[kind]||'download';
  el('arc').setAttribute('stroke-dashoffset',s.total?String(100-100*finished/s.total):'100');
  el('taskState').textContent=waiting?queueLabel(s):s.artist?.reading?'正在读取画师清单':s.unresolved?'正在解析作品':
    allFromHistory(s)?'全部已下过':text[kind];
  const badge=el('taskBadge');
  badge.hidden=!s.pending && !s.failed;
  badge.textContent=String(s.pending||s.failed);
  badge.title=s.pending?'待完成任务':'失败任务';
  el('failed').classList.toggle('nonzero',!!s.failed);
  el('done').classList.toggle('nonzero',!!s.done);
  const quick=el('quickBar');
  quick.max=s.total||1;
  if(s.unresolved&&!waiting)quick.removeAttribute('value');
  else quick.value=finished;
  quick.style.setProperty('--bar',kind==='error'?'var(--bad)':kind==='done'?'var(--good)':'var(--solid)');
}

init().catch((err) => {
  setSiteLabel('初始化失败');
  showEmpty('初始化失败', String((err && err.message) || err));
});

async function init() {
  state.settings = await loadSettings();
  state.location=await loadLocation();
  el('savePath').onclick=()=>chrome.tabs.create({url:chrome.runtime.getURL('options.html#location')});
  chrome.storage.onChanged.addListener((changes,area)=>{
    if(area==='local' && changes.clearedAt){
      resetPreviewList();
      viewerRequest?.abort();
      probing=null;
      state.pager?.control?.abort();
      clearTimeout(state.uiTimer);
      // 卸载已有图片、筛选条件和快照，等待用户主动重新扫描。
      location.replace(chrome.runtime.getURL('popup.html?cleared=1'+(manager?'&tab='+sourceId:side?'&side=1':'')));
      return;
    }
    if(area==='local'&&(changes.locationRevision||changes.preferences))
      refreshLocation().catch(()=>toast('目录设置更新失败，请重新打开图库','error'));
  });
  const ui = await loadUi();
  fillFilters(ui);
  bindEvents();
  tools=setupTools({state,side,manager,toast,rescan,openManager,persistPicks:syncSelection,
    download:downloadItems,refresh(){applyFilters();render();notice();}});
  if(side){
    // 切换标签页时移除旧的预览与注入按钮，等用户主动读取新来源。
    const leaveSource=()=>{
      tools.clear();
      location.replace(chrome.runtime.getURL('popup.html?side=1&cleared=1'));
    };
    chrome.tabs.onActivated.addListener(({tabId,windowId})=>{
      if(state.tab?.windowId===windowId&&state.tab.id!==tabId)leaveSource();
    });
    chrome.tabs.onUpdated.addListener((tabId,change)=>{
      if(state.tab?.id===tabId&&change.status==='loading')leaveSource();
    });
  }
  listenSelection(()=>state.pager,receivePicks);
  pollStatus();
  state.statusTimer = setInterval(pollStatus, 750);

  await initLayout();
  el('managerBtn').hidden=manager;
  el('quality').value=state.settings.quality;
  if(params.has('cleared')){
    if(manager)document.querySelector('h1').textContent='媒体图库';
    setSiteLabel(side?'请重新扫描当前标签页':'使用记录已清理');
    showEmpty(side?'已切换来源':'图库已清空','点击重新扫描可再次读取来源页面。');
    updateCounts();
    return;
  }
  if (manager) {
    document.querySelector('h1').textContent='媒体图库';
    const token=params.get('snapshot');
    if (token?.startsWith('view:')) {
      const data=(await chrome.storage.session.get(token))[token];
      await chrome.storage.session.remove(token);
      if (data?.tabId===sourceId) {
        state.tab={id:sourceId,url:data.page.url};
        state.scope=data.scope;
        tools.setPosts(data.posts);
        el('ignoreHistory').checked=!!data.ignoreHistory;
        el('ignoreHistory').onchange();
        state.selected=new Set(data.selected);
        picker.restore(data.mediaKinds);
        el('quality').value=data.quality;
        fillFilters(data.filters);
        if(data.page?.workList) {
          state.workMode=data.workMode || 'all';
          state.restoredWork=true;
          state.restoredPager=data.pager;
        }
        await consume([{result:{page:data.page,frame:'top',items:data.raw,limited:data.limited}}]);
        if(params.get('auto')==='1')turnPages(true);
        if(data.steps)await rescan(false,{append:true,steps:data.steps});
        if(data.overlay)await tools.overlay();
        return;
      }
    }
  }
  await rescan(false);
  if(manager && params.get('auto')==='1')turnPages(true);
}

function fillFilters(ui) {
  const settings = state.settings;
  const minW = ui.minWidth != null && ui.minWidth !== '' ? ui.minWidth : settings.minWidth;
  const minH = ui.minHeight != null && ui.minHeight !== '' ? ui.minHeight : settings.minHeight;
  el('minW').value = Number(minW) > 0 ? String(minW) : '';
  el('minH').value = Number(minH) > 0 ? String(minH) : '';
  el('typeSel').value='';
  el('search').value='';
  if (ui.type && el('typeSel').querySelector(`option[value="${ui.type}"]`)) {
    el('typeSel').value = ui.type;
  }
  if (ui.sort) el('sortSel').value = ui.sort;
  if (ui.search) el('search').value = ui.search;
}


function getFilters() {
  return {minWidth:el('minW').value,minHeight:el('minH').value,type:el('typeSel').value,
    sort:el('sortSel').value,search:el('search').value};
}
async function openManager(auto=false,{steps,overlay}={}) {
  const id=state.tab?.id;
  if (!id) return toast('请先打开普通网页','error');
  const token='view:'+crypto.randomUUID();
  const url=new URL(chrome.runtime.getURL('popup.html'));
  url.searchParams.set('tab',id);
  if(auto===true)url.searchParams.set('auto','1');
  if(state.pager)await state.pager.saving.catch(()=>{});
  if (state.page) {
    try {
      await chrome.storage.session.set({[token]:{tabId:id,scope:state.scope,steps,overlay,
        posts:state.posts,ignoreHistory:el('ignoreHistory').checked,page:state.page,raw:state.raw,limited:state.limited,
        selected:[...state.selected],mediaKinds:picker.selected,pager:snapshotList(state.pager),workMode:state.workMode,quality:el('quality').value,filters:getFilters()}});
      url.searchParams.set('snapshot',token);
     } catch {
      if(steps||overlay)return toast('当前列表过大，请先打开独立图库后再采集','error');
    }
  }
  try { await chrome.tabs.create({url:url.href}); }
  catch { await chrome.storage.session.remove(token); toast('无法打开图库','error'); }
}
function allowed(item) { return /^https?:/i.test(item.url); }
async function taskAction(type,id) {
  if(state.queueAction)return;
  state.queueAction=true;
  try {
    const result=await chrome.runtime.sendMessage({type,id});
    if (!result?.ok) throw new Error(result?.error || '操作失败');
    if(result.choosing)return toast('请在新标签页确认本批保存位置');
    if(type==='retry') toast('已重新排队 '+result.count+' 项','ok');
    if(type==='retry-original')toast('已提交 '+result.count+' 项，仅重试首选文件','ok');
    if(type==='pause-queue')toast('已暂停派发及视频读取。正在处理的图片和文件写入会继续。','ok');
    if(type==='resume-queue')toast(navigator.onLine?'队列已继续。':'队列已继续，联网后开始下载。','ok');
    if(type==='cancel') toast('已取消 '+result.count+' 个等待任务','ok');
    await pollStatus();
  } catch(e) { toast(e.message,'error'); }
  finally {state.queueAction=false;}
}
function workMode(){ return !!state.page?.workList; }
function chooseTab(view){
  state.workMode=view;
  for(const b of el('workTools').querySelectorAll('button[data-view]')) b.setAttribute('aria-pressed',String(b.dataset.view===view));
}
function showWorkControls(active) {
  document.body.classList.toggle('work-mode',active);
  el('imageFilters').hidden=active;
  el('mediaRow').hidden=active||!state.page||!!state.page.artwork;
  el('workTools').hidden=!active;
  el('workPager').hidden=!active||!state.pager;
  if(active)paintPager();
  el('search').placeholder=active?'搜索标题、作者、作品编号':'搜索名称或网址';
  updateFit();updatePath();
  el('copyBtn').title=active?'复制所选作品链接':'复制所选媒体链接';
  el('quality').querySelector('option[value=hd]').textContent=active?'整部原图':'优先高清';
  el('quality').title=el('quality').value==='strict'?strictHint():'切换后重新扫描';
  document.querySelector('h1').textContent=active?'作品集':manager?'媒体图库':'媒体下载';
  el('scrollBtn').title=active?'滚动当前页面，补充已加载作品':'滚动扫描';
}
function workHeading(){
  const kind=state.page.author?'作者 '+state.page.author:'搜索结果';
  setSiteLabel('Pixiv · '+kind+' · 已载入 '+state.raw.length+' 部作品');
}
function paintPager(){
  const p=state.pager;
  if(!p)return;
  const running=!!p.control;
  el('authorAll').hidden=!p.ctx.author;
  el('mixedAuthor').hidden=!p.ctx.author;
  paintAuthor();
  el('pageMore').disabled=running||p.end;
  el('pageAuto').disabled=p.end;
  el('pageAuto').textContent=running?'停止翻页':p.paused?'继续翻页':p.end?'已加载完':'自动翻页';
  el('pageAuto').dataset.running=String(running);
  el('pagerText').textContent=description(p);
  el('pagerText').classList.toggle('bad',!!p.error);
  el('pagerText').title=p.error||'列表页码与作品内页码相互独立';
  for(const id of ['scrollBtn','rescanBtn','quality','managerBtn'])el(id).disabled=running||state.busy;
}
function persistPicks(){
  const pager=state.pager;
  if(!pager)return;
  const picked=state.raw.filter(w=>state.selected.has(w.url));
  saveItems(pager,picked).catch(()=>toast('跨页勾选未保存，请减少本次选择后再试','error',5000));
}
function receivePicks(items){
  if(!state.pager)return;
  state.selected=new Set(items.map(w=>w.url));
  const seen=new Set(state.raw.map(w=>w.url));
  const extra=items.filter(w=>!seen.has(w.url));
  if(extra.length || state.workMode==='picked'){
    state.raw.push(...extra);
    applyFilters();render();workHeading();
  }else{
    paintCards();updateCounts();paintViewerPick();
  }
}
function acceptPage(items,animated,n){
  const before=state.view.length;
  const map=new Map(state.raw.map(w=>[w.workId,w]));
  const excluded=new Set(animated);
  const removed=state.raw.filter(w=>excluded.has(w.workId));
  if(removed.length){
    for(const w of removed){map.delete(w.workId);state.selected.delete(w.url);}
  }
  const additions=[];
  let refilter=false;
  for(const item of items){
    if(!map.has(item.workId)){
      item.listPage=n;
      map.set(item.workId,item);
      additions.push(item);
    }else{
      const old=map.get(item.workId);
      if(!old.thumb)old.thumb=item.thumb;
      if(item.userName)old.userName=item.userName;
      if(item.owner)old.owner=item.owner;
      if(item.name)old.name=item.name;
      if(old.pages!==item.pages){
        old.pages=item.pages;
        const badge=el('grid').querySelector('[data-work="'+item.workId+'"] .work-count');
        if(badge)badge.textContent=item.pages+' 页';
        refilter=state.workMode==='multi';
      }
    }
  }
  state.raw=[...map.values()];
  state.total=state.raw.length;
  state.limited=false;
  if(state.raw.length)state.page.problem='';
  if(removed.length || !before || refilter){
    if(removed.length)persistPicks();
    applyFilters();render();
  }else{
    const term=el('search').value.trim().toLowerCase();
    state.view.push(...additions.filter(w=>workMatches(w,term)));
    const grid=el('grid');
    grid.querySelector('.more-note')?.remove();
    appendChunk(Math.min(before,shownCount));
    updateCounts();
  }
  workHeading();
}
async function turnPages(auto){
  const p=state.pager;
  if(!p||p.end||state.busy)return;
  if(p.control){p.control.abort();return;}
  if(auto && !manager){await openManager(true);return;}
  await advance(p,auto,state.settings.maxItems,acceptPage,paintPager);
  if(p.error)toast(p.error,'error',5500);
  else if(p.paused)toast('已暂停，当前选择保留。点「继续翻页」可接着加载。','ok');
}
function paintAuthor(){
  const active=state.busyAuthors?.includes(state.pager?.ctx.author);
  const btn=el('authorAll');
  btn.disabled=!!state.artistReading || !!state.artistSending || !!active;
  btn.textContent=active?'画师作品下载中':state.artistSending?'读取清单…':'下载全部静态图';
}
async function downloadAuthor(){
  if(!state.pager?.ctx.author || state.artistReading || state.artistSending)return;
  state.artistSending=true;
  paintAuthor();
  try {
    const result=await chrome.runtime.sendMessage({type:'download-author',ignoreHistory:el('ignoreHistory').checked,pageUrl:state.page.url,tabId:state.tab.id});
    if(!result?.ok)throw Error(result?.error||'清单读取失败');
    tools.resetBypass();
    if(result.choosing)return toast('请在新标签页确认画师作品的保存位置');
    toast(result.message+'，每部逐页核对原图','ok',5000);
  }catch(e){toast(e.message,'error',5500);}
  finally {
    state.artistSending=false;
    paintAuthor();
    pollStatus();
  }
}
async function selectInPage(){
  if(!state.pager || !state.raw.length || state.busy)return;
  try {
    await state.pager.saving;
    const result=await chrome.runtime.sendMessage({type:'pixiv-picker',op:'open',
      tabId:state.tab.id,pageUrl:state.page.url,items:state.raw});
    if(!result?.ok)throw Error(result?.error||'请刷新当前作品列表');
    if(manager)await chrome.tabs.update(state.tab.id,{active:true});
    else if(!side)window.close();
  }catch(e){toast(e.message,'error');}
}
function bindEvents() {
  el('selectInPage').onclick=selectInPage;
  el('pageMore').onclick=()=>turnPages(false);
  el('pageAuto').onclick=()=>turnPages(true);
  el('authorAll').onclick=downloadAuthor;
  const pageLink=(path)=>chrome.tabs.create({url:chrome.runtime.getURL(path)}).catch(()=>toast('请重试打开工具页','error'));
  el('mixedAuthor').onclick=async()=>{
    const id=String(state.pager?.ctx.author||'');
    if(!/^[1-9]\d{0,14}$/.test(id))return;
    const key=crypto.randomUUID();
    await chrome.storage.session.set({['artist:'+key]:id});
    await pageLink('pixiv-pro.html#artist='+key);
  };
  el('biliDesk').onclick=()=>pageLink('bili.html?tab='+Number(state.tab?.id||0));
  el('trustDesk').onclick=()=>pageLink('trust.html');
  el('multiTabs').onclick=()=>pageLink('tabs.html');
  el('qualityPlan').onclick=showQualityPlan;
  el('selectUnsaved').onclick=selectUnsaved;
  el('planClose').onclick=()=>el('qualitySheet').close();
  for(const id of ['useStrict','planDownload'])el(id).onclick=()=>{
    el('qualitySheet').close();
    downloadItems(currentSelection(),false,id==='useStrict');
  };
  for(const b of el('workTools').querySelectorAll('button[data-view]')) b.onclick=()=>{
    chooseTab(b.dataset.view);
    applyFilters();
    render();
  };
  el('partPrev').onclick=()=>movePart(-1);
  el('partNext').onclick=()=>movePart(1);
  el('rescanBtn').addEventListener('click', () => rescan(false));
  el('scrollBtn').addEventListener('click', () => rescan(true));
  el('privacyBtn').onclick=()=>chrome.tabs.create({url:chrome.runtime.getURL('options.html#privacy')});
  el('optionsBtn').addEventListener('click', () => chrome.runtime.openOptionsPage());

  el('managerBtn').onclick=openManager;
  el('quality').onchange=()=>rescan(false);
  el('quickRetry').onclick=el('retryBtn').onclick=()=>taskAction('retry');
  el('quickPause').onclick=el('pauseQueue').onclick=()=>taskAction(state.queuePaused?'resume-queue':'pause-queue');
  el('retryOriginals').onclick=()=>taskAction('retry-original');
  el('quickOptions').onclick=el('queueOptions').onclick=()=>chrome.tabs.create({url:chrome.runtime.getURL('options.html#localRecords')});
  el('clearJobs').onclick=()=>taskAction('clear');
  el('cancelBtn').onclick=()=>taskAction(state.artistReading?'stop-author':'cancel');

  // 大图预览浮层
  el('viewerImg').addEventListener('load',drawAura);
  el('viewerClose').addEventListener('click', closeViewer);
  el('viewerRetryFull').onclick=el('viewerRetry').onclick=()=>{
    const item=viewerItem();
    if(!item)return;
    el('viewerClose').focus({preventScroll:true});
    if(item.workId&&viewerState.parts[viewerState.part]?.url)paintPart(item);
    else paintViewer();
  };
  el('viewerPrev').addEventListener('click', () => stepViewer(-1));
  el('viewerNext').addEventListener('click', () => stepViewer(1));
  el('viewerPick').addEventListener('click', () => {
    const item = viewerItem();
    if (item) setSelected(item.url, !state.selected.has(item.url));
  });
  el('viewerOpen').addEventListener('click', () => {
    const item = viewerItem();
    if (item?.original || item?.workId) {
      const zoomed=el('viewerCanvas').classList.toggle('actual-size');
      el('viewerOpen').textContent=zoomed?'适应窗口':'实际大小';
    } else if (item) openOriginal(viewerState.backup?.url||item.url);
  });
  el('viewerDownload').addEventListener('click', () => {
    const item = viewerItem();
    if (item) downloadItems([item]);
  });
  el('viewer').addEventListener('click', (event) => {
    const target = event.target;
    if (target === el('viewer') || target === el('viewerStage')) closeViewer();
  });
  document.addEventListener('keydown', onViewerKey);

  el('selectAll').addEventListener('click', () => {
    for (const item of state.view) if (allowed(item)) state.selected.add(item.url);
    syncSelection();
  });
  el('invert').addEventListener('click', () => {
    for (const item of state.view) {
      if (!allowed(item)) continue;
      if (state.selected.has(item.url)) state.selected.delete(item.url);
      else state.selected.add(item.url);
    }
    syncSelection();
  });
  el('clearSel').addEventListener('click', () => {
    state.selected.clear();
    syncSelection();
  });

  el('downloadBtn').addEventListener('click', downloadSelected);
  ['minW', 'minH'].forEach((id) => el(id).addEventListener('input', onFilterInput));
  ['typeSel', 'sortSel'].forEach((id) => el(id).addEventListener('change', onFilterInput));
  el('search').addEventListener('input', onFilterInput);

  window.addEventListener('unload', () => {
    clearInterval(state.statusTimer);
    clearTimeout(state.uiTimer);
    clearTimeout(state.toastTimer);
  });
}

function onFilterInput() {
  applyFilters();
  render();
  if(!workMode())rememberFilters();
}

/* ---------------------------- 扫描 ---------------------------- */

function isRestrictedUrl(url) {
  if (!url) return false;
  const s = String(url);
  return (
    /^(chrome|edge|about|devtools|chrome-extension|edge-extension|view-source):/i.test(s) ||
    /^https?:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com|microsoftedge\.microsoft\.com\/addons)/i.test(s)
  );
}

async function rescan(withScroll,{append=false,steps=0}={}) {
  if (state.busy || state.pager?.control || state.measuring) return false;
  const previous=state.page;
  const before=state.raw.length;
  const top=el('grid').scrollTop;
  let scope;
  if(steps){
    state.collector=new AbortController();
    tools.runLabel('正在准备采集…');
  }
  state.busy = true;
  if(!append)resetPreviewList();
  probing=null;
  refreshTypes=false;
  message('');
  if(state.pager)await state.pager.saving.catch(()=>{});
  setBusy(true);
  setSiteLabel('正在扫描页面…');

  try {

    const tabs=manager ? [await chrome.tabs.get(sourceId)] : await chrome.tabs.query({active:true,currentWindow:true});
    const tab = tabs && tabs[0];
    if (!tab || typeof tab.id !== 'number') throw new Error('没有找到当前标签页');
    scope=await pageScope(tab.id,tab.url);
    if(append&&(!scope||state.scope!==scope))throw Error('来源页面已切换，请重新扫描');
    state.tab = tab;

    if (isRestrictedUrl(tab.url)) {
      throw new Error('浏览器内部页面（edge://、扩展商店、PDF 阅读器等）不允许注入脚本');
    }

    if(xPage(tab.url)&&/^\/(?:i\/)?(?:messages|chat|settings|compose|login|flow)(?:\/|$)/i.test(new URL(tab.url).pathname)){
      await consume([{frameId:0,result:{frame:'top',page:{url:new URL(tab.url).origin+'/',title:'X',problem:'请打开 X 帖子或公开时间线后再扫描。'},items:[]}}],{scope});
      return false;
    }
    el('siteOptions').replaceChildren();
    el('siteGrant').hidden=true;
    const settings = state.settings = await loadSettings();
    const opts = {
      autoScroll: !append&&!!(withScroll || settings.autoScroll),
      scrollDelay: settings.autoScrollDelay,
      includeBackgrounds: settings.includeBackgrounds,
      includeDataUrls: settings.includeDataUrls,
      // 严格模式和优先高清使用同一套候选，提交时再由后台禁用降级并复核像素。
      maxItems: settings.maxItems, quality:el('quality').value==='strict'?'hd':el('quality').value,
    };

    if(steps){
      const result=await scanFeed(tab.id,tab.url,opts,steps,state.collector.signal,tools.runLabel,state.capturePlan);
      await consume(result.frames,{append:true,scope});
      el('grid').scrollTop=top;
      toast(result.reason+' · 采集 '+result.steps+' 屏，新增 '+Math.max(0,state.raw.length-before)+' 项','ok',4500);
      return true;
    }
    const listPage=opts.quality==='hd' && /^https:\/\/www\.pixiv\.net\/(?:[a-z-]+\/)?(?:tags\/|users\/\d+|search\.php)/i.test(tab.url);
    const onlyWork=opts.quality==='hd' && /^https:\/\/www\.pixiv\.net\/(?:[a-z-]+\/)?artworks\/\d+/i.test(tab.url);
    const onX=xPage(tab.url);
    const scrolling=onX&&opts.autoScroll ? readX(tab.id,tab.url,opts.scrollDelay).catch(()=>[]) : null;
    let frames = null;
    try {
      // 连 iframe 一起扫；个别子框架无权限时 Chrome 会跳过
      frames = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: !onX && !onlyWork && !listPage },
        func: scanPage,
        args: [opts],
      });
    } catch (err) {
      frames = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: scanPage,
        args: [opts],
      });
    }

    const main=frames.find(f=>f.frameId===0)?.result;
    if(main?.page?.changed)throw Error('来源页面已切换，请重新扫描');
    if(main?.page && xPage(main.page.url)){
      if(!onX&&tab.url)throw Error('来源页面已切换，请重新扫描');
      const more=scrolling&&main.page.url===tab.url?await scrolling:await readX(tab.id,main.page.url).catch(()=>[]);
      mergeX(main,more,opts.quality);
      frames=[{frameId:0,result:main}];
    }
    const work=frames.find(f=>f.frameId===0 && (f.result?.page?.artwork || f.result?.page?.workList));
    if (onlyWork && !work) throw new Error('作品页已切换，请重新扫描');
    if(main?.page&&scope){
      const current=await chrome.tabs.get(tab.id);
      if(current.url!==tab.url)throw Error('来源页面已切换，请重新扫描');
    }
    await consume(work ? [work] : frames,{append,scope});
    if(append){
      el('grid').scrollTop=top;
      toast('追加扫描完成 · 新增 '+Math.max(0,state.raw.length-before)+' 项','ok');
    }
    return true;
  } catch (err) {
    if(previous&&append){
      setSiteLabel(previous.title||hostLabel(previous.url));
      toast(err.message||'采集失败，已保留上次结果','error');
      render();
      el('grid').scrollTop=top;
      return false;
    }
    tools.clear();
    state.raw = [];
    state.view = [];
    state.selected.clear();
    state.page = null;
    resetPreviewList();
    el('grid').replaceChildren();
    state.pager=null;
    showWorkControls(false);
    setSiteLabel('无法扫描此页面');
    showEmpty('无法扫描当前页面', explain(String((err && err.message) || err)));
    updateCounts();
  } finally {
    state.busy = false;
    if(steps){
      state.collector=null;
      tools.runLabel('');
    }
    setBusy(false);
  }
}

async function consume(frames,{append=false,scope=state.scope}={}) {
  const merged = new Map();
  let limited = false;
  let total = 0;
  let page = null;
  const sameSource=state.page&&scope&&scope===state.scope;
  const quality=el('quality').value;
  const changedQuality=sameSource&&state.scannedQuality&&state.scannedQuality!==quality;
  if(state.page&&!sameSource){
    tools.clear();
    state.selected.clear();
    if(!el('viewer').hidden)closeViewer();
  }
  state.scope=scope;
  if(sameSource&&!changedQuality&&!workMode()&&!state.page.artwork){
    // 追加保留所有媒体，普通刷新仅保留已勾选项。旧的选择也受单页数量上限约束。
    for(const item of state.raw)if(append||state.selected.has(item.url))merged.set(item.url,item);
  }

  for (const frame of frames || []) {
    const res = frame && frame.result;
    if (!res || !Array.isArray(res.items)) continue;
    if (res.frame === 'top' && res.page) page = res.page;
    total += Number(res.total) || 0;
    if (res.limited) limited = true;
    for (const item of res.items) {
      if (!item || !item.url) continue;
      const prev = merged.get(item.url);
      if (!prev) {
        merged.set(item.url, { ...item });
        continue;
      }
      const prevArea = (prev.width || 0) * (prev.height || 0);
      const area = (item.width || 0) * (item.height || 0);
      if (area > prevArea) merged.set(item.url, { ...item });
      else if(sameSource&&!item.original&&!item.workId&&item.kind==='image'&&!xPage(state.page.url)){
        // 在追加扫描时更新同一主图的候选，保留已核实的像素和选择。
        if(item.thumb&&item.thumb!==prev.thumb){
          readyThumbs.delete(prev);
          prev.thumb=item.thumb;
        }
        if(item.alternatives?.length)prev.alternatives=item.alternatives;
      }
    }
  }

  if (!page) {
    page = {
      url: (state.tab && state.tab.url) || '',
      title: (state.tab && state.tab.title) || '',
    };
  }

  if(page.problem&&xPage(page.url)){
    merged.clear();
    tools.clear();
  }
  if(page.workList||page.artwork){
    for(const [url,item] of merged)if(!item.workId&&!item.original)merged.delete(url);
  }
  const switched=!!page.workList!==workMode();
  if (switched && !state.restoredWork) {
    el('search').value='';
    chooseTab('all');
  }
  const restored=state.restoredWork;
  state.restoredWork=false;
  const oldKey=state.pager?.key;
  state.pager=page.workList?openList(page,state.tab.id,state.restoredPager):null;
  state.restoredPager=null;
  state.page = page;
  if(state.pager){
    if(!restored && oldKey!==state.pager.key){
      state.selected.clear();
      chooseTab('all');
    }
    const saved=await savedItems(state.pager);
    if(saved){
      state.selected=new Set(saved.map(w=>w.url));
      for(const w of saved)if(!merged.has(w.url))merged.set(w.url,w);
    }
    if(merged.size)page.problem='';
  }
  showWorkControls(workMode());
  chooseTab(state.workMode);

  if(!page.workList&&!page.artwork){
    for(const item of merged.values())detect(item);
    if(xPage(page.url)&&!page.problem&&(merged.size||page.xUnresolved)){
      const origins=[];
      if([...merged.values()].some(i=>i.thumb||!isMovie(i)))origins.push(xImages);
      if([...merged.values()].some(isMovie))origins.push(xVideos);
      page.xMissing=await missingX(origins);
      page.xOrigins=origins;
    }
  }else picker.restore();
  const maximum=state.settings.maxItems;
  state.raw=state.pager?[...merged.values()]:Array.from(merged.values()).slice(0,maximum);
  tools?.finalizeFeed?.(page,state.raw,{append,sameSource,changedQuality});
  state.limited=limited || (!state.pager && merged.size>maximum);
  anchor=null;
  state.total = Math.max(total, state.raw.length);

  state.scannedQuality=quality;
  if(changedQuality&&!state.pager){
    const result=remapSelection(state.selected,state.raw);
    state.selected=result.selected;
    if(result.dropped)toast('画质已切换，'+result.dropped+' 项无法匹配，请重新勾选');
  }else{
    const alive = new Set(state.raw.map((item) => item.url));
    state.selected = new Set([...state.selected].filter((url) => alive.has(url)));
  }

  applyFilters();
  render();

  notice();
  const host = hostLabel(page.url);
  const title = (page.title || '').slice(0, 60);
  if(page.workList) {
    workHeading();
    return;
  }
  if (page.artwork) {
    const amount=page.pageCount ? state.raw.length+' / '+page.pageCount+' 页' : '暂不可用';
    setSiteLabel('Pixiv · 当前作品原图 '+amount+' · '+page.artwork+(page.incomplete?' · 部分页缺少原图':''));
    return;
  }
  setSiteLabel(title ? `${title} · ${host}` : host);

}
/* ---------------------------- 筛选 / 渲染 ---------------------------- */

function workMatches(item,keyword){
  if(state.workMode==='multi' && item.pages<2)return false;
  if(state.workMode==='picked' && !state.selected.has(item.url))return false;
  return !keyword || [item.name,item.userName,item.workId,item.owner].join(' ').toLowerCase().includes(keyword);
}
function applyFilters() {
  if (!el('viewer').hidden) closeViewer();
  const minW = parseNum(el('minW').value);
  const minH = parseNum(el('minH').value);
  const type = el('typeSel').value;
  const keyword = el('search').value.trim().toLowerCase();
  const sort = el('sortSel').value;

  const view = state.raw.filter((item) => {
    if(item.workId)return workMatches(item,keyword);
    if(!item.original&&!picker.includes(item))return false;
    if(state.posts&&!matchesPost(item,state.posts))return false;
    if (minW > 0 && item.width > 0 && item.width < minW) return false;
    if (minH > 0 && item.height > 0 && item.height < minH) return false;

    if (type) {
      const ext = formatOf(item);

      if (type==='unknown') { if (ext) return false; }
      else if (type==='other') { if (!ext || ['jpg','png','gif','webp','svg','avif','mp4','mov','webm'].includes(ext)) return false; }
      else if (ext!==type) return false;
    }

    if (keyword && [item.name,item.url,item.authorName,item.postId].join(' ').toLowerCase().indexOf(keyword) === -1) return false;
    return true;
  });

  if (!workMode() && sort === 'area-desc') view.sort((a, b) => (b.width * b.height) - (a.width * a.height));
  else if (!workMode() && sort === 'area-asc') view.sort((a, b) => (a.width * a.height) - (b.width * b.height));

  shownCount=PAGE_SIZE;
  anchor=null;
  state.groups=state.posts?.group&&xPage(state.page?.url)?groupByPost(view):null;
  state.view=state.groups?[...state.groups.values()].flat():view;
}

function render() {
  if(!el('mediaRow').hidden)picker.count(state.raw);
  const grid = el('grid');
  thumbnails.reset();
  grid.textContent = '';

  if (state.view.length === 0) {
    grid.hidden = true;
    if (state.page?.problem) {
      showEmpty(workMode()?'未找到作品':state.page?.artwork?'未能取得作品原图':'无法读取媒体',state.page.problem);
    } else if (state.raw.length === 0) {
      showEmpty(
        '没有找到可下载的媒体',
        '试试工具栏上的「滚动扫描」，或等网页加载完成后重新扫描。'
      );
    } else {
      if(workMode()) showEmpty('暂无匹配作品','试试切回「全部作品」，或清空关键词。');
      else showEmpty('没有符合筛选条件的媒体', '点击「全部」查看其他类别，或调整尺寸、格式和关键词。');
    }
    updateCounts();
    return;
  }

  grid.hidden = false;
  el('empty').hidden = true;


  grid.scrollTop=0;
  appendChunk(0);
  updateCounts();
}
function appendChunk(offset) {
  const grid=el('grid');
  const frag=document.createDocumentFragment();
  for (const item of state.view.slice(offset,shownCount)){
    const group=state.groups?.get(item.postId||'');
    if(group?.[0]===item)frag.appendChild(tools.heading(item,group));
    frag.appendChild(buildCard(item));
  }
  if (state.view.length>shownCount) {
    const more=document.createElement('button');
    more.className='mini more-note';
    more.textContent='加载更多 · 已显示 '+shownCount+' / '+state.view.length+(workMode()?' 部':' 项');
    more.onclick=()=>{
      more.remove();
      const previous=shownCount;
      shownCount+=PAGE_SIZE;
      appendChunk(previous);
    };
    frag.appendChild(more);
  }
  grid.appendChild(frag);
}
const thumbnails=createThumbnails(el('grid'));
// 同次扫描反复切换筛选时只重用有限数量的已解码小图。大图与视频文件不进缓存。
const readyThumbs=new Map();
const thumbnailSources=new WeakMap();
function resetPreviewList(){
  thumbnails.reset();
  readyThumbs.clear();
}
window.addEventListener('pagehide',resetPreviewList);

async function offerSite(raw,img){
  if(state.page?.xMissing?.length)return;
  const origin=optionalOrigin(raw);
  if(!origin||!img.isConnected)return;
  const granted=await chrome.permissions.contains({origins:[pattern(origin)]}).catch(()=>true);
  if(granted||!img.isConnected)return;
  const list=el('siteOptions');
  if(!Array.from(list.options).some(i=>i.value===origin))list.add(new Option(origin,origin));
  el('siteGrant').hidden=false;
  return true;
}
el('grantSource').onclick=async()=>{
  const origin=optionalOrigin(el('siteOptions').value);
  if(!origin)return;
  try{
    if(await grantSites({origins:[pattern(origin)]})){
      el('siteGrant').hidden=true;
      el('siteOptions').replaceChildren();
      render();
      toast('已授权该来源，仍默认不带 Cookie','ok');
    }else toast('未授权，其他来源不受影响');
  }catch{toast('授权未完成，可在设置的隐私与安全中添加网站','error');}
};
async function loadImage(img,item,url,{request=img.dataset.request,signal,large=false}={}){
  const current=()=>!signal?.aborted&&img.isConnected&&img.dataset.item===item.url&&img.dataset.request===request;
  if(!current())return {cancelled:true};
  if(!allowed(item)||!url)return {retryable:false};
  const pageUrl=state.page.url;
  if(state.page.xMissing?.includes(pattern(url)))return {permission:true,error:'请先启用 X 媒体',retryable:false};
  const res=await requestPreview({url,pageUrl,large,thumbnail:!large,digest:false},signal);
  if(!res.ok){
    if(current()&&navigator.onLine&&res.needsAccessCheck&&await offerSite(url,img))return {permission:true,error:'请先授权媒体来源',retryable:false};
    return res;
  }
  try{
    if(!current())return {cancelled:true};
    // 小图格式与源文件可能不同，不能拿它修正原始媒体分类或像素。
    if(url===item.url)identifyPreview(item,res);
    img.dataset.primary=String(url===item.url);
    img.src=res.url;
    await img.decode();
    if(!current())return {cancelled:true};
    if(!img.naturalWidth)throw Error('空图');
    return {ok:true,ext:res.ext};
  }catch{
    if(current())img.removeAttribute('src');
    return {ok:false,retryable:false,invalidContent:true,error:'浏览器无法显示该图片'};
  }finally{chrome.runtime.sendMessage({type:'release-preview',url:res.url}).catch(()=>{});}
}

async function loadTile(img,item,thumb,attempt,signal){
  if(item.workId&&!item.thumb){
    const data=await chrome.runtime.sendMessage({type:'work-pages',workId:item.workId,cover:true}).catch(()=>null);
    if(signal.aborted||!img.isConnected)return {cancelled:true};
    if(!data?.ok)return {ok:false,retryable:true};
    item.thumb=data.thumb;
    item.preview=data.preview;
    item.pages=data.count;
    thumb.querySelector('.work-count').textContent=item.pages+' 页';
    updateCounts();
  }
  const onX=xPage(state.page.url);
  let urls;
  if(item.original||item.workId)urls=[...new Set([item.thumb,item.preview].filter(Boolean))];
  else if(onX||isMovie(item))urls=xThumbChoices(isMovie(item)?item.thumb:(item.thumb||item.url),state.page.url);
  else{
    const backups=imageBackups(item,state.page.url,el('quality').value);
    // 优先使用同一封面的其他小图，最后才为图库取大文件。
    const thumb=item.thumb&&item.thumb!==item.url;
    urls=[...new Set(thumb?[item.thumb,...backups,item.url]:[item.url,...backups])].filter(Boolean);
  }
  if(!urls.length)return {ok:false,retryable:false};
  let i=attempt<urls.length?attempt:0;
  let url=urls[i];
  let result=await loadImage(img,item,url,{signal});
  // 仅在确有另一条地址且前一张不存在时轮替，不绕过权限拒绝或限流。
  while(!result.ok&&missingImage(result)&&i+1<urls.length&&!signal.aborted&&navigator.onLine){
    url=urls[++i];
    result=await loadImage(img,item,url,{signal});
  }
  if(result.ok&&img.isConnected&&!signal.aborted){
    if(img.naturalWidth<=1024&&img.naturalHeight<=1024){
      if(readyThumbs.size>=36)readyThumbs.delete(readyThumbs.keys().next().value);
      readyThumbs.set(item,img);
      thumbnailSources.set(img,url);
    }
  }
  return result;
}
async function pixivLarge(img,item,request,owner=item) {
  const loading=el('viewerLoading');
  loading.hidden=false;
  const signal=viewerRequest.signal;
  const current=()=>!signal.aborted&&img.dataset.request===request&&viewerItem()===owner;
  const strict=el('quality').value==='strict';
  const sources=strict?[item.url]:new Set([item.url,item.preview].filter(Boolean));
  let last;
  loading.textContent='正在加载原图…';
  for(const url of sources){
    last=await loadImage(img,item,url,{request,large:true,signal});
    if(!current())return;
    if(url===item.url&&!last.ok&&last.retryable&&last.status!==429&&!last.retryAfter&&navigator.onLine){
      loading.textContent='正在重试原图…';
      await new Promise(resolve=>setTimeout(resolve,850));
      if(!current())return;
      last=await loadImage(img,item,url,{request,large:true,signal});
      if(!current())return;
    }
    if(!last.ok){
      if(last.status===429||last.retryAfter)break;
      continue;
    }
    if(strict&&(img.naturalWidth!==item.width||img.naturalHeight!==item.height)){
      img.removeAttribute('src');
      last={error:'图片像素与作品清单不符，未使用预览图',retryable:false};
      break;
    }
    loading.hidden=true;
    img.hidden=false;
    const exact=url===item.url && img.naturalWidth===item.width && img.naturalHeight===item.height;
    const desc=exact?'原图':'预览图 '+img.naturalWidth+'×'+img.naturalHeight+'，下载仅接受原图';
    el('viewerMeta').textContent='P'+item.number+' · '+item.width+'×'+item.height+' · '+desc;
    el('viewerOpen').disabled=false;
    return;
  }
  if (!current()) return;
  loading.hidden=true;
  el('viewerFallback').querySelector('span').textContent=failureText(last);
  el('viewerFallback').hidden=false;
}
function chooseRange(item,on,shift) {
  if (!allowed(item)) return toast('内联图仅供预览');
  const left=state.view.findIndex(i=>i.url===anchor);
  const right=state.view.indexOf(item);
  if (shift && left>=0 && right>=0) {
    for(const i of state.view.slice(Math.min(left,right),Math.max(left,right)+1)) {
      if (!allowed(i)) continue;
      if(on) state.selected.add(i.url); else state.selected.delete(i.url);
    }
    syncSelection();
  } else setSelected(item.url,on);
  anchor=item.url;
}
function buildCard(item) {
  const card = document.createElement('div');
  card.className = 'card' + (state.selected.has(item.url) ? ' selected' : '');
  card.dataset.url = item.url;
  card.dataset.kind=item.kind||'image';
  if(item.width>0 && item.height>0)card.dataset.ratio=String(item.height/item.width);
  card.title = '点击圆圈或名称勾选，按住 Shift 连选';

  const thumb = document.createElement('div');
  thumb.className = 'thumb';
  thumb.title = displayName(item)+' · 点击预览';
  thumb.addEventListener('click', (event) => {
    event.stopPropagation();
    openViewer(item.url);
  });

  const cached=readyThumbs.get(item);
  const img=cached?.complete&&cached.naturalWidth?cached:document.createElement('img');
  img.decoding='async';
  img.alt='';
  img.dataset.item=item.url;
  img.referrerPolicy='no-referrer';
  if(isMovie(item)){
    thumb.classList.add('playable');
    if(!xPage(state.page.url))queueMicrotask(()=>offerSite(item.url,thumb));
  }
  if(!isMovie(item)||item.thumb){
    thumb.appendChild(img);
    if(img===cached){
      img.onload=img.loadThumbnail=null;
      thumb.dataset.state='ready';
    }else{
      if(!item.original&&!item.workId&&!isMovie(item)&&!xPage(state.page.url)){
        img.onload=()=>{
          if(img.isConnected&&img.dataset.primary==='true'){
            updatePixels(item,img.naturalWidth,img.naturalHeight);
            dimEl.title=dimEl.textContent=dimensionText(item);
          }
        };
      }
      if(item.url.startsWith('data:image/')){
        img.onerror=()=>{img.remove();thumb.classList.add('broken');};
        img.src=item.url;
      }else{
        thumbnails.observe(img,thumb,(attempt,signal)=>loadTile(img,item,thumb,attempt,signal));
      }
    }
  }
  if(item.workId){
    card.dataset.work=item.workId;
    if(item.listPage)card.dataset.listPage=String(item.listPage);
    card.classList.add('work-card');
    const badge=document.createElement('span');
    badge.className='work-count';
    badge.dataset.icon='layers';
    badge.textContent=item.pages+' 页';
    thumb.appendChild(badge);
  }

  const zoom = document.createElement('button');
  zoom.type = 'button';
  zoom.className = 'zoom-btn';
  zoom.dataset.icon='expand';
  zoom.setAttribute('aria-label','预览 '+displayName(item));
  zoom.title = isMovie(item)?'播放预览':'预览大图';
  zoom.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    openViewer(item.url);
  });
  thumb.appendChild(zoom);

  const pick = document.createElement('input');
  pick.type = 'checkbox';
  pick.className = 'pick';
  pick.checked = state.selected.has(item.url);
  pick.disabled=!allowed(item);
  pick.setAttribute('aria-label','选择 '+displayName(item));
  pick.addEventListener('click', e=>{e.stopPropagation(); chooseRange(item,pick.checked,e.shiftKey);});

  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'open-link';
  open.hidden=!allowed(item) || !!item.original || !!item.workId || item.kind==='video'||item.kind==='animation';
  open.dataset.icon='external';
  open.setAttribute('aria-label','在新标签页中打开原图');
  open.title = '在新标签页打开原图';
  open.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    openOriginal(item.url);
  });

  const meta = document.createElement('div');
  meta.className = 'meta';

  const nameEl = document.createElement('span');
  nameEl.className = 'name';
  nameEl.textContent = displayName(item);
  nameEl.title=item.workId?displayName(item):linkLabel(item.url).slice(0,240);

  const dimEl = document.createElement('span');
  dimEl.className = 'dim';
  dimEl.textContent = dimensionText(item);
  dimEl.title=dimEl.textContent;

  meta.appendChild(nameEl);
  meta.appendChild(dimEl);

  card.appendChild(thumb);
  mediaLabel(card,item);
  const quality=pixelLabel(item);
  if(quality&&!item.original){
    if(isMovie(item))thumb.title+=' · '+quality;
    const label=document.createElement('span');
    label.className='grade-tag';
    label.textContent=quality;
    label.title=item.verified?'已比较同源候选的实际像素':item.stream?'仅支持未加密的同源点播清单':'来源标记，实际质量以文件为准';
    thumb.appendChild(label);
  }
  card.appendChild(pick);
  card.appendChild(open);
  card.appendChild(meta);

  card.addEventListener('click', (event) => {
    const tag = event.target && event.target.localName;
    if (tag === 'input' || tag === 'button' || tag === 'img') return;
    chooseRange(item,!state.selected.has(item.url),event.shiftKey);
  });

  return card;
}

function displayName(item) {
  if(item.workId)return item.name;
  const ext = formatOf(item);
  const base = item.name ? item.name : basenameFromUrl(item.url);
  return ext ? `${base.replace(/\.(jpg|jpeg|gif|apng|png|webp|svg|ico|bmp|avif|tiff?|mp4|m4v|mov|webm)$/i,'')}.${ext}` : base;
}

function dimensionText(item) {
  if(item.workId) return [item.userName, '#'+item.workId].filter(Boolean).join(' · ');
  const ext = formatOf(item).toUpperCase() || '未知';
  const size = item.width > 0 && item.height > 0 ? `${item.width}×${item.height}` :
    xPage(state.page?.url)&&item.hd?'原图尺寸待确认':'尺寸未知';
  if (item.original) return 'P'+item.number+' · '+size+' · 原图';
  const extra = !allowed(item) ? ' · 仅预览' : item.hd ? (xPage(state.page?.url)?'':' · 高清候选') : item.from === 'bg' ? ' · 背景图' : '';
  return `${size} · ${ext}${extra}`;
}

// 共用已解码的缩略图绘制叠片和预览条，不发起新的网络请求。
function thumbCanvas(img,size=100){
  if(!img?.complete||!img.naturalWidth||!img.naturalHeight)return null;
  const tile=document.createElement('canvas');
  tile.width=tile.height=size;
  const side=Math.min(img.naturalWidth,img.naturalHeight);
  try{
    tile.getContext('2d').drawImage(img,(img.naturalWidth-side)/2,(img.naturalHeight-side)/2,side,side,0,0,size,size);
    return tile;
  }catch{return null;}
}
let stackFrame=0,stackImages=[];
function scheduleStack(){
  if(stackFrame)return;
  stackFrame=requestAnimationFrame(()=>{
    stackFrame=0;
    const images=[];
    if(state.selected.size){
      for(const card of el('grid').querySelectorAll('.selected')){
        const img=card.querySelector('.thumb img');
        if(img?.complete && img.naturalWidth && img.naturalHeight)images.push(img);
        if(images.length===(manager?5:3))break;
      }
    }
    el('contactSize').textContent=state.selected.size+(workMode()?' 部':' 项');
    if(images.length===stackImages.length && images.every((img,i)=>img===stackImages[i]))return;
    stackImages=images;
    el('stack').replaceChildren(...images.slice(0,3).map(img=>thumbCanvas(img)).filter(Boolean));
    if(!manager)return;
    const strip=el('contactStrip');
    strip.replaceChildren();
    for(const img of images){
      const tile=thumbCanvas(img,144);
      if(!tile)continue;
      const button=document.createElement('button');
      button.type='button';
      button.title=img.closest('.thumb').title;
      button.setAttribute('aria-label',button.title);
      button.onclick=()=>openViewer(img.dataset.item);
      button.appendChild(tile);
      strip.appendChild(button);
    }
    el('contact').hidden=!strip.childElementCount;
  });
}

function updateCounts() {
  scheduleStack();
  const filters=parseNum(el('minW').value)||parseNum(el('minH').value)||el('typeSel').value||el('sortSel').value!=='page';
  el('filterBtn').classList.toggle('active',!!filters);
  el('resetFilters').disabled=!filters;
  const selected = state.selected.size;
  el('downloadBtn').dataset.count=selected&&!state.submitting?String(selected):'';
  el('invert').disabled=!state.view.length;
  el('clearSel').disabled=!selected;
  el('selectAll').disabled=!state.view.length;
  el('downloadAcross').hidden=true;
  if(workMode()){
    const chosen=state.raw.filter(i=>state.selected.has(i.url));
    const pages=chosen.reduce((n,i)=>n+i.pages,0);
    el('selectInPage').disabled=!state.raw.length || !state.pager;
    el('count').textContent=(state.view.length===state.raw.length?'':state.view.length+' / ')+state.raw.length+' 部作品';
    el('selectAll').title='选择当前列表中的 '+state.view.length+' 部作品';
    el('copyBtn').disabled=!selected;
    el('summary').textContent='已选 '+selected+' 部'+(selected?' · 约 '+pages+' 页':'')+(state.limited?' · 已达上限':'');
    el('summary').title=el('summary').textContent;
    if(!state.submitting)el('downloadBtn').textContent='下载全部原图';
    el('downloadBtn').disabled=!selected || !!state.submitting;
    return;
  }
  const view = state.view.length;
  const total = state.raw.length;

  el('count').textContent = view === total ? `${total} 项` : `${view} / ${total} 项`;

  const selectable=state.view.filter(allowed).length;
  const chosen=state.view.filter(i=>state.selected.has(i.url));
  const detail=brief(chosen);
  el('selectAll').title='选择当前列表中的 '+selectable+' 项可下载媒体';
  el('copyBtn').disabled=chosen.length===0;
  const hidden=selected-chosen.length;
  const across=el('downloadAcross');
  across.hidden=!hidden;
  across.disabled=!!state.submitting;
  across.textContent='全部已选 '+selected;
  const bits = [hidden?'当前 '+chosen.length+' · 隐藏 '+hidden:'已选 '+selected+(state.page?.artwork?' 张':' 项')];
  if (state.limited) bits.push('部分结果受限');
  if(detail&&!state.page?.artwork)bits.push(detail);
  el('summary').title=bits.join(' · ');
  // 主次分明地显示勾选数与构成，在窄弹窗里为保存位置留出一行。
  const primary=document.createElement('strong');
  primary.textContent=bits.shift();
  el('summary').replaceChildren(primary);
  if(bits.length){
    const detailText=document.createElement('span');
    detailText.textContent=' · '+bits.join(' · ');
    el('summary').append(detailText);
  }

  const btn = el('downloadBtn');
  btn.dataset.count=chosen.length&&!state.submitting?String(chosen.length):'';
  if(!state.submitting)btn.textContent=hidden?'下载当前':'下载选中';
  btn.disabled=chosen.length===0 || !!state.submitting;
}

function paintCards(onlyUrl) {
  const cards = el('grid').querySelectorAll('.card');
  cards.forEach((card) => {
    if (onlyUrl && card.dataset.url !== onlyUrl) return;
    const on = state.selected.has(card.dataset.url);
    card.classList.toggle('selected', on);
    const box = card.querySelector('.pick');
    if (box) box.checked = on;
  });
}

function setSelected(url, on) {
  if (url.startsWith('data:')) return toast('内联图仅供预览');
  if (on) state.selected.add(url);
  else state.selected.delete(url);
  persistPicks();
  if (workMode() && state.workMode==='picked' && el('viewer').hidden) {applyFilters();render();return;}
  paintCards(url);
  updateCounts();
  const item = viewerItem();
  if (item && item.url === url) paintViewerPick();
}

function syncSelection() {
  persistPicks();
  if (workMode() && state.workMode==='picked' && el('viewer').hidden) {applyFilters();render(); return;}
  paintCards();
  updateCounts();
  paintViewerPick();
}

/* ---------------------------- 大图预览 ---------------------------- */

const viewerState = { index:-1, parts:[], part:0, backup:null };
let viewerRequest;
function clearDraft(){
  const canvas=el('viewerDraft');
  if(!canvas.hidden){
    canvas.hidden=true;
    canvas.width=canvas.height=1;
  }
  el('viewerRetryFull').hidden=true;
}
function showDraft(item,backups){
  const tile=readyThumbs.get(item);
  if(item.kind!=='image'||!tile?.complete||!tile.naturalWidth||!tile.naturalHeight||
    !backups.includes(thumbnailSources.get(tile)))return false;
  const canvas=el('viewerDraft');
  canvas.width=tile.naturalWidth;
  canvas.height=tile.naturalHeight;
  try{
    canvas.getContext('2d').drawImage(tile,0,0);
    canvas.hidden=false;
    return true;
  }catch{return false;}
}
function nextPreview(){
  viewerRequest?.abort();
  clearDraft();
  viewerState.backup=null;
  viewerRequest=new AbortController();
  return viewerRequest.signal;
}
function movePart(delta) {
  const target=viewerState.part+delta;
  if(!viewerItem()?.workId || !viewerState.parts[target])return;
  viewerState.part=target;
  paintPart(viewerItem());
}
function paintPart(work) {
  nextPreview();
  const image=el('viewerImg');
  const part=viewerState.parts[viewerState.part];
  image.dataset.request=crypto.randomUUID();
  image.dataset.item=part.url||'';
  image.removeAttribute('src');
  el('aura').hidden=true;
  image.hidden=true;
  el('viewerCanvas').classList.remove('actual-size');
  el('viewerOpen').textContent='实际大小';
  el('viewerOpen').disabled=true;
  el('viewerFallback').hidden=true;
  el('viewerLoading').hidden=true;
  el('partLabel').textContent=(viewerState.part+1)+' / '+viewerState.parts.length+' 页';
  el('partPrev').disabled=viewerState.part===0;
  el('partNext').disabled=viewerState.part>=viewerState.parts.length-1;
  el('viewerMeta').textContent=part.error || ('P'+part.number+' · '+part.width+'×'+part.height);
  if(!part.url){el('viewerFallback').hidden=false;return;}
  pixivLarge(image,part,image.dataset.request,work);
}
async function viewWork(work,request) {
  viewerState.parts=[];
  viewerState.part=0;
  el('partPrev').disabled=el('partNext').disabled=true;
  el('partLabel').textContent='读取页码…';
  el('viewerMeta').textContent='正在读取作品页数';
  el('viewerLoading').hidden=false;
  const current=()=>viewerItem()===work && el('viewerImg').dataset.request===request;
  try{
    const res=await chrome.runtime.sendMessage({type:'work-pages',workId:work.workId});
    if(!current())return;
    if(!res?.ok || !res.pages?.length)throw new Error(res?.error||'分图清单为空');
    work.pages=res.pages.length;
    viewerState.parts=res.pages;
    const badge=el('grid').querySelector('[data-work="'+work.workId+'"] .work-count');
    if(badge)badge.textContent=work.pages+' 页';
    updateCounts();
    paintPart(work);
  }catch(e){
    if(!current())return;
    el('partLabel').textContent='无法读取';
    el('viewerLoading').hidden=true;
    el('viewerFallback').hidden=false;
    el('viewerMeta').textContent=e.message;
  }
}

function viewerItem() {
  return viewerState.index >= 0 ? state.view[viewerState.index] : null;
}

function openViewer(url) {
  const index = state.view.findIndex((item) => item.url === url);
  if (index < 0) return;
  viewerState.index = index;
  returnTo=document.activeElement;
  document.querySelector('.head').inert=true;
  document.querySelector('.workspace').inert=true;
  el('viewer').hidden=false;
  paintViewer();
  el('viewerClose').focus({preventScroll:true});
}

function closeViewer() {
  viewerRequest?.abort();
  clearDraft();
  viewerState.backup=null;
  stopVideo();
  viewerState.index = -1;
  viewerState.parts=[];
  el('viewer').hidden = true;
  el('strip').replaceChildren();
  el('aura').hidden=true;
  el('aura').width=44;
  document.querySelector('.head').inert=false;
  document.querySelector('.workspace').inert=false;
  if(returnTo?.isConnected)returnTo.focus({preventScroll:true});
  returnTo=null;
  const img = el('viewerImg');
  img.onload = null;
  img.onerror = null;
  delete img.dataset.item;
  delete img.dataset.request;
  el('viewerLoading').hidden=true;
  img.removeAttribute('src');
  img.hidden = false;
  el('viewerFallback').hidden = true;
  if(refreshTypes)queueMicrotask(reconcileTypes);
  if(workMode() && state.workMode==='picked' && state.view.some(item=>!state.selected.has(item.url))){
    applyFilters();render();
  }
}

function stepViewer(delta) {
  if (viewerState.index < 0) return;
  const total = state.view.length;
  if (total === 0) {
    closeViewer();
    return;
  }
  viewerState.index = (viewerState.index + delta + total) % total;
  paintViewer();
}

// 大图外侧的环境色仅取自当前画面，原图本身不应用滤镜。
function drawAura(){
  const img=el('viewerImg');
  const canvas=el('aura');
  if(el('viewer').hidden||!img.naturalWidth||matchMedia('(prefers-reduced-transparency: reduce)').matches)return;
  try{
    const ctx=canvas.getContext('2d');
    ctx.clearRect(0,0,canvas.width,canvas.height);
    ctx.drawImage(img,0,0,canvas.width,canvas.height);
    canvas.hidden=false;
  }catch{canvas.hidden=true;}
}

// 普通图片和单部作品详情使用相邻缩略图，作品集保留独立的作品内翻页键。
function paintStrip(){
  const strip=el('strip');
  strip.hidden=true;
  strip.replaceChildren();
  if(!manager||viewerItem()?.workId||state.view.length<2)return;
  const current=viewerState.index;
  const start=Math.max(0,Math.min(current-3,state.view.length-7));
  const cards=el('grid').querySelectorAll('.card');
  for(let i=start;i<Math.min(state.view.length,start+7);i++){
    const item=state.view[i];
    const b=document.createElement('button');
    b.type='button';
    b.title=displayName(item);
    b.setAttribute('aria-label','第 '+(i+1)+' 项 · '+b.title);
    if(i===current)b.setAttribute('aria-current','true');
    const img=cards[i]?.querySelector('.thumb img');
    const sample=img?.dataset.item===item.url?thumbCanvas(img):null;
    if(sample)b.appendChild(sample);
    if(!b.childNodes.length)b.textContent=String(i+1);
    b.onclick=()=>{if(i!==current)stepViewer(i-viewerState.index);};
    strip.appendChild(b);
  }
  strip.hidden=false;
}

function paintViewer() {
  const signal=nextPreview();
  stopVideo();
  const item = viewerItem();
  if (!item) {
    closeViewer();
    return;
  }

  const fromStrip=el('strip').contains(document.activeElement);
  paintStrip();
  if(fromStrip)el('strip').querySelector('[aria-current]')?.focus({preventScroll:true});
  el('aura').hidden=true;
  const img = el('viewerImg');
  const fallback = el('viewerFallback');
  img.onload=img.onerror=null;
  img.removeAttribute('src');
  img.dataset.item=item.url;
  img.alt=displayName(item);
  img.dataset.request=crypto.randomUUID();
  el('viewerCanvas').classList.remove('actual-size');
  el('viewerLoading').hidden=true;
  el('viewerOpen').textContent=item.original||item.workId?'实际大小':isMovie(item)?'打开原片':'打开原图';
  el('viewerLoading').textContent=isMovie(item)?'正在载入视频…':'正在加载原图…';
  fallback.querySelector('span').textContent='请检查网络和作品访问权限。';
  img.hidden=!!(item.original||item.workId);
  el('parts').hidden=!item.workId;
  el('viewerDownload').textContent=item.workId?'下载整部':item.kind==='video'?'下载视频':item.kind==='animation'?'下载动图':'下载这张';
  el('viewerPrev').title=item.workId?'上一部作品':'上一项';
  el('viewerNext').title=item.workId?'下一部作品':'下一项';
  document.querySelector('.viewer-tip').textContent=item.workId?'← → 切换作品　↑ ↓ 翻页　空格勾选整部':'← → 翻页　空格 选中／取消　Esc 关闭';
  fallback.hidden=true;
  if(isMovie(item)){
    img.hidden=true;
    el('viewerLoading').hidden=false;
    if(state.page.xMissing?.includes(xVideos)){
      el('viewerLoading').hidden=true;
      fallback.hidden=false;
      fallback.querySelector('span').textContent='请先关闭预览，点击「启用 X 媒体」授权视频来源';
    }else showVideo(item,state.page.url,{signal,strict:el('quality').value==='strict',
      ready(backup){
        viewerState.backup=backup;
        el('viewerLoading').hidden=true;
        paintViewerInfo(item);
      },
      failed(message){
        el('viewerLoading').hidden=true;
        fallback.hidden=false;
        fallback.querySelector('span').textContent=message;
        offerSite(item.url,img);
      },
    });
  }else if(item.workId){
    viewWork(item,img.dataset.request);
  } else if(item.original) {
    pixivLarge(img,item,img.dataset.request);
  } else {
    img.referrerPolicy='no-referrer';
    img.hidden=true;
    el('viewerLoading').hidden=false;
    const current=()=>!signal.aborted&&viewerItem()===item;
    const done=()=>{
      if(!current()||!img.naturalWidth)return;
      clearDraft();
      el('viewerLoading').hidden=true;
      img.hidden=false;
      if(viewerState.backup){
        el('viewerRetryFull').hidden=false;
        el('viewerOpen').textContent='打开预览图';
        el('viewerUrl').textContent=el('viewerUrl').title=linkLabel(viewerState.backup.url);
        paintViewerInfo(item);
        return;
      }
      item.naturalWidth=img.naturalWidth;
      item.naturalHeight=img.naturalHeight;
      if(allowed(item)){
        updatePixels(item,item.naturalWidth,item.naturalHeight);
        const card=Array.from(el('grid').querySelectorAll('.card')).find(c=>c.dataset.url===item.url);
        const dim=card?.querySelector('.dim');
        if(dim)dim.title=dim.textContent=dimensionText(item);
      }
      paintViewerInfo(item);
    };
    const failed=res=>{
      if(!current())return;
      el('viewerLoading').hidden=true;
      clearDraft();
      img.hidden=true;fallback.hidden=false;
      fallback.querySelector('span').textContent=failureText(res);
    };
    if(item.url.startsWith('data:image/')){
      img.onload=done;
      img.onerror=()=>failed();
      img.src=item.url;
    }else{
      // 只借用已解码的小图过渡，不增加请求，不把小图尺寸写入首选文件。
      const quality=el('quality').value;
      const backups=imageBackups(item,state.page.url,quality);
      const request=img.dataset.request;
      const stage=text=>{if(current())el('viewerLoading').textContent=text;};
      if(backups.length&&showDraft(item,backups))stage('正在显示缩略图，原图加载中…');
      previewImage({
        url:item.url,backups,signal,stage,
        retry:copyable(item.url)&&!xPage(state.page.url)&&item.kind==='image',
        load:url=>loadImage(img,item,url,{large:true,request,signal}),
      }).then(res=>{
        if(!current())return;
        if(!res.ok)return failed(res);
        if(res.backup)viewerState.backup={url:res.backup,ext:res.ext,width:img.naturalWidth,height:img.naturalHeight};
        done();
      }).catch(()=>failed());
    }
  }

  el('viewerName').textContent = displayName(item);
  el('viewerIdx').textContent = `${viewerState.index + 1} / ${state.view.length}`;
  el('viewerUrl').textContent=el('viewerUrl').title=linkLabel(item.url);
  el('viewerPrev').disabled = state.view.length < 2;
  el('viewerNext').disabled = state.view.length < 2;
  paintViewerInfo(item);
  paintViewerPick();
}

function paintViewerInfo(item) {
  const backup=viewerState.backup;
  const size = backup ? `${backup.width}×${backup.height}` :
    item.naturalWidth > 0
      ? `${item.naturalWidth}×${item.naturalHeight}`
      : item.width > 0 && item.height > 0
        ? `${item.width}×${item.height}`
        : '尺寸未知';
  const ext = formatOf(backup||item).toUpperCase() || '未知';
  const bg = item.from === 'bg' ? ' · CSS 背景图' : '';
  const isData = String(item.url).startsWith('data:');
  const inline = isData ? ' · 内联图片' : '';
  el('viewerMeta').textContent=[kindName[item.kind],size,ext+bg+inline,backup?'备用预览':pixelLabel(item)].filter(Boolean).join(' · ');

  const dl = el('viewerDownload');
  dl.disabled = el('viewerPick').disabled = el('viewerOpen').disabled = isData;
  el('viewerOpen').dataset.icon=(item.workId||item.original)?'expand':'external';
  if (item.original || item.workId) el('viewerOpen').disabled=true;
  if(item.workId){el('viewerMeta').textContent='正在读取作品页数';dl.title='下载此作品的所有静态原图';return;}
  dl.title = isData ? '内联图仅预览' : '只下载当前项';
}

function paintViewerPick() {
  const item = viewerItem();
  const btn = el('viewerPick');
  if (!item) {
    btn.textContent = '选中这张';
    btn.classList.remove('on');
    return;
  }
  const on = state.selected.has(item.url);
  btn.setAttribute('aria-pressed',String(on));
  btn.textContent = on ? '已选中' : item.workId?'选中整部':isMovie(item)?'选中此项':'选中这张';
  btn.classList.toggle('on', on);
}

function onViewerKey(event) {
  if (el('viewer').hidden) return;
  const key = event.key;
  if(event.target===el('viewerVideo')&&key!=='Escape')return;
  if (viewerItem()?.workId && (key==='ArrowDown'||key==='ArrowUp')) {
    event.preventDefault();
    movePart(key==='ArrowDown'?1:-1);
  } else if (key === 'Escape') {
    event.preventDefault();
    closeViewer();
  } else if (key === 'ArrowLeft') {
    event.preventDefault();
    stepViewer(-1);
  } else if (key === 'ArrowRight') {
    event.preventDefault();
    stepViewer(1);
  } else if (key === ' ' || key === 'Spacebar') {
    const item = viewerItem();
    if (!item) return;
    event.preventDefault();
    setSelected(item.url, !state.selected.has(item.url));
  }
}

/* ---------------------------- 下载 ---------------------------- */

async function downloadSelected() {
  const chosen = (workMode()?state.raw:state.view).filter((item) => state.selected.has(item.url));
  if (chosen.length === 0) return;
  await downloadItems(chosen);
}

async function selectUnsaved(){
  const btn=el('selectUnsaved'),source=state.page,view=state.view;
  if(!xPage(source?.url)||state.busy||btn.disabled)return;
  btn.disabled=true;
  try{
    const check=async()=>{
      const opts=await loadSettings({requireLocal:true});
      if((await loadLocation()).privateMode||!opts.historyEnabled||opts.historyScope!=='global')throw Error('仅普通模式且已启用全局下载历史时可用');
      if(source!==state.page||view!==state.view||state.busy)throw Error('图库已变化，请重新选择');
    };
    await check();
    const list=view.filter(item=>allowed(item)),picked=new Set();
    for(let i=0;i<list.length;i+=32){
      const batch=list.slice(i,i+32);
      await Promise.all(batch.map(async item=>{
        const key=await identity({url:item.url,page:source.url,mediaKind:item.kind||'image'});
        if(!key||!await known(key))picked.add(item.url);
      }));
    }
    await check();
    for(const item of list){
      if(picked.has(item.url))state.selected.add(item.url);else state.selected.delete(item.url);
    }
    syncSelection();el('toolbox').close();
    toast('当前筛选已勾选 '+picked.size+' 项，历史跳过 '+(list.length-picked.size)+' 项。隐藏勾选保留。','ok');
  }catch(e){toast(e.message||'历史暂不可读，保留原勾选','error');}
  finally{btn.disabled=false;}
}
function currentSelection(){
  return (workMode()?state.raw:state.view).filter(i=>state.selected.has(i.url));
}
function showQualityPlan(){
  const items=currentSelection();
  const groups=new Map();
  for(const item of items){
    const grade=item.workId?'作品 · 提交后逐页核验':item.original?'Pixiv 原图清单':item.verified?'像素已实测':pixelLabel(item)||'尚未核验';
    groups.set(grade,(groups.get(grade)||0)+1);
  }
  el('toolbox').close();
  el('planStatus').textContent=items.length?'将提交 '+items.length+' 项 · 隐藏勾选 '+(state.selected.size-items.length)+' 项不提交':'请先在图库勾选要下载的媒体';
  el('planGroups').replaceChildren();
  for(const [key,value] of groups){
    const label=document.createElement('div'),count=document.createElement('b');
    label.textContent=key;count.textContent=String(value);label.append(count);el('planGroups').append(label);
  }
  el('useStrict').disabled=el('planDownload').disabled=!items.length;
  el('qualitySheet').showModal();
}

async function downloadItems(chosen,allKinds=false,strictOnce=false) {
  if (!chosen || chosen.length === 0) return;

  if(state.page?.xMissing?.length&&chosen.some(i=>state.page.xMissing.includes(isMovie(i)?xVideos:xImages))){
    notice();
    return toast('请先点击「启用 X 媒体」授权所选来源，已保留勾选');
  }
  if(!allKinds&&chosen.some(i=>!i.workId&&!i.original&&!picker.includes(i)))return toast('媒体分类已更新，请重新核对勾选。');
  const btn = el('downloadBtn');
  const label = btn.textContent;
  if(state.submitting) return;
  state.submitting=true;
  btn.disabled = true;
  btn.dataset.count='';
  btn.textContent = '正在加入队列…';

  try {
    const items = chosen.map((item) => ({
      workId:item.workId,owner:item.owner,userName:item.userName,
      kind:item.kind||'image',motionVideo:!!item.motionVideo,
      url: item.url,
      name: item.name || basenameFromUrl(item.url),
      postId:item.postId,mediaIndex:item.mediaIndex,stream:item.stream,
      authorName:item.authorName,publishedAt:item.publishedAt,hd:!!item.hd,ext:item.ext,number:item.number,
      alternatives:item.alternatives,
      original:!!item.original, width:item.width, height:item.height,
    }));
    const pageUrl = (state.page && state.page.url) || (state.tab && state.tab.url) || '';
    const resp = await chrome.runtime.sendMessage({
      type:'enqueue',tabId:state.tab.id,mediaKinds:allKinds?['image','animation','video']:picker.selected,
      ignoreHistory:el('ignoreHistory').checked,
      quality:strictOnce?'strict':el('quality').value,minWidth:allKinds?0:parseNum(el('minW').value),minHeight:allKinds?0:parseNum(el('minH').value),
      items,
      site: siteFromUrl(state.page && state.page.url ? state.page.url : pageUrl),
      pageUrl,
    });

    if (!resp || !resp.ok) throw new Error((resp && resp.error) || '后台没有响应');

    tools.resetBypass();
    if(resp.choosing){toast('请在新标签页确认本批保存位置');return true;}
    if(resp.works) {
      toast('已提交 '+resp.queued+' 部，后台将逐页核对原图'+(resp.skipped?' · 跳过 '+resp.skipped+' 部已在队列中的作品':''),'ok',4500);
    } else if (!resp.queued) {
      toast(
        resp.skipped
          ? '内联图仅供预览'
          : '没有可下载的媒体（浏览器拒绝了这些链接）',
        'error'
      );
    } else {
      const extra = resp.skipped ? `（${resp.skipped} 张内联图片已跳过）` : '';
      toast(`已加入队列 ${resp.queued} 项 → ${[resp.location,resp.folder].filter(Boolean).join('/')}${extra}`, 'ok', 5000);
    }
    return !!(resp.queued||resp.works);
  } catch (err) {
    toast('加入队列失败：' + String((err && err.message) || err), 'error', 5000);
  } finally {
    state.submitting=false;
    btn.textContent = label;
    btn.disabled = state.selected.size === 0;
    updateCounts();
    pollStatus();
  }
}


function taskRow(name,note,id,action='retry') {
  const row=document.createElement('div');
  row.className='task-row';
  const span=document.createElement('span'),detail=document.createElement('small');
  span.textContent=name;
  detail.textContent=note;
  span.appendChild(detail);
  row.appendChild(span);
  if (id) {
    const btn=document.createElement('button');
    btn.className='mini';
    btn.textContent=action==='retry-original'?'补下首选':'重试';
    btn.setAttribute('aria-label',btn.textContent+' '+name);
    btn.onclick=()=>taskAction(action,id);
    row.appendChild(btn);
  }
  return row;
}
function queueLabel(s){
  if(s.recovered)return '等待确认恢复';
  if(s.paused)return s.fetching||s.saving?'暂停派发与视频':'队列已暂停';
  if(s.offline)return '等待联网';
  return '正在下载';
}
function transferInfo(s){
  const parts=[];
  const speed=s.bytesPerSecond;
  if(!s.transferring)return parts;
  if(Number.isFinite(speed)&&speed>0){
    const unit=speed>=1048576?1048576:speed>=1024?1024:1;
    const rate=speed/unit;
    const value=rate.toFixed(unit===1||rate>=100?0:1);
    parts.push(value+' '+(unit===1?'B':unit===1024?'KiB':'MiB')+'/s');
  }
  if(Number.isFinite(s.etaSeconds)&&s.etaSeconds>=0){
    const t=Math.max(1,Math.ceil(s.etaSeconds));
    const value=t<60?t+' 秒':t<3600?Math.ceil(t/60)+' 分钟':(t/3600).toFixed(1)+' 小时';
    parts.push('当前 '+s.transferring+' 项约剩 '+value);
  }
  return parts;
}
function allFromHistory(s){
  return !!s.total&&s.total===s.historySkipped;
}
function queueNote(s){
  const notes=[];
  if(s.warning)notes.push(s.warning);
  if(s.recovered)notes.push('上次有 '+s.recovered+' 项未完成。点击「继续队列」恢复，或取消等待。');
  else if(s.paused&&s.pending)notes.push('已暂停派发及视频读取。正在写入的文件会继续保存。');
  else if(s.offline&&s.pending)notes.push('网络已断开，重新联网后自动继续。');
  else if(s.artist?.reading)notes.push(s.artist.message);
  else if(s.pending)notes.push('剩余 '+s.pending+' 项，关闭图库后会继续下载。');
  else if(s.privateDone)notes.push('无痕任务已结束，明细已清理。'+(s.failed?'如需重试请重新勾选。':''));
  else if(s.failed)notes.push('有 '+s.failed+' 项未完成，可在下方查看原因并重试。');
  else if(allFromHistory(s))notes.push('全部 '+s.total+' 项都已记录，本次没有重复保存。');
  else if(s.total)notes.push('已保存 '+s.done+' 项。');
  if(s.paused&&!s.pending)notes.push('新任务将在点击「继续队列」后开始。');
  if(s.historySkipped&&!allFromHistory(s))notes.push('根据历史跳过 '+s.historySkipped+' 项。');
  if(s.fallback&&!s.privateDone)notes.push('有 '+s.fallback+' 项使用了备用地址。');
  if(s.notRecoverable)notes.push(s.notRecoverable+' 项只能在本次浏览器会话中继续。');
  return notes.join('')||'勾选媒体后，点击底部的下载按钮。';
}
function paintQueue(s){
  const paused=state.queuePaused=!!(s.paused||s.recovered);
  const rate=transferInfo(s);
  const prefs=state.location?.privateMode?'无痕模式 · 不保留历史和恢复记录':
    '历史去重'+(s.historyEnabled?'已开':'已关')+' · 重启恢复'+(s.resumeEnabled?'已开':'已关');
  el('queueOptions').textContent=prefs;
  el('quickOptions').title=prefs+'，打开设置';
  for(const id of ['quickPause','pauseQueue']){
    const button=el(id);
    button.hidden=!s.pending&&!paused;
    button.dataset.icon=paused?'play':'pause';
    button.textContent=(paused?'继续':'暂停')+(id==='quickPause'?'':'队列');
    button.title=paused?'继续等待中的下载':'暂停新任务及视频读取，磁盘写入会继续';
  }
  el('queueControls').hidden=!s.pending&&!paused;
  el('transferStatus').textContent=rate.join('\n')||
    (s.recovered?'待恢复 '+s.recovered+' 项':paused&&!s.pending?'等待新任务':paused||s.offline?'还剩 '+s.pending+' 项':
      s.saving?'正在保存文件':s.transferring?'正在传输…':'等待传输…');

  state.showCompact=!!(s.total||s.warning||paused);
  el('compact').hidden=!state.showCompact||!el('tasks').hidden;
  el('compact').toggleAttribute('data-waiting',!!(paused||s.pending&&s.offline));
  el('quickRetry').hidden=!s.failed||s.privateDone;
  const first=s.recovered?'上次未完成 '+s.recovered+' 项':paused&&!s.pending?'队列已暂停':s.pending&&(paused||s.offline)?queueLabel(s)+' · 剩余 '+s.pending:
    s.unresolved?'待解析 '+s.unresolved+' 部':s.pending?'下载剩余 '+s.pending:'下载记录';
  const progress=[first];
  if(allFromHistory(s))progress.push('全部 '+s.historySkipped+' 项已下过');
  else{
    if(s.total)progress.push('已保存 '+s.done);
    if(s.failed)progress.push('失败 '+s.failed);
    if(s.historySkipped)progress.push('历史跳过 '+s.historySkipped);
    if(s.duplicate>s.historySkipped)progress.push('本批去重 '+(s.duplicate-s.historySkipped));
    if(s.fallback)progress.push('回退 '+s.fallback);
    if(s.cancelled)progress.push('取消 '+s.cancelled);
  }
  const hint=rate.join(' · ')||(s.recovered?'继续队列或取消等待':paused&&!s.pending?'新任务将等待继续':
      paused&&s.pending?'视频读取暂停，文件写入继续':s.offline&&s.pending?'联网后自动继续':'');
  const extra=[s.warning,hint,s.notRecoverable?s.notRecoverable+' 项仅本次有效':''].filter(Boolean).join(' · ');
  el('quickProgress').title=el('quickProgress').textContent=progress.join(' · ');
  el('quickTransfer').hidden=!extra;
  el('quickTransfer').title=el('quickTransfer').textContent=extra;
}

// 速度实时变化时不重建任务明细，避免用户点击重试时按钮被替换。
function taskList(id,items,renderRow){
  const target=el(id);
  const signature=JSON.stringify(items);
  if(target.lastRows===signature)return;
  target.replaceChildren(...items.map(renderRow));
  target.lastRows=signature;
}
let statusSequence=0,lastRendered=0;
async function pollStatus() {
  try {
    const seq=++statusSequence;
    const s=await chrome.runtime.sendMessage({type:'status',details:manager});
    if (!s?.ok||seq<lastRendered) return;
    lastRendered=seq;
    const signature=JSON.stringify(s);
    if (lastStatus===signature) return;
    lastStatus=signature;
    state.artistReading=!!s.artist?.reading;
    el('artistNotice').hidden=!s.artist?.message;
    el('artistNotice').textContent=s.artist?.message||'';
    state.busyAuthors=s.busyAuthors;
    paintAuthor();
    el('cancelBtn').hidden=!(s.queued||s.unresolved||state.artistReading);
    el('cancelBtn').textContent=state.artistReading?'停止读取':s.queued?'取消等待 ('+s.queued+')':'取消清单';
    const count=s.total-s.pending;
    paintStatus(s,count);
    paintQueue(s);
    if (!manager) return;
    el('workReport').hidden=!s.workCount;
    el('workReport').querySelector('summary').textContent='作品进度 · '+s.workCount+' 部';
    taskList('workProgress',s.works||[],work=>{
      const row=taskRow(work.name,'#'+work.id);
      const progress=document.createElement('b');
      progress.textContent=work.total ? (work.done+(work.duplicate||0))+' / '+work.total+' 页' : work.failed?'清单失败':work.cancelled?'已取消':'读取中';
      if(work.duplicate)progress.textContent+=' · 跳过 '+work.duplicate;
      if(work.failed){progress.classList.add('bad');if(work.total)progress.textContent+=' · 失败 '+work.failed;}
      else if(work.cancelled && work.total)progress.textContent+=' · 取消 '+work.cancelled;
      row.append(progress);
      return row;
    });
    el('progressText').textContent=s.total?count+' / '+s.total:'暂无任务';
    el('percent').textContent=s.total?Math.floor(100*count/s.total)+'%':'';
    if(state.artistReading&&!s.total)el('progressText').textContent='准备下载…';
    if(s.unresolved) {
      el('progressText').textContent='已保存 '+s.done+' 项';
      el('percent').textContent='待展开 '+s.unresolved+' 部';
    }
    el('progress').max=s.total||1;
    el('progress').value=count;
    for (const name of ['queued','done','duplicate','failed','cancelled']) el(name).textContent=s[name];
    el('running').textContent=s.fetching+s.saving;
    el('clearJobs').disabled=!!s.pending || state.artistReading || !(s.total||s.artist);
    el('statusNote').textContent=queueNote(s);
    if(s.unresolved||s.artist?.reading)el('progress').removeAttribute('value');
    taskList('liveList',s.running||[],t=>taskRow(t.name,t.state==='saving'?'正在保存':'正在获取 · 第 '+(t.attempt||1)+' 次'));
    el('failureHeading').hidden=!s.failed||s.privateDone;
    taskList('failures',s.errors||[],t=>taskRow(t.name,t.error,t.id));
    const backups=s.privateDone?[]:s.fallbacks||[];
    el('fallbackReport').hidden=!backups.length;
    el('fallbackTitle').textContent='备用文件 · '+backups.length;
    taskList('fallbackList',backups,t=>taskRow(t.name,t.width&&t.height?t.width+' × '+t.height+' 像素':'备用地址',t.id,'retry-original'));
  } catch { /* 后台唤醒后下次轮询 */ }
}
function openOriginal(url) {
  if (url.startsWith('data:')) {
    toast('这是页面内联的 data: 图片，不能在新标签页里打开', 'error');
    return;
  }
  if(state.location?.privateMode)return toast('无痕下载中请使用扩展内预览');
  if(!confirm('即将在普通标签页打开原链接，浏览器可能使用目标网站的登录状态。继续吗？'))return;
  chrome.tabs.create({ url }).catch(() => {
    toast('无法打开该媒体', 'error');
  });
}

/* ---------------------------- 小工具 ---------------------------- */

function parseNum(value) {
  const n = parseInt(String(value == null ? '' : value).replace(/[^\d]/g, ''), 10);
  return Number.isFinite(n) ? n : 0;
}

function hostLabel(url) {
  try {
    return new URL(String(url)).hostname.replace(/^www\./i, '');
  } catch (err) {
    return '';
  }
}

function setSiteLabel(text) {
  el('siteLabel').textContent = text;
  el('siteLabel').title=text;
}

function setBusy(busy) {
  el('grid').classList.toggle('is-busy', !!busy);
  el('grid').setAttribute('aria-busy',String(busy));
  el('rescanBtn').disabled = !!busy;
  el('scrollBtn').disabled = !!busy;
  el('quality').disabled=!!busy;
  el('managerBtn').disabled=!!busy;
}

function showEmpty(title, detail) {
  const box = el('empty');
  box.textContent = '';
  const heading = document.createElement('strong');
  heading.textContent = title;
  box.appendChild(heading);
  if (detail) {
    const text = document.createElement('span');
    text.textContent = detail;
    box.appendChild(text);
  }
  box.hidden = false;
  el('grid').hidden = true;
}

function explain(message) {
  const m = String(message || '');
  if (/cannot be scripted|extensions gallery|chrome:\/\/|edge:\/\//i.test(m)) {
    return '该页面受浏览器保护，扩展无法注入脚本。请打开普通网页（http/https）后再试。';
  }
  if (/file:\/\//i.test(m) || /Cannot access contents of url "file/i.test(m)) {
    return '要处理本地文件，请在 edge://extensions 里为本扩展打开「允许访问文件网址」。';
  }
  if (/No tab with id/i.test(m)) return '标签页已关闭或跳转，请重新打开扩展。';
  if (/Missing host permission|Cannot access contents/i.test(m)) {
    return '没有当前页面的访问权限：请刷新页面后再打开本扩展。';
  }
  return m || '未知错误';
}

function toast(message, kind, ms) {
  const box = el('toast');
  box.textContent = message;
  box.dataset.kind = kind || '';
  box.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    box.hidden = true;
  }, ms || 3200);
}

function rememberFilters() {
  clearTimeout(state.uiTimer);
  state.uiTimer = setTimeout(() => {
    saveUi({
      minWidth: el('minW').value,
      minHeight: el('minH').value,
      type: el('typeSel').value,
      sort: el('sortSel').value,

    });
  }, 400);
}
