import {imagePolicy} from './network.js';
import {writeImage} from './writer.js';
import {describeMedia,videoHeader,invalid,probeImageKind} from './media-format.js';

// 文件先检查，再建立仅限扩展使用的 Blob 地址。不对外部地址直接执行下载。
const IMAGE_LIMIT = 64 * 1024 * 1024;
const VIDEO_LIMIT = 256 * 1024 * 1024;
const held = new Map();
const types = {
  jpg:'image/jpeg', png:'image/png', webp:'image/webp', avif:'image/avif',
  gif:'image/gif', bmp:'image/bmp', ico:'image/x-icon', svg:'image/svg+xml',
  tiff:'image/tiff', mp4:'video/mp4', mov:'video/quicktime', webm:'video/webm'
};

// 只探测首段。即使服务器忽略 Range，也只读取有界前缀，结束后由 fetchMedia 中止剩余传输。
const PROBE_LIMIT=128*1024;
async function probeKind(resp) {
  if(!resp.ok || !resp.body)return {ok:false};
  const range=resp.headers.get('content-range');
  if((resp.status===206||range) && !/^bytes 0-\d+\//i.test(range))return {ok:false};
  const bytes=new Uint8Array(PROBE_LIMIT);
  const reader=resp.body.getReader();
  let n=0,checkpoint=64;
  while(n<PROBE_LIMIT) {
    const {value,done}=await reader.read();
    if(done)break;
    const count=Math.min(PROBE_LIMIT-n,value.length);
    bytes.set(value.subarray(0,count),n);
    n+=count;
    if(n>=checkpoint){
      const result=probeImageKind(new DataView(bytes.buffer,0,n));
      if(result)return result;
      checkpoint=n*2;
    }
  }
  return probeImageKind(new DataView(bytes.buffer,0,n))||{ok:false};
}

// 统计量只发送给本扩展后台。没有可用的总长度时仅显示速度。
function transferMeter(id,resp){
  if(!id)return null;
  const total=resp.headers.has('content-encoding')?0:Number(resp.headers.get('content-length'))||0;
  let last=performance.now(),baseline=0;
  return bytes=>{
    const now=performance.now(),ms=now-last;
    if(ms<350)return;
    const speed=Math.round(1000*(bytes-baseline)/ms);
    last=now;baseline=bytes;
    chrome.runtime.sendMessage({type:'transfer-progress',id,bytes,total,speed}).catch(()=>{});
  };
}
for(const event of ['online','offline'])window.addEventListener(event,()=>{
  chrome.runtime.sendMessage({type:'network-change'}).catch(()=>{});
});

async function readMedia(resp, controller, expected, media, progress) {
  if (!resp.ok) {
    const header=resp.headers.get('retry-after');
    const after=header && (/^\d+$/.test(header)?Number(header)*1000:Date.parse(header)-Date.now());
    throw Object.assign(new Error('HTTP ' + resp.status),{
      status:resp.status, retryAfter:after>0?Math.min(after,86400000):0,
      retryable:[408,429,500,502,503,504].includes(resp.status)
    });
  }
  if (resp.status===206 || resp.headers.has('content-range'))throw invalid('只获取到部分内容，请选择完整媒体直链');
  const mime = resp.headers.get('content-type') || '';
  if (/html|json|mpegurl|dash\+xml/i.test(mime)) throw invalid('该地址返回了网页、接口数据或播放列表');
  if (!media.video && /^video\//i.test(mime))throw invalid('请在视频或动图中打开该内容');
  const limit=media.video ? VIDEO_LIMIT : IMAGE_LIMIT;
  const tooLarge=()=>invalid(media.video?'视频超过 256 MiB':'图片超过 64 MiB');
  if (+resp.headers.get('content-length') > limit) throw tooLarge();
  if (!resp.body) throw invalid('媒体内容为空');
  const reader = resp.body.getReader();
  const report=transferMeter(media.transfer,resp);
  const chunks = [];
  const header=new Uint8Array(128);
  let n = 0;
  for (;;) {
    const {value,done} = await reader.read();
    if (done) break;
    if(n+value.byteLength>limit){controller.abort();throw tooLarge();}
    // 未声明视频类型的二进制响应也尽早中止，避免图墙滚动时下载整个视频。
    if(n<header.length && !media.video){
      header.set(value.subarray(0,header.length-n),n);
      if(n+value.length>=header.length && videoHeader(new DataView(header.buffer))) {
        throw invalid('请在视频或动图中打开该内容');
      }
    }
    progress();
    n += value.byteLength;
    report?.(n);
    chunks.push(value);
  }
  if (!n) throw invalid('媒体内容为空');
  // 只保留一份 Blob 供预览或写入，slice 用于更正 MIME，不做转码。
  const file = new Blob(chunks);
  chunks.length = 0;
  const buf = await file.arrayBuffer();
  const {ext,kind} = describeMedia(buf,media);
  const measure=!!(expected||media.measure);
  if ((expected||media.minWidth||media.minHeight) && (media.video || ['tiff','svg'].includes(ext))) throw invalid('无法校验原图像素，跳过保存');
  const blob = file.slice(0,file.size,types[ext]);
  let width=0,height=0;
  const url = URL.createObjectURL(blob);
  try {
    if (!media.video && ext !== 'tiff' && ext !== 'svg') {
      // 无界面文档没有可见渲染帧，直接从 Blob 解码，避免等待 img.decode()。
      let timeout;
      try {
        const bitmap=await Promise.race([
          measure ? createImageBitmap(blob) : createImageBitmap(blob,{resizeWidth:1,resizeHeight:1}),
          new Promise((_,reject)=>{ timeout=setTimeout(()=>reject(new Error('解码超时')),10000); })
        ]);
        if(measure){width=bitmap.width;height=bitmap.height;}
        bitmap.close();
        if(width<(media.minWidth||0)||height<(media.minHeight||0)){
          throw invalid('文件实际尺寸 '+width+'×'+height+' 低于最低要求 '+(media.minWidth||0)+'×'+(media.minHeight||0)+'，未保存');
        }
        if (expected && (width!==expected.width || height!==expected.height)) {
          throw invalid('原图尺寸不符，应为 '+expected.width+'×'+expected.height+'，实际 '+width+'×'+height);
        }
      } catch (e) {
        if (e.retryable===false) throw e;
        throw invalid('图片损坏或浏览器无法解码');
      }
      finally {clearTimeout(timeout);}
    }
    let digest='';
    if (media.digest!==false){
      const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256',buf));
      digest = Array.from(bytes,v=>v.toString(16).padStart(2,'0')).join('');
    }
    held.set(url,{time:Date.now(),blob});
    return {ok:true, url, ext, kind, digest, bytes:n,width,height};
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
}

function release(url) {
  if (held.delete(url)) URL.revokeObjectURL(url);
}
// Worker 异常退出后也释放无人认领的对象。
setInterval(() => {
  for (const [url,{time}] of held) if (Date.now()-time>30*60*1000) release(url);
}, 60000);

const requests=new Map();
async function fetchMedia({url,expected,source,authorized,media={}},controller) {
  if(controller.signal.aborted)return {ok:false,cancelled:true};
  // 无数据进展时及时释放名额。持续收到数据的大文件另设总时限。
  const idle=media.thumbnail?(new URL(url).origin==='https://pbs.twimg.com'?8000:15000):media.video?60000:45000;
  const ceiling=media.probe?12000:media.thumbnail?30000:media.video?720000:180000;
  let stalled,deadline=0,timedOut=false;
  const expire=()=>{timedOut=true;controller.abort();};
  const timer=setTimeout(expire,ceiling);
  const progress=()=>{
    if(media.probe)return;
    // 避免每个分块都创建新计时器。
    deadline=performance.now()+idle;
    if(!stalled)stalled=setTimeout(check,idle);
  };
  function check(){
    const remaining=deadline-performance.now();
    if(remaining>0)stalled=setTimeout(check,remaining);
    else expire();
  }
  progress();
  try {
    const {credentials}=imagePolicy(url,source,authorized);
    const headers=media.probe?{Range:'bytes=0-'+(PROBE_LIMIT-1)}:undefined;
    const response=await fetch(url,{method:'GET',headers,signal:controller.signal,credentials,cache:'no-store',redirect:'error',referrerPolicy:'no-referrer'});
    if(media.probe)return await probeKind(response);
    progress();
    try{return await readMedia(response,controller,expected,media,progress);}
    catch(e){
      if(response.ok&&e.retryable===false)e.invalidContent=true;
      throw e;
    }
  } catch (e) {
    if(controller.signal.aborted&&!timedOut&&e.name==='AbortError')return {ok:false,cancelled:true};
    return {ok:false,error:timedOut?'请求超时':e.name==='TypeError'?'媒体请求失败，请核对来源授权或是否存在跳转':e.message,
      status:e.status||0,invalidContent:!!e.invalidContent,retryAfter:e.retryAfter||0,retryable:e.retryable ?? true};
  } finally {
    clearTimeout(stalled);
    clearTimeout(timer);
    controller.abort();
  }
}

// 下载与主动大图预览共享一个视频处理名额，避免同时分配多个大型缓冲区。
const videoQueue=[];
let videoRunning=false;
async function drainVideo(){
  if(videoRunning)return;
  videoRunning=true;
  try{
    while(videoQueue.length)await videoQueue.shift()();
  }finally{videoRunning=false;}
}
chrome.runtime.onMessage.addListener((msg,sender,reply) => {
  if (sender.id !== chrome.runtime.id || msg?.target !== 'offscreen') return false;
  if(sender.url!==chrome.runtime.getURL('background.js') || sender.tab)return false;
  if(msg.type==='write-image'){
    writeImage(msg.job,held.get(msg.url)?.blob).then(reply);
    return true;
  }
  if (msg.type === 'release') { release(msg.url); reply({ok:true}); return false; }
  if(msg.type==='cancel-preview'){
    if(msg.id)requests.get(msg.id)?.abort();
    reply({ok:true});return false;
  }
  if (msg.type === 'fetch') {
    const controller=new AbortController();
    if(msg.id)requests.set(msg.id,controller);
    const run=async()=>{
      try{return await fetchMedia(msg,controller);}
      catch{return {ok:false,error:'媒体读取失败',retryable:true};}
      finally{if(msg.id)requests.delete(msg.id);}
    };
    if(msg.media?.video){
      // 在前一段视频下载结束之前也能取消尚未启动的预览，及时归还预览名额。
      const start=async()=>{
        controller.signal.removeEventListener('abort',cancelQueued);
        reply(await run());
      };
      function cancelQueued(){
        const i=videoQueue.indexOf(start);
        if(i<0)return;
        videoQueue.splice(i,1);
        requests.delete(msg.id);
        reply({ok:false,cancelled:true});
      }
      if(msg.id)controller.signal.addEventListener('abort',cancelQueued,{once:true});
      videoQueue.push(start);
      drainVideo();
    }else run().then(reply);
    return true;
  }
  return false;
});
