// request 必须保留在用户点击中。初始权限和偏好尚未读完时，不猜测哪些授权是新的。
const local=chrome.storage.local,session=chrome.storage.session;
let temporary=false,existing,revision=0;
async function refresh(){
  const id=++revision;
  existing=undefined;
  const [p,{preferences}]=await Promise.all([chrome.permissions.getAll(),local.get('preferences')]);
  if(id!==revision)return;
  existing=new Set(p.origins||[]);
  temporary=preferences?.temporarySites===true;
}
const reload=()=>refresh().catch(()=>{});
reload();
chrome.permissions.onAdded?.addListener(reload);
chrome.permissions.onRemoved?.addListener(reload);
chrome.storage.onChanged.addListener((c,a)=>{
  if(a==='local'&&c.preferences)reload();
});

function eligible(origin){
  try{
    const u=new URL(origin);
    return u.protocol==='https:'&&origin==='https://'+u.hostname+'/*'&&!u.hostname.includes('*')&&
      u.hostname!=='www.pixiv.net'&&u.hostname!=='pximg.net'&&!u.hostname.endsWith('.pximg.net');
  }catch{return false;}
}
function alreadyGranted(origin){
  if(existing.has(origin)||existing.has('<all_urls>'))return true;
  const {protocol,hostname}=new URL(origin);
  return [...existing].some(rule=>{
    const [scheme,host]=rule.split('://');
    if(scheme!=='*'&&scheme+':'!==protocol)return false;
    const h=host?.split('/')[0];
    return h==='*'||h===hostname||h?.startsWith('*.')&&(hostname===h.slice(2)||hostname.endsWith(h.slice(1)));
  });
}

export async function grantSites({origins}){
  if(!existing){reload();throw Error('授权状态尚未就绪，请稍后重试');}
  const fresh=temporary?[...new Set(origins.filter(o=>!alreadyGranted(o)))]:[];
  if(!fresh.every(eligible))throw Error('只能临时授权具体的 HTTPS 站点');
  const ok=await chrome.permissions.request({origins});
  if(ok&&fresh.length){
    try{
      const r=await chrome.runtime.sendMessage({type:'temporary-grants',origins:fresh});
      if(!r?.ok)throw Error('未能标记临时授权');
    }catch(e){
      // 后台登记失败时，即使消息通道不可用，也要在当前扩展页完成回滚。
      await sequence(()=>rollback(fresh));
      throw e;
    }
  }
  return ok;
}

// 扩展页的回滚和后台的登记、回收、手动撤销事件共用同一把锁。
const sequence=task=>navigator.locks.request('temporary-grants',task);
export const retryAlarm='retry-temporary-grants';
async function retryLater(){
  try{await chrome.alarms.create(retryAlarm,{delayInMinutes:5});}
  catch{throw Error('临时授权回收未完成，无法安排重试，请在高级设置手动撤销');}
}
export async function grantState(){
  const {temporaryGrants=[]}=await local.get('temporaryGrants');
  const {grantsActive}=await session.get('grantsActive');
  const tracked=new Set(temporaryGrants.filter(eligible));
  // 兼容 1.8.0 的布尔值。新会话只保护本次新授的站点，不能延长旧失败项。
  const current=grantsActive===true?[...tracked]:grantsActive||[];
  return {tracked,active:new Set(current.filter(o=>tracked.has(o)))};
}
async function save({tracked,active}){
  if(active.size)await session.set({grantsActive:[...active]});
  else await session.remove('grantsActive');
  if(tracked.size)await local.set({temporaryGrants:[...tracked]});
  else await local.remove('temporaryGrants');
  if(tracked.size===active.size)await chrome.alarms.clear(retryAlarm).catch(()=>{});
}
async function remember(origins){
  if(!origins.length||!origins.every(eligible))throw Error('只能临时授权具体的 HTTPS 站点');
  if(!await chrome.permissions.contains({origins}))throw Error('授权已失效');
  const state=await grantState();
  for(const o of origins){
    state.tracked.add(o);
    state.active.add(o);
  }
  await save(state);
  return {ok:true};
}

// remove 既可能返回 false，也可能拒绝。只有明确移除或复查已无权限才可取消跟踪。
async function revoked(origin){
  const filter={origins:[origin]};
  try{if(await chrome.permissions.remove(filter)===true)return true;}catch{}
  try{return await chrome.permissions.contains(filter)===false;}catch{return false;}
}
async function rollback(origins){
  const failed=[];
  for(const o of origins)if(!await revoked(o))failed.push(o);
  if(!failed.length)return;
  try{
    const state=await grantState();
    for(const o of failed){
      state.tracked.add(o);
      state.active.delete(o);
    }
    await save(state);
  }catch{throw Error('临时授权未能回滚或记录，请立即在浏览器扩展权限中手动撤销');}
  await retryLater();
  throw Error('临时授权登记失败，未撤销的站点已保留并将重试，请检查高级设置');
}
async function expire(now){
  const state=await grantState();
  if(now&&state.active.size){
    // 先将本轮标为到期。即使中途退出，后台重启也会继续处理。
    await session.remove('grantsActive');
    state.active.clear();
  }
  if(state.tracked.size===state.active.size)return;
  for(const o of state.tracked){
    if(!state.active.has(o)&&await revoked(o))state.tracked.delete(o);
  }
  await save(state);
  if(state.tracked.size>state.active.size){
    throw Error('部分临时授权未能撤销，已保留待回收记录，请稍后重试或在浏览器中检查权限');
  }
}
export const rememberSites=origins=>sequence(()=>remember(origins));
export const expireSites=(now=false)=>sequence(async()=>{
  try{await expire(now);}
  catch(e){await retryLater();throw e;}
});
export const untrackSites=origins=>sequence(async()=>{
  if(!origins?.length)return;
  const state=await grantState();
  const before=state.tracked.size;
  for(const o of origins){
    state.tracked.delete(o);
    state.active.delete(o);
  }
  if(state.tracked.size!==before)await save(state);
});
