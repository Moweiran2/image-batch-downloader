// 明确导出的文件遵循下载位置与无痕选择，不写入扩展的浏览清单或去重记录。
import {loadLocation,permission,browse,authorize} from './directory.js';
import {loadSettings,pixivPath,baseFolder,joinPath,sanitizePart} from './lib.js';
import {site,detail,workLink,kinds,workKey,stopBatch} from './pixiv-catalog.js';
import {openMotion,renderMotion} from './pixiv-motion.js';
import {pause} from './pixiv-list.js';
import {Archive} from './archive.js';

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
    if(!blob?.size||!/^[\w.-]+\.(?:zip|txt|epub|csv|json|gif|webp|png|webm|jpg|jpeg)$/i.test(file))throw Error('导出文件无效');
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
// EPUB 3 使用纯文本正文，不嵌入来自页面的 HTML、链接、图片或脚本。
export async function novelBook(row,text){
  const xml=v=>String(v??'').toWellFormed().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g,'')
    .replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  const title=xml(row.title),creator=xml(row.userName),stamp=new Date().toISOString().slice(0,19)+'Z';
  const zip=new Archive(),put=(name,data)=>zip.add(name,new Blob([data]));
  const header='<?xml version="1.0" encoding="UTF-8"?>';
  await put('mimetype','application/epub+zip');
  await put('META-INF/container.xml',header+`
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="package.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`);
  await put('package.opf',header+`
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="work">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="work">${xml(workLink(row))}</dc:identifier>
    <dc:title>${title}</dc:title><dc:creator>${creator}</dc:creator><dc:language>und</dc:language>
    <meta property="dcterms:modified">${stamp}</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="book" href="book.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="book"/></spine>
</package>`);
  const start=header+`<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
    <head><title>${title}</title></head><body>`;
  await put('nav.xhtml',start+`<nav epub:type="toc"><h1>目录</h1><ol><li><a href="book.xhtml">${title}</a></li></ol></nav></body></html>`);
  const body=xml(text).replace(/\r\n?|\n/g,'<br/>').replaceAll('[newpage]','</p><p style="page-break-before:always">');
  await put('book.xhtml',start+`<h1>${title}</h1><p>${creator}</p><p>${body}</p></body></html>`);
  return zip.file().slice(0,undefined,'application/epub+zip');
}

export async function exportWork(row,format,save,signal,progress){
  const id=row.id;
  if(row.kind==='novel'){
    const {text}=await detail(id,true,signal);
    if(!text)throw Error('小说正文不可读');
    if(format==='epub')return save(await novelBook(row,text),'novel_'+id+'.epub',row);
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

// 提交和最终保存分开计数。目录待确认或本地转换失败时不清除对应勾选。
export async function runMixed({list,animation,novel,signal,enqueue,prepare=startExport,write=exportWork,progress,accepted}){
  const local=[],still=[];
  for(const row of list)(['ugoira','novel'].includes(row.kind)?local:still).push(row);
  const state={total:list.length,queued:0,existing:0,choosing:0,exported:0,failed:[],reason:'',stopped:false};
  const update=(text='')=>{signal.throwIfAborted();progress(state,text);};
  update('准备保存位置');
  // 先利用点击产生的临时激活请求本地导出目录。动图和小说网络请求在静态入队之后。
  const save=local.length?await prepare(signal):null;
  if(still.length){
    update('正在提交静态原图');
    const items=still.map(row=>({workId:row.id,url:workLink(row),owner:row.owner,userName:row.userName,name:row.title}));
    let result;
    try{result=await enqueue({type:'enqueue',pageUrl:site+'/',items,quality:'strict'});}
    catch(e){
      // 全部已在队列时主队列没有新任务可提交，仍需继续同批小说和动图。
      if(e.message!=='所选作品都在队列中')throw e;
      result={queued:0,skipped:items.length};
    }
    signal.throwIfAborted();
    if(result.choosing)state.choosing=items.length;
    else{
      state.queued=result.queued;state.existing=result.skipped||0;
      still.forEach(row=>accepted(workKey(row)));
    }
    update();
  }
  for(const [i,row] of local.entries()){
    const info=text=>update('导出 '+(i+1)+' / '+local.length+' · '+text);
    info(row.kind==='novel'?'小说正文':'动图');
    try{
      await write(row,row.kind==='novel'?novel:animation,save,signal,info);
      signal.throwIfAborted();
      state.exported++;
      accepted(workKey(row));
    }catch(e){
      signal.throwIfAborted();
      state.failed.push(workKey(row));
      // 不把网络地址、文件路径和浏览器原始异常写入任务摘要。
      if(stopBatch(e)){state.reason='站点限制或连接中断，已暂停';state.stopped=true;}
      else if(['NotAllowedError','QuotaExceededError','NotFoundError','NotReadableError'].includes(e.name)){
        state.reason='请检查保存位置、写入权限和磁盘空间';state.stopped=true;
      }else state.reason='部分作品导出失败，请检查格式与存储空间';
    }
    update();
    if(state.stopped)break;
    if(i+1<local.length)await pause(680,signal);
  }
  return state;
}
