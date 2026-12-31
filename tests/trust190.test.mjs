// 仅使用模拟 GitHub JSON 和内存 ZIP。禁止真正联网。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {checkRelease,compareRelease,hexDigest,zipDigest} from '../trust.js';
import {Archive} from '../archive.js';

globalThis.fetch=async()=>{throw Error('不可联网');};
const digest='a0'.repeat(32);
const latest={tag_name:'v1.10.0',draft:false,prerelease:false,assets:[
  {name:'image-batch-downloader-1.10.0.zip',state:'uploaded',digest:'sha256:'+digest}
]};
test('更新检查仅向固定地址匿名索取 JSON，不接受远端跳转地址或代码',async t=>{
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    calls.push({url,init});
    return Response.json({...latest,html_url:'https://example.net',body:'<script>bad()</script>'});
  });
  const data=await checkRelease('1.9.0');
  assert.deepEqual(data,{version:'1.10.0',difference:1,digest});
  assert.equal(calls.length,1);
  assert.equal(calls[0].url,'https://api.github.com/repos/Moweiran2/image-batch-downloader/releases/latest');
  const {init}=calls[0];
  assert.equal(init.credentials,'omit');
  assert.equal(init.redirect,'error');
  assert.equal(init.referrerPolicy,'no-referrer');
  assert.equal(init.cache,'no-store');
  assert.equal(init.mode,'cors');
  assert.equal(init.body,undefined);
  assert.equal(init.headers,undefined);
});
test('按版本号逐段比较，拒绝预发布、草稿和非数字标签',()=>{
  assert.equal(compareRelease(latest,'1.11.0').difference,-1);
  assert.equal(compareRelease(latest,'1.10.0').difference,0);
  assert.equal(compareRelease(latest,'1.10.0.1').difference,-1);
  for(const extra of [{prerelease:true},{draft:true},{tag_name:'v1.10.0-alpha'},{tag_name:'<script>'},{tag_name:'1.0.70000'}]){
    assert.throws(()=>compareRelease({...latest,...extra},'1.8.5'));
  }
});
test('只提供唯一且名称匹配的正式 ZIP 校验值',()=>{
  for(const assets of [[],[...latest.assets,...latest.assets],[{...latest.assets[0],state:'open'}],
    [{...latest.assets[0],digest:'md5:'+digest}],[{...latest.assets[0],name:'image-batch-downloader-1.9.0.zip'}]]){
    assert.equal(compareRelease({...latest,assets},'1.9.0').digest,'');
  }
  assert.equal(hexDigest(' SHA256:'+digest.toUpperCase()+' '),digest);
  assert.equal(hexDigest(digest+'0'),'');
  assert.equal(hexDigest('x'.repeat(64)),'');
  assert.equal(hexDigest(null),'');
});
test('拒绝异常、非 JSON 及超限响应',async t=>{
  const replies=[new Response(null,{status:429}),new Response('<html>'),
    Response.json(latest,{headers:{'Content-Length':'1048577'}}),Response.json({body:' '.repeat(1048577)})];
  t.mock.method(globalThis,'fetch',async()=>replies.shift());
  for(let n=0;n<4;n++)await assert.rejects(checkRelease('1.9.0'));
});
test('本机 ZIP 哈希与 Node 一致，拒绝伪 ZIP 和过大文件',async()=>{
  const pack=new Archive();
  await pack.add('manifest.json',new Blob(['{"version":"1.9.0"}']));
  const file=new File([pack.file()],'image-batch-downloader-1.9.0.zip');
  const expected=createHash('sha256').update(Buffer.from(await file.arrayBuffer())).digest('hex');
  assert.equal(await zipDigest(file),expected);
  await assert.rejects(zipDigest(new File(['<html>'],'file.zip')),/ZIP/);
  await assert.rejects(zipDigest({size:64*1024*1024+1,name:'too-big.zip'}),/64 MiB/);
});
test('隐私页面没有自动检查、持久化写入、动态页面地址或远程资源',async()=>{
  const js=await readFile(new URL('../trust.js',import.meta.url),'utf8');
  const html=await readFile(new URL('../trust.html',import.meta.url),'utf8');
  assert.equal(js.match(/\bfetch\(/g)?.length,1);
  assert.equal(js.match(/\bcheckRelease\(/g)?.length,2);
  assert.match(js,/\$\('check'\)\.onclick=async\(\)=>\{[^]*?await checkRelease\(manifest\.version\)/);
  assert.doesNotMatch(js,/innerHTML|eval\(|permissions\.request|storage\.\w+\.set\(|sendBeacon|XMLHttpRequest/);
  assert.doesNotMatch(html,/(?:src|href)="https?:/i);
  assert.match(html,/connect-src 'self' https:\/\/api\.github\.com;/);
});
