// 只信任响应内容。扩展名、查询参数与 Content-Type 均不能证明文件类型。
export const invalid = message => Object.assign(new Error(message), {retryable:false});

function tag(data, p) {
  return String.fromCharCode(data.getUint8(p), data.getUint8(p+1), data.getUint8(p+2), data.getUint8(p+3));
}

// AVIF 与 MP4 共享 ISO 基础媒体容器。按 ftyp 的主品牌、兼容品牌区分。
function avifBrand(data) {
  const end=Math.min(data.getUint32(0),data.byteLength,131072);
  let brand='';
  for(let p=8;p+4<=end;p+=4) {
    if(p===12)continue;
    const type=tag(data,p);
    if(type==='avis')return type;
    if(type==='avif')brand=type;
  }
  return brand;
}

export function videoHeader(data) {
  return data.byteLength>=12 && (data.getUint32(0)===0x1a45dfa3 ||
    (tag(data,4)==='ftyp' && !avifBrand(data)));
}

// 只遍历声明的块边界，避免把压缩数据中的同名字符串当作动画标志。
// 头部探测允许内容尚不完整。遇到被截断的元数据返回 null，不猜测为静态图片。
function animated(ext,data) {
  if(ext==='gif')return true;
  if(ext==='avif')return avifBrand(data)==='avis';
  if(ext==='webp') {
    if(data.byteLength<30)return null;
    const code=tag(data,12);
    if(code==='VP8X')return !!(data.getUint8(20)&2);
    return code==='VP8 '||code==='VP8L'?false:null;
  }
  if(ext==='png') {
    for(let p=8;p+8<=data.byteLength;) {
      const length=data.getUint32(p), type=tag(data,p+4);
      if(type==='IDAT')return false;
      if(p+length+12>data.byteLength)return null;
      if(type==='acTL')return length===8 && data.getUint32(p+8)>0?true:null;
      p+=length+12;
    }
    return null;
  }
  return false;
}

// 仅供筛选，保存时仍完整校验响应内容。未知格式、视频与其他内容不参与图片探测。
export function probeImageKind(data) {
  if(data.byteLength<12)return null;
  const head=tag(data,0);
  let ext='';
  if(head==='\x89PNG' && tag(data,4)==='\r\n\x1a\n' && data.byteLength>=33 &&
      data.getUint32(8)===13 && tag(data,12)==='IHDR')ext='png';
  else if(head==='RIFF' && tag(data,8)==='WEBP')ext='webp';
  else if(tag(data,4)==='ftyp' && data.getUint32(0)<=data.byteLength && avifBrand(data))ext='avif';
  else if(head==='GIF8' && [0x3761,0x3961].includes(data.getUint16(4)))ext='gif';
  else if(head.startsWith('\xff\xd8\xff'))ext='jpg';
  if(!ext)return null;
  const motion=animated(ext,data);
  return motion===null?null:{ok:true,kind:motion?'animation':'image',ext};
}

function imageExtension(buf) {
  const b = new Uint8Array(buf, 0, Math.min(64, buf.byteLength));
  const header = String.fromCharCode(...b);
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
  if (header.startsWith('\xff\xd8\xff')) return 'jpg';
  if (/^GIF8[79]a/.test(header)) return 'gif';
  if (header.startsWith('RIFF') && header.slice(8,12) === 'WEBP') return 'webp';
  if (header.slice(4,8) === 'ftyp' && avifBrand(new DataView(buf))) return 'avif';
  if (header.startsWith('BM')) return 'bmp';
  if (header.startsWith('\0\0\x01\0')) return 'ico';
  if (/^(II\x2a\0|MM\0\x2a)/.test(header) && buf.byteLength >= 16) {
    const data = new DataView(buf);
    const le = b[0] === 73;
    const offset = data.getUint32(4,le);
    if (offset >= 8 && offset + 2 < buf.byteLength) {
      const count = data.getUint16(offset,le);
      if (count && offset+6+count*12 <= buf.byteLength) return 'tiff';
    }
  }
  if (header.replace(/^\xef\xbb\xbf/, '').trimStart().startsWith('<')) {
    const source = new TextDecoder().decode(buf);
    if (/<!(?:DOCTYPE|ENTITY)\b/i.test(source)) throw invalid('不支持含外部声明的 SVG');
    const doc = new DOMParser().parseFromString(source,'image/svg+xml');
    const root = doc.documentElement;
    if (root.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') throw invalid('返回了网页或无效的 SVG');
    for (const node of [root,...root.querySelectorAll('*')]) {
      if (['script','foreignobject','iframe','set','animate','animatetransform','animatemotion'].includes(node.localName.toLowerCase())
          || [...node.attributes].some(a => /^on/i.test(a.localName) || /^\s*javascript:/i.test(a.value))) {
        throw invalid('跳过包含活动内容的 SVG');
      }
    }
    return 'svg';
  }
  throw invalid('内容不是支持的媒体格式');
}

// 对 MP4/MOV 做容器检查，不依赖当前平台是否安装了目标视频编解码器。
// 要求完整的索引、可识别的视频轨道与媒体数据，排除纯音频、加密视频、孤立的流媒体分片。
function movie(data) {
  const bad=()=>invalid('视频容器不完整，缺少可下载的视频轨道或仅提供了流媒体分片');
  let budget=100000;
  function* boxes(start,end) {
    for(let p=start;p<end;) {
      if(--budget<0 || p+8>end)throw bad();
      const name=tag(data,p+4);
      let len=data.getUint32(p), head=8;
      if(len===1) {
        if(p+16>end || data.getUint32(p+8)!==0)throw bad();
        len=data.getUint32(p+12);
        head=16;
      } else if(!len)len=end-p;
      if(len<head || p+len>end)throw bad();
      yield {name,start:p+head,end:p+len};
      p+=len;
    }
  }
  function child(parent,name) {
    if(parent)for(const part of boxes(parent.start,parent.end))if(part.name===name)return part;
  }
  let media=false,video=false;
  for(const box of boxes(0,data.byteLength)) {
    if(box.name==='mdat' && box.end>box.start)media=true;
    if(box.name==='pssh')throw invalid('不支持加密视频');
    if(box.name!=='moov')continue;
    for(const track of boxes(box.start,box.end)) {
      if(track.name==='pssh')throw invalid('不支持加密视频');
      if(track.name!=='trak')continue;
      const mdia=child(track,'mdia');
      const h=child(mdia,'hdlr');
      const visual=h && h.start+12<=h.end && tag(data,h.start+8)==='vide';
      const sd=child(child(child(mdia,'minf'),'stbl'),'stsd');
      if(!sd || sd.start+8>sd.end || !data.getUint32(sd.start+4))continue;
      for(const sample of boxes(sd.start+8,sd.end)){
        if(['encv','enca','drmi','drms'].includes(sample.name))throw invalid('不支持加密视频');
        if(visual && sample.end-sample.start>=78)video=true;
      }
    }
  }
  if(!(media&&video))throw bad();
  return tag(data,8)==='qt  '?'mov':'mp4';
}

// WebM 以 EBML 编码。允许录屏工具生成的长度未知的 Segment 与 Cluster。
function webm(data) {
  const bad=()=>invalid('WebM 内容不完整，或未包含视频轨道');
  let budget=50000;
  function vint(p,end,id) {
    if(p>=end)throw bad();
    const first=data.getUint8(p);
    const width=Math.clz32(first)-23;
    if(width>(id?4:8) || p+width>end)throw bad();
    const mask=0xff>>width;
    let value=id?first:first&mask,unknown=!id && value===mask;
    for(let i=1;i<width;i++){
      const n=data.getUint8(p+i);
      value=value*256+n;
      if(n!==255)unknown=false;
    }
    return {value:unknown?-1:value,next:p+width};
  }
  function* elements(start,end) {
    for(let p=start;p<end;) {
      if(--budget<0)throw bad();
      const id=vint(p,end,true);
      const len=vint(id.next,end,false);
      if(len.value===-1 && ![0x18538067,0x1f43b675].includes(id.value))throw bad();
      const next=len.value===-1?end:len.next+len.value;
      if(next>end)throw bad();
      yield {id:id.value,start:len.next,end:next};
      p=next;
    }
  }
  let isWebm=false,video=false,media=false;
  for(const block of elements(0,data.byteLength)){
    if(block.id===0x1a45dfa3){
      for(const t of elements(block.start,block.end)) {
        if(t.id===0x4282 && t.end-t.start===4 && tag(data,t.start)==='webm')isWebm=true;
      }
    }
    if(block.id!==0x18538067)continue;
    for(const part of elements(block.start,block.end)){
      if(part.id===0x1f43b675 && part.end>part.start)media=true;
      if(part.id!==0x1654ae6b)continue;
      for(const track of elements(part.start,part.end)) {
        if(track.id!==0xae)continue;
        let visual=false,type=false;
        for(const item of elements(track.start,track.end)){
          if(item.id===0x83 && item.end>item.start && item.end-item.start<=8) {
            let n=0;
            for(let p=item.start;p<item.end;p++)n=n*256+data.getUint8(p);
            type=n===1;
          }
          if(item.id===0xe0 && item.end>item.start)visual=true;
          if(item.id===0x6d80)throw invalid('不支持加密或压缩轨道');
        }
        if(visual&&type)video=true;
      }
    }
  }
  if(!isWebm||!video||!media)throw bad();
  return 'webm';
}

// 同一段校验既可读取内存 DataView，也可通过专用线程的小窗口读取大文件。
export function describeVideo(data,request={}) {
  if(!videoHeader(data))throw invalid('未取得完整视频，已跳过封面或播放列表');
  const ext=data.getUint32(0)===0x1a45dfa3 ? webm(data) : movie(data);
  const kind=request.motionVideo?'animation':'video';
  if(request.mediaKinds && !request.mediaKinds.includes(kind))throw invalid('视频种类与本批选择不符，已跳过');
  return {ext,kind};
}

export function describeMedia(buf,request={}) {
  const data=new DataView(buf);
  if(request.video)return describeVideo(data,request);
  if(videoHeader(data))throw invalid('该地址返回了视频，已跳过图片请求');
  const ext=imageExtension(buf);
  const kind=animated(ext,data)?'animation':'image';
  if(request.animation && kind!=='animation')throw invalid('动图地址仅返回了静态图片，已跳过');
  if(request.mediaKinds && !request.mediaKinds.includes(kind))throw invalid('文件实际类型与本批选择不符，已跳过');
  return {ext,kind};
}
