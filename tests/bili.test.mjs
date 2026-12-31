import test from 'node:test';
import assert from 'node:assert/strict';
import {scanPage} from '../scanner.js';
import {imageBackups,linkLabel} from '../gallery-plus.js';

const site='https://www.bilibili.com/?spm_id_from=fixture';
const dest='https://www.bilibili.com/video/BV1offline/';
const original='https://i1.hdslb.com/bfs/archive/'+'a'.repeat(40)+'.jpg';
const thumb=original+'@672w_378h_1c_!web-home-common-cover.avif';
const webp=original+'@480w_270h.webp';
const unrelated=thumb.replace('a'.repeat(40),'b'.repeat(40));
function img(attrs,selected='',srcset=''){
  return {
    localName:'img', closest:()=>null, currentSrc:selected,
    get src(){return new URL(attrs.src||'',document.baseURI).href;},
    getAttribute:k=>attrs[k]??null, naturalWidth:672, naturalHeight:378,
    parentElement:srcset?{localName:'picture',querySelectorAll:()=>[{srcset,getAttribute:()=>null}]}:null,
  };
}
async function scan(images,quality='hd',page=site,base=page){
  globalThis.window=globalThis;
  globalThis.top=globalThis;
  globalThis.location=new URL(page);
  globalThis.document={baseURI:base,title:'Fixture',querySelectorAll:()=>images};
  const result=await scanPage({quality,includeBackgrounds:false});
  return result.items;
}

test('空 src、文档本身和带锚点的 base 不生成媒体项',async()=>{
  const base='https://static.example.test/root/';
  const rows=[img({src:''}),img({src:'  '}),img({src:'#poster'}),img({src:base}),img({'data-original':site+'#x'},site)];
  assert.deepEqual(await scan(rows,'hd',site,base),[]);
});
test('B 站导航和接口地址不会盖住 data-src 或进入备用下载',async()=>{
  const rows=[img({'data-url':dest,src:''}),img({'data-original':dest,'data-src':thumb,src:'',
    'data-full':'https://api.bilibili.com/x/web-interface/view','data-origin':site,alt:'测试封面'},site)];
  const items=await scan(rows);
  assert.equal(items.length,1);
  assert.deepEqual([items[0].url,items[0].name,items[0].thumb,items[0].alternatives],[original,'测试封面',thumb,[thumb]]);
});
test('picture 的相对协议与多尺寸候选给出同源原图，不套用缩略图尺寸',async()=>{
  const [item]=await scan([img({src:webp},thumb,thumb.slice(6)+' 672w, '+webp+' 480w')]);
  assert.deepEqual([item.url,item.thumb,item.alternatives,item.width,item.height,item.ext],[original,thumb,[thumb,webp],0,0,'jpg']);
});
test('当前尺寸和所有版本只保留网页提供的版本',async()=>{
  const images=[img({src:thumb,'data-srcset':webp+' 480w'},thumb)];
  assert.deepEqual((await scan(images,'current')).map(v=>v.url),[thumb]);
  const items=await scan(images,'all');
  assert.deepEqual(items.map(v=>v.url).sort(),[thumb,webp].sort());
  assert.ok(items.every(i=>!i.alternatives.length));
});
test('裸原图与重复封面合并时保留同一文件的缩略图，排除占位图',async()=>{
  const [first]=await scan([img({src:unrelated,'data-original':original},unrelated)]);
  assert.equal(first.thumb,undefined);assert.deepEqual(first.alternatives,[]);
  const rows=await scan([img({src:original},original),img({src:thumb},thumb),img({src:webp},webp)]);
  assert.equal(rows.length,1);assert.equal(rows[0].thumb,thumb);assert.deepEqual(rows[0].alternatives,[thumb,webp]);
});
test('签名、非封面目录、近似域名、非 B 站页面和未知变换均不改写',async()=>{
  const urls=[thumb+'?signature=placeholder',thumb.replace('archive','face'),thumb.replace('.com/','.com.example.test/'),
    thumb.replace('@672w','@wrong'),thumb.replace('/bfs/','/extra/bfs/')];
  assert.deepEqual((await scan(urls.map(src=>img({src},src)))).map(i=>i.url),urls);
  assert.equal((await scan([img({src:thumb},thumb)],'hd','https://bilibili.com.example.test/'))[0].url,thumb);
});
test('普通站点允许无后缀图片接口，并排除当前文档的 srcset',async()=>{
  const page='https://example.test/home?source=feed';
  const row=img({src:'',srcset:page+' 2x','data-src':'/image?id=2'},page);
  const [item]=await scan([row],'hd',page);
  assert.equal(item.url,'https://example.test/image?id=2');assert.deepEqual(item.alternatives,[]);
});
test('备用预览仅选同源图片并限制数量，跳过敏感参数、接口和跨域地址',()=>{
  const item={url:original,alternatives:[original,thumb+'?token=hidden',thumb.replace('i1.','i2.'),new URL('/api',original).href,
    thumb,webp,original+'@240w.webp'],thumb};
  assert.deepEqual(imageBackups(item,site,'hd'),[thumb,webp]);
  assert.deepEqual(imageBackups({...item,url:original+'?signature=hidden'},site,'hd'),[]);
  assert.ok(!linkLabel(original+'?token=hidden').includes('hidden'));
});
test('仅原图、X、Pixiv 和视频不用普通图片的备用预览',()=>{
  const item={url:original,thumb,alternatives:[thumb]};
  for(const quality of ['strict','current','all'])assert.deepEqual(imageBackups(item,site,quality),[]);
  assert.deepEqual(imageBackups(item,'https://x.com/home','hd'),[]);
  for(const props of [{original:true},{workId:'1'},{motionVideo:true},{kind:'video'}])
    assert.deepEqual(imageBackups({...item,...props},site,'hd'),[]);
});

test('仅转码、不改尺寸和带 web 样式的封面按公开原图去重',async()=>{
  for(const suffix of ['@.avif','@.webp','@672w_378h_1c_!web-home-common-cover','@!web-home-common-cover.webp']){
    const src=original+suffix;
    const [item]=await scan([img({src},src)]);
    assert.equal(item.url,original);
    assert.deepEqual(item.alternatives,[src]);
    assert.equal((await scan([img({src},src)],'current'))[0].url,src);
  }
});
test('签名、未知规格以及当前图都不会携带其他作品的备用链接',async()=>{
  for(const src of [thumb+'?signature=fixture',original+'@.webp?token=fixture',original+'@672w_1z.jpg']){
    const [row]=await scan([img({src:unrelated,'data-original':src},unrelated)]);
    assert.equal(row.url,src);
    assert.equal(row.thumb,undefined);
    assert.deepEqual(row.alternatives,[]);
  }
  const [row]=await scan([img({src:thumb,'data-original':unrelated},thumb)],'current');
  assert.equal(row.url,thumb);
  assert.deepEqual(row.alternatives,[]);
});
test('同一封面只留高分辨率备选和实际显示版本，不混入同名异域文件',async()=>{
  const bigger=original+'@1280w_720h.webp';
  const other=original.replace('i1.','i2.')+'@1920w.avif';
  const rows=await scan([img({'data-original':original,src:webp},webp,
    [other+' 1920w',bigger+' 1280w',thumb+' 672w'].join(', '))]);
  assert.equal(rows.length,1);
  assert.equal(rows[0].thumb,webp);
  assert.deepEqual(rows[0].alternatives,[bigger,webp]);
});
test('CSS 链接封面与后出现的 img 去重，CSS 布局尺寸不能作为原图像素',async t=>{
  const anchor={localName:'a',clientWidth:320,clientHeight:180,closest:()=>null,getAttribute:()=>dest};
  globalThis.getComputedStyle=()=>({backgroundImage:'url("'+webp+'")'});
  t.after(()=>{delete globalThis.getComputedStyle});
  await scan([anchor,img({src:thumb,alt:'作品名'},thumb)]);
  const {items}=await scanPage({quality:'hd',includeBackgrounds:true});
  assert.equal(items.length,1);
  const [row]=items;
  assert.deepEqual([row.from,row.name,row.url,row.width,row.height,row.thumb],['img','作品名',original,0,0,thumb]);
  assert.deepEqual(row.alternatives,[thumb,webp]);
  const all=await scanPage({quality:'all',includeBackgrounds:true});
  assert.deepEqual(all.items.map(i=>i.url).sort(),[thumb,webp].sort());
});

function pending(attrs={},y=100){
  return {...img({}),isConnected:true,getAttribute:k=>attrs[k]??null,
    getBoundingClientRect:()=>({width:240,height:135,left:32,right:272,top:y,bottom:y+135})};
}
// 用同步推进的计时器替代真实等待，记录每一次计划延迟。
async function delayed(t,images,tick,opts={},page=site){
  globalThis.window=globalThis;
  globalThis.top=globalThis;
  globalThis.innerWidth=1280;
  globalThis.innerHeight=720;
  globalThis.location=new URL(page);
  globalThis.document={baseURI:page,images,title:'Fixture',querySelectorAll:()=>images};
  t.after(()=>{delete globalThis.innerWidth;delete globalThis.innerHeight});
  let calls=0,delay=0;
  const timer=t.mock.method(globalThis,'setTimeout',(fn,ms)=>{
    delay+=ms;
    calls++;
    tick?.(calls);
    queueMicrotask(fn);
  });
  try{
    const result=await scanPage({quality:'hd',includeBackgrounds:false,...opts});
    return {calls,delay,...result};
  }finally{timer.mock.restore()}
}
test('可见空图延迟挂载后即收录，不等待整张图片加载',async t=>{
  const attrs={src:'','data-original':dest},row=pending(attrs);
  row.naturalWidth=row.naturalHeight=0;
  const result=await delayed(t,[row],n=>{if(n===3)attrs['data-src']=thumb});
  assert.equal(result.calls,3);
  assert.equal(result.items[0].url,original);
  assert.equal(result.items[0].thumb,thumb);
});
test('首页首批节点稍晚插入时仍可收录',async t=>{
  const rows=[],attrs={src:''};
  const result=await delayed(t,rows,n=>{
    if(n===2)rows.push(pending(attrs));
    if(n===4)attrs.src=thumb;
  });
  assert.equal(result.calls,4);
  assert.equal(result.items[0].url,original);
});
test('空图再多也只共用一个短等待，不留无效项',async t=>{
  const result=await delayed(t,Array.from({length:40},()=>pending()));
  assert.equal(result.calls,8);
  assert.ok(result.delay>0&&result.delay<=800);
  assert.deepEqual(result.items,[]);
});
test('离屏、已有 picture、后续连续采集和非 B 站页面不增加等待',async t=>{
  const picture=pending();
  picture.parentElement=img({},'',thumb+' 1x').parentElement;
  const known=await delayed(t,[picture,pending({},900)]);
  assert.equal(known.calls,0);
  assert.equal(known.items[0].url,original);
  assert.equal((await delayed(t,[pending()],null,{waitForCovers:false})).calls,0);
  assert.equal((await delayed(t,[pending()],null,{},'https://example.test')).calls,0);
});
test('路由切换时立即停止等待，丢弃旧页面的媒体',async t=>{
  const rows=[img({src:thumb},thumb),pending()];
  const result=await delayed(t,rows,()=>{location.href=dest});
  assert.equal(result.calls,1);
  assert.equal(result.page.changed,true);
  assert.match(result.page.problem,/切换/);
  assert.deepEqual(result.items,[]);
});
