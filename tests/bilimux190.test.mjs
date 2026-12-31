// 只用合成轨道。VIDEO190_EDGE=1 额外在隔离 Edge 内生成视频和纯测试音，并解码合并成品。
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {boxes,inspect} from '../streams.js';
import {multiplex} from '../bili-media.js';

const words=(...nums)=>{
  const out=Buffer.alloc(nums.length*4);
  nums.forEach((n,i)=>out.writeUInt32BE(n,i*4));
  return out;
};
function box(type,...parts){
  const content=Buffer.concat(parts);
  return Buffer.concat([words(8+content.length),Buffer.from(type),content]);
}
function track(video,{encrypted=false,protection=false,zero=false,overlap=false,empty=false,base=false}={}){
  const rate=video?90000:48000;
  const codec=encrypted?(video?'encv':'enca'):(video?'avc1':'mp4a');
  const init=Buffer.concat([box('ftyp',Buffer.from('isom')),box('moov',box('mvhd',words(0,0,0,0,0,2)),
    box('trak',box('tkhd',words(0,0,0,1)),box('mdia',
      box('mdhd',words(0,0,0,zero?0:rate)),
      box('hdlr',words(0,0,video?0x76696465:0x736f756e)),
      box('minf',box('stbl',box('stsd',words(0,1),box(codec,Buffer.alloc(video?78:28))))))),
    box('mvex',box('trex',words(0,1,0,0,4))),
    protection?box('pssh'):Buffer.alloc(0))]);
  if(empty)return init;
  function fragment(t){
    const moof=offset=>box('moof',box('mfhd',words(0,17)),
      box('traf',box('tfhd',words(base?1:0,1)),box('tfdt',words(0,t)),
        box('trun',words(1,1,offset))));
    return Buffer.concat([moof(moof(0).length+8),box('mdat',words(t+1))]);
  }
  return Buffer.concat([init,box('sidx'),fragment(0),fragment(overlap?0:video?rate/2:rate/4),box('mfra')]);
}
async function read(blob){
  const data=new Uint8Array(await blob.arrayBuffer());
  const top=boxes(data);
  const init=inspect(data.subarray(0,top.find(b=>b.type==='moov').end));
  return {tracks:[...init.tracks.values()].map(t=>[t.id,t.visual]),top,
    sequence:top.filter(b=>b.type==='moof').map(m=>{
      const fields=m.children(),traf=fields.find(b=>b.type==='traf').children();
      return [fields.find(b=>b.type==='mfhd').read(4),traf.find(b=>b.type==='tfhd').read(4)];
    })};
}

test('B 站分轨按时间单位交错、重写轨道和分片编号，旧索引不进入成品',async()=>{
  const blob=multiplex(track(true),track(false));
  const {tracks,top,sequence}=await read(blob);
  assert.equal(blob.type,'video/mp4');
  assert.deepEqual(tracks,[[1,true],[2,false]]);
  assert.deepEqual(sequence,[[1,1],[2,2],[3,2],[4,1]]);
  assert.deepEqual(top.map(b=>b.type),['ftyp','moov',...Array(4).fill(['moof','mdat']).flat()]);
});
for(const video of [true,false]){
  test('B 站单独导出'+(video?'视频':'音频'),async()=>{
    const out=video?multiplex(track(true)):multiplex(null,track(false));
    const {tracks,sequence}=await read(out);
    assert.deepEqual(tracks,[[1,video]]);
    assert.deepEqual(sequence,[[1,1],[2,1]]);
    assert.equal(out.type,video?'video/mp4':'audio/mp4');
  });
}
for(const [reason,args] of [
  ['未勾选轨道',()=>[]],
  ['视频和音频颠倒',()=>[track(false),track(true)]],
  ['缺少视频数据',()=>[track(true,{empty:true}),track(false)]],
  ['缺少音频尾部',()=>[track(true),track(false).subarray(0,-11)]],
  ['无效时间单位',()=>[track(true,{zero:true})]],
  ['重复分片时间',()=>[track(true),track(false,{overlap:true})]],
  ['绝对偏移',()=>[track(true,{base:true})]],
  ['加密视频',()=>[track(true,{encrypted:true}),track(false)]],
  ['加密音轨',()=>[track(true),track(false,{encrypted:true})]],
  ['带 PSSH 保护信息',()=>[track(true,{protection:true})]]
])test('B 站合并拒绝'+reason,()=>assert.throws(()=>multiplex(...args())));

if(process.env.VIDEO190_EDGE==='1')test('real Edge: mux independently recorded fMP4 tracks and decode the result',{timeout:40000},async t=>{
  const {createRequire}=await import('node:module');
  const {chromium}=createRequire(import.meta.url)('playwright-core');
  const browser=await chromium.launch({channel:'msedge',headless:true,args:[
    '--disable-sync','--disable-background-networking','--no-proxy-server','--disable-background-mode',
    '--host-resolver-rules=MAP * ~NOTFOUND','--autoplay-policy=no-user-gesture-required'
  ]});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  const samples=await page.evaluate(async()=>{
    const canvas=document.createElement('canvas');canvas.width=160;canvas.height=90;
    const c=canvas.getContext('2d'),v=canvas.captureStream(15);
    const context=new AudioContext({sampleRate:48000}),osc=context.createOscillator();
    const dest=context.createMediaStreamDestination();
    osc.frequency.value=500;
    osc.connect(dest);osc.start();await context.resume();
    const record=(stream,mimeType)=>{
      const recorder=new MediaRecorder(stream,{mimeType}),parts=[];
      const output=new Promise((resolve,reject)=>{
        recorder.onerror=reject;recorder.onstop=async()=>resolve([...new Uint8Array(await new Blob(parts).arrayBuffer())]);
      });
      recorder.ondataavailable=e=>parts.push(e.data);
      recorder.start();return async()=>{recorder.stop();return output;};
    };
    const stopVideo=record(v,'video/mp4;codecs=avc1.42E01E');
    const stopAudio=record(dest.stream,'audio/mp4;codecs=mp4a.40.2');
    for(let i=0;i<18;i++){
      c.fillStyle=i%2?'#2D3D4D':'#9A3055';c.fillRect(0,0,160,90);
      await new Promise(resolve=>setTimeout(resolve,75));
    }
    const [video,audio]=await Promise.all([stopVideo(),stopAudio()]);
    osc.stop();await context.close();v.getTracks().forEach(track=>track.stop());
    return {video,audio};
  });
  const merged=multiplex(Uint8Array.from(samples.video),Uint8Array.from(samples.audio));
  const {tracks}=await read(merged);
  assert.deepEqual(tracks.map(t=>t[1]),[true,false]);
  const properties=await page.evaluate(async bytes=>{
    const video=document.createElement('video');video.muted=true;
    const loaded=new Promise((resolve,reject)=>{
      video.onloadeddata=resolve;video.onerror=()=>reject(Error(video.error.message));
    });
    const blob=new Blob([new Uint8Array(bytes)],{type:'video/mp4'});
    video.src=URL.createObjectURL(blob);await loaded;
    const stream=video.captureStream();
    const result=[video.videoWidth,video.videoHeight,stream.getAudioTracks().length];
    await video.play();
    await new Promise((resolve,reject)=>{video.onended=resolve;video.onerror=()=>reject(Error(video.error.message));});
    URL.revokeObjectURL(video.src);return [...result,video.currentTime];
  },[...new Uint8Array(await merged.arrayBuffer())]);
  assert.deepEqual(properties.slice(0,3),[160,90,1]);
  assert.ok(properties[3]>0.35);
});
