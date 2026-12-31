// 仅模拟 Pixiv 返回值。所有请求均由测试拦截，不使用浏览器登录状态。
import test from 'node:test';
import assert from 'node:assert/strict';
import {openList, advance} from '../pager.js';
import {listContext, readList} from '../pixiv-list.js';
import {readPage, source} from '../pixiv-catalog.js';
import {pagesFor, resolveNames, clearPixivCache} from '../pixiv.js';

// 本测试文件由 node --test 单独启动。任何延迟任务即使赶在用例结束后执行也必须离线。
globalThis.fetch = async () => { throw Error('测试用例之外禁止网络请求'); };

const item = {id:'744', userId:'15', title:'示例', pageCount:2, illustType:0};
const hit = data => ({illustManga:{lastPage:3, data}});
const url = 'https://www.pixiv.net/tags/demo/artworks?p=2';
const page = (id,n) => ({
  width:1600+n, height:900,
  urls:{original:'https://i.pximg.net/img-original/'+id+'_p'+n+'.png'}
});

function server(t,...responses) {
  const calls = [];
  const first=Promise.withResolvers();
  calls.started=first.promise;
  t.mock.method(globalThis,'fetch',async (input,init) => {
    const request = new URL(input);
    assert.equal(request.origin,'https://www.pixiv.net');
    assert.equal(init.redirect,'error');
    assert.equal(init.referrerPolicy,'no-referrer');
    calls.push(request);
    first.resolve();
    assert.ok(responses.length, '未预期的请求');
    return Response.json({error:false,body:await responses.shift()});
  });
  return calls;
}

test('图库翻页遇到只有广告的中间页仍能加载下一页的多页作品', async t => {
  const calls = server(t,hit([{isAdContainer:true}]),hit([item]));
  const pager = openList({url},5);
  const items = [];
  await advance(pager,false,10,rows=>items.push(...rows),()=>{});
  assert.equal(pager.error,'');
  assert.deepEqual(calls.map(u=>u.searchParams.get('p')),['2','3']);
  assert.equal(pager.end,true);
  assert.deepEqual(items.map(w=>[w.workId,w.pages]),[['744',2]]);
});

test('图库搜索页暂时空白时保留页码，重试加载原页', async t => {
  const calls = server(t,hit([]),hit([item]));
  const pager = openList({url},5);
  await advance(pager,true,1,()=>{},()=>{});
  assert.equal(pager.end,false);
  assert.equal(pager.next,2);
  assert.match(pager.error,/搜索页/);
  await advance(pager,true,1,()=>{},()=>{});
  assert.equal(pager.next,3);
  assert.deepEqual(calls.map(u=>u.searchParams.get('p')),['2','2']);
});

test('Pixiv 专区搜索返回矛盾空页时报告错误，保留机会重新读取', async t => {
  server(t,{illustManga:{total:90,lastPage:3,data:[]}},hit([item]));
  const ctx = source({type:'search',q:'demo'});
  await assert.rejects(readPage(ctx,2),/搜索页/);
  const result = await readPage(ctx,2);
  assert.equal(result.last,false);
  assert.equal(result.items[0].pages,2);
});

test('搜索无结果且未声明后页时可正常结束', async t => {
  const empty = {illustManga:{total:0,data:[]}};
  server(t,empty,empty);
  const ctx = source({type:'search',q:'demo'});
  assert.equal((await readPage(ctx,1)).last,true);
  assert.equal((await readList(listContext(url),1)).last,1);
});

test('从清单中排除不可访问的作品，统计跳过数量且不把动图当作静态作品', async t => {
  server(t,hit([item,{...item,id:'745',isDeleted:true},{...item,id:'746',isUnavailable:true},
    {...item,id:'747',isMasked:true},{...item,id:'748',illustType:2}]));
  const result = await readList(listContext(url),2);
  assert.deepEqual(result.items.map(w=>w.workId),['744']);
  assert.deepEqual(result.animated,['748']);
  assert.equal(result.missing,3);
});

test('分图原图缺失时不缓存失败结果，下一次能重新获取整部作品', async t => {
  clearPixivCache();
  const id='884';
  const calls = server(t,[page(id,0),{urls:{}}],[page(id,0),page(id,1)]);
  const partial = await pagesFor(id);
  assert.match(partial[1].error,/缺少/);
  const complete = await pagesFor(id);
  assert.deepEqual(complete.map(r=>r.url),[page(id,0).urls.original,page(id,1).urls.original]);
  assert.deepEqual(await pagesFor(id),complete);
  assert.equal(calls.length,2);
});

test('清理后迟到的旧分图响应不能重新填充缓存', async t => {
  clearPixivCache();
  const id='991';
  const hold=Promise.withResolvers();
  const calls=server(t,hold.promise,[page(id,0),page(id,1)]);
  const old=pagesFor(id);
  await calls.started;
  assert.equal(calls.length,1);
  clearPixivCache();
  hold.resolve([page(id,0)]);
  await old;
  const current=await pagesFor(id);
  assert.equal(current.length,2);
  assert.equal(calls.length,2);
});

test('迟到的作者资料不能恢复已清理的作者名缓存', async t => {
  clearPixivCache();
  const hold=Promise.withResolvers();
  const calls=server(t,hold.promise,{illustId:'993',userId:'15',userName:'新资料'});
  const old=resolveNames({workId:'992',owner:'15',title:'旧作品'});
  clearPixivCache();
  hold.resolve({illustId:'992',userId:'15',userName:'旧资料'});
  await old;
  const current=await resolveNames({workId:'993',owner:'15',title:'另一部作品'});
  assert.equal(current.userName,'新资料');
  assert.equal(calls.length,2);
});

test('图库重复返回同一页时仍会停在该页，不会继续请求', async t => {
  const calls=server(t,hit([item]));
  const pager=openList({url},5);
  pager.tokens.add(item.id);
  await advance(pager,true,10,()=>assert.fail('重复页不应进入图库'),()=>{});
  assert.match(pager.error,/重复/);
  assert.equal(pager.next,2);
  assert.equal(pager.end,false);
  assert.equal(calls.length,1);
});

test('原图清单页码错误时不拼接猜测地址，重新获取有效清单后才允许下载', async t => {
  clearPixivCache();
  const id='994';
  const calls=server(t,[page(id,0),page(id,2)],[page(id,0),page(id,1)]);
  const invalid=await pagesFor(id);
  assert.ok(invalid[1].error);
  assert.equal(invalid[1].url,undefined);
  const valid=await pagesFor(id);
  assert.equal(valid[1].url,page(id,1).urls.original);
  assert.equal(calls.length,2);
});
