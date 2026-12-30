// 站点各自退避。仅保留浏览器会话级的节流状态，Alarm 用于唤醒空闲的工作者。
const limits=new Map();
const site=j=>{
  try{return new URL(j.url||j.page).hostname;}
  catch{return 'unknown';}
};
const data=j=>limits.get(site(j))||{until:0,cap:8,streak:0};
const sync=()=>{
  const now=Date.now();
  const rows=[...limits].filter(([,v])=>v.until>now||v.cap<8);
  chrome.storage.session.set({governor:rows}).catch(()=>{});
};
const wake=until=>chrome.alarms.create('cooldown-'+until,{when:until}).catch(()=>{});
export function boot(saved,run){
  for(const [name,value] of saved||[]){
    limits.set(name,value);
    if(value.until>Date.now())wake(value.until);
  }
  chrome.alarms.onAlarm.addListener(a=>{if(a.name.startsWith('cooldown-'))run();});
}
export function cooling(j,now=Date.now()){return Math.max(0,data(j).until-now);}
export function allowed(j,live,all,adaptive){
  const {until,cap}=data(j);
  if(until>Date.now())return false;
  if(!adaptive||cap>=8)return true;
  let n=0;
  for(const id of live)if(site(all.get(id))===site(j))n++;
  return n<cap;
}
export function blocked(j,ms=0){
  const row=data(j);
  row.cap=1;row.streak=0;
  const wait=Math.max(1000,Math.min(86400000,Number(ms)||30000));
  row.until=Math.max(row.until,Date.now()+wait);
  limits.set(site(j),row);
  sync();wake(row.until);
  return row.until;
}
export function health(j,ok,limit){
  const row=data(j);
  if(ok){
    if(row.cap>=8||++row.streak<4)return;
    row.streak=0;
    row.cap=row.cap+1>=limit?8:row.cap+1;
  }else{
    row.streak=0;row.cap=Math.max(1,Math.floor(Math.min(limit,row.cap)/2));
  }
  limits.set(site(j),row);sync();
}
export const resetLimits=()=>limits.clear();
