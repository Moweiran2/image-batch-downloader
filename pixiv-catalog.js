// 收藏、关注及作品资料只从 Pixiv 站内读取。所有用户输入先转为编号、枚举或 URL 参数。
import {authorSize,idOk,pause,searchPage} from './pixiv-list.js';
export const site='https://www.pixiv.net';
export const kinds={illust:'插画',manga:'漫画',ugoira:'动图',novel:'小说',unknown:'未分类'};
export const names={users:'画师',search:'搜索',bookmarks:'收藏夹',following:'关注动态',ranking:'排行榜',artworks:'作品编号',novel:'小说编号'};
export const perPage=authorSize;
export const finite=(value,max=1000000000)=>Number.isSafeInteger(Number(value))&&Number(value)>=0&&Number(value)<=max?Number(value):0;
const clean=(s,n=120)=>String(s??'').replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,'').trim().slice(0,n);
function px(raw){
  try{
    const u=new URL(raw);
    return u.protocol==='https:'&&u.hostname.endsWith('.pximg.net')&&!u.username&&!u.password&&!u.port?u.href:'';
  }catch{return '';}
}
function dateString(v){
  if(typeof v==='number'||/^[0-9]{10}$/.test(v))v=new Date(Number(v)*1000+32400000);
  if(v instanceof Date)return Number.isFinite(+v)?v.toISOString().slice(0,10):'';
  return /^(\d{4}-\d{2}-\d{2})/.exec(v||'')?.[1]||'';
}
export function fromRow(raw,novel=false){
  if(!raw||raw.isAdContainer||raw.isMasked||raw.isDeleted||raw.isUnavailable||raw.isUnlisted)return;
  const id=String(raw.illustId??raw.illust_id??raw.id??'');
  if(!idOk(id))return;
  const type=raw.illustType??raw.illust_type,kind=novel?'novel':(['illust','manga','ugoira'][type]||'unknown');
  const owner=String(raw.userId??raw.user_id??'');
  const tags=raw.tags?.tags||raw.tags;
  const count=raw.bookmarkCount??raw.bookmark_count;
  const ai=raw.aiType??raw.illust_ai_type??raw.ai_type;
  return {id,kind,owner:idOk(owner)?owner:'',title:clean(raw.illustTitle||raw.title||'作品 '+id),
    userName:clean(raw.userName||raw.user_name,70),thumb:px(raw.url||raw.urls?.small||raw.urls?.regular||raw.coverUrl),
    width:finite(raw.width),height:finite(raw.height),pages:novel?0:(finite(raw.pageCount??raw.illust_page_count)||1),
    ai:Number(ai)===2?2:Number(ai)===1?1:0,date:dateString(raw.createDate||raw.date_timestamp||raw.uploadDate||raw.date),
    bookmarks:count!=null&&String(count).match(/^\d+$/)?finite(count):null,
    tags:Array.isArray(tags)?tags.map(t=>clean(t?.tag||t,80)).filter(Boolean).slice(0,50):[]};
}
export const workLink=row=>site+(row.kind==='novel'?'/novel/show.php?id=':'/artworks/')+row.id;
export function parseId(text,user=false,novel=false){
  if(idOk(String(text)))return String(text);
  try{
    const u=new URL(text);
    if(u.origin!==site||u.username||u.password)return '';
    const path=u.pathname.replace(/^\/[a-z]{2}(?:-[a-z]+)?\//i,'/');
    const id=user?/^\/users\/(\d+)(?:\/|$)/.exec(path)?.[1]:
      novel?(path==='/novel/show.php'?u.searchParams.get('id'):''):/^\/artworks\/(\d+)\/?$/.exec(path)?.[1];
    if(idOk(id))return id;
  }catch{}
  return '';
}
export function source({type,novels,q='',tag='',rest='',mode='',day=''}){
  if(!Object.hasOwn(names,type))throw Error('请选择来源');
  q=String(q).trim();
  if(type==='users'||type==='bookmarks'){
    const user=parseId(q,true);
    if(!user)throw Error('请输入用户编号或 Pixiv 个人主页链接');
    return {type,q:user,...(type==='users'&&(novels===true||novels==='on')?{novels:true}:{}),tag:type==='bookmarks'?clean(tag):'',rest:type==='bookmarks'&&rest==='hide'?'hide':'show'};
  }
  if(type==='search'){
    if(!q||q==='.'||q==='..'||q.length>120)throw Error('请输入 1 至 120 个字符的搜索词');
    return {type,q:clean(q)};
  }
  if(type==='ranking')return {type,mode:['daily','weekly','monthly','rookie','original'].includes(mode)?mode:'daily',day:dateString(day)};
  if(type==='following')return {type};
  const ids=[...new Set(q.split(/[\s,，]+/).filter(Boolean).map(s=>parseId(s,false,type==='novel')))];
  if(!ids.length||ids.some(id=>!id)||ids.length>300)throw Error('请输入 1 至 300 个对应的作品编号或 Pixiv 链接，用空格或逗号分隔');
  return {type,q:ids.join(' ')};
}
async function get(path,params,signal,anonymous=false){
  const url=new URL(path,site);
  if(url.origin!==site||!(url.pathname.startsWith('/ajax/')||url.pathname==='/ranking.php'))throw Error('来源无效');
  const ranking=path==='/ranking.php';
  if(!ranking)params={...params,lang:'zh',sensitiveFilterMode:'userSetting'};
  for(const [k,v] of Object.entries(params))for(const x of [].concat(v))url.searchParams.append(k,x);
  const timer=AbortSignal.timeout(24000);
  try{
    const response=await fetch(url,{credentials:anonymous?'omit':'include',cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',
      signal:signal?AbortSignal.any([timer,signal]):timer});
    if(response.status===401||response.status===403)throw Error('Pixiv 拒绝访问，已暂停。请检查当前登录状态及权限');
    if(response.status===429)throw Error('Pixiv 请求频繁，已暂停。请稍后再继续');
    if(!response.ok)throw Error('Pixiv 返回 HTTP '+response.status+'，请核对编号、日期或访问权限');
    const result=await response.json().catch(()=>null);
    if(!result||(!result.error&&!ranking&&!result.body))throw Error('Pixiv 未返回有效清单，请稍后再试');
    // 某些接口以 HTTP 200 返回登录要求。只识别提示，不将站点原文显示或存入断点。
    if(result.error&&/ログイン|要求登录|请.{0,3}登录|登录.{0,3}(过期|失效)|登入|log[ -]?in|sign[ -]?in|unauthori[sz]ed/i.test(String(result.message||'')))
      throw Error('Pixiv 登录失效或需要登录，已暂停。请检查登录状态');
    if(result.error)throw Error('当前内容不可读，请检查登录及访问权限');
    return ranking?result:result.body;
  }catch(e){
    signal?.throwIfAborted();
    if(timer.aborted)throw Error('读取 Pixiv 超时，可稍后继续');
    if(e instanceof TypeError)throw Error('无法连接 Pixiv，请检查网络或稍后重试');
    throw e;
  }
}
export async function publicLatest(id,signal){
  if(!idOk(id))throw Error('画师编号无效');
  const body=await get('/ajax/user/'+id+'/profile/all',{},signal,true);
  const ids=[...Object.keys(body.illusts||{}),...Object.keys(body.manga||{})].filter(idOk);
  if(!ids.length)throw Error('未找到无需登录可查看的作品');
  return ids.reduce((a,b)=>Number(a)>Number(b)?a:b);
}
export async function detail(id,novel,signal){
  if(!idOk(id))throw Error('作品编号无效');
  const raw=await get('/ajax/'+(novel?'novel':'illust')+'/'+id,{},signal);
  const row=fromRow(raw,novel);
  if(!row||row.id!==id)throw Error('编号或访问权限不符');
  return {row,text:novel&&typeof raw.content==='string'?raw.content:''};
}
export async function motionData(id,signal){
  if(!idOk(id))throw Error('作品编号无效');
  const raw=await get('/ajax/illust/'+id+'/ugoira_meta',{},signal);
  const url=px(raw.originalSrc);
  if(!url||!new RegExp('/'+id+'_ugoira[0-9]+x[0-9]+\\.zip$').test(new URL(url).pathname)||
      !Array.isArray(raw.frames)||!raw.frames.length)throw Error('缺少可信的 Ugoira 原始帧包或时间表');
  return {url,frames:raw.frames.map(({file,delay})=>({file,delay}))};
}
// 小说、插画可能拥有同一数字编号。清单键不含作者、查询词、链接或凭据。
export const workKey=row=>(row.kind==='novel'?'n':'')+row.id;
export const validKey=key=>typeof key==='string'&&/^n?[1-9]\d{0,14}$/.test(key);
export const stopBatch=e=>/请求频繁|拒绝访问|HTTP (?:401|403|429|5\d\d)|超时|无法连接|未返回有效清单|登录失效/.test(e.message);

// 用作品编号重试漏项，提交给 UI 的错误只使用本机生成的消息。
export async function readKeys(keys,signal,owner=''){
  if(!Array.isArray(keys)||keys.length>10||!keys.every(validKey))throw Error('作品编号无效');
  const items=[],failures=[];
  let stopped='';
  for(const [i,key] of keys.entries()){
    signal?.throwIfAborted();
    if(i)await pause(480,signal);
    const novel=key.startsWith('n');
    try{
      const {row}=await detail(novel?key.slice(1):key,novel,signal);
      signal?.throwIfAborted();
      if(owner&&row.owner!==owner)throw Error('作者不匹配');
      items.push(row);
    }catch(e){
      signal?.throwIfAborted();
      if(stopBatch(e)){
        stopped=e.message;failures.push(...keys.slice(i));break;
      }
      failures.push(key);
    }
  }
  return {items,failures,stopped,missing:failures.length};
}

export async function artistKeys(ctx,signal){
  if(ctx.type!=='users'||!idOk(ctx.q))throw Error('画师编号无效');
  const raw=await get('/ajax/user/'+ctx.q+'/profile/all',{},signal);
  if(!raw.illusts&&!raw.manga&&!(ctx.novels&&raw.novels))throw Error('未获得画师的作品清单');
  const newest=(a,b)=>Number(b)-Number(a);
  const keys=obj=>Object.keys(obj||{}).filter(idOk);
  const works=[...new Set([...keys(raw.illusts),...keys(raw.manga)])].sort(newest);
  if(ctx.novels)works.push(...keys(raw.novels).sort(newest).map(id=>'n'+id));
  return works;
}

async function artistPage(ctx,n,signal){
  ctx.ids??=await artistKeys(ctx,signal);
  const keys=ctx.ids.slice((n-1)*perPage,n*perPage),byKey=new Map();
  let stopped='';
  for(const novel of [false,true]){
    const ids=keys.filter(key=>key.startsWith('n')===novel).map(key=>novel?key.slice(1):key);
    if(!ids.length)continue;
    try{
      if(novel&&byKey.size)await pause(480,signal);
      const path='/ajax/user/'+ctx.q+'/profile/'+(novel?'novels':'illusts');
      const data=await get(path,{'ids[]':ids,...novel?{}:{work_category:'illustManga'},is_first_page:n===1?1:0},signal);
      if(!data.works||typeof data.works!=='object')throw Error('未能读取画师作品');
      for(const id of ids){
        const row=fromRow(data.works[id],novel);
        if(row?.owner===ctx.q&&row.id===id)byKey.set(workKey(row),row);
      }
    }catch(e){
      signal?.throwIfAborted();
      if(!byKey.size)throw e;
      stopped=e.message;
      break;
    }
  }
  const failures=keys.filter(key=>!byKey.has(key));
  return {items:keys.map(key=>byKey.get(key)).filter(Boolean),total:ctx.ids.length,
    last:n*perPage>=ctx.ids.length,missing:failures.length,failures,stopped};
}

export async function readPage(ctx,n,signal){
  if(!Number.isSafeInteger(n)||n<1||n>10000)throw Error('页码超出范围');
  const {type,q}=ctx,p=perPage,offset=(n-1)*p;
  let rows,last=false,total=0,expect=0;
  if(type==='users')return artistPage(ctx,n,signal);
  if(type==='bookmarks'){
    const data=await get('/ajax/user/'+q+'/illusts/bookmarks',{offset,limit:p,tag:ctx.tag,rest:ctx.rest},signal);
    rows=data.works;
    total=finite(data.total);
    last=total?offset+(rows?.length||0)>=total:rows?.length<p;
  }else if(type==='search'){
    const data=await get('/ajax/search/artworks/'+encodeURIComponent(q),{word:q,p:n,mode:'all',type:'all',s_mode:'s_tag'},signal);
    const page=searchPage(data,n);
    rows=page.rows;
    total=page.total;
    last=!!page.last&&n>=page.last;
  }else if(type==='ranking'){
    const data=await get('/ranking.php',{format:'json',mode:ctx.mode,p:n,...ctx.day?{date:ctx.day.replaceAll('-','')}:{}},signal);
    rows=data.contents;
    total=finite(data.rank_total);
    last=!data.next;
  }else if(type==='following'){
    const data=await get('/ajax/follow_latest/illust',{p:n,mode:'all'},signal);
    rows=data.thumbnails?.illust;
    last=!!data.page?.isLastPage;
  }else{
    const ids=q.split(' '),slice=ids.slice((n-1)*10,n*10).map(id=>(type==='novel'?'n':'')+id);
    return {...await readKeys(slice,signal),total:ids.length,last:n*10>=ids.length};
  }
  if(!Array.isArray(rows))throw Error('Pixiv 列表格式已变化，请检查登录与访问权限');
  if(!rows.length&&type==='bookmarks'&&!last)throw Error('当前收藏页不可读，请稍后继续');
  const items=rows.map(r=>fromRow(r)).filter(Boolean);
  return {items,last:last||(!rows.length&&!expect),total,missing:(expect||rows.length)-items.length};
}
export const words=s=>String(s||'').toLowerCase().split(/[,，\s]+/).filter(Boolean);
export function matches(row,f){
  if(f.kind&&f.kind!==row.kind)return false;
  if(f.ai&&+f.ai!==row.ai)return false;
  if(f.after&&row.date<f.after||f.before&&(!row.date||row.date>f.before))return false;
  if(f.w&&row.width<+f.w||f.h&&row.height<+f.h||f.min&&row.pages<+f.min||f.max&&(!row.pages||row.pages>+f.max))return false;
  if(f.hearts&&(row.bookmarks===null||row.bookmarks<+f.hearts))return false;
  if(f.shape&&(!row.width||!row.height||({portrait:-1,square:0,landscape:1})[f.shape]!==Math.sign(row.width-row.height)))return false;
  if(f.text&&![row.title,row.userName,row.id,row.owner].join(' ').toLowerCase().includes(f.text.toLowerCase().trim()))return false;
  const tags=row.tags.map(t=>t.toLowerCase());
  return words(f.include).every(t=>tags.includes(t))&&!words(f.exclude).some(t=>tags.includes(t));
}
