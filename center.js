import {loadLocation,permission,browse,authorize} from './directory.js';
import {localFile} from './pixiv-export.js';
import {loadSettings,saveSettings,buildFilename,DEFAULTS,basenameFromUrl} from './lib.js';
import {grantSites,grantState} from './permissions.js';
import {optionalOrigin,pattern} from './network.js';
import {setupTools} from './tools.js';
const $=id=>document.getElementById(id);
const node=(tag,t,cls='')=>{
  const n=document.createElement(tag);
  n.className=cls;n.textContent=t;
  return n;
};
let notice;
function toast(message,bad=false){
  clearTimeout(notice);
  $('toast').textContent=message;$('toast').hidden=false;
  $('toast').dataset.kind=bad?'error':'info';
  notice=setTimeout(()=>$('toast').hidden=true,4200);
}
const run=f=>async(...args)=>{try{await f(...args);}catch(e){toast(e.message,true);}};
const click=(id,f)=>$(id).addEventListener('click',run(f));
async function send(type,data={}){
  const r=await chrome.runtime.sendMessage({...data,type});
  if(!r?.ok)throw Error(r?.error||'后台未响应，请重载扩展');
  return r;
}
const size=n=>!n?'0 B':n>=1048576?(n/1048576).toFixed(1)+' MiB':Math.ceil(n/1024)+' KiB';
async function destination(media=true){
  const loc=await loadLocation();
  if(loc.privateMode||media){
    const root=loc.mode==='ask'?await browse():loc.mode==='fixed'?(
      await permission(loc.fixed)==='granted'?loc.fixed:await authorize(loc.fixed)):null;
    if(root)return (blob,file)=>{
      if(!file||/[\\/]/.test(file)||/^\./.test(file))throw Error('导出文件名无效');
      return localFile(root,file,blob);
    };
    if(loc.privateMode)throw Error('请选择无痕保存位置');
  }
  return save;
}
async function save(blob,filename){
  const url=URL.createObjectURL(blob);
  try{
    const id=await chrome.downloads.download({url,filename,conflictAction:'uniquify',saveAs:false});
    while(true){
      const [item]=await chrome.downloads.search({id});
      if(item?.state==='complete')return;
      if(!item||item.state==='interrupted')throw Error('保存未完成，请检查下载记录');
      await new Promise(r=>setTimeout(r,250));
    }
  }finally{URL.revokeObjectURL(url);}
}
const json=async(obj,name)=>(await destination(false))(new Blob([JSON.stringify(obj,null,2)],{type:'application/json'}),name+'.json');
let section='',last,fetching=false,taskLimit=80,historyLimit=80;
const statusNames={done:'已保存',duplicate:'已去重',failed:'失败',queued:'排队中',fetching:'读取中',saving:'写入中',waiting:'等待去重',cancelled:'已取消'};
const pending=r=>['queued','fetching','saving','waiting'].includes(r.state);
function drawRow(name,info,status,cls=''){
  const row=node('div','','row'),body=node('div','','grow');
  body.append(node('b',name),node('small',info));
  row.append(body,node('span',status,'tag '+cls));
  return row;
}
function showJobs(){
  if(!last)return;
  const filter=$('state').value,needle=$('find').value.trim().toLowerCase();
  const rows=last.rows.filter(r=>(!filter||(filter==='pending'?pending(r):filter==='fallback'?r.fallback:r.state===filter))&&
    (r.name+' '+r.work).toLowerCase().includes(needle));
  const jobs=$('jobs');jobs.replaceChildren();
  if(!rows.length)jobs.append(node('p',last.private?'无痕模式仅显示汇总。':'暂无匹配任务。'));
  for(const r of rows.slice(0,taskLimit)){
    const live=r.transfer;
    const info=[r.held&&'单项暂停',live?.bytes&&(size(live.bytes)+(live.total?' / '+size(live.total):'')),live?.speed&&!last.summary.paused&&size(live.speed)+'/s',
      r.work&&'#'+r.work,r.index&&r.total>1&&r.index+'/'+r.total,r.actualWidth&&r.actualWidth+' × '+r.actualHeight,
      r.bytes&&size(r.bytes),r.resumedBytes&&'已续传 '+size(r.resumedBytes),r.verified&&'尺寸已核对',r.historySkipped&&'已在历史中',
      r.fallback&&(r.upgraded?'原件已补下':'使用备用地址'),r.error,pending(r)&&r.retryAfter&&'等待 '+r.retryAfter+' 秒'].filter(Boolean);
    const row=drawRow(r.name,info.join('  ·  '),r.held?'已暂停':statusNames[r.state],r.state==='failed'?'bad':r.state==='done'?'good':'');
    if(r.state==='failed'||r.fallback&&!r.upgraded){
      const retry=node('button',r.state==='failed'?'重试':'补下');
      retry.onclick=run(async()=>{await send(r.state==='failed'?'retry':'retry-original',{id:r.id});await refresh();});
      row.append(retry);
    }
    const control=(action,label)=>{
      const b=node('button',label);
      b.onclick=run(async()=>{if(action==='cancel'&&!confirm('取消此项？未完成的视频将丢弃临时进度。'))return;
        await send('job-control',{id:r.id,action});await refresh();});
      row.append(b);
    };
    if(r.state==='queued')control(r.held?'start':'hold',r.held?'继续':'暂停');
    if(r.activeVideo||['queued','waiting'].includes(r.state))control('cancel','取消');
    jobs.append(row);
  }
  $('moreTasks').hidden=rows.length<=taskLimit;
  $('coverage').textContent=rows.length+' 项';
}
async function refresh(){
  if(fetching||section!=='tasks')return;
  fetching=true;
  try{
    last=await send('report');
    const s=last.summary;
    const wait=Math.max(0,...last.rows.filter(pending).map(r=>r.retryAfter));
    $('phase').textContent=s.offline?'网络离线':s.paused?'队列已暂停':s.artist?.reading?s.artist.message:
      s.pending?'剩余 '+s.pending+' 项'+(wait?' · 站点限流 '+wait+' 秒':''):s.failed?'有任务需要处理':s.cancelled?'已停止':s.total?'本批处理结束':'等待添加任务';
    $('speed').textContent=s.bytesPerSecond?size(s.bytesPerSecond)+'/s'+(s.etaSeconds?' · 约 '+s.etaSeconds+' 秒':''):'';
    $('bar').max=s.total||1;$('bar').value=s.total-s.pending;
    $('stats').replaceChildren(...['总任务','已保存','去重','失败','回退'].map((t,i)=>{
      const d=node('div','');d.append(node('strong',[s.total,s.done,s.duplicate,s.failed,s.fallback][i]||0),node('span',t,'muted'));return d;
    }));
    const held=last.rows.filter(r=>r.held&&pending(r)).length;
    const gaps=[held&&held+' 项已单独暂停，在明细中继续',s.warning,s.notRecoverable&&s.notRecoverable+' 项不支持跨会话恢复',s.unresolved&&s.unresolved+' 部作品尚未展开',
      s.recovered&&'检测到中断任务，点击继续以重新连接来源',s.failed&&'失败项不会计入已保存',s.cancelled&&s.cancelled+' 项已取消'].filter(Boolean);
    $('issue').hidden=!gaps.length;$('issue').textContent=gaps.join(' · ');
    $('pause').textContent=s.paused?'继续队列':'暂停队列';$('pause').dataset.icon=s.paused?'play':'stop';
    $('pause').disabled=!s.pending&&!s.paused;$('retry').disabled=!s.failed||last.private;
    $('upgrade').disabled=!s.fallback||last.private;$('cancel').disabled=!s.pending&&!s.artist?.reading;
    $('clear').disabled=!!s.pending||!!s.artist?.reading;$('export').disabled=!last.rows.length;
    showJobs();
  }finally{fetching=false;}
}
for(const id of ['pause','retry','cancel','clear','upgrade'])click(id,async()=>{
  if(id==='cancel'&&!confirm('取消所有排队中的项目？正在写入的文件将继续保存。'))return;
  const type={pause:last?.summary.paused?'resume-queue':'pause-queue',upgrade:'retry-original'}[id]||id;
  await send(type);await refresh();
});
$('find').oninput=$('state').onchange=showJobs;
click('moreTasks',()=>{taskLimit+=80;showJobs();});
click('export',()=>{
  const rows=last.rows.map(({batch,index,total,state,work,kind,original,verified,actualWidth,actualHeight,bytes,resumedBytes,historySkipped,fallback,upgraded,error})=>
    ({batch,index,total,state,work,kind,original,verified,actualWidth,actualHeight,bytes,resumedBytes,historySkipped,fallback,upgraded,
      error:error?String(error).replace(/(?:https?:\/\/|[a-z]:[\\/])\S+/ig,'[…]'):undefined}));
  const {total,pending,done,duplicate,failed,cancelled,fallback,unresolved}=last.summary;
  return json({generated:new Date().toISOString(),total,pending,done,duplicate,failed,cancelled,fallback,unresolved,rows},'media-report');
});
let historyRows=[],filtered=[];
function showHistory(){
  const q=$('artist').value.trim().toLowerCase(),type=$('category').value;
  filtered=historyRows.filter(r=>(!type||r.kind===type)&&[r.artist,r.work,r.site].join(' ').toLowerCase().includes(q));
  $('historyStats').textContent=filtered.length+' / '+historyRows.length+' 项 · '+size(filtered.reduce((n,r)=>n+(r.bytes||0),0))+' 已知大小';
  $('forget').disabled=!filtered.length;
  $('records').replaceChildren(...filtered.slice(0,historyLimit).map(r=>drawRow([r.site,r.artist,r.work&&'#'+r.work].filter(Boolean).join(' · ')||'仅摘要',
    [new Date(r.at).toLocaleString(),r.width&&r.width+' × '+r.height,r.bytes&&size(r.bytes)].filter(Boolean).join(' · '),
    {image:'图片',animation:'动图',video:'视频'}[r.kind]||'已保存','good')));
  $('moreHistory').hidden=filtered.length<=historyLimit;
}
async function historyPage(){
  const data=await send('history-list');historyRows=data.rows;
  $('historyHint').textContent=data.enabled?'仅显示保存成功的记录。启用高级设置中的作品信息后可按站点和作者查找。':'历史关闭或处于无痕模式。可在偏好设置中开启。';
  showHistory();
}
$('artist').oninput=$('category').onchange=showHistory;
click('reload',historyPage);click('moreHistory',()=>{historyLimit+=80;showHistory();});
click('forget',async()=>{
  if(!confirm('移除匹配的 '+filtered.length+' 条成功记录？已下载文件保留。'))return;
  await send('remove-history',{keys:filtered.map(r=>r.key)});await historyPage();
});
let batches=[],origins=[];
function clearLinks(){batches=[];origins=[];$('analysis').textContent='';$('importLinks').disabled=true;}
$('urls').oninput=clearLinks;click('empty',()=>{$('urls').value='';clearLinks();});
$('textFile').onchange=run(async()=>{
  const f=$('textFile').files[0];if(!f)return;
  if(f.size>1048576)throw Error('文本文件不能超过 1 MiB');
  $('urls').value=await f.text();$('textFile').value='';clearLinks();
});
click('check',async()=>{
  clearLinks();
  const lines=$('urls').value.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  if(lines.length>500)throw Error('每次最多导入 500 行');
  const groups=new Map(),dedup=new Set(),sites=new Set();
  let rejected=0;
  for(const line of lines){
    let u;try{u=new URL(line);}catch{rejected++;continue;}
    if(u.protocol!=='https:'||u.username||u.password||line.length>4096||u.hostname.endsWith('.')){rejected++;continue;}
    u.hash='';
    const art=u.origin==='https://www.pixiv.net'&&u.pathname.match(/^\/(?:[a-z]{2}\/)?artworks\/([1-9]\d{0,14})\/?$/i);
    if(!art&&u.origin==='https://www.pixiv.net'){rejected++;continue;}
    const url=art?'https://www.pixiv.net/artworks/'+art[1]:u.href;
    if(dedup.has(url))continue;
    dedup.add(url);
    const item=art?{url,workId:art[1]}:{url,name:basenameFromUrl(url),kind:/\.(mov|mp4|webm|m4v|m3u8|mpd)$/i.test(u.pathname)?'video':/\.gif$/i.test(u.pathname)?'animation':'image'};
    if(optionalOrigin(url))sites.add(pattern(u.origin));
    if(!groups.has(u.origin))groups.set(u.origin,[]);
    groups.get(u.origin).push(item);
  }
  batches=[...groups].map(([origin,items])=>({pageUrl:origin+'/',items,imported:true}));
  origins=[...sites];
  $('analysis').textContent='可导入 '+dedup.size+' · 重复 '+(lines.length-rejected-dedup.size)+' · 无效 '+rejected+' · 来源 '+[...groups.keys()].join('、');
  $('importLinks').disabled=!batches.length;
});
click('importLinks',async()=>{
  $('importLinks').disabled=true;
  try{
    if(origins.length&&!await grantSites({origins}))throw Error('未获得来源授权');
    while(batches.length){
      await send('enqueue',{...batches[0],ignoreHistory:$('force').checked});
      batches.shift();
    }
    $('urls').value='';clearLinks();location.hash='tasks';
  }finally{$('importLinks').disabled=!batches.length;}
});
const advanced=['historyScope','catalogDetails','naming','subfolders','maxVideoMiB','streamHeight','audioLanguage','rateKiB','historyDays','adaptive','temporarySites'];
function patch(){
  return Object.fromEntries(advanced.map(k=>[k,$(k).type==='checkbox'?$(k).checked:$(k).value]));
}
function preview(){
  $('sample').textContent=buildFilename({...patch(),folder:'Downloads',index:3,total:6,name:'12345678_p2',ext:'png',title:'Blue hour',workId:'12345678',
    userName:'Lin',owner:'77777',page:'https://www.pixiv.net/',width:3840,height:2160});
}
async function sitesPage(){
  const {tracked,active}=await grantState();
  const {origins=[]}=await chrome.permissions.getAll();
  $('sites').replaceChildren();
  for(const origin of origins){
    if(chrome.runtime.getManifest().host_permissions.includes(origin))continue;
    const row=drawRow(origin,'',active.has(origin)?'临时':tracked.has(origin)?'待回收':'已授权');
    const revoke=node('button','撤销');
    revoke.onclick=run(async()=>{
      if(!await chrome.permissions.remove({origins:[origin]}))throw Error('未能撤销，请检查浏览器扩展权限');
      await sitesPage();
    });
    row.append(revoke);$('sites').append(row);
  }
  if(!$('sites').children.length)$('sites').append(node('p','暂无可选站点授权'));
  $('expire').disabled=!tracked.size;
}
async function cache(){
  const stats=await send('transfer-stats');
  $('statsCache').textContent='缓存 '+size(stats.cacheBytes)+' · 续传片段 '+stats.partialCount+' 个 / '+size(stats.partialBytes);
}
async function settings(){
  const prefs=await loadSettings();
  for(const k of advanced){
    if($(k).type==='checkbox')$(k).checked=prefs[k];else $(k).value=prefs[k];
  }
  $('language').value=(await chrome.storage.local.get('language')).language==='en'?'en':'zh';
  preview();await sitesPage();await cache();
}
let selected=$('naming');
for(const k of ['naming','subfolders']){$(k).oninput=preview;$(k).onfocus=()=>selected=$(k);}
for(const k of ['author','authorId','id','title','page','index','name','site','date','time','type','width','height']){
  const token=node('button','{'+k+'}');
  token.onclick=()=>{selected.setRangeText('{'+k+'}',selected.selectionStart,selected.selectionEnd,'end');selected.focus();preview();};
  $('tokens').append(token);
}
click('expire',async()=>{
  $('expire').disabled=true;
  try{await send('expire-grants');}
  finally{await sitesPage();}
});
click('purge',async()=>{await send('purge-cache');await cache();});
click('apply',async()=>{
  if(!$('maxVideoMiB').reportValidity()||!$('rateKiB').reportValidity())return;
  const days=Number($('historyDays').value);
  if(days&&days!==(await loadSettings()).historyDays&&!confirm('保存后会清除超过 '+days+' 天的去重记录，不会删除文件。继续吗？'))return;
  await saveSettings(patch());
  const language=$('language').value;
  const old=(await chrome.storage.local.get('language')).language||'zh';
  await chrome.storage.local.set({language});
  if(old!==language)location.reload();
  else{toast('高级设置已保存');await settings();}
});
const transferable=Object.keys(DEFAULTS).filter(k=>!['resumeEnabled','historyEnabled','catalogDetails','historyScope','historyDays','temporarySites','includeDataUrls'].includes(k));
click('backup',async()=>{
  const opts=await loadSettings();
  const {theme,accent,language}=await chrome.storage.local.get(['theme','accent','language']);
  await json({version:1,preferences:Object.fromEntries(transferable.map(k=>[k,opts[k]])),theme,accent,language},'media-preferences');
});
$('load').onchange=run(async()=>{
  const f=$('load').files[0];$('load').value='';
  if(!f||f.size>65536)throw Error('请选择小于 64 KiB 的偏好文件');
  const data=JSON.parse(await f.text());
  if(data?.version!==1||!data.preferences)throw Error('偏好文件格式不符');
  const next={},ui={};
  for(const k of transferable){
    const v=data.preferences[k];
    if(typeof v===typeof DEFAULTS[k]&&String(v).length<=120)next[k]=v;
  }
  for(const [k,values] of Object.entries({theme:['light','dark','auto'],accent:['jade','blue','iris','clay'],language:['zh','en']}))
    if(values.includes(data[k]))ui[k]=data[k];
  if(!confirm('载入 '+Object.keys(next).length+' 项通用偏好？将替换对应设置。'))return;
  await saveSettings(next);await chrome.storage.local.set(ui);location.reload();
});
const tools=setupTools({$,node,size,click,run,destination,send,toast});
async function render(){
  const route=location.hash.slice(1).split('?')[0],active=document.querySelector('nav a[href="#'+(['tasks','history','links','tools','library','settings'].includes(route)?route:'tasks')+'"]');
  section=active.hash.slice(1);
  document.querySelectorAll('nav a').forEach(a=>a.toggleAttribute('aria-current',a===active));
  document.querySelectorAll('section').forEach(s=>s.hidden=s.id!==section);
  $('heading').textContent=active.textContent;
  window.scrollTo(0,0);
  if(section==='tasks')await refresh();
  if(section==='history')await historyPage();
  if(section==='tools')await tools.open();
  if(section==='settings')await settings();
}
chrome.storage.onChanged.addListener((c,a)=>{
  if(section==='settings'&&a==='local'&&c.temporaryGrants)run(sitesPage)();
  if(a==='local'&&(c.clearedAt||c.locationRevision)){
    tools.reset();historyRows=[];filtered=[];last=null;location.reload();
  }
});
window.addEventListener('hashchange',run(render));
setInterval(()=>{if(!document.hidden&&section==='tasks'&&(!last||last.summary.pending||last.summary.artist?.reading||Date.now()-refreshed>4000)){
  refreshed=Date.now();run(refresh)();
}},1200);
let refreshed=0;
run(render)();
