// 使用真实保存、回执及目录选择逻辑，只把浏览器的存储和文件接口换成内存对象。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {writeImage} from '../writer.js';
import * as directory from '../directory.js';

const entries=new Map();
const store={
  put(value,key){entries.set(key,value);},
  delete(key){entries.delete(key);},
  get(key){return {result:entries.get(key)};}
};
const db={transaction(){
  const tx={objectStore:()=>store};
  queueMicrotask(()=>tx.oncomplete());
  return tx;
}};
globalThis.indexedDB={open(){
  const request={result:db};
  queueMicrotask(()=>request.onsuccess());
  return request;
}};
const session=new Map();
const tab={id:14};
let closed=false;
globalThis.chrome={
  runtime:{getURL:path=>'chrome-extension://fixture/'+path},
  storage:{
    session:{
      get:async key=>({[key]:structuredClone(session.get(key))}),
      set:async obj=>{for(const [k,v] of Object.entries(obj))session.set(k,structuredClone(v));},
      remove:async keys=>keys.forEach(key=>session.delete(key))
    },
    local:{get:async()=>({preferences:{}})}
  },
  tabs:{
    create:async ({url})=>{tab.url=url;return tab;},
    get:async()=>{if(closed)throw Error('test tab closed');return tab;}
  }
};
const {prepare,finishChoice,retryLocation}=await import('../delivery.js');

const missing=()=>new DOMException('missing','NotFoundError');
class Folder {
  files=new Map();
  dirs=new Map();
  name='fixture';
  async queryPermission(){return 'granted';}
  async isSameEntry(other){return this.files===other.files;}
  async getDirectoryHandle(name,{create}={}){
    if(!this.dirs.has(name)){
      if(!create)throw missing();
      this.dirs.set(name,new Folder());
    }
    return this.dirs.get(name);
  }
  async removeEntry(name){this.files.delete(name);}
  async getFileHandle(name,{create}={}){
    if(!this.files.has(name)){
      if(!create)throw missing();
      const file={
        data:new Blob(),mtime:100,
        async getFile(){
          if(file.fault)throw new DOMException('private-path','NotReadableError');
          return {size:file.data.size,lastModified:file.mtime};
        },
        async isSameEntry(other){return file===other;},
        createWritable:async options=>{
          let staged;
          return {
            write:async data=>{staged=data;this.duringWrite?.(file,options);},
            close:async()=>{file.data=staged;file.mtime++;},
            abort:async()=>{staged=null;}
          };
        }
      };
      this.files.set(name,file);
    }
    return this.files.get(name);
  }
}
const blob=new Blob(['abc']);
function setup(){
  entries.clear();
  session.clear();
  closed=false;
  const root=new Folder();
  entries.set('batch:folder',root);
  const job={id:'job',batch:'folder',filename:'one.jpg'};
  const row={id:job.id,directory:job.batch,bytes:blob.size};
  return {root,job,row};
}
// 旧版本直接将回执字符串当作已完成。保留旧路径，便于对比旧包的误报。
const readReceipt=directory.readReceipt||((j)=>directory.readEntry('receipt:'+j.id));

test('同名空文件不覆盖，两个并发任务分别生成独立副本',async()=>{
  const {root,job}=setup();
  const old=await root.getFileHandle(job.filename,{create:true});
  const results=await Promise.all([writeImage(job,blob),writeImage({...job,id:'two'},blob)]);
  assert.deepEqual(results.map(r=>r.filename),['one (1).jpg','one (2).jpg']);
  assert.equal(old.data.size,0);
});

test('写入途中被其他程序占用的文件不覆盖、不删除，也不登记成功',async()=>{
  const {root,job}=setup();
  root.duringWrite=file=>{file.data=new Blob(['other']);};
  const result=await writeImage(job,blob);
  assert.equal(await root.files.get(job.filename).data.text(),'other');
  assert.equal(result.ok,false);
  assert.equal(entries.has('receipt:job'),false);
});

test('真正的写入失败清理本次空占位，不登记成功',async()=>{
  const {root,job}=setup();
  root.duringWrite=()=>{throw new DOMException('quota','QuotaExceededError');};
  const result=await writeImage(job,blob);
  assert.equal(result.ok,false);
  assert.match(result.error,/空间不足/);
  assert.equal(root.files.size,0);
  assert.equal(entries.has('receipt:job'),false);
});

test('子目录中的有效回执支持恢复，并兼容有已知文件大小的旧版字符串回执',async()=>{
  const {job,row}=setup();
  job.filename='nested/one.jpg';
  assert.equal(await readReceipt(row),undefined);
  assert.equal((await writeImage(job,blob)).ok,true);
  assert.equal(await readReceipt(row),job.filename);
  entries.set('receipt:job',job.filename);
  assert.equal(await readReceipt(row),job.filename);
});

for(const change of ['文件缺失','长度改变','同大小但修改时间变化','切换目录','旧版回执文件已删除']){
  test(change+'时不采信原保存回执',async()=>{
    const {job,row,root}=setup();
    assert.equal((await writeImage(job,blob)).ok,true);
    const file=root.files.get(job.filename);
    if(change==='长度改变')file.data=new Blob(['other']);
    else if(change==='同大小但修改时间变化'){file.data=new Blob(['xyz']);file.mtime++;}
    else if(change==='切换目录'){row.directory='other';entries.set('batch:other',root);}
    else{
      if(change==='旧版回执文件已删除')entries.set('receipt:job',job.filename);
      root.files.clear();
    }
    assert.equal(await readReceipt(row),null);
  });
}

test('暂时读不到文件时提示保留回执，恢复后仍能正确核对',async()=>{
  const {job,row,root}=setup();
  assert.equal((await writeImage(job,blob)).ok,true);
  const file=root.files.get(job.filename);
  file.fault=true;
  await assert.rejects(readReceipt(row),e=>e.keepReceipt===true&&!e.message.includes('private-path'));
  file.fault=false;
  assert.equal(await readReceipt(row),job.filename);
});

async function choose(){
  entries.set('settings',{mode:'ask'});
  const response=await prepare({type:'enqueue',items:[{}]}, {},()=>assert.fail('尚未选择'));
  assert.equal(response.choosing,true);
  const id=tab.url.split('#')[1];
  entries.set('selection:'+id,new Folder());
  return {id};
}

async function chooseRetry({same=true,keepReceipt=true}={}){
  const {job,row,root}=setup();
  assert.equal((await writeImage(job,blob)).ok,true);
  root.queryPermission=async()=>'prompt';
  const response=await retryLocation([{...row,keepReceipt}]);
  assert.equal(response.choosing,true);
  const id=tab.url.split('#')[1];
  const selected=new Folder();
  if(same){
    selected.files=root.files;
    selected.dirs=root.dirs;
  }else{
    // 不同目录也放入同名、同大小、同时间的文件，禁止仅按文件属性判为原件。
    entries.set('batch:other',selected);
    assert.equal((await writeImage({...job,id:'other',batch:'other'},blob)).ok,true);
  }
  entries.set('selection:'+id,selected);
  return {job,row,root,selected,msg:{id}};
}

test('重新授权同一个目录时保留批号，已有回执仍可核对且不重复保存',async()=>{
  const {job,row,selected,msg}=await chooseRetry();
  await finishChoice(msg,{...tab,tab},async request=>{
    assert.equal(request.target.directory,row.directory);
    assert.equal(entries.get('batch:'+row.directory),selected);
    assert.equal(await readReceipt({...row,directory:request.target.directory}),job.filename);
    return {ok:true,count:1};
  });
  assert.equal(selected.files.size,1);
  assert.equal(entries.has('batch:'+msg.id),false);
  assert.equal(session.size,0);
});

test('重试改选另一个目录，不能凭同名同大小的文件复用旧目录回执',async()=>{
  const {row,root,selected,msg}=await chooseRetry({same:false});
  await finishChoice(msg,{...tab,tab},async request=>{
    assert.equal(request.target.directory,msg.id);
    assert.equal(entries.get('batch:'+msg.id),selected);
    assert.equal(await readReceipt({...row,directory:request.target.directory}),null);
    return {ok:true,count:1};
  });
  assert.equal(entries.get('batch:'+row.directory),root);
});

test('同目录重新授权后提交失败，不清除原批次绑定和回执',async()=>{
  const {job,row,msg,selected}=await chooseRetry();
  await assert.rejects(finishChoice(msg,{...tab,tab},async()=>{throw Error('test failure');}),/test failure/);
  assert.equal(entries.get('batch:'+row.directory),selected);
  assert.equal(await readReceipt(row),job.filename);
  assert.equal(entries.has('batch:'+msg.id),false);
  assert.equal(entries.has('last'),false);
});

test('没有待核验回执的失败项重新选择同目录时仍使用新的批号',async()=>{
  const {row,root,msg}=await chooseRetry({keepReceipt:false});
  await finishChoice(msg,{...tab,tab},async request=>{
    assert.equal(request.target.directory,msg.id);
    return {ok:true,count:1};
  });
  assert.equal(entries.get('batch:'+row.directory),root);
});

test('目录选择页打开即关闭时清理未提交的会话，避免阻塞下次清理',async()=>{
  setup();
  closed=true;
  entries.set('settings',{mode:'ask'});
  await prepare({type:'enqueue',items:[{}]}, {},()=>assert.fail('已关闭')).catch(()=>{});
  assert.equal(session.size,0);
});

test('待确认时启用无痕，提交时不记住目录并按无痕处理',async()=>{
  setup();
  const msg=await choose();
  entries.set('settings',{mode:'ask',privateMode:true});
  const result=await finishChoice(msg,{...tab,tab},async request=>({privateMode:request.target.privateMode,queued:1}));
  assert.equal(result.privateMode,true);
  assert.equal(entries.has('last'),false);
});

test('提交失败时不改写上次成功选择的目录',async()=>{
  setup();
  const old=new Folder();
  entries.set('last',old);
  const msg=await choose();
  await assert.rejects(finishChoice(msg,{...tab,tab},async()=>{throw Error('test failure');}),/test failure/);
  assert.equal(entries.get('last'),old);
  assert.equal(entries.has('batch:'+msg.id),false);
});

test('普通模式成功提交时仍会记住选择的目录',async()=>{
  setup();
  const msg=await choose();
  const selected=entries.get('selection:'+msg.id);
  await finishChoice(msg,{...tab,tab},async()=>({ok:true,queued:1}));
  assert.equal(entries.get('last'),selected);
  assert.equal(session.size,0);
});
