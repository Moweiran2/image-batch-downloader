// 仅检查按钮可触发匿名 API 请求。远端返回值不用于导航、执行脚本或更改本机设置。
const api='https://api.github.com/repos/Moweiran2/image-batch-downloader/releases/latest';
const releases='https://github.com/Moweiran2/image-batch-downloader/releases/latest';
const MiB=1024*1024;
const descriptions={
  activeTab:'点击扩展时读取当前标签页',
  scripting:'在指定页面扫描可见媒体并提供勾选操作',
  downloads:'保存文件并检查这次下载的结果',
  storage:'保存本机偏好、任务和你开启的记录',
  declarativeNetRequestWithHostAccess:'为已授权的特定媒体请求临时设置来源',
  offscreen:'使用后台文档处理媒体和临时文件',
  sidePanel:'显示侧栏图库',
  alarms:'定时清理记录、回收临时权限和检查已订阅的画师'
};
export function hexDigest(input){
  const value=typeof input==='string'?input.trim().replace(/^sha256:/i,'').toLowerCase():'';
  return /^[a-f0-9]{64}$/.test(value)?value:'';
}
function parts(version){
  if(typeof version!=='string'||!/^v?(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2,3}$/.test(version))
    throw Error('版本格式无效');
  const values=version.replace(/^v/,'').split('.').map(Number);
  if(values.some(n=>n>65535))throw Error('版本超出范围');
  return values;
}
export function compareRelease(data,current){
  if(data?.draft!==false||data?.prerelease!==false)throw Error('未找到正式版本');
  const latest=parts(data.tag_name),installed=parts(current);
  const version=latest.join('.');
  const difference=Array.from({length:4},(_,i)=>(latest[i]||0)-(installed[i]||0)).find(n=>n!==0)||0;
  const asset='image-batch-downloader-'+version+'.zip';
  const match=Array.isArray(data.assets)?data.assets.filter(r=>r?.name===asset&&r.state==='uploaded'):[];
  const digest=match.length===1&&/^sha256:/i.test(match[0].digest||'')?hexDigest(match[0].digest):'';
  return {version,difference:Math.sign(difference),digest};
}
async function boundedJson(response){
  const limit=MiB;
  if(!response.ok||!response.body||Number(response.headers.get('Content-Length'))>limit||
      !/^application\/json(?:;|$)/i.test(response.headers.get('Content-Type')||''))throw Error('发布信息不可用');
  const reader=response.body.getReader();
  const chunks=[];
  let bytes=0;
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      bytes+=value.byteLength;
      if(bytes>limit){await reader.cancel();throw Error('发布信息过大');}
      chunks.push(value);
    }
  }finally{reader.releaseLock();}
  return JSON.parse(await new Blob(chunks).text());
}
export async function checkRelease(current){
  const response=await fetch(api,{credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',
    redirect:'error',mode:'cors',signal:AbortSignal.timeout(12000)});
  return compareRelease(await boundedJson(response),current);
}
export async function zipDigest(file){
  if(!file||!file.size||file.size>64*MiB||!/\.zip$/i.test(file.name))throw Error('请选择不超过 64 MiB 的 ZIP');
  const bytes=await file.arrayBuffer();
  if(bytes.byteLength<4||new DataView(bytes).getUint32(0,true)!==0x04034b50)throw Error('ZIP 文件头无效');
  const digest=await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
}
function size(n){
  if(!Number.isSafeInteger(n)||n<0)return '—';
  return n<1024?n+' B':n<MiB?(n/1024).toFixed(1)+' KiB':(n/MiB).toFixed(1)+' MiB';
}
function mount(){
  const $=id=>document.getElementById(id);
  const manifest=chrome.runtime.getManifest();
  const line=(id,text,tone='')=>{
    $(id).textContent=text;
    $(id).dataset.tone=tone;
  };
  const list=(id,items)=>$(id).replaceChildren(...items.map(label=>{
    const entry=document.createElement('li');
    entry.textContent=label;
    return entry;
  }));
  line('version','v'+manifest.version);
  list('permissions',manifest.permissions.map(k=>(descriptions[k]||'其他权限')+' · '+k));
  line('requiredHosts','默认站点　'+manifest.host_permissions.join('、'));
  const send=type=>chrome.runtime.sendMessage({type}).then(r=>r?.ok?r:null).catch(()=>null);
  const bytes=k=>chrome.storage.local.getBytesInUse(k).catch(()=>null);
  let revision=0;
  async function refresh(){
    const ticket=++revision;
    $('refresh').disabled=true;
    const [storage,transfer,checkpoint,watches,permission,temporary]=await Promise.all([
      send('storage-stats'),send('transfer-stats'),bytes('pixivProCheckpoint'),bytes('pixivWatchV1'),
      chrome.permissions.getAll().catch(()=>null),
      chrome.storage.local.get('temporaryGrants').catch(()=>null)
    ]);
    if(ticket!==revision)return;
    for(const k of ['historyCount','recoveryCount']){
      const count=storage?.[k];
      line(k,Number.isSafeInteger(count)&&count>=0?count+' 项':'—');
    }
    line('cache',size(transfer?.cacheBytes));
    line('partial',size(transfer?.partialBytes));
    line('checkpoint',size(checkpoint));
    line('watches',size(watches));
    const origins=(permission?.origins||[]).filter(o=>!manifest.host_permissions.includes(o));
    const tracked=new Set(Array.isArray(temporary?.temporaryGrants)?temporary.temporaryGrants:[]);
    line('optional',permission?'已授权 '+origins.length+' 个可选范围':'授权信息暂不可用');
    list('granted',origins.length?origins.map(o=>o+(tracked.has(o)?' · 临时或待回收':'')):
      [permission?'当前没有可选站点授权。':'请在设置中核对授权。']);
    line('stats','仅显示本机数量与占用空间。破折号表示统计暂不可用。');
    $('refresh').disabled=false;
  }
  $('refresh').onclick=refresh;
  chrome.permissions.onAdded.addListener(refresh);
  chrome.permissions.onRemoved.addListener(refresh);
  chrome.storage.onChanged.addListener((change,area)=>{
    if(area==='local'&&(change.clearedAt||change.temporaryGrants||change.pixivWatchV1||change.pixivProCheckpoint))refresh();
  });
  refresh();
  let releaseHash='',actual='',fileTicket=0;
  $('check').onclick=async()=>{
    $('check').disabled=true;$('useRelease').hidden=true;releaseHash='';
    line('update','正在读取公开版本信息…');
    try{
      const result=await checkRelease(manifest.version);
      const message=result.difference>0?'发现更新':result.difference<0?'本地版本高于公开版本':'已与公开版本一致';
      line('update',message+' · 最新正式版 v'+result.version,'good');
      if(result.digest){
        releaseHash=result.digest;
        $('useRelease').hidden=false;
        line('useRelease','使用 v'+result.version+' 校验值');
      }
    }catch{line('update','无法读取正式版信息。可稍后重试或手动打开 GitHub 发布页。','bad');}
    finally{$('check').disabled=false;}
  };
  $('release').onclick=()=>chrome.tabs.create({url:releases}).catch(()=>line('update','无法打开 GitHub 页面。','bad'));
  function compare(){
    const raw=$('expected').value.trim(),expected=hexDigest(raw);
    if(raw&&!expected)return line('match','请填写完整的 64 位 SHA-256 校验值。','bad');
    if(!actual||!expected)return line('match',actual?'已计算本机校验值。填写预期值即可比对。':'');
    if(expected===actual)line('match','校验值一致。请同时确认安装包版本与来源。','good');
    else line('match','校验值不一致，请勿安装。请核对版本和文件来源。','bad');
  }
  $('expected').oninput=compare;
  $('useRelease').onclick=()=>{$('expected').value=releaseHash;compare();};
  $('pick').onclick=()=>$('file').click();
  $('reset').onclick=()=>{
    fileTicket++;actual='';
    $('expected').value='';$('file').value='';
    line('filename','最大 64 MiB');line('digest','');line('match','');
    $('digest').hidden=$('reset').hidden=true;
  };
  $('file').onchange=async()=>{
    const file=$('file').files[0];
    if(!file)return;
    const ticket=++fileTicket;
    actual='';$('file').value='';
    line('digest','');$('digest').hidden=true;$('reset').hidden=false;
    line('filename',file.name+' · '+size(file.size));
    line('match','正在本机计算…');
    try{
      const digest=await zipDigest(file);
      if(ticket!==fileTicket)return;
      actual=digest;
      line('digest',actual);$('digest').hidden=false;
      compare();
    }catch{if(ticket===fileTicket)line('match','未能读取安装包，请选择不超过 64 MiB 的有效 ZIP。','bad');}
  };
}
if(typeof document!=='undefined')mount();
