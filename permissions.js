// 仅回收由本插件明确记为临时的新授权。原来就有的授权不会加入回收清单。
const local=chrome.storage.local,session=chrome.storage.session;
let temporary=false,existing=new Set();
const refresh=async()=>{
  const p=await chrome.permissions.getAll();
  existing=new Set(p.origins||[]);
  temporary=(await local.get('preferences')).preferences?.temporarySites===true;
};
refresh().catch(()=>{});
chrome.permissions.onAdded?.addListener(()=>refresh().catch(()=>{}));
chrome.permissions.onRemoved?.addListener(()=>refresh().catch(()=>{}));
chrome.storage.onChanged.addListener((c,a)=>{
  if(a==='local'&&c.preferences)temporary=c.preferences.newValue?.temporarySites===true;
});
export async function grantSites({origins}){
  const fresh=temporary?origins.filter(o=>!existing.has(o)):[];
  const ok=await chrome.permissions.request({origins});
  if(ok&&fresh.length){
    try{
      const r=await chrome.runtime.sendMessage({type:'temporary-grants',origins:fresh});
      if(!r?.ok)throw Error('未能标记临时授权');
    }catch(e){await chrome.permissions.remove({origins:fresh});throw e;}
  }
  return ok;
}
async function remember(origins){
  const list=origins.filter(o=>{
    try{
      const url=new URL(o);
      return url.protocol==='https:'&&!url.hostname.includes('*')&&o===url.origin+'/*'&&
        url.hostname!=='www.pixiv.net'&&!url.hostname.endsWith('.pximg.net');
    }catch{return false;}
  });
  if(list.length!==origins.length)throw Error('只能临时授权具体的 HTTPS 站点');
  if(!await chrome.permissions.contains({origins:list}))throw Error('授权已失效');
  const {temporaryGrants=[]}=await local.get('temporaryGrants');
  await session.set({grantsActive:true});
  await local.set({temporaryGrants:[...new Set([...temporaryGrants,...list])]});
  return {ok:true};
}
async function expire(now=false){
  if(!now&&(await session.get('grantsActive')).grantsActive)return;
  const {temporaryGrants=[]}=await local.get('temporaryGrants');
  for(const o of temporaryGrants)await chrome.permissions.remove({origins:[o]});
  await local.remove('temporaryGrants');
  await session.remove('grantsActive');
}

let previous=Promise.resolve();
function sequence(task){previous=previous.then(task,task);return previous;}
export const rememberSites=origins=>sequence(()=>remember(origins));
export const expireSites=now=>sequence(()=>expire(now));
export const untrackSites=origins=>sequence(async()=>{
  if(!origins?.length)return;
  const {temporaryGrants=[]}=await local.get('temporaryGrants');
  const remaining=temporaryGrants.filter(o=>!origins.includes(o));
  if(remaining.length===temporaryGrants.length)return;
  if(remaining.length)await local.set({temporaryGrants:remaining});
  else{await local.remove('temporaryGrants');await session.remove('grantsActive');}
});
