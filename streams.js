import {invalid} from './media-format.js';
import {sleep} from './video-controls.js';

export function streamType(url,hint,mime=''){
  const name=new URL(url).pathname;
  if(hint==='hls'||/\.m3u8$/i.test(name)||/mpegurl/i.test(mime))return 'hls';
  if(hint==='dash'||/\.mpd$/i.test(name)||/dash\+xml/i.test(mime))return 'dash';
  return '';
}

const MAX_PARTS=2048, LIST_LIMIT=1024*1024, PART_LIMIT=32*1024*1024;
const unsupported=()=>invalid('仅支持已结束、未加密且清单与分片同源的点播视频');
const incomplete=()=>invalid('视频分片缺失、损坏或编码不兼容，未保存');
const badRange=()=>invalid('服务器未返回清单指定的完整字节范围');

function link(base,value){
  let url;
  try{url=new URL(value,base);}catch{throw unsupported();}
  const from=new URL(base);
  if(!value||value.length>4096||url.username||url.password||url.hash||
     url.protocol!==from.protocol||url.origin!==from.origin)
    throw unsupported();
  return url.href;
}
function range(start,length){
  if(!Number.isSafeInteger(start)||start<0||!Number.isSafeInteger(length)||length<1||
     length>PART_LIMIT||!Number.isSafeInteger(start+length))throw badRange();
  return {start,end:start+length-1};
}
function attributes(line){
  const values=Object.create(null);
  let text=line.slice(line.indexOf(':')+1);
  while(text){
    const m=/^([A-Z0-9-]+)=(?:"([^"]*)"|([^,"]+))(?:,|$)/.exec(text);
    if(!m||m[1] in values)throw unsupported();
    values[m[1]]=m[2]??m[3];
    text=text.slice(m[0].length);
  }
  return values;
}
function hlsRange(spec,previous){
  const match=/^(\d+)(?:@(\d+))?$/.exec(spec);
  if(!match)throw badRange();
  return range(match[2]===undefined?previous:Number(match[2]),Number(match[1]));
}
// 严格区分主清单与播放清单。先解析整份清单，再开始获取任何分片。
function chooseVideo(list,limit){
  const best=(a,b)=>b.bandwidth-a.bandwidth;
  if(!limit)return list.sort(best)[0];
  const sized=list.filter(r=>r.height>0&&Number.isFinite(r.height));
  if(!sized.length)return list.sort(best)[0];
  const within=sized.filter(r=>r.height<=limit);
  return within.length?within.sort((a,b)=>b.height-a.height||best(a,b))[0]:
    sized.sort((a,b)=>a.height-b.height||best(a,b))[0];
}
function chooseAudio(list,language){
  const code=o=>(o.language||o.LANGUAGE||'').toLowerCase();
  if(language){
    const exact=list.find(a=>code(a)===language);
    if(exact)return exact;
    const alias=l=>({zho:'zh',chi:'zh',jpn:'ja',eng:'en',kor:'ko',deu:'de',fra:'fr',spa:'es'}[l]||l);
    const primary=l=>alias(l.split('-')[0]);
    const match=list.find(a=>primary(code(a))===primary(language));
    if(match)return match;
  }
  return list.find(a=>a.DEFAULT==='YES')||list[0];
}
function hls(url,source,master=true,prefs={}){
  const lines=source.trim().split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  if(lines[0]!=='#EXTM3U'||lines.length>20000||lines.some(l=>l.length>8192))throw unsupported();
  const variants=[],audio=[],parts=[];
  let init,seenDuration=false,span,ended=false,duration=0,elapsed=0;
  for(let i=1;i<lines.length;i++){
    const line=lines[i];
    if(line.startsWith('#EXT-X-STREAM-INF:')){
      if(!master||!lines[i+1]||lines[i+1].startsWith('#'))throw unsupported();
      const data=attributes(line);
      const height=Number(/^\d+x(\d+)$/i.exec(data.RESOLUTION)?.[1])||0;
      variants.push({url:link(url,lines[++i]),audio:data.AUDIO,bandwidth:+data.BANDWIDTH||0,height});
    }else if(line.startsWith('#EXT-X-MEDIA:')){
      const a=attributes(line);
      if(a.TYPE==='AUDIO')audio.push(a);
    }else if(line.startsWith('#EXT-X-MAP:')){
      const a=attributes(line);
      if(init||parts.length||!a.URI)throw unsupported();
      init={url:link(url,a.URI),span:a.BYTERANGE?hlsRange(a.BYTERANGE):null};
    }else if(line.startsWith('#EXT-X-BYTERANGE:')){
      if(span)throw badRange();
      span=line.slice(17);
    }else if(line.startsWith('#EXTINF:')){
      if(seenDuration||ended)throw incomplete();
      duration=Number(line.slice(8).split(',')[0]);
      if(!Number.isFinite(duration)||duration<=0)throw incomplete();
      seenDuration=true;
    }else if(line==='#EXT-X-ENDLIST')ended=true;
    else if(line==='#EXT-X-KEY:METHOD=NONE')continue;
    else if(line.startsWith('#EXT-X-')&&!/^#EXT-X-(?:VERSION|TARGETDURATION|MEDIA-SEQUENCE|PLAYLIST-TYPE|INDEPENDENT-SEGMENTS|PROGRAM-DATE-TIME|START|DATERANGE|I-FRAME-STREAM-INF|SESSION-DATA)(?:$|:)/.test(line))throw unsupported();
    else if(!line.startsWith('#')){
      if(!seenDuration||ended||parts.length>=MAX_PARTS)throw incomplete();
      const href=link(url,line),previous=parts.at(-1);
      const next=previous?.url===href?previous.span?.end+1:undefined;
      parts.push({url:href,span:span?hlsRange(span,next):null,time:elapsed});
      span=null;seenDuration=false;elapsed+=duration;
    }
  }
  if(variants.length){
    if(parts.length||ended||init||span||seenDuration)throw unsupported();
    const pick=chooseVideo(variants,prefs.height);
    const choices=audio.filter(a=>a['GROUP-ID']===pick.audio);
    if(pick.audio&&!choices.length)throw unsupported();
    const rendition=chooseAudio(choices,prefs.language);
    return {next:pick.url,audio:rendition?.URI?link(url,rendition.URI):''};
  }
  if(!parts.length||!ended||seenDuration||span)throw unsupported();
  return {init,parts,duration:elapsed};
}

const all=(node,tag)=>[...node.children].filter(n=>n.localName===tag);
function child(node,tag){
  const found=all(node,tag);
  if(found.length>1)throw unsupported();
  return found[0];
}
function isoTime(str){
  const m=/^PT(?:(\d+)H)?(?:(\d+)M)?(?:([0-9.]+)S)?$/.exec(str||'');
  return m?(+m[1]||0)*3600+(+m[2]||0)*60+(+m[3]||0):0;
}
function dashRange(spec){
  if(!spec)return null;
  const m=/^(\d+)-(\d+)$/.exec(spec);
  if(!m)throw badRange();
  return range(+m[1],+m[2]-m[1]+1);
}
function timeline(node,step,scale,duration,count=0){
  const result=[];
  let t=0;
  const entries=node?all(node,'S'):[];
  function add(d,n){
    if(!Number.isSafeInteger(d)||d<=0||!Number.isSafeInteger(t)||t<0||
       !Number.isSafeInteger(n)||n<1||result.length+n>MAX_PARTS)throw unsupported();
    for(let i=0;i<n;i++){result.push(t);t+=d;}
  }
  if(entries.length){
    for(const [index,s] of entries.entries()){
      if(s.hasAttribute('t'))t=+s.getAttribute('t');
      const d=+s.getAttribute('d'),repeat=+s.getAttribute('r');
      const until=entries[index+1]?.getAttribute('t')??duration*scale;
      add(d,repeat===-1?Math.ceil((until-t)/d):repeat+1);
    }
  }else if(step)add(step,count||Math.ceil(duration*scale/step));
  else if(count>0&&count<=MAX_PARTS)return Array.from({length:count},(_,i)=>Math.round(i*scale*duration/count));
  if(!result.length||count&&count!==result.length)throw unsupported();
  return result;
}
function dashTrack(root,period,{adaptation,rep},url,duration){
  const nodes=[root,period,adaptation,rep];
  let base=url;
  for(const node of nodes){
    const next=child(node,'BaseURL');
    if(next)base=link(base,next.textContent.trim());
  }
  const lists=nodes.map(n=>child(n,'SegmentList')).filter(Boolean);
  const templates=nodes.map(n=>child(n,'SegmentTemplate')).filter(Boolean);
  if(Boolean(lists.length)===Boolean(templates.length))throw unsupported();
  const levels=(lists.length?lists:templates).reverse();
  const field=k=>levels.find(n=>n.hasAttribute(k))?.getAttribute(k);
  const scale=Number(field('timescale')??1),first=Number(field('startNumber')??1);
  if(!Number.isSafeInteger(scale)||scale<=0||!Number.isSafeInteger(first)||first<0)throw unsupported();
  const times=levels.map(n=>child(n,'SegmentTimeline')).find(Boolean);
  if(lists.length){
    const start=levels.map(n=>child(n,'Initialization')).find(Boolean);
    const media=all(levels[0],'SegmentURL');
    if(!start||!media.length||media.length>MAX_PARTS)throw unsupported();
    const stamps=timeline(times,+field('duration'),scale,duration,media.length);
    const init={url:link(base,start.getAttribute('sourceURL')||base),span:dashRange(start.getAttribute('range'))};
    const parts=media.map((n,i)=>({url:link(base,n.getAttribute('media')||base),
      span:dashRange(n.getAttribute('mediaRange')),time:stamps[i]/scale}));
    return {init,parts,duration};
  }
  const stamps=timeline(times,+field('duration'),scale,duration);
  function expand(pattern,i){
    if(!pattern)throw unsupported();
    const out=pattern.replace(/\$(Time|Number|RepresentationID|Bandwidth)(?:%0([1-9])d)?\$/g,(_,key,width)=>{
      const token={Time:stamps[i],Number:first+i,RepresentationID:rep.getAttribute('id'),Bandwidth:rep.getAttribute('bandwidth')}[key];
      if(token==null)throw unsupported();
      return String(token).padStart(+width||0,'0');
    });
    if(out.includes('$'))throw unsupported();
    return link(base,out);
  }
  return {init:{url:expand(field('initialization'),0)},duration,
    parts:stamps.map((time,i)=>({url:expand(field('media'),i),time:time/scale}))};
}
function dash(url,text,prefs={}){
  if(/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(text))throw unsupported();
  const root=new DOMParser().parseFromString(text,'application/xml').documentElement;
  const children=root.getElementsByTagName('*');
  if(root.localName!=='MPD'||(root.getAttribute('type')||'static')!=='static'||
      children.length>20000||[root,...children].some(n=>/^(?:ContentProtection|SegmentBase|SubRepresentation|parsererror)$/i.test(n.localName)||
        n.hasAttributeNS('http://www.w3.org/1999/xlink','href')))throw unsupported();
  const period=child(root,'Period');
  if(!period)throw unsupported();
  const duration=isoTime(period.getAttribute('duration'))||isoTime(root.getAttribute('mediaPresentationDuration'));
  const video=[],audio=[];
  for(const adaptation of all(period,'AdaptationSet')){
    for(const rep of all(adaptation,'Representation')){
      const field=n=>rep.getAttribute(n)||adaptation.getAttribute(n)||'';
      const type=field('contentType')||field('mimeType').split('/')[0];
      if(!['video','audio'].includes(type))continue;
      if(field('mimeType')&&!field('mimeType').endsWith('/mp4'))throw unsupported();
      (type==='video'?video:audio).push({rep,adaptation,bandwidth:+field('bandwidth')||0,
        height:+field('height')||0,language:field('lang')});
    }
  }
  if(!video.length)throw unsupported();
  const track=pick=>dashTrack(root,period,pick,url,duration);
  const result=[track(chooseVideo(video,prefs.height))];
  if(audio.length)result.push(track(chooseAudio(audio.sort((a,b)=>b.bandwidth-a.bandwidth),prefs.language)));
  return result;
}

// 解析 ISO-BMFF 盒边界，拒绝绝对偏移、加密轨道与不完整的 moof/mdat 对。
function boxes(bytes,start=0,end=bytes.length){
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const result=[];
  for(let pos=start;pos<end;){
    if(pos+8>end||result.length>=8192)throw incomplete();
    const length=view.getUint32(pos);
    const type=String.fromCharCode(...bytes.subarray(pos+4,pos+8));
    if(length<8||pos+length>end)throw incomplete();
    if(['pssh','senc','saio','saiz','sinf','encv','enca'].includes(type))throw unsupported();
    const data=pos+8,stop=pos+length;
    result.push({type,pos,data,end:pos+length,bytes:bytes.subarray(pos,pos+length),
      children:(skip=0)=>boxes(bytes,data+skip,stop),
      read(at){if(at<0||data+at+4>stop)throw incomplete();return view.getUint32(data+at);},
      write(at,value){if(at<0||data+at+4>stop)throw incomplete();view.setUint32(data+at,value);}
    });
    pos+=length;
  }
  return result;
}
function one(parts,type){
  const matches=parts.filter(part=>part.type===type);
  if(matches.length!==1)throw incomplete();
  return matches[0];
}
function inspect(bytes){
  const top=boxes(bytes);
  if(top[0]?.type!=='ftyp'||top.some(b=>!['ftyp','moov','free'].includes(b.type)))throw incomplete();
  const moov=one(top,'moov').children();
  const mvex=one(moov,'mvex').children();
  const tracks=new Map();
  for(const trak of moov.filter(b=>b.type==='trak')){
    const tkhd=one(trak.children(),'tkhd');
    const idAt=(tkhd.read(0)>>>24)===1?20:12;
    const id=tkhd.read(idAt);
    if(!id||tracks.has(id))throw incomplete();
    const mdia=one(trak.children(),'mdia').children();
    const type=one(mdia,'hdlr').read(8);
    if(![0x76696465,0x736f756e].includes(type))throw unsupported();
    const stbl=one(one(mdia,'minf').children(),'stbl').children();
    const desc=one(stbl,'stsd').children(8);
    if(desc.length!==1||['drms','drmi'].includes(desc[0].type))throw unsupported();
    const trex=mvex.find(b=>b.type==='trex'&&b.read(4)===id);
    if(!trex)throw incomplete();
    tracks.set(id,{id,tkhd,idAt,trak,trex,size:trex.read(16),visual:type===0x76696465,codec:desc[0].type});
  }
  return {top,moov,mvex,tracks};
}
function pack(type,components){
  const bytes=new Uint8Array(8+components.reduce((n,part)=>n+part.bytes.length,0));
  new DataView(bytes.buffer).setUint32(0,bytes.length);
  for(let i=0;i<4;i++)bytes[i+4]=type.charCodeAt(i);
  let pos=8;
  for(const part of components){bytes.set(part.bytes,pos);pos+=part.bytes.length;}
  return {bytes};
}
function combine(init,video,audio){
  const tracks=[...video.tracks.values()];
  if(!tracks.some(t=>t.visual))throw incomplete();
  if(!audio)return init;
  const extra=[...audio.tracks.values()];
  if(tracks.length!==1||extra.length!==1||extra[0].visual)throw unsupported();
  const track=extra[0],newId=tracks[0].id===2?3:2;
  track.tkhd.write(track.idAt,newId);
  track.trex.write(4,newId);track.newId=newId;
  const mvhd=one(video.moov,'mvhd');
  mvhd.write(mvhd.end-mvhd.data-4,Math.max(newId,tracks[0].id)+1);
  const mvex=pack('mvex',[...video.mvex,track.trex]);
  const moov=pack('moov',[...video.moov.filter(b=>b.type!=='mvex'),track.trak,mvex]);
  const brand=one(video.top,'ftyp').bytes;
  const result=new Uint8Array(brand.length+moov.bytes.length);
  result.set(brand);result.set(moov.bytes,brand.length);
  return result;
}
function samples(traf,moof,mdat,stream,ranges){
  const fields=traf.children();
  const tfhd=one(fields,'tfhd');
  const flags=tfhd.read(0)&0xffffff;
  if(flags&1)throw unsupported(); // base_data_offset 随文件位置改变，不能原样拼接。
  const track=stream.tracks.get(tfhd.read(4));
  if(!track)throw incomplete();
  if(track.newId)tfhd.write(4,track.newId);
  const dflt=flags&16?tfhd.read(8+(flags&2?4:0)+(flags&8?4:0)):track.size;
  const tfdt=one(fields,'tfdt');
  const time=tfdt.read(0)>>>24?tfdt.read(4)*4294967296+tfdt.read(8):tfdt.read(4);
  if(!Number.isSafeInteger(time)||track.time!==undefined&&time<=track.time)throw incomplete();
  track.time=time;
  let total=0,last=0;
  for(const trun of fields.filter(b=>b.type==='trun')){
    const fields=trun.read(0)&0xffffff,count=trun.read(4);
    const start=fields&1?moof.pos+trun.read(8):last;
    let pos=8+(fields&1?4:0)+(fields&4?4:0);
    const stride=[256,512,1024,2048].reduce((n,mask)=>n+(fields&mask?4:0),0);
    if(!count||count>1000000||pos+stride*count!==trun.end-trun.data||start<mdat.data)throw incomplete();
    let length=dflt*count;
    if(fields&512){
      length=0;
      if(fields&256)pos+=4;
      for(let i=0;i<count;i++,pos+=stride)length+=trun.read(pos);
    }
    if(!length||start+length>mdat.end)throw incomplete();
    last=start+length;total+=length;
    ranges.push([start,last]);
  }
  if(!total)throw incomplete();
  track.used=true;
  return total;
}
function fragment(bytes,stream,counter){
  const top=boxes(bytes);
  let seen=false;
  for(let i=0;i<top.length;i++){
    const moof=top[i];
    if(['styp','sidx','emsg','prft','free','skip'].includes(moof.type))continue;
    const mdat=top[++i];
    if(moof.type!=='moof'||mdat?.type!=='mdat'||mdat.end===mdat.data)throw incomplete();
    const fields=moof.children();
    one(fields,'mfhd').write(4,++counter.value);
    let total=0;
    const ranges=[];
    for(const traf of fields.filter(b=>b.type==='traf'))total+=samples(traf,moof,mdat,stream,ranges);
    if(total!==mdat.end-mdat.data)throw incomplete();
    ranges.sort((a,b)=>a[0]-b[0]);
    for(let j=1;j<ranges.length;j++)if(ranges[j][0]!==ranges[j-1][1])throw incomplete();
    seen=true;
  }
  if(!seen)throw incomplete();
  // 重建连续的媒体文件时去掉原分片的范围索引，避免旧偏移误导播放器。
  if(!top.some(b=>b.type==='sidx'))return bytes;
  const out=new Uint8Array(bytes.length);
  let pos=0;
  for(const box of top)if(['moof','mdat'].includes(box.type)){out.set(box.bytes,pos);pos+=box.bytes.length;}
  return out.subarray(0,pos);
}

// MPEG-TS 仅对完整且未加扰的包做本地转封装。不加载外部脚本，也不改变视频编码。
async function transmux(track,read,append,counter){
  await import('./vendor/mux-mp4.min.js');
  const mux=new globalThis.muxjs.Transmuxer({remux:true});
  let frames=[],info;
  mux.on('data',data=>frames.push(data));
  for(const part of track.parts){
    const bytes=await read(part);
    if(bytes.length%188!==0)throw incomplete();
    for(let i=0;i<bytes.length;i+=188){
      if(bytes[i]!==0x47||bytes[i+1]&128||bytes[i+3]&192)throw unsupported();
    }
    frames=[];
    try{mux.push(bytes);mux.flush();}catch{throw incomplete();}
    if(frames.length!==1)throw incomplete();
    const {initSegment,data}=frames[0];
    const next=inspect(initSegment);
    if(!info){
      info=next;
      await append(combine(initSegment,info).slice());
    }else{
      if(next.tracks.size!==info.tracks.size)throw unsupported();
      for(const [id,track] of next.tracks)if(track.codec!==info.tracks.get(id)?.codec)throw unsupported();
    }
    await append(fragment(data,info,counter).slice());
  }
  for(const t of info.tracks.values())if(!t.used)throw incomplete();
}

export async function mergeStream({url,format,response,append,limit,signal,tick,requestAllowed,
  prefs={},gate=async()=>{},parts}){
  // 分片完整读入且校验后才会交给转封装，重试不会重复写入一段内容。
  async function read(part,list=false,first=null){
    const bound=Math.min(remaining,list?LIST_LIMIT:PART_LIMIT);
    const oversized=()=>invalid('播放清单、分片或视频总大小超过安全上限');
    await gate();
    const hit=!list&&await parts?.lookup(part);
    if(hit){
      if(hit.length>bound)throw oversized();
      remaining-=hit.length;
      tick();
      return hit;
    }
    for(let attempt=0;;attempt++){
      try{return await readOne(part,list,first,bound,oversized);}
      catch(e){
        if(first||signal.aborted||attempt>=2||e.status===429||e.retryAfter||
           !(e.retryable===true||e instanceof TypeError))throw e;
        await sleep(350*2**attempt,signal);
        await gate();
      }
    }
  }
  let remaining=limit+4*LIST_LIMIT;
  async function readOne(part,list,first,bound,oversized){
    const {url:target,span}=part;
    const headers=span?{Range:'bytes='+span.start+'-'+span.end}:undefined;
    const res=first||await fetch(link(url,target),{
      credentials:'omit',redirect:'error',cache:'no-store',referrerPolicy:'no-referrer',signal,headers
    });
    tick();
    try{requestAllowed(res);}catch(e){await res.body?.cancel().catch(()=>{});throw e;}
    const mime=res.headers.get('content-type')||'';
    if(/html|json/i.test(mime)||!list&&/mpegurl|dash\+xml/i.test(mime))throw incomplete();
    if(span){
      const match=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range'));
      if(res.status!==206||res.headers.has('content-encoding')||!match||
        +match[1]!==span.start||+match[2]!==span.end||+match[3]<=span.end)throw badRange();
    }else if(res.status!==200||res.headers.has('content-range'))throw badRange();
    const expected=res.headers.has('content-encoding')?0:Number(res.headers.get('content-length'))||0;
    if(expected>bound)throw oversized();
    const body=res.body.getReader(),chunks=[];
    let length=0;
    while(true){
      await gate();
      const {value,done}=await body.read();
      if(done)break;
      tick();
      length+=value.length;
      if(length>bound)throw oversized();
      await gate(value.length);
      chunks.push(value);
    }
    if(!length||expected&&expected!==length||span&&length!==span.end-span.start+1){
      throw Object.assign(new Error('分片响应不完整，已停止合并'),{retryable:true});
    }
    remaining-=length;
    const bytes=new Uint8Array(length);
    let pos=0;
    for(const c of chunks){bytes.set(c,pos);pos+=c.length;}
    if(list){
      parts?.manifest(target,res);
      try{return new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{throw incomplete();}
    }
    await parts?.remember(part,res,bytes);
    return bytes;
  }
  const source=await read({url},true,response);
  let tracks;
  if(format==='hls'){
    const pick=hls(url,source,true,prefs);
    if(pick.next){
      tracks=[hls(pick.next,await read({url:pick.next},true),false)];
      if(pick.audio)tracks.push(hls(pick.audio,await read({url:pick.audio},true),false));
    }else tracks=[pick];
  }else tracks=dash(url,source,prefs);
  parts?.prepare(tracks);
  const counter={value:0};
  if(tracks.length===1&&!tracks[0].init)return transmux(tracks[0],read,append,counter);
  if(tracks.some(t=>!t.init)||tracks.length>1&&Math.abs(tracks[0].duration-tracks[1].duration)>1)throw unsupported();
  const initial=[],info=[];
  for(const track of tracks){
    const bytes=await read(track.init);
    initial.push(bytes);info.push(inspect(bytes));
  }
  await append(combine(initial[0],info[0],info[1]));
  const sequence=tracks.flatMap((track,index)=>track.parts.map(part=>({...part,index})));
  sequence.sort((a,b)=>a.time-b.time||a.index-b.index);
  for(const part of sequence){
    const bytes=await read(part);
    await append(fragment(bytes,info[part.index],counter));
  }
  for(const stream of info)for(const t of stream.tracks.values())if(!t.used)throw incomplete();
}

export {inspect,boxes,combine,fragment};
