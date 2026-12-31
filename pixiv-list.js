// 仅访问 Pixiv 当前用户可读的列表接口。分图和原图仍由 pixiv.js 校验。
const site='https://www.pixiv.net';
const validId=s=>/^[1-9]\d{0,14}$/.test(s);
export const idOk=validId;
export function listContext(raw) {
  try {
    const url=new URL(raw);
    if(url.origin!==site || url.username || url.password)return null;
    const path=url.pathname.replace(/^\/[a-z]{2}(?:-[a-z]+)?\//i,'/');
    const author=/^\/users\/(\d+)(?:\/(artworks|illustrations|manga)(?:\/([^/]+))?)?\/?$/.exec(path);
    const search=/^\/tags\/([^/]+)(?:\/(artworks|illustrations|manga))?\/?$/.exec(path);
    const query=new URLSearchParams(url.search);
    const v=Number(query.get('p'));
    const start=Number.isSafeInteger(v)&&v>0?v:1;
    if(author && validId(author[1])){
      const kind=author[2]||'artworks';
      return {author:author[1],kind,key:'user/'+author[1],start,tag:author[3]?decodeURIComponent(author[3]):query.get('tag')||''};
    }
    if(!search && path!=='/search.php')return null;
    const word=search?decodeURIComponent(search[1]):query.get('word');
    if(!word)return null;
    const kind=search?.[2]||'artworks';
    for(const param of [...query.keys()]){
      if(!['mode','order','s_mode','type','scd','ecd','ratio','wlt','wgt','hlt','hgt','tool','ai_type','work_lang','blt','bgt','tlt','tgt','csw','show_deleted','search_type'].includes(param))query.delete(param);
    }
    if(!query.get('mode'))query.set('mode','all');
    if(!query.get('s_mode'))query.set('s_mode','s_tag');
    if(!query.get('type'))query.set('type',kind==='manga'?'manga':kind==='illustrations'?'illust_and_ugoira':'all');
    query.sort();
    const filters=query.toString();
    return {word,kind,start,filters,key:'tags/'+kind+'/'+encodeURIComponent(word)+'?'+filters};
  }catch{return null;}
}
export const basketKey=(tabId,ctx)=>'pixiv-picks:'+tabId+':'+ctx.key;
export const overlayKey=tabId=>'pixiv-overlay:'+tabId;
export function workItem(source){
  const workId=String(source.workId||source.id||'');
  if(!validId(workId))return null;
  const owner=String(source.owner||source.userId||'');
  const thumb=String(source.thumb||source.url||'');
  return {workId,url:site+'/artworks/'+workId,origin:site,from:'pixiv-work',
    owner:validId(owner)?owner:'',userName:String(source.userName||'').slice(0,50),
    name:String(source.name||source.title||('作品 '+workId)).slice(0,110),
    pages:Math.max(1,Number.parseInt(source.pages||source.pageCount,10)||1),
    thumb:/^https:\/\/[\w.-]+\.pximg\.net\//i.test(thumb)?thumb:''};
}
export function selectionRows(items) {
  return [...new Map(items.map(workItem).filter(Boolean).map(w=>[w.workId,w])).values()];
}
async function request(path,params,signal) {
  const url=new URL('/ajax/'+path,site);
  for(const [name,value] of params)url.searchParams.append(name,value);
  url.searchParams.set('sensitiveFilterMode','userSetting');
  url.searchParams.set('lang','zh');
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),22000);
  const stop=()=>controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener('abort',stop,{once:true});
  try{
    const response=await fetch(url.href,{credentials:'include',referrerPolicy:'no-referrer',cache:'no-store',redirect:'error',signal:controller.signal});
    if(!response.ok)throw Error(response.status===429?'请求频繁，已停止。请稍后再试':'读取列表失败，HTTP '+response.status);
    const d=await response.json().catch(()=>null);
    if(!d || d.error || !d.body)throw Error('无法获取列表，请检查登录状态或作品权限');
    return d.body;
  }catch(e){
    if(controller.signal.aborted && !signal?.aborted)throw Error('读取列表超时，请稍后再试');
    throw e;
  }finally{
    clearTimeout(timer);
    signal?.removeEventListener('abort',stop);
  }
}
export const authorSize=48;
export async function authorIds(ctx,signal) {
  if(!validId(ctx.author))throw Error('作者编号无效');
  const body=await request('user/'+ctx.author+'/profile/all',[],signal);
  if(!body.illusts && !body.manga)throw Error('未获得画师的作品清单');
  const ids=[...(ctx.kind==='manga'?[]:Object.keys(body.illusts||{})),...(ctx.kind==='illustrations'?[]:Object.keys(body.manga||{}))];
  return [...new Set(ids.filter(validId))].sort((a,b)=>Number(b)-Number(a));
}
function normalize(rows,owner=''){
  const items=[],animated=[],seen=new Set();
  for(const raw of rows) {
    if(!raw || raw.isAdContainer || raw.isMasked || raw.isDeleted || raw.isUnavailable || raw.isUnlisted ||
       !validId(raw.id) || (owner && String(raw.userId)!==owner))continue;
    const id=String(raw.id);
    if(seen.has(id))continue;
    seen.add(id);
    if(Number(raw.illustType)===2){animated.push(id);continue;}
    const item=workItem(raw);
    if(item)items.push(item);
  }
  return {items,animated};
}
// 图库与工作台使用同样的翻页判断。搜索接口可能缺少 total，但仍提供 lastPage。
export function searchPage(data,n){
  const list=data.illustManga||data.illust||data.manga;
  const rows=list?.data;
  if(!Array.isArray(rows))throw Error('站点没有返回可识别的搜索分页');
  const count=Number(list.total),page=Number(list.lastPage);
  const total=Number.isSafeInteger(count)&&count>0?count:0;
  const last=Number.isSafeInteger(page)&&page>0?page:(!rows.length?n:0);
  if(!rows.length && (n<last || (n===1&&total)))throw Error('当前搜索页不可读，请稍后重试本页');
  return {rows,last,total};
}
export async function readList(ctx,n,signal){
  if(!ctx || !Number.isSafeInteger(n) || n<1)throw Error('无法确认页码');
  if(ctx.author){
    if(ctx.tag)throw Error('请打开画师主页或未按标签筛选的作品列表后翻页');
    if(!ctx.ids)ctx.ids=await authorIds(ctx,signal);
    const ids=ctx.ids.slice((n-1)*authorSize,n*authorSize);
    const total=ctx.ids.length;
    const last=Math.ceil(total/authorSize);
    if(!ids.length)return {items:[],animated:[],last,total,missing:0,token:''};
    const params=ids.map(id=>['ids[]',id]);
    params.push(['work_category','illustManga'],['is_first_page',n===1?'1':'0']);
    const data=await request('user/'+ctx.author+'/profile/illusts',params,signal);
    if(!data.works || typeof data.works!=='object')throw Error('未获得本页作品信息');
    const rows=ids.map(id=>data.works[id]).filter((w,i)=>w && String(w.id)===ids[i]);
    const parsed=normalize(rows,ctx.author);
    return {...parsed,last,total,missing:ids.length-parsed.items.length-parsed.animated.length,token:ids.join(',')};
  }
  const params=new URLSearchParams(ctx.filters);
  params.set('word',ctx.word);
  params.set('p',String(n));
  const data=await request('search/'+ctx.kind+'/'+encodeURIComponent(ctx.word),params,signal);
  const {rows,last,total}=searchPage(data,n);
  const ids=[...new Set(rows.filter(x=>!x?.isAdContainer&&validId(x?.id)).map(x=>String(x.id)))];
  const parsed=normalize(rows);
  return {...parsed,last,total,token:ids.join(','),missing:ids.length-parsed.items.length-parsed.animated.length};
}
export function pause(ms,signal) {
  return new Promise((resolve,reject)=>{
    signal?.throwIfAborted();
    const cancel=()=>{clearTimeout(timer);reject(new DOMException('已停止','AbortError'));};
    const timer=setTimeout(()=>{signal?.removeEventListener('abort',cancel);resolve();},ms);
    signal?.addEventListener('abort',cancel,{once:true});
  });
}
