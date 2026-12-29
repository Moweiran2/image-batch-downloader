import {imagePolicy} from './network.js';
import {writeImage} from './writer.js';
// 全部网络内容先检查，再创建短期下载地址。抓取阶段用流量上限和超时保护。
const LIMIT = 64 * 1024 * 1024;
const held = new Map();
const types = {
  jpg:'image/jpeg', png:'image/png', webp:'image/webp', avif:'image/avif',
  gif:'image/gif', bmp:'image/bmp', ico:'image/x-icon', svg:'image/svg+xml',
  tiff:'image/tiff'
};
const invalid = message => Object.assign(new Error(message), { retryable:false });

function identify(buf) {
  const b = new Uint8Array(buf, 0, Math.min(64, buf.byteLength));
  const header = String.fromCharCode(...b);
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
  if (header.startsWith('\xff\xd8\xff')) return 'jpg';
  if (/^GIF8[79]a/.test(header)) return 'gif';
  if (header.startsWith('RIFF') && header.slice(8,12) === 'WEBP') return 'webp';
  if (header.slice(4,8) === 'ftyp' && /avif|avis/.test(header)) return 'avif';
  if (header.startsWith('BM')) return 'bmp';
  if (header.startsWith('\0\0\x01\0')) return 'ico';
  if (/^(II\x2a\0|MM\0\x2a)/.test(header) && buf.byteLength >= 16) {
    const data = new DataView(buf);
    const le = b[0] === 73;
    const offset = data.getUint32(4,le);
    if (offset >= 8 && offset + 2 < buf.byteLength) {
      const count = data.getUint16(offset,le);
      if (count && offset+6+count*12 <= buf.byteLength) return 'tiff';
    }
  }
  if (header.replace(/^\xef\xbb\xbf/, '').trimStart().startsWith('<')) {
    const source = new TextDecoder().decode(buf);
    if (/<!(?:DOCTYPE|ENTITY)\b/i.test(source)) throw invalid('不支持含外部声明的 SVG');
    const doc = new DOMParser().parseFromString(source,'image/svg+xml');
    const root = doc.documentElement;
    if (root.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') throw invalid('返回了网页或无效的 SVG');
    for (const node of [root,...root.querySelectorAll('*')]) {
      if (['script','foreignobject','iframe','set','animate','animatetransform','animatemotion'].includes(node.localName.toLowerCase())
          || [...node.attributes].some(a => /^on/i.test(a.localName) || /^\s*javascript:/i.test(a.value))) {
        throw invalid('跳过包含活动内容的 SVG');
      }
    }
    return 'svg';
  }
  throw invalid('内容不是支持的图片格式');
}

async function readImage(resp, controller, expected) {
  if (!resp.ok) throw Object.assign(new Error('HTTP ' + resp.status),
    {retryable: [408,429,500,502,503,504].includes(resp.status)});
  const mime = resp.headers.get('content-type') || '';
  if (/html|json/i.test(mime)) throw invalid('服务器返回了网页或 JSON');
  if (+resp.headers.get('content-length') > LIMIT) throw invalid('图片超过 64 MiB');
  if (!resp.body) throw invalid('图片内容为空');
  const reader = resp.body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const {value,done} = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > LIMIT) { controller.abort(); throw invalid('图片超过 64 MiB'); }
    chunks.push(value);
  }
  if (!n) throw invalid('图片内容为空');
  const buf = await new Blob(chunks).arrayBuffer();
  chunks.length = 0;
  const ext = identify(buf);
  if (expected && ['tiff','svg'].includes(ext)) throw invalid('无法校验原图像素，跳过保存');
  const blob = new Blob([buf], {type:types[ext]});
  const url = URL.createObjectURL(blob);
  try {
    if (ext !== 'tiff' && ext !== 'svg') {
      // 无界面文档没有可见渲染帧，直接从 Blob 解码，避免等待 img.decode()。
      let timeout;
      try {
        const bitmap=await Promise.race([
          expected ? createImageBitmap(blob) : createImageBitmap(blob,{resizeWidth:1,resizeHeight:1}),
          new Promise((_,reject)=>{ timeout=setTimeout(()=>reject(new Error('解码超时')),10000); })
        ]);
        const {width,height}=bitmap;
        bitmap.close();
        if (expected && (width!==expected.width || height!==expected.height)) {
          throw invalid('原图尺寸不符，应为 '+expected.width+'×'+expected.height+'，实际 '+width+'×'+height);
        }
      } catch (e) {
        if (e.retryable===false) throw e;
        throw invalid('图片损坏或浏览器无法解码');
      }
      finally {clearTimeout(timeout);}
    }
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256',buf));
    const digest = Array.from(bytes,v=>v.toString(16).padStart(2,'0')).join('');
    held.set(url,{time:Date.now(),blob});
    return {ok:true, url, ext, digest, bytes:n};
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
}

function release(url) {
  if (held.delete(url)) URL.revokeObjectURL(url);
}
// Worker 异常退出后也释放无人认领的对象。
setInterval(() => {
  for (const [url,{time}] of held) if (Date.now()-time>30*60*1000) release(url);
}, 60000);

async function fetchImage(url,expected,source,authorized) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  try {
    const {credentials}=imagePolicy(url,source,authorized);
    const response=await fetch(url,{method:'GET',signal:controller.signal,credentials,cache:'no-store',redirect:'error',referrerPolicy:'no-referrer'});
    return await readImage(response,controller,expected);
  } catch (e) {
    return {ok:false, error:e.name==='AbortError'?'请求超时':e.name==='TypeError'?'图片请求失败，请核对图源授权或是否存在跳转':e.message, retryable:e.retryable ?? true};
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
chrome.runtime.onMessage.addListener((msg,sender,reply) => {
  if (sender.id !== chrome.runtime.id || msg?.target !== 'offscreen') return false;
  if(sender.url!==chrome.runtime.getURL('background.js') || sender.tab)return false;
  if(msg.type==='write-image'){
    writeImage(msg.job,held.get(msg.url)?.blob).then(reply);
    return true;
  }
  if (msg.type === 'release') { release(msg.url); reply({ok:true}); return false; }
  if (msg.type === 'fetch') { fetchImage(msg.url,msg.expected,msg.source,msg.authorized).then(reply); return true; }
  return false;
});
