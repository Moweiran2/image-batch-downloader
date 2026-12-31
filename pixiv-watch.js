// 只对用户主动添加的公开作者启用。定时请求不携带登录状态，不传作者名和浏览记录。
import {loadLocation} from './directory.js';
import {publicLatest} from './pixiv-catalog.js';
import {idOk,pause} from './pixiv-list.js';
export const watchKey='pixivWatchV1';
const alarm='pixiv-public-latest',day=86400000;
const serial=fn=>navigator.locks.request(watchKey,fn);
export async function listWatch(){
  const raw=(await chrome.storage.local.get(watchKey))[watchKey];
  return Array.isArray(raw)?raw.filter(w=>idOk(w?.id)&&idOk(w.last)&&[1,7].includes(w.days)&&Number.isFinite(w.next)).slice(0,30):[];
}
async function save(rows){
  if(!rows.length|| (await loadLocation()).privateMode)await chrome.storage.local.remove(watchKey);
  else await chrome.storage.local.set({[watchKey]:rows});
}
// 订阅写入、定时器排期和清理共用同一把锁，跨工作台和后台也按顺序生效。
export const clearWatches=()=>serial(async()=>{
  await chrome.storage.local.remove(watchKey);
  await chrome.alarms?.clear(alarm);
});
export async function addWatch(id,days,signal){
  if(!chrome.alarms)throw Error('当前浏览器不支持定时检查');
  if(!idOk(id)||![1,7].includes(days))throw Error('画师或周期无效');
  const revision=()=>chrome.storage.local.get(['clearedAt','locationRevision']);
  const start=await revision();
  if((await loadLocation()).privateMode)throw Error('无痕模式下不可订阅');
  const latest=await publicLatest(id,signal);
  return serial(async()=>{
    // 等待站点时不占锁，清理或切换隐私设置后不能提交原先的订阅。
    const current=await revision();
    if(start.clearedAt!==current.clearedAt||start.locationRevision!==current.locationRevision)
      throw Error('记录已清理或设置已改变，已取消本次订阅');
    const rows=(await listWatch()).filter(w=>w.id!==id);
    if(rows.length>=30)throw Error('最多订阅 30 位画师');
    signal?.throwIfAborted();
    rows.unshift({id,days,last:latest,next:Date.now()+days*day});
    await save(rows);
  });
}
export const removeWatch=id=>serial(async()=>save((await listWatch()).filter(w=>w.id!==id)));
export const markWatchRead=id=>serial(async()=>save((await listWatch()).map(w=>w.id===id?{...w,unread:false}:w)));
let polling;
export async function checkWatch(manual=false,signal){
  if(polling)return polling;
  polling=(async()=>{
    if((await loadLocation()).privateMode)return;
    const rows=await listWatch();
    for(const w of rows){
      if(!manual&&Date.now()<w.next)continue;
      if((await loadLocation()).privateMode||!(await listWatch()).some(v=>v.id===w.id))return;
      let latest,failed=false;
      try{latest=await publicLatest(w.id,signal);}
      catch{signal?.throwIfAborted();failed=true;}
      await serial(async()=>{
        // 网络等待期间可能已经清除了历史，绝不恢复刚才读出的旧列表。
        const current=await listWatch(),row=current.find(v=>v.id===w.id&&v.next===w.next);
        if(!row)return;
        if(Number(latest)>Number(row.last)){row.last=latest;row.unread=true;}
        row.failed=failed;
        row.next=Date.now()+row.days*day;
        await save(current);
      });
      if(failed)break;
      if(w!==rows.at(-1))await pause(850,signal);
    }
  })().finally(()=>{polling=null;});
  return polling;
}
export function initPixivWatch(){
  if(!chrome.alarms?.onAlarm)return;
  async function schedule(){
    const rows=await listWatch();
    if((await loadLocation()).privateMode){
      if(rows.length)await chrome.storage.local.remove(watchKey);
      return chrome.alarms.clear(alarm);
    }
    if(!rows.length)return chrome.alarms.clear(alarm);
    const when=Math.max(Date.now()+60000,Math.min(...rows.map(w=>w.next)));
    const existing=await chrome.alarms.get(alarm);
    if(!existing||Math.abs(when-existing.scheduledTime)>60000)await chrome.alarms.create(alarm,{when});
  }
  const sync=()=>serial(schedule).catch(()=>{});
  chrome.storage.onChanged.addListener((changes,area)=>{
    if(area==='local'&&(changes[watchKey]||changes.locationRevision))sync();
  });
  chrome.alarms.onAlarm.addListener(event=>{
    if(event.name===alarm)checkWatch().catch(()=>{}).finally(sync);
  });
  sync();
}
