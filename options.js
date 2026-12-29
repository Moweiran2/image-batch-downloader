/**
 * 设置页逻辑。
 */

import { loadSettings, saveSettings, buildFilename, baseFolder, pixivPath, joinPath, DEFAULTS } from './lib.js';
import {defaults,loadLocation,saveLocation,readEntry,permission,authorize,browse,locationLabel,locationError} from './directory.js';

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

function fill(s) {
  el('quality').value = s.quality;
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
    remember=null;forget=false;
    paintPlace();
    fill(await loadSettings());
    updatePreview();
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
  const patch = { ...DEFAULTS };
  try {
    await saveSettings(patch);
    place={...defaults};
    remember=last=null;forget=false;
    await saveLocation(place,{forget:true});
    paintPlace();
    fill(await loadSettings());
    updatePreview();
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
