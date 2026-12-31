// 仅处理公开分集信息与明文 MP4。地址在工作台内存中使用，不进入队列、历史或恢复库。
import {inspect,boxes,combine,fragment} from './streams.js';
export const api='https://api.bilibili.com';
const bv=/^BV[0-9A-Za-z]{10}$/;
const safeId=s=>/^[1-9]\d{0,15}$/.test(String(s))&&Number.isSafeInteger(Number(s));
export function parseBV(input){
  const v=String(input).trim();
  if(bv.test(v))return v;
  let u;try{u=new URL(v);}catch{return '';}
  if(u.origin!=='https://www.bilibili.com'||u.username||u.password)return '';
  return u.pathname.match(/^\/video\/(BV[a-zA-Z0-9]{10})(?:\/|$)/)?.[1]||'';
}
export function asset(raw,type){
  if(typeof raw!=='string'||raw.length>4096||/[\x00-\x20\\]/.test(raw))return '';
  try{
    const u=new URL(raw.replace(/^(?:http:)?\/\//,'https://'));
    if(u.protocol!=='https:'||u.username||u.password||u.port||u.hash)return '';
    const h=u.hostname;
    if(type==='cover'&&/^i\d+\.hdslb\.com$/.test(h)&&/^\/bfs\/(?:archive|new_dyn|video)\/[\w-]+\.(?:png|jpe?g|webp)$/i.test(u.pathname))return u.href;
    if(type==='subtitle'&&/^(?:[a-z0-9-]+\.)*(?:hdslb\.com|biliimg\.com)$/.test(h)&&/\.json$/i.test(u.pathname))return u.href;
    if(type==='media'&&/^(?:[a-z0-9-]+\.)+(?:bilivideo\.com|bilivideo\.cn)$/.test(h)&&/\.(?:m4s|mp4)$/i.test(u.pathname))return u.href;
  }catch{}
  return '';
}
export function listParts(data,bvid){
  if(!bv.test(bvid)||data?.bvid!==bvid)throw Error('视频编号与结果不符');
  const rows=[],seen=new Set();
  const add=(bvId,p,title,cover,source)=>{
    if(!bv.test(bvId)||!safeId(p.cid)||seen.has(p.cid)||rows.length>=500)return;
    seen.add(p.cid);
    rows.push({bvid:bvId,cid:p.cid,label:String(title||bvId).slice(0,100),duration:Number(p.duration)||0,cover:asset(cover,'cover'),source});
  };
  for(const p of data.pages||[])add(bvid,p,'P'+p.page+' '+(p.part||data.title),data.pic,'分 P');
  for(const section of data.ugc_season?.sections||[])for(const ep of section.episodes||[])
    add(ep.bvid,{cid:ep.cid,duration:ep.page?.duration},ep.title,ep.arc?.pic,'合集');
  if(!rows.length)throw Error('当前没有可读取的公开分集');
  return rows;
}
export function tracks(data){
  if(!data?.dash||data.is_drm||data.drm_type||data.dash.drm)throw Error('未提供可用的公开明文 DASH 轨道');
  const read=(items,regex)=>Array.isArray(items)?items.slice(0,80).map(t=>({
    url:[t.baseUrl,t.base_url,...(Array.isArray(t.backupUrl)?t.backupUrl:[]),...(Array.isArray(t.backup_url)?t.backup_url:[])].map(raw=>asset(raw,'media')).find(Boolean),codec:String(t.codecs||'').slice(0,35),id:Number(t.id),bandwidth:Number(t.bandwidth)||0,
    height:Number(t.height)||0,width:Number(t.width)||0,fps:String(t.frameRate||t.frame_rate||'').slice(0,12),
    encrypted:!!(t.drm||t.drm_type||t.content_protection)
  })).filter(t=>t.url&&regex.test(t.codec)&&t.bandwidth>0&&!t.encrypted):[];
  const video=read(data.dash.video,/^(avc1|hev1|hvc1|av01)\./i).sort((a,b)=>b.height-a.height||Number(b.codec.startsWith('avc1'))-Number(a.codec.startsWith('avc1'))||b.bandwidth-a.bandwidth);
  const audio=read(data.dash.audio,/^mp4a\./i).sort((a,b)=>b.bandwidth-a.bandwidth);
  return {video,audio};
}
export function subtitleText(data){
  const stamp=n=>{
    const ms=Math.round(Number(n)*1000);
    if(!Number.isFinite(ms)||ms<0||ms>359999999)throw Error('字幕时间无效');
    return new Date(ms%86400000).toISOString().slice(11,23).replace(/^\d\d/,String(Math.floor(ms/3600000)).padStart(2,'0')).replace('.',',');
  };
  if(!Array.isArray(data?.body)||!data.body.length||data.body.length>60000)throw Error('字幕数据无效');
  return data.body.map(({from,to,content},i)=>{
    if(!(Number(to)>Number(from))||typeof content!=='string')throw Error('字幕条目无效');
    return [i+1,stamp(from)+' --> '+stamp(to),content.replace(/[\0\r]/g,''),''].join('\r\n');
  }).join('\r\n');
}
// 分轨采用现有 DASH 校验器。按各轨的解码时间交错片段，重新编号，丢弃失效的索引。
function readTrack(bytes,visual,slot){
  const all=boxes(bytes),end=all.find(x=>x.type==='moov')?.end;
  if(!end)throw Error('文件缺少初始化段');
  const init=bytes.subarray(0,end),info=inspect(init),[track]=info.tracks.values();
  if(info.tracks.size!==1||track.visual!==visual)throw Error('媒体轨道不匹配');
  const mdia=track.trak.children().find(x=>x.type==='mdia');
  const mdhd=mdia.children().find(x=>x.type==='mdhd');
  const scale=mdhd.read(mdhd.read(0)>>>24?20:12);
  if(!scale)throw Error('文件时间单位无效');
  const parts=[];
  for(let i=0;i<all.length;i++){
    const box=all[i];
    if(box.pos<end||['sidx','free','styp','emsg','mfra','prft'].includes(box.type))continue;
    const mdat=all[++i];
    if(box.type!=='moof'||mdat?.type!=='mdat')throw Error('无法识别该 MP4 分片');
    const tfdt=box.children().find(x=>x.type==='traf')?.children().find(x=>x.type==='tfdt');
    if(!tfdt)throw Error('缺少分片时间信息');
    const time=(tfdt.read(0)>>>24?tfdt.read(4)*4294967296+tfdt.read(8):tfdt.read(4))/scale;
    parts.push({slot,time,bytes:bytes.subarray(box.pos,mdat.end)});
  }
  if(!parts.length)throw Error('音视频轨道为空');
  return {info,init,parts};
}
export function multiplex(video,audio){
  if(!video&&!audio)throw Error('未选择轨道');
  const tracks=[];
  if(video)tracks.push(readTrack(video,true,0));
  if(audio)tracks.push(readTrack(audio,false,tracks.length));
  const [a,b]=tracks;
  const init=b?combine(a.init,a.info,b.info):a.init;
  const sorted=tracks.flatMap(t=>t.parts).sort((x,y)=>x.time-y.time||x.slot-y.slot);
  const counter={value:0},chunks=[init];
  for(const p of sorted)chunks.push(fragment(p.bytes,tracks[p.slot].info,counter));
  return new Blob(chunks,{type:video?'video/mp4':'audio/mp4'});
}
