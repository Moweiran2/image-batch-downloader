import {readEntry,permission,putEntry,locationError,partsOf} from './directory.js';

// 只接受后台给已验证 Blob 指定的相对路径。浏览器系统下载仍由 downloads API 另存。
const inFlight=new Map();
let naming=Promise.resolve();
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
      const file=await handle.getFile();
      if(file.size!==0)continue;
      return {handle,name,modified:file.lastModified};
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
  const {handle,name,modified}=await next;
  async function stillEmpty(){
    const current=await parent.getFileHandle(name);
    if(!await current.isSameEntry(handle))return false;
    const file=await current.getFile();
    return file.size===0&&file.lastModified===modified;
  }
  let output,saved;
  try{
    output=await handle.createWritable({mode:'exclusive'});
    await output.write(blob);
    // 写入使用临时副本。关闭才会替换目标，提交前再次确认没有其他程序占用占位文件。
    if(!await stillEmpty())throw Error('目标文件已被更改，已停止保存，请重试');
    await output.close();
    output=null;
    saved=await handle.getFile();
    if(saved.size!==blob.size)throw Error('已写入的文件大小不符，请检查磁盘');
  }catch(e){
    if(output)await output.abort().catch(()=>{});
    // 仅清理本任务新建、仍为空且未被替换的占位文件。
    try{
      if(e.name!=='NoModificationAllowedError'&&await stillEmpty())await parent.removeEntry(name);
    }catch{}
    throw e;
  }
  const actual=[...parts,name].join('/');
  // 保存成功后记录回执。如果后台在关闭流和确认任务之间重启，可以接续同一次保存。
  await putEntry('receipt:'+id,{path:actual,batch,bytes:saved.size,modified:saved.lastModified}).catch(()=>{});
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
