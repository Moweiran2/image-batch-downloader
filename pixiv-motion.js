// Pixiv Ugoira。本地读取有界帧包，逐帧校验并转换。禁止远程脚本、重定向、网盘中转。
import {motionData} from './pixiv-catalog.js';

const MiB=1024**2,cap=128*MiB,te=new TextEncoder(),td=new TextDecoder();
const ascii=s=>te.encode(s);
const bytes=(...v)=>new Uint8Array(v);
function little(v,n){return Uint8Array.from({length:n},(_,i)=>Math.floor(v/256**i)&255);}
const big=(v,n)=>little(v,n).reverse();
const view=b=>new DataView(b.buffer,b.byteOffset,b.length);
const table=Uint32Array.from({length:256},(_,i)=>{
  for(let j=0;j<8;j++)i=i&1?0xedb88320^(i>>>1):i>>>1;
  return i;
});
function crc(...chunks){
  let v=0xffffffff;
  for(const chunk of chunks)for(const c of chunk)v=table[(v^c)&255]^(v>>>8);
  return (v^0xffffffff)>>>0;
}
function check(ok,msg='帧包不完整或含有不支持的内容'){
  if(!ok)throw Error(msg);
}
async function bounded(stream,limit,signal){
  const reader=stream.getReader(),chunks=[];
  let size=0;
  try{
    while(true){
      signal?.throwIfAborted();
      const {done,value}=await reader.read();
      if(done)break;
      size+=value.byteLength;
      check(size<=limit,'帧包超过安全容量限制');
      chunks.push(value);
    }
    const data=new Uint8Array(size);
    let i=0;
    for(const chunk of chunks){data.set(chunk,i);i+=chunk.length;}
    return data;
  }finally{await reader.cancel().catch(()=>{});}
}
async function fetchZip(url,signal){
  check(!/[*^|]/.test(url)&&url.length<1900&&new URL(url).hostname.endsWith('.pximg.net'),'帧包地址异常');
  const dnr=chrome.declarativeNetRequest;
  const id=1900000000+crypto.getRandomValues(new Uint32Array(1))[0]%100000000;
  const remove=()=>dnr.updateSessionRules({removeRuleIds:[id]}).catch(()=>{});
  await dnr.updateSessionRules({addRules:[{id,priority:1,
    condition:{initiatorDomains:[chrome.runtime.id],urlFilter:'|'+url+'|',isUrlFilterCaseSensitive:true,
      resourceTypes:['xmlhttprequest'],requestMethods:['get']},
    action:{type:'modifyHeaders',requestHeaders:[{header:'referer',operation:'set',value:'https://www.pixiv.net/'}]}}]});
  addEventListener('pagehide',remove,{once:true});
  try{
    const timer=AbortSignal.timeout(180000);
    const response=await fetch(url,{signal:signal?AbortSignal.any([signal,timer]):timer,
      credentials:'omit',referrerPolicy:'no-referrer',redirect:'error',cache:'no-store'});
    check(response.ok&&response.body,'读取原始帧包失败，HTTP '+response.status);
    check(Number(response.headers.get('content-length')||0)<=cap,'原始帧包超过 128 MB');
    return await bounded(response.body,cap,signal);
  }finally{
    removeEventListener('pagehide',remove);
    await remove();
  }
}
// 仅接受 Pixiv 的数字帧文件。验证中央目录、本地文件头、文件名、长度、CRC 和真实图片格式。
export function archive(data,frames){
  const dv=view(data),u16=i=>dv.getUint16(i,true),u32=i=>dv.getUint32(i,true);
  check(data.length>=22&&data.length<=cap&&frames.length&&frames.length<=2000);
  const end=data.length-22;
  check(u32(end)===0x06054b50&&!u32(end+4)&&u16(end+8)===frames.length&&u16(end+10)===frames.length&&!u16(end+20));
  const start=u32(end+16),map=new Map();
  check(start+u32(end+12)===end);
  let offset=start,expanded=0;
  for(let i=0;i<frames.length;i++){
    check(offset+46<=end&&u32(offset)===0x02014b50);
    const flags=u16(offset+8),method=u16(offset+10),sum=u32(offset+16),size=u32(offset+20),raw=u32(offset+24);
    const nameLen=u16(offset+28),h=u32(offset+42);
    const name=td.decode(data.subarray(offset+46,offset+46+nameLen));
    check(/^\d{1,9}\.(jpe?g|png|webp)$/i.test(name)&&!map.has(name)&&!u16(offset+34));
    check([0,8].includes(method)&&!(flags&~0x80e)&&raw>0&&raw<=24*MiB&&size>0&&(expanded+=raw)<=384*MiB);
    check(h+30<=start&&u32(h)===0x04034b50&&u16(h+8)===method&&u16(h+6)===flags&&u16(h+26)===nameLen);
    check(td.decode(data.subarray(h+30,h+30+nameLen))===name);
    if(!(flags&8))check(u32(h+14)===sum&&u32(h+18)===size&&u32(h+22)===raw);
    const pos=h+30+nameLen+u16(h+28);
    check(pos+size<=start);
    map.set(name,{method,sum,raw,chunk:data.subarray(pos,pos+size)});
    offset+=46+nameLen+u16(offset+30)+u16(offset+32);
  }
  check(offset===end);
  return frames.map(({file,delay})=>{
    check(map.has(file)&&Number.isInteger(delay)&&delay>0&&delay<=60000,'原始帧或播放时间表不一致');
    const {method,sum,raw,chunk}=map.get(file);
    map.delete(file);
    return {file,delay,async read(signal){
      const block=method===0?chunk:await bounded(new Blob([chunk]).stream().pipeThrough(new DecompressionStream('deflate-raw')),raw,signal);
      check(block.length===raw&&crc(block)===sum,'帧文件校验失败，请重新获取作品');
      const type=/\.png$/i.test(file)?'image/png':/\.webp$/i.test(file)?'image/webp':'image/jpeg';
      check(type==='image/png'?view(block).getUint32(0)===0x89504e47:
        type==='image/webp'?td.decode(block.subarray(8,12))==='WEBP':block[0]===255&&block[1]===216&&block[2]===255);
      return new Blob([block],{type});
    }};
  });
}
export async function openMotion(id,signal,progress){
  progress('读取动图资料');
  const {url,frames}=await motionData(id,signal);
  progress('获取原始帧包');
  const data=await fetchZip(url,signal);
  return {frames:archive(data,frames),zip:new Blob([data],{type:'application/zip'})};
}
function pngChunk(tag,...blocks){
  const name=ascii(tag);
  return new Blob([big(blocks.reduce((l,c)=>l+c.length,0),4),name,...blocks,big(crc(name,...blocks),4)]);
}
function apng(w,h,count){
  let sequence=0;
  const parts=[];
  return {async push(canvas,i,delay){
    const data=new Uint8Array(await (await canvas.convertToBlob({type:'image/png'})).arrayBuffer());
    const dv=view(data);
    if(i===0)parts.push(data.subarray(0,33),pngChunk('acTL',big(count,4),big(0,4)));
    parts.push(pngChunk('fcTL',big(sequence++,4),big(w,4),big(h,4),big(0,8),big(delay,2),big(1000,2),bytes(0,0)));
    for(let p=33;p<data.length;){
      const len=dv.getUint32(p);
      if(td.decode(data.subarray(p+4,p+8))==='IDAT'){
        const block=data.subarray(p+8,p+8+len);
        parts.push(i===0?pngChunk('IDAT',block):pngChunk('fdAT',big(sequence++,4),block));
      }
      p+=len+12;
    }
  },finish(){return new Blob([...parts,pngChunk('IEND')],{type:'image/png'});}};
}
function riff(tag,...blocks){
  const body=new Blob(blocks);
  return new Blob([ascii(tag),little(body.size,4),body,body.size%2?bytes(0):bytes()]);
}
function webp(w,h){
  const dims=[little(w-1,3),little(h-1,3)];
  const parts=[ascii('WEBP'),riff('VP8X',bytes(18,0,0,0),...dims),riff('ANIM',bytes(0,0,0,0,0,0))];
  return {async push(canvas,i,delay){
    const data=new Uint8Array(await (await canvas.convertToBlob({type:'image/webp',quality:.98})).arrayBuffer());
    check(td.decode(data.subarray(8,12))==='WEBP','浏览器不支持 WebP 编码');
    const blocks=[];
    for(let p=12;p<data.length;){
      const len=view(data).getUint32(p+4,true),next=p+8+len+(len%2);
      if(['ALPH','VP8 ','VP8L'].includes(td.decode(data.subarray(p,p+4))))blocks.push(data.subarray(p,next));
      p=next;
    }
    check(blocks.length);
    parts.push(riff('ANMF',little(0,6),...dims,little(delay,3),bytes(2),...blocks));
  },finish(){return new Blob([riff('RIFF',...parts)],{type:'image/webp'});}};
}
// 自适应调色板，逐帧按颜色分布切分，最多 256 色。
function palette(canvas){
  const data=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
  const count=new Uint32Array(32768),lookup=new Uint8Array(32768),indices=new Uint16Array(data.length/4);
  for(let i=0,j=0;i<data.length;i+=4,j++){
    const key=(data[i]>>3)<<10|(data[i+1]>>3)<<5|data[i+2]>>3;
    indices[j]=key;
    count[key]++;
  }
  const colors=[];
  for(let k=0;k<count.length;k++)if(count[k])colors.push([k>>10,k>>5&31,k&31,k,count[k]]);
  let boxes=[colors];
  for(let pass=0;pass<8;pass++){
    const next=[];
    for(const box of boxes){
      if(box.length===1){next.push(box);continue;}
      const lo=[31,31,31],hi=[0,0,0];
      let weight=0;
      for(const c of box){
        weight+=c[4];
        for(let j=0;j<3;j++){lo[j]=Math.min(c[j],lo[j]);hi[j]=Math.max(c[j],hi[j]);}
      }
      const spans=hi.map((v,k)=>v-lo[k]),axis=spans.indexOf(Math.max(...spans));
      box.sort((a,b)=>a[axis]-b[axis]);
      let n=0,s=0;
      while(n<box.length-1&&s<weight/2)s+=box[n++][4];
      next.push(box.slice(0,n),box.slice(n));
    }
    boxes=next;
  }
  const lut=new Uint8Array(768);
  boxes.forEach((box,index)=>{
    let sum=0;
    const color=[0,0,0];
    for(const c of box){
      lookup[c[3]]=index;
      sum+=c[4];
      for(let j=0;j<3;j++)color[j]+=c[j]*c[4];
    }
    for(let j=0;j<3;j++)lut[index*3+j]=Math.round(color[j]/sum*255/31);
  });
  return {lut,pixels:Uint8Array.from(indices,n=>lookup[n])};
}
function lzw(pixels){
  const data=new Uint8Array(2*pixels.length+32);
  const dict=new Map();
  let next=258,bits=9,used=0,pending=0,offset=0;
  function emit(code){
    pending|=code<<used;
    used+=bits;
    while(used>=8){data[offset++]=pending&255;used-=8;pending>>>=8;}
    if(next===1<<bits&&bits<12)bits++;
  }
  emit(256);
  let code=pixels[0];
  for(let i=1;i<pixels.length;i++){
    const x=pixels[i],key=(code<<8)|x;
    if(dict.has(key)){code=dict.get(key);continue;}
    emit(code);
    if(next<4096)dict.set(key,next++);
    else{emit(256);dict.clear();next=258;bits=9;}
    code=x;
  }
  emit(code);emit(257);
  if(used)data[offset++]=pending&255;
  const out=new Uint8Array(offset+Math.ceil(offset/255)+1);
  for(let pos=0,i=0;pos<offset;pos+=255){
    const end=Math.min(pos+255,offset);
    out[i++]=end-pos;
    out.set(data.subarray(pos,end),i);
    i+=end-pos;
  }
  return out;
}
function gif(w,h){
  const dims=[little(w,2),little(h,2)],parts=[ascii('GIF89a'),...dims,bytes(112,0,0,33,255,11),ascii('NETSCAPE2.0'),bytes(3,1,0,0,0)];
  let rounding=0;
  return {push(canvas,i,delay){
    const {lut,pixels}=palette(canvas),units=Math.max(1,Math.round((delay+rounding)/10));
    rounding+=delay-units*10;
    parts.push(bytes(33,249,4,4),little(units,2),bytes(0,0,44,0,0,0,0),...dims,bytes(135),lut,bytes(8),lzw(pixels));
  },finish(){return new Blob([...parts,bytes(59)],{type:'image/gif'});}};
}

// WebM 直接封装本机 VP8 输出，按帧延时写时间戳，切换标签页不影响时序。
function webm(w,h){
  check(typeof VideoEncoder==='function','浏览器缺少视频编码器，请改选 WebP');
  function element(id,...chunks){
    const body=new Blob(chunks),idWidth=Math.ceil(id.toString(16).length/2);
    let n=1;
    while(body.size>=2**(7*n)-1)n++;
    return new Blob([big(id,idWidth),big(body.size+2**(7*n),n),body]);
  }
  const num=(id,x)=>element(id,big(x,Math.max(1,Math.ceil(x.toString(16).length/2))));
  const ebml=element(0x1a45dfa3,num(0x4286,1),num(0x42f7,1),num(0x42f2,4),num(0x42f3,8),
    element(0x4282,ascii('webm')),num(0x4287,4),num(0x4285,2));
  const track=element(0x1654ae6b,element(0xae,num(0xd7,1),num(0x73c5,1),num(0x83,1),
    element(0x86,ascii('V_VP8')),element(0xe0,num(0xb0,w),num(0xba,h))));
  let time=0,error,lastKey=-9999;
  const groups=[];
  const encoder=new VideoEncoder({output(chunk){
    const data=new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    const timestamp=chunk.timestamp/1000;
    if(chunk.type==='key'||!groups.length)groups.push({timestamp,blocks:[]});
    const group=groups.at(-1);
    group.blocks.push(element(0xa3,bytes(0x81),big(timestamp-group.timestamp,2),bytes(chunk.type==='key'?128:0),data));
  },error(e){error=e;}});
  encoder.configure({codec:'vp8',width:w,height:h,bitrate:Math.min(20000000,Math.max(1500000,w*h*6)),latencyMode:'quality'});
  return {async push(canvas,i,delay){
    if(error)throw error;
    const frame=new VideoFrame(canvas,{timestamp:time*1000,duration:delay*1000});
    const keyFrame=time-lastKey>=2000;
    if(keyFrame)lastKey=time;
    try{encoder.encode(frame,{keyFrame});}finally{frame.close();}
    time+=delay;
    if(encoder.encodeQueueSize>6)await encoder.flush();
  },async finish(){
    await encoder.flush();
    check(!error&&groups.length,'视频编码失败，可改选 WebP');
    const duration=new ArrayBuffer(8);
    new DataView(duration).setFloat64(0,time);
    const app=ascii('Pixiv Studio');
    const info=element(0x1549a966,num(0x2ad7b1,1000000),element(0x4d80,app),element(0x5741,app),element(0x4489,duration));
    const clusters=groups.map(({timestamp,blocks})=>element(0x1f43b675,num(0xe7,timestamp),...blocks));
    return new Blob([ebml,element(0x18538067,info,track,...clusters)],{type:'video/webm'});
  },close(){if(encoder.state!=='closed')encoder.close();}};
}

export async function renderMotion(frames,format,signal,progress){
  const factory={webp,apng,gif,webm}[format];
  check(factory,'请先选定导出格式');
  let canvas,ctx,codec;
  try{
    for(const [i,frame] of frames.entries()){
      signal?.throwIfAborted();
      progress('转换帧 '+(i+1)+' / '+frames.length);
      const pic=await createImageBitmap(await frame.read(signal));
      try{
        const {width:w,height:h}=pic;
        if(!codec){
          check(w<=8192&&h<=8192&&w*h<=12000000&&w*h*frames.length<=160000000,
            '动图尺寸超出本地编码上限，请导出原始 ZIP');
          canvas=new OffscreenCanvas(w,h);
          ctx=canvas.getContext('2d',{willReadFrequently:format==='gif'});
          codec=factory(w,h,frames.length);
        }
        check(canvas.width===w&&canvas.height===h,'帧尺寸不统一，请导出原始 ZIP');
        ctx.clearRect(0,0,w,h);
        if(['gif','webm'].includes(format)){ctx.fillStyle='#fff';ctx.fillRect(0,0,w,h);}
        ctx.drawImage(pic,0,0);
      }finally{pic.close();}
      await codec.push(canvas,i,frame.delay);
    }
    signal?.throwIfAborted();
    return await codec.finish();
  }finally{codec?.close?.();}
}
