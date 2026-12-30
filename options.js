import {grantSites} from './permissions.js';
import {optionalOrigin,pattern,canSignIn} from './network.js';
/**
 * 设置页逻辑。
 */

import { loadSettings, saveSettings, buildFilename, baseFolder, pixivPath, joinPath, DEFAULTS } from './lib.js';
import {defaults,effectivePlace,loadLocation,saveLocation,readEntry,permission,authorize,browse,locationLabel,locationError} from './directory.js';

const el = (id) => document.getElementById(id);

let toastTimer = 0;
let statusTimer = 0;
let place={...defaults},last=null,remember=null,forget=false,renderId=0;

document.addEventListener('DOMContentLoaded', () => {
  boot().catch((err) => {
    setStatus('设置读取失败：' + String((err && err.message) || err), 'error');
  });
});

async function boot() {
  const settings = await loadSettings();
  place=await loadLocation();
  last=await readEntry('last')||null;
  initPlaces();
  privacyControls();
  paintPlace();
  fill(settings);
  updatePreview();
  stampVersion();
  setupControls();

  el('form').addEventListener('submit', onSave);
  el('reset').addEventListener('click', onReset);
  ['folderTemplate', 'indexPrefix'].forEach((id) => {
    el(id).addEventListener('input', updatePreview);
    el(id).addEventListener('change', updatePreview);
  });
}

/** 版本号取自 manifest，避免改版本时漏掉页脚 */
function stampVersion() {
  try {
    const v = chrome.runtime.getManifest().version;
    const node = el('appVersion');
    if (node && v) node.textContent = v;
  } catch (err) {
    // 忽略
  }
}

function explainQuality() {
  el('qualityNote').textContent={
    hd:'优先取高清文件。普通网页和 X 可能改用较小的备用文件，Pixiv 作品仍会校验原图。',
    strict:'禁止降级。Pixiv 校验原图像素，X 使用原图和已知最高画质视频。普通网页只尝试首选地址，无法保证网站已公开原图。',
    current:'优先保存网页正在显示的版本，可能是预览图或缩略图。',
    all:'列出页面公开的不同分辨率，便于自行选择。'
  }[el('quality').value]||'';
}

const recordKeys=['historyEnabled','resumeEnabled'];
function fill(s) {
  el('quality').value = s.quality;
  explainQuality();
  for(const key of recordKeys)el(key).checked=s[key]===true;
  el('dedupe').checked = s.dedupe;
  el('retries').value = s.retries;
  el('concurrency').value = s.concurrency;
  el('folderTemplate').value = s.folderTemplate;
  el('indexPrefix').checked = !!s.indexPrefix;
  el('minWidth').value = s.minWidth;
  el('minHeight').value = s.minHeight;
  el('includeBackgrounds').checked = !!s.includeBackgrounds;
  el('includeDataUrls').checked = !!s.includeDataUrls;
  el('autoScroll').checked = !!s.autoScroll;
  el('autoScrollDelay').value = s.autoScrollDelay;
  el('maxItems').value = s.maxItems;
  updateSteppers();
}

function collect() {
  const folderTemplate = String(el('folderTemplate').value || '').trim();
  return {
    quality: el('quality').value,
    dedupe: el('dedupe').checked,
    // 无痕下载始终跳过记录功能，保存其他设置时保留普通模式的独立偏好。
    ...(!place.privateMode&&{
      historyEnabled: el('historyEnabled').checked,
      resumeEnabled: el('resumeEnabled').checked,
    }),
    retries: clamp(el('retries').value, 0, 3, 2),
    concurrency: clamp(el('concurrency').value, 1, 8, 4),
    folderTemplate: folderTemplate || DEFAULTS.folderTemplate,
    indexPrefix: !!el('indexPrefix').checked,
    minWidth: clamp(el('minWidth').value, 0, 10000, 0),
    minHeight: clamp(el('minHeight').value, 0, 10000, 0),
    includeBackgrounds: !!el('includeBackgrounds').checked,
    includeDataUrls: !!el('includeDataUrls').checked,
    autoScroll: !!el('autoScroll').checked,
    autoScrollDelay: clamp(el('autoScrollDelay').value, 60, 2000, 240),
    maxItems: clamp(el('maxItems').value, 50, 3000, 800),
  };
}

async function onSave(event) {
  event.preventDefault();
  const patch = collect();
  try {
    if(place.mode==='fixed'&&!place.fixed)throw Error('请点「浏览」选择固定文件夹后再保存');
    await saveSettings(patch);
    await saveLocation(place,{remember,forget});
    last=remember||last;
    await renderGrants();
    remember=null;forget=false;
    paintPlace();
    fill(await loadSettings());
    updatePreview();
    refreshRecordStats();
    setStatus('已保存', 'ok');
    toast('设置已保存');
  } catch (err) {
    locationWarning(locationError(err));
    setStatus('未保存','error');
    el('location').scrollIntoView();
  }
}

async function onReset() {
  document.querySelector('[data-theme="auto"]').click();
  document.querySelector('[data-color="jade"]').click();
  const patch = { ...DEFAULTS };
  try {
    await saveSettings(patch);
    place={...defaults};
    remember=last=null;forget=false;
    await saveLocation(place,{forget:true});
    await chrome.storage.session.remove('signedOrigin');
    await renderGrants();
    paintPlace();
    fill(await loadSettings());
    updatePreview();
    refreshRecordStats();
    setStatus('已恢复默认设置', 'ok');
    toast('已恢复默认设置');
  } catch (err) {
    setStatus('恢复失败：' + String((err && err.message) || err), 'error');
  }
}

function updatePreview() {
  try {
    const template = String(el('folderTemplate').value || '').trim() || DEFAULTS.folderTemplate;
    const folder=baseFolder({folderTemplate:template},place,'https://example.com/');
    const pixivBase=baseFolder({folderTemplate:template},place,'https://www.pixiv.net/');
    const photoFolder=place.namedPixiv?pixivPath(pixivBase,{owner:'1234',userName:'山海画室',title:'夏日海岸',workId:'56789'}):joinPath(pixivBase,'56789');
    const name = buildFilename({
      folder,
      index: 1,
      total: 12,
      name: 'photo',
      ext: 'jpg',
      indexPrefix: !!el('indexPrefix').checked,
    });
    const root=locationLabel(place);
    el('exampleFile').textContent=el('preview').textContent=joinPath(root,name);
    el('examplePixiv').textContent=joinPath(root,buildFilename({folder:photoFolder,name:'56789_p0',ext:'png',indexPrefix:el('indexPrefix').checked}));
  } catch (err) {
    el('preview').textContent = '—';
  }
}

function clamp(value, min, max, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function setStatus(text, kind) {
  const box = el('status');
  box.textContent = text;
  box.dataset.kind = kind || '';
  clearTimeout(statusTimer);
  if (kind === 'ok') {
    statusTimer = setTimeout(() => {
      box.textContent = '';
    }, 3000);
  }
}

function toast(message) {
  const box = el('toast');
  box.textContent = message;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    box.hidden = true;
  }, 2400);
}

function updateSteppers(){
  document.querySelectorAll('.stepper').forEach(row=>{
    const field=row.querySelector('input');
    row.querySelector('[data-step="-1"]').disabled=field.value!=='' && Number(field.value)<=Number(field.min);
    row.querySelector('[data-step="1"]').disabled=field.value!=='' && Number(field.value)>=Number(field.max);
  });
}
function setupControls(){
  el('quality').onchange=explainQuality;
  for(const row of document.querySelectorAll('.stepper')){
    const field=row.querySelector('input');
    field.addEventListener('input',updateSteppers);
    for(const btn of row.querySelectorAll('button'))btn.onclick=()=>{
      if(field.value==='')field.value=DEFAULTS[field.id];
      if(btn.dataset.step==='1')field.stepUp();else field.stepDown();
      updateSteppers();
    };
  }
  const folder=el('folderTemplate');
  for(const btn of document.querySelectorAll('[data-token]'))btn.onclick=()=>{
    const {selectionStart:start,selectionEnd:end,value}=folder;
    const before=start && !/[\\/]$/.test(value.slice(0,start))?'/':'';
    const token=before+btn.dataset.token;
    if(value.length-end+start+token.length>folder.maxLength){toast('目录模板已达到长度上限');return;}
    folder.setRangeText(token,start,end,'end');
    folder.focus();
    updatePreview();
  };
  const links=[...document.querySelectorAll('nav a')];
  const sync=()=>{
    const header=document.querySelector('header');
    header.classList.toggle('pinned',scrollY>15);
    const threshold=header.offsetHeight+46;
    let current=links[0];
    for(const a of links)if(document.querySelector(a.hash).getBoundingClientRect().top<=threshold)current=a;
    if(scrollY+innerHeight>=document.documentElement.scrollHeight-2)current=links.at(-1);
    for(const a of links){
      if(a===current)a.setAttribute('aria-current','location');
      else a.removeAttribute('aria-current');
    }
  };
  sync();
  window.addEventListener('scroll',sync,{passive:true});
  window.addEventListener('resize',sync);
}

function locationWarning(text=''){
  el('locationError').hidden=!text;
  el('locationError').textContent=text;
}
async function paintPlace(){
  const ticket=++renderId;
  const isBrowser=place.mode==='browser',fixed=place.mode==='fixed';
  const handle=fixed?place.fixed:last;
  for(const button of document.querySelectorAll('[data-mode]'))button.setAttribute('aria-pressed',String(button.dataset.mode===place.mode));
  el('modeNote').textContent={
    browser:'使用 Edge 的下载目录和下方子目录模板，保留浏览器下载记录。',
    fixed:'只需选一次。之后直接写入这个文件夹，不影响 Edge 的默认下载位置。',
    ask:'每次提交前确认一次文件夹，同一批次的所有作品和图片共用该位置。'
  }[place.mode];
  el('directoryBox').hidden=el('useTemplateRow').hidden=isBrowser;
  el('privateMode').checked=!!place.privateMode;
  for(const key of recordKeys)el(key).disabled=!!place.privateMode;
  el('recordMode').textContent=place.privateMode?'无痕时暂停':'仅普通模式';
  el('recordNote').textContent=place.privateMode
    ?'无痕任务不读取或写入下载历史，也不保存恢复记录。下方显示普通模式的偏好和记录数量。'
    :'两项默认关闭。关闭开关并保存会清除相应记录，恢复默认将清除两项记录。';
  el('useTemplate').checked=place.useTemplate;
  el('namedPixiv').checked=place.namedPixiv;
  el('folderName').textContent=handle?(fixed?'':'上次使用 · ')+handle.name:(fixed?'未选择文件夹':'下载时选择');
  el('folderName').title=el('folderName').textContent;
  el('forget').disabled=!(place.fixed||last);
  el('authorize').hidden=true;
  el('browse').textContent=fixed?'浏览':'预选文件夹';
  el('folderPermission').textContent=handle?'检查授权中…':fixed?'请先选择目录，再保存设置':'可预选下次浏览的起始位置';
  locationWarning();
  updatePreview();
  if(isBrowser||!handle)return;
  const state=await permission(handle);
  if(ticket!==renderId)return;
  el('folderPermission').textContent=state==='granted'?'已允许读取和写入':'需重新授权，或浏览其他位置';
  el('authorize').hidden=state==='granted';
}
function initPlaces(){
  for(const button of document.querySelectorAll('[data-mode]')){
    button.onclick=()=>{
      if(button.dataset.mode==='browser'&&place.privateMode){toast('使用 Edge 默认目录前，请先关闭无痕下载');return;}
      place.mode=button.dataset.mode;
      if(place.mode==='fixed'&&!place.fixed)place.fixed=last;
      paintPlace();
    };
  }
  for(const key of ['useTemplate','namedPixiv'])el(key).onchange=()=>{
    place[key]=el(key).checked;
    updatePreview();
  };
  el('browse').onclick=async()=>{
    const fixed=place.mode==='fixed';
    try{
      const handle=await browse(fixed?place.fixed||last:last);
      if(fixed)place.fixed=handle;
      last=remember=handle;
      forget=false;
      paintPlace();
      toast('已选择文件夹，请点「保存设置」');
    }catch(e){locationWarning(locationError(e));}
  };
  el('authorize').onclick=async()=>{
    try{await authorize(place.mode==='fixed'?place.fixed:last);paintPlace();}
    catch(e){locationWarning(locationError(e));}
  };
  el('forget').onclick=()=>{
    place.fixed=null;
    last=remember=null;forget=true;
    if(place.mode==='fixed')place.mode='ask';
    paintPlace();
    toast('保存设置后将清除目录记忆，已下载的文件会保留');
  };
}

function accessMessage(text,bad=false){
  const elMsg=el('accessMessage');
  elMsg.hidden=!text;
  elMsg.textContent=text;
  elMsg.classList.toggle('bad',bad);
}
async function renderGrants(){
  const {origins=[]}=await chrome.permissions.getAll();
  const {signedOrigin}=await chrome.storage.session.get('signedOrigin');
  const box=el('grants');
  box.replaceChildren();
  for(const host of origins){
    const origin=optionalOrigin(host.replace(/\/\*$/,''));
    if(!origin||pattern(origin)!==host)continue;
    const row=document.createElement('div');
    row.className='grant-entry';
    const label=document.createElement('strong');
    label.textContent=origin;
    row.append(label);
    const add=(name,action)=>{
      const b=document.createElement('button');b.type='button';b.className='line';b.textContent=name;
      b.onclick=async()=>{
        try{await action();await renderGrants();}catch(e){accessMessage(e.message,true);}
      };
      row.append(b);
    };
    if(canSignIn(origin)){
      if(signedOrigin===origin)add('停用登录状态',async()=>{
        await chrome.storage.session.remove('signedOrigin');accessMessage('已停用本次会话的登录状态');
      });
      else if(!place.privateMode)add('临时使用登录状态',async()=>{
        if((await loadLocation()).privateMode)throw Error('请先关闭无痕下载并保存');
        if(!confirm('本次浏览器会话中，来自 '+origin+' 的网页加载同源媒体时将使用该站登录状态。该设置会替换上一站的临时授权。是否允许？'))return;
        await chrome.storage.session.set({signedOrigin:origin});
        accessMessage('仅本次会话有效，允许同源媒体使用登录状态 · '+origin);
      });
    }
    add('撤销',async()=>{
      const removed=await chrome.permissions.remove({origins:[pattern(origin)]});
      if(!removed)throw Error('请在浏览器的扩展管理页面检查该站权限');
      if(signedOrigin===origin)await chrome.storage.session.remove('signedOrigin');
      accessMessage('已撤销 '+origin+' 的额外授权');
    });
    box.append(row);
  }
}
let statsRequest=0;
async function refreshRecordStats(){
  const ticket=++statsRequest;
  const stats=await chrome.runtime.sendMessage({type:'storage-stats'}).catch(()=>null);
  if(ticket!==statsRequest)return;
  for(const key of ['historyCount','recoveryCount']){
    const n=stats?.[key];
    el(key).textContent=stats?.ok&&Number.isSafeInteger(n)&&n>=0?String(n):'—';
  }
}
function privacyControls(){
  refreshRecordStats();
  window.addEventListener('focus',refreshRecordStats);
  chrome.storage.onChanged.addListener((changes,area)=>{
    if(area!=='local')return;
    for(const key of recordKeys)if(changes[key])el(key).checked=changes[key].newValue===true;
    if(changes.clearedAt||recordKeys.some(key=>changes[key]))refreshRecordStats();
  });
  el('clearHistory').onclick=async()=>{
    const button=el('clearHistory'),label=el('recordMessage');
    button.disabled=true;
    label.hidden=true;
    try{
      const result=await chrome.runtime.sendMessage({type:'clear-history'});
      if(!result?.ok)throw Error(result?.error||'下载历史清理未完成');
      await refreshRecordStats();
      label.textContent='已清除下载历史，已下载文件和恢复记录均保留。';
      label.classList.remove('bad');
    }catch(e){
      label.textContent=e.message;
      label.classList.add('bad');
    }finally{
      label.hidden=false;
      button.disabled=false;
    }
  };
  el('privateMode').onchange=()=>{
    place=effectivePlace({...place,privateMode:el('privateMode').checked});
    paintPlace();renderGrants();toast('请点「保存设置」使更改生效');
  };
  el('siteInput').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();el('grantSite').click();}};
  el('grantSite').onclick=async()=>{
    const input=el('siteInput').value.trim();
    const origin=optionalOrigin(input);
    if(!origin||input.replace(/\/$/,'')!==origin){
      accessMessage('请输入不含路径、参数或通配符的 HTTPS 站点地址。Pixiv 和其图片域已内置。',true);return;
    }
    try{
      const granted=await grantSites({origins:[pattern(origin)]});
      if(!granted)throw Error('未获得该站的访问权限');
      el('siteInput').value='';
      accessMessage('已授权 '+origin+'，媒体仍默认不发送 Cookie');
      await renderGrants();
    }catch(e){accessMessage(e.message,true);}
  };
  el('wipe').onclick=async()=>{
    el('wipe').disabled=true;
    try{
      const r=await chrome.runtime.sendMessage({type:'clear-activity'});
      if(!r?.ok)throw Error(r?.error||'清理未完成');
      last=remember=null;forget=false;
      paintPlace();await renderGrants();
      el('recordMessage').hidden=true;
      refreshRecordStats();
      accessMessage('使用记录已清理。已下载文件和固定目录设置均已保留。');
      toast('使用记录已清理');
    }catch(e){accessMessage(e.message,true);toast(e.message,'error');}
    finally{el('wipe').disabled=false;}
  };
  chrome.permissions.onAdded.addListener(()=>renderGrants());
  chrome.permissions.onRemoved.addListener(()=>renderGrants());
  renderGrants().catch(e=>accessMessage(e.message,true));
}
