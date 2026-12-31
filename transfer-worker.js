// 仅运行于扩展专用线程。这里不发网络请求，文件名只有随机标识。
import './vendor/sha256.min.js';
import {describeVideo, invalid} from './media-format.js';

const MiB=1024*1024;
let file,handle,bytes=0,committed=0,chunks=[],digest,limit;

// 复用原 MP4 / WebM 校验器，按需读取容器头和索引，不展开整个视频。
function bufferedView(blob){
  const reader=new FileReaderSync();
  let base=-1,view,reads=0;
  const get=(type,width)=>(offset)=>{
    if(offset<0||offset+width>blob.size)throw invalid('视频索引越界');
    if(base<0||offset<base||offset+width>base+view.byteLength){
      if(++reads>65536)throw invalid('视频索引过于复杂');
      base=offset;
      view=new DataView(reader.readAsArrayBuffer(blob.slice(base,base+128*1024)));
    }
    return view[type](offset-base);
  };
  return {byteLength:blob.size,getUint8:get('getUint8',1),getUint16:get('getUint16',2),getUint32:get('getUint32',4)};
}
function close(){
  if(!handle)return;
  try{handle.flush();}
  finally{handle.close();handle=null;}
}
async function open(msg){
  limit=msg.limit;
  digest=self.sha256.create();
  if(!msg.file)return;
  file=msg.file;
  handle=await file.createSyncAccessHandle();
  if(!msg.offset){handle.truncate(0);return;}
  if(handle.getSize()!==msg.offset||msg.offset>=limit)throw invalid('断点大小已改变，请重新开始');
  // 重算断点之前的数据，让新旧两段和一次性下载拥有相同的内容指纹。
  const block=new Uint8Array(MiB);
  while(bytes<msg.offset){
    const length=Math.min(block.length,msg.offset-bytes);
    const part=block.subarray(0,length);
    if(handle.read(part,{at:bytes})!==length)throw Object.assign(invalid('本地断点无法读取'),{retryRead:true});
    digest.update(part);
    bytes+=length;
  }
  committed=bytes;
}
function append({chunk}){
  if(!chunk?.length)return;
  if(bytes+chunk.length>limit)throw invalid('视频超出所设大小上限');
  if(handle){
    let pos=0;
    while(pos<chunk.length){
      const n=handle.write(chunk.subarray(pos),{at:bytes+pos});
      if(!n)throw invalid('本机空间不足，视频写入中止');
      pos+=n;
    }
  }else chunks.push(new Blob([chunk]));
  digest.update(chunk);
  bytes+=chunk.length;
  if(handle&&bytes-committed>=4*MiB){
    handle.flush();
    committed=bytes;
  }
}
async function finish({motionVideo}){
  close();
  const raw=file?await file.getFile():new Blob(chunks);
  chunks=[];
  if(!bytes||raw.size!==bytes)throw invalid('视频临时文件不完整');
  const {kind,ext}=describeVideo(bufferedView(raw),{motionVideo});
  const type={mp4:'video/mp4',webm:'video/webm',mov:'video/quicktime'}[ext];
  return {kind,ext,bytes,digest:digest.hex(),blob:raw.slice(0,bytes,type)};
}

const ops={open,append,finish,close};
self.onmessage=async({data})=>{
  try{
    const result=await ops[data.op](data);
    self.postMessage({ok:true,result});
  }catch(e){
    try{close();}catch{}
    // 读取原片段时尚未写入任何数据。长度不符的文件仍按无效断点处理。
    const retryRead=data.op==='open'&&data.offset>0&&(e.retryRead===true||e.retryable!==false);
    self.postMessage({ok:false,retryRead,error:e.retryable===false?e.message:
      e.name==='QuotaExceededError'?'本机空间不足，请清理后重试':'无法读写本机视频临时文件'});
  }
};
