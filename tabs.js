import {loadLocation,locationLabel} from './directory.js';
import {loadSettings} from './lib.js';
import {scanPage} from './scanner.js';
import {acceptedTab,ordinary,matchingTab,tabRequest} from './tabs-policy.js';

const $=id=>document.getElementById(id);
const kinds=()=>Array.from(document.querySelectorAll('.filters input:checked'),el=>el.value);
const grants=async()=>(await chrome.permissions.getAll()).origins||[];
const label={image:'图片',video:'视频',animation:'动图'};
const sourceName=tab=>'标签 '+(tab.index+1)+' · '+new URL(tab.url).host;
const chosen=()=>sources.filter(s=>s.check.checked);
let sources=[],rows=[],epoch=0,busy=false,windowId,quality='hd';

function note(msg,error=false){
  $('summary').textContent=msg;
  $('summary').dataset.error=String(error);
}
function checkRow(name,meta){
  const box=document.createElement('label'),check=document.createElement('input'),text=document.createElement('span');
  check.type='checkbox';
  check.autocomplete='off';
  text.textContent=name;
  if(meta){
    const detail=document.createElement('small');
    detail.textContent=meta;
    text.append(detail);
  }
  box.append(check,text);
  return {box,check};
}
function visible(){
  const allowed=kinds();
  return rows.filter(r=>allowed.includes(r.entry.kind));
}
function update(){
  const shown=visible(),n=shown.filter(r=>r.check.checked).length;
  $('scan').disabled=busy||!chosen().length||chosen().length>16;
  $('refresh').disabled=busy;
  $('clear').disabled=!rows.length||busy;
  $('scan').textContent='采集所选标签'+(chosen().length?' · '+chosen().length:'');
  $('toggle').textContent=shown.length&&shown.length===n?'取消当前':'全选当前';
  $('toggle').disabled=busy||!shown.length;
  $('picked').textContent='已选 '+n+' / '+shown.length+' 项';
  $('save').disabled=busy||!n;
  for(const e of document.querySelectorAll('input'))e.disabled=busy;
}
function reset(msg){
  rows=[];
  $('results').replaceChildren();
  note(msg||'仅查看在此页勾选的媒体。下载后可前往任务中心检查进度。');
  update();
}
function forget(){
  epoch++;
  sources=[];
  busy=false;
  $('sources').replaceChildren();
  $('tip').textContent='列表已清除，请刷新。';
  $('folder').textContent='';
  reset('来源或隐私设置已变化，请刷新列表后重新选择。');
}
async function work(fn){
  if(busy)return;
  busy=true;
  const token=++epoch;
  update();
  try{await fn(token);}
  catch{
    if(token===epoch)note('操作未完成，请检查网页与站点授权后重试。',true);
  }finally{
    if(token===epoch){busy=false;update();}
  }
}
async function refresh(token){
  sources=[];
  $('sources').replaceChildren();
  reset('采集后可按类型筛选，逐项勾选。仅保留已授权的 HTTPS 媒体直链，最多 500 项。');
  const [host,current,access,loc]=await Promise.all([
    chrome.tabs.getCurrent(),chrome.tabs.query({currentWindow:true}),grants(),loadLocation()
  ]);
  if(token!==epoch)return;
  windowId=host.windowId;
  $('folder').textContent=locationLabel(loc);
  if(!host.incognito)for(const tab of current){
    if(!acceptedTab(tab,windowId,access))continue;
    const {id,index,url}=tab;
    const {box,check}=checkRow(sourceName(tab));
    check.onchange=()=>{
      if(chosen().length>16){
        check.checked=false;
        note('本次最多选择 16 个标签。',true);
        return;
      }
      reset('仅扫描已勾选的标签。');
    };
    sources.push({tab:{id,index,url},check});
    $('sources').append(box);
  }
  $('tip').textContent=sources.length?'选择最多 16 个已加载的标签页。':
    '没有可用标签。请在同一普通窗口打开已授权的 HTTPS 网页，再刷新。含敏感或未知参数的链接会跳过。';
}
async function stillHere(tab,access){
  const now=await chrome.tabs.get(tab.id);
  if(!matchingTab(now,tab,windowId,access))throw Error('来源已切换');
}
function render(){
  const groups=new Map();
  $('results').replaceChildren();
  for(const r of visible()){
    const {tab,box}=r;
    if(!groups.has(tab)){
      const section=document.createElement('details'),title=document.createElement('summary');
      section.open=groups.size===0;
      section.append(title);
      $('results').append(section);
      groups.set(tab,{section,title,count:0});
    }
    const group=groups.get(tab);
    group.section.append(box);
    group.title.textContent=sourceName(tab)+' · '+(++group.count)+' 项';
  }
  update();
}
async function collect(token){
  const tabs=chosen();
  if(!tabs.length||tabs.length>16)return;
  reset();
  const settings=await loadSettings();
  if(token!==epoch)return;
  quality=settings.quality;
  const seen=new Set();
  let failed=0,dropped=0,duplicates=0,limited=false;
  for(const [i,{tab}] of tabs.entries()){
    if(token!==epoch)return;
    if(rows.length>=500){limited=true;break;}
    note('正在采集 '+(i+1)+' / '+tabs.length+' 个标签…');
    try{
      await stillHere(tab,await grants());
      if(token!==epoch)return;
      const [frame]=await chrome.scripting.executeScript({
        target:{tabId:tab.id},func:scanPage,
        args:[{tabGuard:tab.url,quality:quality==='strict'?'hd':quality,
          includeBackgrounds:settings.includeBackgrounds,includeDataUrls:false,
          autoScroll:false,maxItems:Math.min(500,settings.maxItems)}]
      });
      const page=frame?.result;
      if(frame?.frameId!==0||!page||page.page?.url!==tab.url||page.page?.problem||
        page.page?.changed||!Array.isArray(page.items))throw Error('已跳过');
      const access=await grants();
      await stillHere(tab,access);
      if(token!==epoch)return;
      limited||=!!page.limited;
      for(const [index,entry] of page.items.entries()){
        if(rows.length>=500){limited=true;break;}
        if(entry.stream||!Object.hasOwn(label,entry.kind)||!ordinary(entry.url,access,true)){dropped++;continue;}
        if(seen.has(entry.url)){duplicates++;continue;}
        seen.add(entry.url);
        const asset=new URL(entry.url);
        const size=entry.width&&entry.height?' · '+entry.width+' × '+entry.height:'';
        const {box,check}=checkRow(label[entry.kind]+size+' · '+asset.host,asset.pathname.split('/').pop().slice(0,86));
        check.onchange=update;
        rows.push({tab,entry,index,box,check});
      }
    }catch{failed++;}
  }
  if(token!==epoch)return;
  note('找到 '+rows.length+' 项 · 去重 '+duplicates+' · 跳过 '+dropped+' 项'+
    (failed?' · '+failed+' 个标签未读取':'')+(limited?' · 部分列表已达上限，请分批采集':''));
  render();
}
async function save(token){
  const selected=visible().filter(r=>r.check.checked);
  if(!selected.length)return;
  const access=await grants();
  for(const tab of new Set(selected.map(r=>r.tab)))await stillHere(tab,access);
  if(token!==epoch)return;
  const request=tabRequest(selected,kinds(),access,quality);
  const reply=await chrome.runtime.sendMessage(request);
  if(token!==epoch)return;
  if(!reply?.ok)throw Error('未能提交');
  if(reply.choosing)note('已打开目录选择页。请在新页面确认保存本批 '+request.items.length+' 项。');
  else note('已提交 '+reply.queued+' 项，可在任务中心查看。');
  for(const r of selected)r.check.checked=false;
}

$('refresh').onclick=()=>work(refresh);
$('clear').onclick=()=>reset();
$('scan').onclick=()=>work(collect);
$('save').onclick=()=>work(save);
$('toggle').onclick=()=>{
  const current=visible(),all=current.every(r=>r.check.checked);
  for(const r of current)r.check.checked=!all;
  update();
};
for(const input of document.querySelectorAll('.filters input'))input.onchange=render;
chrome.storage.onChanged.addListener((changes,area)=>{
  if(area==='local'&&(changes.clearedAt||changes.locationRevision))forget();
});
chrome.permissions.onRemoved.addListener(forget);
function invalidate(id){
  if(sources.some(s=>s.tab.id===id&&s.check.checked))forget();
}
chrome.tabs.onRemoved.addListener(invalidate);
chrome.tabs.onDetached.addListener(invalidate);
chrome.tabs.onUpdated.addListener((id,change)=>{
  if(change.url||change.status==='loading')invalidate(id);
});
window.addEventListener('pagehide',forget);
work(refresh);
