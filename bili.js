import {api,parseBV,listParts,tracks,asset,subtitleText,multiplex} from './bili-media.js';
import {loadSettings,sanitizePart,baseFolder,joinPath} from './lib.js';
import {loadLocation,permission,browse,authorize} from './directory.js';
import {localFile} from './pixiv-export.js';
import {grantSites} from './permissions.js';
import {sleep} from './video-controls.js';
const $=id=>document.getElementById(id);
const node=(tag,text)=>{const el=document.createElement(tag);el.textContent=text;return el;};
const MiB=1048576,source='https://www.bilibili.com';
let active,rows=[],plan=[],permissions=[],owner='';
const prefs=()=>loadSettings({requireLocal:true});
function say(text,bad=false){$('state').textContent=text;$('state').dataset.fail=String(bad);}
function bind(id,run){
  $(id).onclick=async()=>{
    if(active)return;
    const signal=(active=new AbortController()).signal;
    const els=document.querySelectorAll('main :is(input,select,button):not(#stop)');
    for(const el of els)el.disabled=true;
    $('stop').hidden=false;
    try{await run(signal);}
    catch(e){say(signal.aborted?'已停止，已保存的文件仍保留':e.public||'处理失败，请检查站点授权、格式或网络',true);}
    finally{
      for(const el of els)el.disabled=false;
      active=null;$('stop').hidden=true;summary();
    }
  };
}
function fail(text,stop=false){return Object.assign(Error(text),{public:text,stop});}
const origin=url=>new URL(url).origin+'/*';
$('stop').onclick=()=>active?.abort();
chrome.storage.onChanged.addListener((changes,area)=>{
  if(area==='local'&&(changes.clearedAt||changes.locationRevision)){active?.abort();location.replace('bili.html');}
});
chrome.permissions.onRemoved.addListener(({origins})=>{
  if(origins?.some(h=>permissions.includes(h)||h===api+'/*')){active?.abort();clearReview();say('授权已撤销，请重新检查',true);}
});
async function grant(origins){
  if(!origins.length||!await grantSites({origins}))throw fail('未授权所选来源',true);
}
async function bytes(url,max,signal){
  if(!await chrome.permissions.contains({origins:[origin(url)]}))throw fail('站点未授权',true);
  const controller=new AbortController(),abort=()=>controller.abort();
  signal.throwIfAborted();signal.addEventListener('abort',abort);
  let timer;
  const reset=()=>{clearTimeout(timer);timer=setTimeout(abort,25000);};
  reset();
  try{
    const response=await fetch(url,{signal:controller.signal,credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',cache:'no-store'});
    if(response.status!==200||!response.body)throw fail('来源返回 '+response.status,[401,403,412,429].includes(response.status));
    const length=Number(response.headers.get('Content-Length'));
    if(length>max)throw fail('超出单集大小限制');
    const reader=response.body.getReader(),chunks=[];
    let size=0;
    while(true){
      const r=await reader.read();if(r.done)break;
      reset();size+=r.value.length;
      if(size>max)throw fail('超出单集大小限制');
      chunks.push(r.value);
    }
    if(!size||(!response.headers.has('Content-Encoding')&&length&&size!==length))throw fail('传输不完整');
    return new Uint8Array(await new Blob(chunks).arrayBuffer());
  }finally{clearTimeout(timer);abort();signal.removeEventListener('abort',abort);}
}
const decode=b=>new TextDecoder().decode(b);
async function info(path,signal){
  const reply=JSON.parse(decode(await bytes(api+path,5*MiB,signal)));
  if(reply.code!==0||!reply.data)throw fail('公开接口不可用（'+Number(reply.code)+'）',[-101,-352,-412,-509,-403].includes(reply.code));
  return reply.data;
}
function clearReview(){plan=[];permissions=[];$('review').hidden=true;$('rows').replaceChildren();}
function refresh(){
  clearReview();
  const count=rows.filter(p=>p.check.checked).length;
  $('count').textContent='已选 '+count+' / '+rows.length;
}
$('video').oninput=()=>{rows=[];$('partsPanel').hidden=true;$('parts').replaceChildren();refresh();};
for(const id of ['wantMedia','wantCover','wantSub','wantDan'])$(id).onchange=refresh;
for(const id of ['selectAll','none'])$(id).onclick=()=>{for(const p of rows)p.check.checked=id==='selectAll';refresh();};
bind('read',async signal=>{
  const bvid=parseBV($('video').value); 
  if(!bvid)throw fail('请输入正确的 BV 号或视频地址');
  $('video').value=bvid;$('video').oninput();
  await grant([api+'/*']);
  say('读取公开分集…');
  const data=await info('/x/web-interface/view?bvid='+bvid,signal);
  rows=listParts(data,bvid);
  owner=sanitizePart(data.owner?.name,'Bilibili',36);
  $('title').textContent=data.title||bvid;
  for(const [i,p] of rows.entries()){
    const label=node('label',''),check=node('input','');
    check.type='checkbox';check.checked=i===0;check.onchange=refresh;p.check=check;
    label.append(check,node('span',p.label),node('small',p.source+' · '+Math.floor(p.duration/60)+'分'+p.duration%60+'秒'));
    $('parts').append(label);
  }
  $('partsPanel').hidden=false;refresh();say('清单已就绪，核对集数和资源类型后继续');
});
function selector(host,label,items,text){
  const row=node('label',label),menu=node('select','');
  menu.add(new Option('不保存',''));
  for(const [i,value] of items.entries())menu.add(new Option(text(value),String(i)));
  if(items.length)menu.selectedIndex=1;
  menu.onchange=summary;
  if(items.length){row.append(menu);host.append(row);}
  return ()=>menu.value===''?null:items[Number(menu.value)];
}
function draw(p,actions,notes){
  const box=node('div',''),line=node('div','');line.className='actions';
  box.append(node('strong',p.label),line);$('rows').append(box);
  const selected=[];
  for(const [label,type,list,describe] of actions){
    const get=selector(line,label,list,describe);
    selected.push(()=>{const item=get();return item?{...item,type}:null;});
  }
  if(notes.length)box.append(node('p',notes.join(' · ')));
  const status=node('p','');box.append(status);
  plan.push({p,status,get:()=>selected.map(f=>f()).filter(Boolean)});
}
function summary(){
  const urls=new Set();let count=0,amount=0;
  for(const {p,get} of plan)for(const item of get()){
    urls.add(origin(item.url));count++;
    amount+=(item.bandwidth||0)*p.duration/8;
  }
  permissions=[...urls];$('access').textContent=permissions.length?'本次需授权 '+permissions.map(x=>new URL(x).hostname).join('、'):'未选择可保存的资源';
  $('estimate').textContent=count+' 项资源'+(amount?' · 音视频约 '+(amount/MiB).toFixed(1)+' MiB':'');
  $('save').disabled=!count||!!active;
}
bind('resolve',async signal=>{
  clearReview();
  const parts=rows.filter(p=>p.check.checked);
  if(!parts.length||parts.length>30)throw fail('每次请选择 1 至 30 集');
  if(!['wantMedia','wantSub','wantDan','wantCover'].some(id=>$(id).checked))throw fail('至少选择一种资源');
  const all=[];
  for(const [i,p] of parts.entries()){
    if(i)await sleep(750,signal);
    say('检查资源 '+(i+1)+' / '+parts.length);
    const query='?bvid='+p.bvid+'&cid='+p.cid,actions=[],notes=[];
    if($('wantMedia').checked){
      try{
        const media=tracks(await info('/x/player/playurl'+query+'&fnval=16',signal));
        actions.push(['画面','video',media.video,t=>t.width+'×'+t.height+' · '+t.codec.split('.')[0]+(t.fps?' · '+t.fps+' fps':'')],
          ['音频','audio',media.audio,t=>Math.round(t.bandwidth/1000)+' kbps · AAC']);
        if(!media.video.length||!media.audio.length)notes.push('未提供完整音画，注意核对轨道');
      }catch(e){if(e.stop||signal.aborted)throw e;notes.push('未找到公开可用的点播轨道');}
    }
    if($('wantCover').checked){
      if(p.cover)actions.push(['封面','cover',[{url:p.cover}],()=> '原尺寸']);
      else notes.push('无公开封面');
    }
    if($('wantDan').checked)actions.push(['弹幕','dan',[{url:'https://comment.bilibili.com/'+p.cid+'.xml'}],()=> 'XML']);
    if($('wantSub').checked){
      try{
        if($('wantMedia').checked)await sleep(550,signal);
        const meta=await info('/x/player/v2'+query,signal);
        const subs=(meta.subtitle?.subtitles||[]).map(s=>({url:asset(s.subtitle_url,'subtitle'),lang:s.lan_doc})).filter(s=>s.url);
        if(subs.length)actions.push(['字幕','subtitle',subs,t=>t.lang||'SRT']);else notes.push('未提供公开字幕');
      }catch(e){if(e.stop||signal.aborted)throw e;notes.push('无法读取字幕清单');}
    }
    all.push([p,actions,notes]);
  }
  signal.throwIfAborted();
  for(const args of all)draw(...args);
  $('review').hidden=false;summary();say('请核对各集轨道。仅选画面将生成无声 MP4，仅选音频将生成 M4A。');
});
async function saveAs(place,opts,signal){
  let root;
  if(place.mode==='fixed')root=await permission(place.fixed)==='granted'?place.fixed:await authorize(place.fixed);
  if(place.mode==='ask')root=await browse();
  if(!root&&(place.privateMode||place.mode!=='browser'))throw fail('请选择保存目录',true);
  const folder=baseFolder(opts,place,source);
  return async(blob,name)=>{
    signal.throwIfAborted();
    const file=joinPath(folder,name);
    if(root)return localFile(root,file,blob,signal);
    const url=URL.createObjectURL(blob);
    let id;
    try{
      id=await chrome.downloads.download({url,filename:file,saveAs:false,conflictAction:'uniquify'});
      for(;;){
        const [entry]=await chrome.downloads.search({id});
        if(entry?.state==='complete')break;
        if(!entry||entry.state==='interrupted')throw fail('浏览器未完成保存');
        await sleep(350,signal);
      }
    }catch(e){if(signal.aborted&&id!==undefined)await chrome.downloads.cancel(id).catch(()=>{});throw e;}
    finally{URL.revokeObjectURL(url);}
  };
}
bind('save',async signal=>{
  const jobs=plan.map(({p,get,status})=>({p,status,selected:get()})).filter(x=>x.selected.length);
  if(!jobs.length)throw fail('没有可保存的资源');
  await grant(permissions);
  const opts=await prefs(),place=await loadLocation(),save=await saveAs(place,opts,signal);
  const cap=Math.min(256,opts.maxVideoMiB)*MiB;
  let saved=0,failed=0;
  for(const [i,{p,status,selected}] of jobs.entries()){
    if(i)await sleep(700,signal);
    const name=sanitizePart(owner+'_'+p.bvid+'_'+p.label,'bili',112);
    const notes=[];
    async function write(title,run){
      say('第 '+(i+1)+' / '+jobs.length+' 集 · '+title);
      try{await run();saved++;notes.push(title+'已保存');}
      catch(e){
        if(e.stop||signal.aborted)throw e;
        failed++;notes.push(title+'失败 · '+(e.public||'来源或格式不可用，请检查网络和目录权限'));
      }
      status.textContent=notes.join('  /  ');
    }
    for(const {type,url} of selected){
      if(type==='cover')await write('封面',async()=>{
        const blob=new Blob([await bytes(url,16*MiB,signal)]);
        const image=await createImageBitmap(blob);
        const placeholder=image.width<32||image.height<32;image.close();
        if(placeholder)throw fail('封面尚未加载或仅返回占位图');
        await save(blob,name+'.'+new URL(url).pathname.split('.').pop());
      });
      if(type==='dan')await write('弹幕',async()=>{
        const xml=decode(await bytes(url,8*MiB,signal));
        if(/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(xml))throw fail('非预期弹幕格式');
        const doc=new DOMParser().parseFromString(xml,'text/xml');
        if(doc.documentElement.tagName!=='i'||doc.querySelector('parsererror'))throw fail('非预期弹幕格式');
        const clean=document.implementation.createDocument(null,'i');
        for(const d of doc.querySelectorAll('d')){
          const line=clean.createElement('d');line.setAttribute('p',d.getAttribute('p')||'');line.textContent=d.textContent;clean.documentElement.append(line);
        }
        await save(new Blob([new XMLSerializer().serializeToString(clean)],{type:'application/xml'}),name+'.xml');
      });
      if(type==='subtitle')await write('字幕',async()=>{
        const srt=subtitleText(JSON.parse(decode(await bytes(url,5*MiB,signal))));
        await save(new Blob([srt],{type:'text/plain;charset=utf-8'}),name+'.srt');
      });
    }
    const video=selected.find(x=>x.type==='video'),audio=selected.find(x=>x.type==='audio');
    if(video||audio)await write(video&&audio?'音画合并':video?'画面':'声音',async()=>{
      const v=video?await bytes(video.url,cap,signal):null;
      const a=audio?await bytes(audio.url,cap-(v?.length||0),signal):null;
      signal.throwIfAborted();
      await save(multiplex(v,a),name+(video?'_'+video.height+'p.mp4':'.m4a'));
    });
  }
  say('已保存 '+saved+' 份 · 失败 '+failed+' 份',failed>0);
});
const tab=Number(new URLSearchParams(location.search).get('tab'));
if(Number.isSafeInteger(tab)&&tab>0)chrome.tabs.get(tab).then(t=>{
  if(!$('video').value)$('video').value=parseBV(t.url);
}).catch(()=>{});
