import {Archive} from './archive.js';
import {describeMedia} from './media-format.js';
import {sanitizePart,normalizeExt,basenameFromUrl} from './lib.js';

// 相邻亮度差 + 平均色，只生成候选组，不合并、不覆盖、不删除。
async function signature(blob){
  const img=await createImageBitmap(blob,{resizeWidth:9,resizeHeight:8,resizeQuality:'high'});
  const canvas=new OffscreenCanvas(9,8),cx=canvas.getContext('2d',{willReadFrequently:true});
  cx.fillStyle='#fff';cx.fillRect(0,0,9,8);cx.drawImage(img,0,0);img.close();
  const data=cx.getImageData(0,0,9,8).data;
  let a=0,b=0,r=0,g=0,blue=0;
  for(let y=0;y<8;y++)for(let x=0;x<8;x++){
    const k=(y*9+x)*4;
    r+=data[k];g+=data[k+1];blue+=data[k+2];
    const greater=data[k]*3+data[k+1]*6+data[k+2]>data[k+4]*3+data[k+5]*6+data[k+6]+20;
    if(y<4)a=(a<<1)|Number(greater);else b=(b<<1)|Number(greater);
  }
  return {a,b,r:r/64,g:g/64,blue:blue/64};
}
function count(n){let c=0;for(;n;n&=n-1)c++;return c;}
function close(a,b){
  return Math.abs(a.r-b.r)+Math.abs(a.g-b.g)+Math.abs(a.blue-b.blue)<65&&count(a.a^b.a)+count(a.b^b.b)<=7;
}
async function converted(blob,format,quality){
  if(blob.size>96*1048576)throw Error('转换仅支持 96 MiB 以内图片');
  const info=describeMedia(await blob.arrayBuffer());
  if(info.kind!=='image'||info.ext==='svg')throw Error('动图或矢量图不做静态转换');
  const img=await createImageBitmap(blob);
  try{
    if(img.width*img.height>50000000||Math.max(img.width,img.height)>16384)throw Error('像素超出上限');
    const canvas=new OffscreenCanvas(img.width,img.height),cx=canvas.getContext('2d');
    if(format==='image/jpeg'){cx.fillStyle='white';cx.fillRect(0,0,img.width,img.height);}
    cx.drawImage(img,0,0);
    const result=await canvas.convertToBlob({type:format,quality});
    if(result.type!==format)throw Error('浏览器不支持该格式');
    return result;
  }finally{img.close();}
}
export function setupTools({$,node,size,click,run,destination,send,toast}){
  const links=new Map();
  let capped=false,local=[],chosen=new Set(),shown=[],similarOnly=false,limit=60,sources=[],busy=false,stopped=false;
  function revoke(zone){
    for(const url of links.get(zone)||[])URL.revokeObjectURL(url);
    links.set(zone,[]);
  }
  function thumb(zone,file){
    const url=URL.createObjectURL(file);
    links.get(zone).push(url);return url;
  }
  function selected(){ $('libStats').textContent=shown.length+' 个文件 · 已选 '+chosen.size+(capped?' · 已达 10,000 项上限，请分目录扫描':''); }
  function tile(zone,r,file){
    const el=node(zone==='files'?'label':'div','','tile');
    const video=file.type.startsWith('video/'),image=document.createElement(video?'video':'img');
    if(video){image.muted=true;image.preload='metadata';image.controls=true;}else image.loading='lazy';
    image.src=thumb(zone,file);
    const name=node('span',r.name);name.title=r.name;
    if(zone==='files'){
      const check=document.createElement('input');check.type='checkbox';check.checked=chosen.has(r);
      check.onchange=()=>{if(check.checked)chosen.add(r);else chosen.delete(r);selected();};
      el.append(check);
    }
    el.append(image,name,node('small',(r.group?'组 '+r.group+' · ':'')+(r.dim?r.dim+' · ':'')+size(r.size)));
    $(zone).append(el);
  }
  function draw(){
    const q=$('fileSearch').value.toLowerCase(),sort=$('sort').value;
    shown=local.filter(r=>(!similarOnly||r.group)&&r.name.toLowerCase().includes(q)).sort((a,b)=>
      (similarOnly?a.group-b.group:0)||(sort==='name'?a.name.localeCompare(b.name):b[sort]-a[sort]));
    $('files').replaceChildren();revoke('files');
    for(const r of shown.slice(0,limit))tile('files',r,r.file);
    $('moreFiles').hidden=shown.length<=limit;selected();
  }
  function set(rows){
    if(busy)throw Error('请等待操作结束');
    sources=rows;$('inputs').textContent=rows.length+' 项';
    $('log').textContent='';revoke('matches');$('matches').replaceChildren();
  }
  async function open(){
    const key=new URLSearchParams(location.hash.split('?')[1]).get('key');
    if(!key||!/^[\w-]{8,70}$/.test(key))return;
    const id='tool:'+key,data=(await chrome.storage.session.get(id))[id];
    await chrome.storage.session.remove(id);
    history.replaceState(null,'','#tools');
    if(!data||data.at<Date.now()-600000)throw Error('选择已过期，请重新选择');
    const rows=[];
    for(const i of data.items){
      if(i.workId){
        const {pages}=await send('work-pages',{workId:i.workId});
        for(const p of pages)rows.push({...p,workId:i.workId,pageUrl:data.pageUrl});
      }else rows.push({...i,pageUrl:data.pageUrl});
    }
    set(rows);
  }
  click('openLibrary',async()=>{
    if(busy)throw Error('请等待当前操作结束');
    const folder=await window.showDirectoryPicker({mode:'read',id:'media-library'}),items=[];
    async function scan(dir,path,level){
      for await(const entry of dir.values()){
        if(items.length>=10000){capped=true;return;}
        if(entry.kind==='directory'){
          if(level<12)await scan(entry,path+entry.name+'/',level+1);
          continue;
        }
        if(!/\.(?:jpg|jpeg|jfif|png|bmp|gif|webp|avif|ico|mp4|mov|webm|m4v|apng)$/i.test(entry.name))continue;
        const f=await entry.getFile().catch(()=>null);
        if(f)items.push({file:f,name:path+f.name,size:f.size,time:f.lastModified});
      }
    }
    capped=false;$('libStats').textContent='读取中…';await scan(folder,'',0);
    local=items;$('bestLocal').disabled=true;chosen.clear();similarOnly=false;limit=60;draw();
  });
  $('fileSearch').oninput=$('sort').onchange=draw;
  click('moreFiles',()=>{limit+=60;draw();});
  click('allLocal',()=>{if(shown.every(r=>chosen.has(r)))for(const r of shown)chosen.delete(r);else for(const r of shown)chosen.add(r);draw();});
  click('bestLocal',()=>{
    if(busy)return;
    const best=new Map();
    for(const r of shown)if(r.group&&(!best.has(r.group)||r.pixels>best.get(r.group).pixels))best.set(r.group,r);
    if(!best.size)throw Error('请先检查相似图片');
    for(const r of shown)if(r.group)chosen.delete(r);
    for(const r of best.values())chosen.add(r);
    draw();toast('已按像素选择 '+best.size+' 张候选。请核对相似组，不会删除文件。');
  });
  click('allFiles',()=>{similarOnly=false;draw();});
  click('useFiles',()=>{if(!chosen.size)throw Error('请先勾选文件');set([...chosen]);location.hash='tools';});
  $('sources').onchange=run(()=>{set(Array.from($('sources').files,f=>({file:f,name:f.name})));$('sources').value='';});
  async function get(r){
    if(r.file){
      const ext=normalizeExt(r.file.name.split('.').pop());
      if(!ext||ext==='svg')throw Error('不支持此文件格式');
      return {blob:r.file,ext};
    }
    if(!r.url)throw Error('没有可用原件');
    const res=await send('tool-media',r);
    try{
      const response=await fetch(res.url);
      if(!response.ok)throw Error('临时媒体已过期');
      return {blob:await response.blob(),ext:res.ext};
    }finally{await send('release-preview',{url:res.url}).catch(()=>{});}
  }
  async function process(mode){
    if(busy)return;
    const library=mode==='library',compare=library||mode==='similar';
    const list=library?shown:sources;
    if(!list.length)throw Error('请先选择文件');
    let save;
    const format=$('format').value,quality=Math.min(1,Math.max(.01,Number($('quality').value)/100));
    const cap=Number($('part').value)*1048576;
    const out=library?$('libStats'):$('log');
    let archive=new Archive(),part=0,groups=0,n=0,errors=0,success=0,reason='';
    const stamp=new Date().toISOString().slice(0,19).replace(/[:-]/g,'');
    const flush=async()=>{
      if(!archive.entries.length)return;
      try{await save(archive.file(),'media-'+stamp+'-'+String(++part).padStart(3,'0')+'.zip');}
      catch(e){throw Object.assign(e,{fatal:true});}
      archive=new Archive();
    };
    const refs=[];
    if(compare){revoke('matches');$('matches').replaceChildren();for(const r of list)delete r.group;}
    busy=true;stopped=false;
    $('toolProgress').hidden=library;$('toolProgress').max=list.length;$('toolProgress').value=0;
    for(const id of ['zip','similar','convert','sources','openLibrary','compare'])$(id).disabled=true;
    $('stop').disabled=false;
    try{
      if(!compare)save=await destination();
      for(const r of list){
        if(stopped)break;
        const prefix=String(++n).padStart(4,'0')+'-';
        out.textContent='处理 '+n+' / '+list.length;
        try{
          if(compare&&(r.kind==='video'||r.motionVideo||r.file?.type.startsWith('video/')))continue;
          let {blob,ext}=await get(r);
          if(stopped)break;
          if(compare){
            if(library){
          const source=await createImageBitmap(blob);
          r.pixels=source.width*source.height;r.dim=source.width+'×'+source.height;
          source.close();
        }
        const sig=await signature(blob);
            if(!r.size)r.size=blob.size;
            const other=refs.find(x=>close(x.sig,sig));
            if(!other){
              if(!library){
                const small=await createImageBitmap(blob,{resizeWidth:260,resizeQuality:'medium'});
                const cv=new OffscreenCanvas(small.width,Math.min(small.height,350));
                cv.getContext('2d').drawImage(small,0,0,cv.width,cv.height);small.close();
                sig.thumb=await cv.convertToBlob({type:'image/webp',quality:.75});
              }
              refs.push({r,sig});continue;
            }
            if(!other.r.group){
              other.r.group=++groups;
              if(!library)tile('matches',{...other.r,size:other.r.size||0},other.sig.thumb);
            }
            r.group=other.r.group;
            if(!library){
              const image=await createImageBitmap(blob,{resizeWidth:250,resizeQuality:'medium'});
              const c=new OffscreenCanvas(image.width,Math.min(image.height,350));c.getContext('2d').drawImage(image,0,0,c.width,c.height);image.close();
              tile('matches',{...r,size:blob.size},await c.convertToBlob({type:'image/webp'}));
            }
            continue;
          }
          if(format){blob=await converted(blob,format,quality);ext=normalizeExt(format.split('/')[1]);}
          const base=sanitizePart(r.file?.name||r.name||basenameFromUrl(r.url),'media',75).replace(/\.[a-z0-9]{2,5}$/i,'');
          const name=prefix+base+'.'+ext;
          if(mode==='zip'&&blob.size+1024<=cap){
            if(archive.size+blob.size+1024>cap)await flush();
            await archive.add(name,blob);
          }else await save(blob,name);
          success++;
        }catch(e){if(e.fatal)throw e;errors++;reason=String(e.message).slice(0,100);}
        finally{$('toolProgress').value=n;}
      }
      await flush();
      if(library){similarOnly=true;limit=60;draw();$('bestLocal').disabled=!groups;}
      const note=(stopped?'已停止 · ':'')+(compare?'发现 '+groups+' 组相似图片，请人工核对':'已处理 '+success+' 项 · '+part+' 个 ZIP')+
        (errors?' · 失败 '+errors+' 项，最近原因 '+reason:'');
      if(library)toast(note);else out.textContent=note;
    }finally{
      busy=false;$('stop').disabled=true;$('toolProgress').hidden=true;
      for(const id of ['zip','similar','convert','sources','openLibrary','compare'])$(id).disabled=false;
    }
  }
  for(const id of ['zip','convert','similar','compare'])click(id,()=>process(id==='compare'?'library':id));
  click('stop',()=>{stopped=true;});
  function reset(){stopped=true;revoke('files');revoke('matches');chosen.clear();local=[];shown=[];sources=[];}
  return {open,reset};
}
