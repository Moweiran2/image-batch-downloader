import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseBV,listParts,tracks,asset,subtitleText} from '../bili-media.js';
import {canSignIn,imagePolicy} from '../network.js';
import {readFile} from 'node:fs/promises';
import {loadSettings} from '../lib.js';

const bv='BV1zz411AAAA';
test('BV parses IDs only and drops all sharing parameters',()=>{
  assert.equal(parseBV(bv),bv);
  assert.equal(parseBV('https://www.bilibili.com/video/'+bv+'/?tracking=sensitive'),bv);
  for(const host of ['www.bilibili.com.invalid','x@www.bilibili.com','www.bilibili.com:123','example.net'])assert.equal(parseBV('https://'+host+'/video/'+bv),'');
});
test('parts precede series, with identical entries merged',()=>{
  const p={cid:89,page:1,part:'开场',duration:35};
  const rows=listParts({bvid:bv,pages:[p],ugc_season:{sections:[{episodes:[{...p,bvid:bv},{cid:90,bvid:'BV1yy411AAAA',title:'续'}]}]}},bv);
  assert.deepEqual(rows.map(i=>[i.cid,i.source]),[[89,'分 P'],[90,'合集']]);
  assert.throws(()=>listParts({bvid:'BV1yy411AAAA',pages:[p]},bv));
});
test('media, cover and subtitle URLs are scoped to HTTPS service domains',()=>{
  assert.equal(asset('//i0.hdslb.com/bfs/archive/test.jpg','cover'),'https://i0.hdslb.com/bfs/archive/test.jpg');
  for(const u of ['http://127.0.0.1/a.m4s','https://a.bilivideo.com.evil.invalid/a.m4s','https://a.bilivideo.com:8080/a.m4s','https://u:p@a.bilivideo.com/a.m4s','https://www.pixiv.net/a.m4s','https://video.twimg.com/a.m4s','https://a.bilivideo.com/a.html'])assert.equal(asset(u,'media'),'');
  assert.equal(asset('https://a.bilivideo.com/a.m4s','subtitle'),'');
});
test('an available CDN backup is considered only when listed for the same clear track',()=>{
  const row={baseUrl:'https://bad.invalid/a.m4s',height:540,codecs:'avc1.640',bandwidth:500000,backup_url:['//a.bilivideo.com/b.m4s']};
  const result=tracks({dash:{video:[row,{...row,drm:true},{...row,codecs:'unknown'}]}});
  assert.deepEqual(result.video.map(i=>i.url),['https://a.bilivideo.com/b.m4s']);
  assert.throws(()=>tracks({is_drm:true,dash:{video:[row]}}));
});
test('subtitles are serialized as local text with validated intervals',()=>{
  assert.match(subtitleText({body:[{from:0,to:3661.05,content:'测试字幕'}]}),/00:00:00,000 --> 01:01:01,050\r\n测试字幕/);
  assert.throws(()=>subtitleText({body:[{from:1,to:0,content:'x'}]}));
});
test('no cookies, wildcard host requirement, page listeners or remote script in release manifest',async()=>{
  const m=JSON.parse(await readFile(new URL('../manifest.json',import.meta.url)));
  assert.deepEqual(m.host_permissions,['https://www.pixiv.net/*','https://*.pximg.net/*']);
  assert(!m.content_scripts&&!m.externally_connectable);
  assert(![...m.permissions,...m.optional_permissions||[]].some(p=>['cookies','webRequest','debugger','tabs'].includes(p)));
  assert.match(m.content_security_policy.extension_pages,/script-src 'self';/);
});
test('login exception cannot attach to any Pixiv or X platform or CDN subdomain',()=>{
  for(const h of ['x.com','mobile.x.com','api.x.com','pbs.twimg.com','video.twimg.com','platform.twitter.com','www.pixiv.net','i.pximg.net','pixiv.me']){
    const origin='https://'+h;
    assert.equal(canSignIn(origin),false);
    if(!['x.com','mobile.x.com','platform.twitter.com'].includes(h))assert.equal(imagePolicy(origin+'/a',origin,origin).credentials,'omit');
  }
  assert.equal(imagePolicy('https://i.pximg.net/image.jpg','https://www.pixiv.net','https://www.pixiv.net').credentials,'omit');
  assert.deepEqual(imagePolicy('https://pbs.twimg.com/media/a','https://x.com','https://x.com'),{credentials:'omit',referrer:''});
  assert.throws(()=>imagePolicy('https://example.org/a','https://x.com','https://x.com'));
});
test('imported preferences cannot set arbitrary language, retention or speed',async t=>{
  const prior=globalThis.chrome;
  t.after(()=>{globalThis.chrome=prior;});
  const preferences={streamHeight:9999,audioLanguage:'../../',historyDays:2,rateKiB:9999999};
  globalThis.chrome={storage:{local:{get:async()=>({preferences})}}};
  const s=await loadSettings();assert.equal(s.streamHeight,0);assert.equal(s.audioLanguage,'');assert.equal(s.historyDays,0);assert.equal(s.rateKiB,102400);
  assert.equal(s.historyEnabled,false);assert.equal(s.resumeEnabled,false);
});
