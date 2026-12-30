import {readEntry,permission,putEntry,locationError} from './directory.js';

// 只接受后台给已验证 Blob 指定的相对路径。浏览器系统下载仍由 downloads API 另存。
const inFlight=new Map();
let naming=Promise.resolve();
const allowed=/\.(?:png|jpg|webp|avif|gif|bmp|ico|svg|tiff|mp4|mov|webm)$/i;

function partsOf(path){
  const parts=path.split('/');
  if(parts.length>10||!allowed.test(parts.at(-1))||parts.some(s=>
    !s||s.length>110||s==='.'||s==='..'||/[\\<>:"|?*\x00-\x1f]|[. ]$/.test(s)))throw Error('文件名或相对目录无效');
  return parts;
}
// 同一后台文档里串行分配名称，实际数据写入仍可并发。已存在的空文件也要保留。
async function allocate(directory,filename){
  const dot=filename.lastIndexOf('.');
  const stem=filename.slice(0,dot),ext=filename.slice(dot);
  for(let i=0;i<10000;i++){
    const name=stem+(i?' ('+i+')':'')+ext;
    try{await directory.getFileHandle(name);}
    catch(e){
      if(e.name==='TypeMismatchError')continue;
      if(e.name!=='NotFoundError')throw e;
      const handle=await directory.getFileHandle(name,{create:true});
      if((await handle.getFile()).size!==0)continue;
      return {handle,name};
    }
  }
  throw Error('同名文件过多，请更换文件夹');
}
async function save({batch,id,filename},blob){
  const dir=await readEntry('batch:'+batch);
  if(!dir||await permission(dir)!=='granted')throw new DOMException('目录未授权','NotAllowedError');
  if(!blob?.size)throw Error('后台中断，未能确认写入结果，请核对文件后重试');
  const parts=partsOf(filename),leaf=parts.pop();
  let parent=dir;
  for(const part of parts)parent=await parent.getDirectoryHandle(part,{create:true});
  const reserve=()=>allocate(parent,leaf);
  const next=naming.then(reserve,reserve);
  naming=next.then(()=>{},()=>{});
  const {handle,name}=await next;
  let output;
  try{
    output=await handle.createWritable();
    await output.write(blob);
    await output.close();
    output=null;
    if((await handle.getFile()).size!==blob.size)throw Error('已写入的文件大小不符，请检查磁盘');
  }catch(e){
    if(output)await output.abort().catch(()=>{});
    // 仅清理本任务新建、仍为空且未被替换的占位文件。
    try{
      const now=await parent.getFileHandle(name);
      if(await now.isSameEntry(handle)&&(await now.getFile()).size===0)await parent.removeEntry(name);
    }catch{}
    throw e;
  }
  const actual=[...parts,name].join('/');
  // 保存成功后记录回执。如果后台在关闭流和确认任务之间重启，可以接续同一次保存。
  await putEntry('receipt:'+id,actual).catch(()=>{});
  return {ok:true,filename:actual};
}
export function writeImage(job,blob){
  if(inFlight.has(job.id))return inFlight.get(job.id);
  const op=save(job,blob).catch(e=>{
    const chooseAgain=['NotFoundError','NotAllowedError','SecurityError','InvalidStateError'].includes(e?.name);
    const error=chooseAgain?'原目录已失效或无写入权限，请点「重试」重新授权或更换目录。':locationError(e);
    return {ok:false,error,chooseAgain};
  }).finally(()=>inFlight.delete(job.id));
  inFlight.set(job.id,op);
  return op;
}
