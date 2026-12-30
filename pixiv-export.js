// 明确导出的文件遵循下载位置与无痕选择，不写入扩展的浏览清单或去重记录。
import {loadLocation,permission,browse,authorize} from './directory.js';
import {loadSettings,pixivPath,baseFolder,joinPath,sanitizePart} from './lib.js';
import {site,detail,workLink,kinds} from './pixiv-catalog.js';
import {openMotion,renderMotion} from './pixiv-motion.js';
import {pause} from './pixiv-list.js';

async function browserFile(path,blob,signal){
  const url=URL.createObjectURL(blob);
  let id;
  try{
    id=await chrome.downloads.download({url,filename:path,conflictAction:'uniquify',saveAs:false});
    // 仅查询这次创建的下载，确认结束后释放本地 Blob。
    for(;;){
      const [entry]=await chrome.downloads.search({id});
      if(entry?.state==='complete')break;
      if(!entry||entry.state==='interrupted')throw Error('浏览器未完成保存，请检查下载列表');
      await pause(250,signal);
    }
  }catch(e){
    if(signal?.aborted&&id!==undefined)await chrome.downloads.cancel(id).catch(()=>{});
    throw e;
  }finally{URL.revokeObjectURL(url);}
}
export async function localFile(root,path,blob,signal){
  const parts=path.split('/');
  if(parts.some(name=>!name||name==='.'||name==='..'||/[\\<>:"|?*\x00-\x1f]|[. ]$/.test(name)))throw Error('文件名或目录无效');
  const leaf=parts.pop(),dot=leaf.lastIndexOf('.');
  if(dot<1)throw Error('请指定导出文件的扩展名');
  let parent=root;
  for(const name of parts)parent=await parent.getDirectoryHandle(name,{create:true});
  return navigator.locks.request('pixiv-export-writer',async()=>{
    for(let i=0;i<10000;i++){
      signal?.throwIfAborted();
      const name=leaf.slice(0,dot)+(i?' ('+i+')':'')+leaf.slice(dot);
      try{await parent.getFileHandle(name);continue;}
      catch(e){
        if(e.name==='TypeMismatchError')continue;
        if(e.name!=='NotFoundError')throw e;
      }
      const handle=await parent.getFileHandle(name,{create:true});
      if((await handle.getFile()).size)continue;
      let output;
      try{
        output=await handle.createWritable();
        await output.write(blob);
        signal?.throwIfAborted();
        await output.close();
        output=null;
        if((await handle.getFile()).size!==blob.size)throw Error('保存后大小不一致，请检查磁盘');
        return;
      }catch(e){
        if(output)await output.abort().catch(()=>{});
        try{
          const now=await parent.getFileHandle(name);
          if(await now.isSameEntry(handle)&&!(await now.getFile()).size)await parent.removeEntry(name);
        }catch{}
        throw e;
      }
    }
    throw Error('同名文件过多，请更换目录');
  });
}
export async function startExport(signal){
  const place=await loadLocation();
  let dir;
  if(place.mode==='ask')dir=await browse();
  if(place.mode==='fixed')dir=await permission(place.fixed)==='granted'?place.fixed:await authorize(place.fixed);
  const base=baseFolder(await loadSettings(),place,site);
  return async(blob,file,row)=>{
    signal?.throwIfAborted();
    if(!blob?.size||!/^[\w.-]+\.(?:zip|txt|csv|json|gif|webp|png|webm|jpg|jpeg)$/i.test(file))throw Error('导出文件无效');
    const folder=row?(place.namedPixiv?pixivPath(base,{...row,workId:row.id}):joinPath(base,row.id)):base;
    const path=joinPath(folder,sanitizePart(file));
    if(dir)await localFile(dir,path,blob,signal);
    else await browserFile(path,blob,signal);
  };
}
export function metadata(rows,format){
  const records=rows.map(({thumb,...r})=>({...r,url:workLink(r)}));
  if(format==='json')return new Blob([JSON.stringify(records,null,2)],{type:'application/json'});
  const quote=v=>{
    let s=String(v??'').replace(/[\x00-\x1f]/g,' ');
    if(/^\s*[=+\-@＝＋－＠]/u.test(s))s="'"+s;
    return '"'+s.replaceAll('"','""')+'"';
  };
  const lines=[['作品编号','标题','作者编号','作者名','类型','日期','宽','高','页数','收藏数','AI 标注','标签','作品页'],
    ...records.map(r=>[r.id,r.title,r.owner,r.userName,kinds[r.kind],r.date,r.width,r.height,r.pages,r.bookmarks,
      ['未知','未标注为 AI','AI 生成'][r.ai],r.tags.join(' | '),r.url])];
  return new Blob(['\ufeff',lines.map(fields=>fields.map(quote).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'});
}
export async function exportWork(row,format,save,signal,progress){
  const id=row.id;
  if(row.kind==='novel'){
    const {text}=await detail(id,true,signal);
    if(!text)throw Error('小说正文不可读');
    const doc=[row.title,row.userName,workLink(row),'',text.replaceAll('[newpage]','\n\n')].join('\n');
    return save(new Blob(['\ufeff',doc],{type:'text/plain;charset=utf-8'}),'novel_'+id+'.txt',row);
  }
  const {frames,zip}=await openMotion(id,signal,progress);
  if(format==='zip'||format==='frames'){
    for(const [i,frame] of frames.entries()){
      signal?.throwIfAborted();
      progress('校验帧 '+(i+1)+' / '+frames.length);
      const blob=await frame.read(signal);
      if(format==='frames')await save(blob,id+'_'+frame.file,row);
    }
    if(format==='zip')await save(zip,id+'_ugoira.zip',row);
    const schedule=frames.map(({file,delay})=>({file:(format==='frames'?id+'_':'')+file,delay}));
    return save(new Blob([JSON.stringify(schedule,null,2)],{type:'application/json'}),id+'_frames.json',row);
  }
  const blob=await renderMotion(frames,format,signal,progress);
  await save(blob,id+'_ugoira.'+(format==='apng'?'png':format),row);
}
