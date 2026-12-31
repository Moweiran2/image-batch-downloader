// 生产模块自行处理清理、订阅和权限变更。用本地替身精确控制旧操作完成的时机。
import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';

function storage(data = {}) {
  return {
    data,
    async get(keys) {
      const names = keys == null ? Object.keys(data) : [keys].flat();
      return structuredClone(Object.fromEntries(names.filter(k=>k in data).map(k=>[k,data[k]])));
    },
    async set(patch) { Object.assign(data,structuredClone(patch)); },
    async remove(keys) { for (const k of [keys].flat()) delete data[k]; },
    async getKeys() { return Object.keys(data); }
  };
}
function gate() {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  return {ready:entered.promise, release:resume.resolve, async hold(){ entered.resolve(); await resume.promise; }};
}

async function fixture(t) {
  const watch = 'pixivWatchV1', alarm = 'pixiv-public-latest';
  const item = {id:'123',last:'456',days:1,next:Date.now()+600000,unread:true};
  const local = storage({[watch]:[item]}), session = storage();
  const alarms = new Set([alarm]);
  const env = {local,session,watch,alarm,alarms,requests:[],privateMode:false};
  const events = {addListener(){}};
  const replace = (obj,key,value)=>{
    const before = Object.getOwnPropertyDescriptor(obj,key);
    Object.defineProperty(obj,key,{configurable:true,value});
    t.after(()=>before ? Object.defineProperty(obj,key,before) : Reflect.deleteProperty(obj,key));
  };
  replace(globalThis,'chrome',{
    storage:{local,session,onChanged:events},
    permissions:{onRemoved:{addListener(fn){ env.revoke=fn; }}},
    alarms:{
      onAlarm:events,
      async get(){ if(env.timerGate)await env.timerGate.hold(); },
      async create(name){ alarms.add(name); },
      async clear(name){ return alarms.delete(name); }
    }
  });
  const queue = new Map();
  replace(navigator,'locks',{request(name,fn){
    const next = (queue.get(name)||Promise.resolve()).then(fn,fn);
    queue.set(name,next);
    return next;
  }});
  env.idle = async()=>{ await tick(); await Promise.all(queue.values()); await tick(); };
  // 目录数据库仅接收“读取设置”和“清除上次目录”两种调用。
  replace(globalThis,'indexedDB',{open(){
    const req = {result:{transaction(){
      const tx = {objectStore(){return {
        get(key){
          assert.equal(key,'settings');
          const result = {privateMode:env.privateMode};
          const waiting=env.readGate;
          env.readGate=null;
          queueMicrotask(async()=>{ if(waiting)await waiting.hold(); tx.oncomplete(); });
          return {result};
        },
        delete(key){ assert.equal(key,'last'); queueMicrotask(()=>tx.oncomplete()); }
      }; }};
      return tx;
    }}};
    queueMicrotask(()=>req.onsuccess());
    return req;
  }});
  t.mock.method(globalThis,'fetch',async (_url,opts)=>{
    env.requests.push({credentials:opts.credentials,redirect:opts.redirect});
    if(env.networkGate)await env.networkGate.hold();
    return Response.json({body:{illusts:{'789':{}}}});
  });
  // 每例结束后关闭这个模拟连接，下一例的生产模块会重新打开。
  const open = indexedDB.open;
  indexedDB.open = (...args)=>{
    const db=open(...args);
    t.after(()=>db.result.onclose?.());
    return db;
  };
  const privacy = await import('../privacy.js?test='+encodeURIComponent(t.name));
  const watcher = await import('../pixiv-watch.js');
  return Object.assign(env,privacy,watcher);
}

test('清理与正在写入的画师已读标记交错，旧订阅不能重新出现',async t=>{
  const f=await fixture(t);
  const blocked=f.readGate=gate();
  const mark=f.markWatchRead('123');
  await blocked.ready;
  const clear=f.clearActivity();
  await tick();
  blocked.release();
  await Promise.all([clear,mark]);
  assert.deepEqual(await f.listWatch(),[]);
  assert.equal(f.alarms.has(f.alarm),false);
});

test('清理后才返回的订阅请求不能重新登记画师，新操作仍能主动订阅',async t=>{
  const f=await fixture(t);
  const blocked=f.networkGate=gate();
  const adding=f.addWatch('777',1);
  await blocked.ready;
  await f.clearActivity();
  blocked.release();
  await adding.catch(e=>assert.match(e.message,/清理|设置|取消/));
  assert.deepEqual(await f.listWatch(),[]);
  await f.addWatch('888',1);
  assert.deepEqual((await f.listWatch()).map(row=>row.id),['888']);
  assert.equal(f.requests.length,2);
  for(const r of f.requests)assert.deepEqual(r,{credentials:'omit',redirect:'error'});
});

test('清理后，已读完旧订阅的排期操作不能重新设置提醒定时器',async t=>{
  const f=await fixture(t);
  const blocked=f.timerGate=gate();
  f.alarms.clear();
  f.initPixivWatch();
  await blocked.ready;
  const clear=f.clearActivity();
  await tick();
  blocked.release();
  await clear;
  await f.idle();
  assert.deepEqual(await f.listWatch(),[]);
  assert.equal(f.alarms.has(f.alarm),false);
});

test('保存目录待确认时，清理预检必须拒绝且不改动会话、订阅与定时器',async t=>{
  const f=await fixture(t);
  await f.session.set({'choice:pending':{},signedOrigin:'https://media.test'});
  await assert.rejects(f.assertCanClearActivity(),/待确认/);
  await assert.rejects(f.clearActivity(),/待确认/);
  assert.equal((await f.listWatch()).length,1);
  assert.equal(f.alarms.has(f.alarm),true);
  assert.equal(f.session.data.signedOrigin,'https://media.test');
});

test('撤销覆盖当前登录例外的整站授权后，重新授权前清除该例外',async t=>{
  const f=await fixture(t);
  await f.session.set({signedOrigin:'https://cdn.media.test'});
  f.revoke({origins:['https://*.other.test/*']});
  await tick();
  assert.equal(f.session.data.signedOrigin,'https://cdn.media.test');
  f.revoke({origins:['https://*.media.test/*']});
  await tick();
  assert.equal(f.session.data.signedOrigin,undefined);
});

test('订阅中途启用无痕再退出，不恢复旧订阅，也不登记过期请求',async t=>{
  const f=await fixture(t);
  const blocked=f.networkGate=gate();
  const adding=f.addWatch('777',7);
  await blocked.ready;
  f.privateMode=true;
  await f.local.set({locationRevision:'private'});
  await f.clearWatches();
  await assert.rejects(f.addWatch('888',1),/无痕/);
  assert.equal(f.requests.length,1);
  f.privateMode=false;
  await f.local.set({locationRevision:'ordinary'});
  blocked.release();
  await adding.catch(e=>assert.match(e.message,/清理|设置|取消/));
  assert.deepEqual(await f.listWatch(),[]);
  assert.equal(f.alarms.has(f.alarm),false);
});
