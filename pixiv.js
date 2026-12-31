// 只解析用户列表中的作品编号。原图 URL、顺序、像素一律取自站点分图信息。
const catalog=new Map();
const running=new Map();
const waiting=[];
let inFlight=0,cacheEpoch=0;

function asset(raw) {
  try {
    const u=new URL(raw);
    if (u.protocol!=='https:' || u.username || u.password || u.port || !u.hostname.endsWith('.pximg.net')) return '';
    return u.href;
  } catch { return ''; }
}

async function read(id) {
  const response=await fetch('https://www.pixiv.net/ajax/illust/'+id+'/pages',{
    credentials:'include',referrerPolicy:'no-referrer',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(20000)
  });
  if(response.status===429)throw Object.assign(Error('请求频繁，请稍后重试'),{status:429,retryAfter:Number(response.headers.get('Retry-After'))*1000});
  if(!response.ok) throw new Error(response.status===429?'请求过多，请稍后重试':'分图清单 HTTP '+response.status);
  const data=await response.json().catch(()=>null);
  if(!data || data.error || !Array.isArray(data.body) || !data.body.length) {
    throw new Error('无法取得分图清单，请检查作品访问权限');
  }
  return data.body.map((p,i)=>{
    const links=p?.urls||{};
    const url=asset(links.original);
    const width=Number(p?.width),height=Number(p?.height);
    if (!url || !new URL(url).pathname.includes('/img-original/') ||
        !new URL(url).pathname.split('/').pop().startsWith(id+'_p'+i+'.') ||
        !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || Math.min(width,height)<=0) {
      return {number:i+1,error:'P'+(i+1)+' 缺少可确认的静态原图'};
    }
    return {url,width,height,original:true,hd:true,from:'pixiv',origin:'https://www.pixiv.net',
      alternatives:[],thumb:asset(links.small)||asset(links.regular),preview:asset(links.regular),
      name:id+'_p'+i,number:i+1};
  });
}

async function acquire(urgent) {
  if(inFlight<2) {inFlight++; return;}
  await new Promise(resolve=>urgent?waiting.unshift(resolve):waiting.push(resolve));
}
function unlock() {
  if(waiting.length)waiting.shift()();
  else inFlight--;
}
export function pagesFor(id,urgent=true,refresh=false) {
  if(typeof id!=='string' || !/^[1-9]\d{0,14}$/.test(id)) throw new Error('无效的作品编号');
  const known=catalog.get(id);
  if(!refresh && known && known.until>Date.now()) return Promise.resolve(known.pages);
  if(running.has(id))return running.get(id);
  catalog.delete(id);
  const epoch=cacheEpoch;
  const request=(async()=>{
    await acquire(urgent);
    try {
      const pages=await read(id);
      // 失败页仍逐张报告，下一次请求可立即重读。清理前发出的请求不能写回缓存。
      if(epoch===cacheEpoch&&pages.every(p=>!p.error)){
        if(catalog.size>=60)catalog.delete(catalog.keys().next().value);
        catalog.set(id,{pages,until:Date.now()+120000});
      }
      return pages;
    } catch(e) {
      if(e.name==='TimeoutError') throw new Error('分图清单请求超时，请稍后重试');
      throw e;
    } finally {
      if(epoch===cacheEpoch)running.delete(id);
      setTimeout(unlock,160);
    }
  })();
  running.set(id,request);
  return request;
}

// 详情页只有分图清单没有画师名。列表优先复用已有资料，缺字段时再读一次作品资料。
const knownAuthors=new Map();
export async function resolveNames(info){
  const epoch=cacheEpoch;
  const id=String(info.workId);
  if(!/^[1-9]\d{0,14}$/.test(id))throw Error('作品编号无效');
  const title=String(info.title||'').trim();
  const data={workId:id,owner:String(info.owner||''),userName:String(info.userName||'').trim(),title};
  if(!data.userName&&data.owner)data.userName=knownAuthors.get(data.owner)||'';
  if(data.userName && data.owner && title && title!=='作品 '+id && title!==id)return data;
  try{
    const res=await fetch('https://www.pixiv.net/ajax/illust/'+id+'?lang=zh',{
      credentials:'include',referrerPolicy:'no-referrer',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(10000)
    });
    if(res.ok){
      const result=await res.json();
      const body=result?.body;
      if(body && !result.error && String(body.illustId||body.id)===id){
        const owner=String(body.userId||'');
        if(/^[1-9]\d{0,14}$/.test(owner) && (!data.owner || data.owner===owner)){
          data.owner=owner;
          data.userName=String(body.userName||data.userName).trim();
          data.title=String(body.illustTitle||body.title||title).trim();
          if(epoch===cacheEpoch&&data.userName){
            if(knownAuthors.size>300)knownAuthors.clear();
            knownAuthors.set(owner,data.userName);
          }
        }
      }
    }
  }catch{/* 资料不可用时按编号归档，原图仍走完整校验。 */}
  return data;
}

export function clearPixivCache(){
  cacheEpoch++;
  catalog.clear();
  running.clear();
  knownAuthors.clear();
}
