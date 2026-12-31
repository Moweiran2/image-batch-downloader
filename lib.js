/**
 * 公共工具：默认设置读写、媒体扩展名推断、下载目录 / 文件名生成。
 * 被 popup、options 以及 background(service worker, type=module) 共同引用。
 */

export const DEFAULTS = {
  // 默认筛选条件（弹出窗初次打开时的最小尺寸）
  minWidth: 0,
  minHeight: 0,
  // 下载
  concurrency: 4,
  retries: 2,
  dedupe: true,
  historyScope: 'global',
  catalogDetails: false,
  naming: '',
  subfolders: '',
  maxVideoMiB: 256,
  streamHeight: 0, audioLanguage: '', rateKiB: 0, historyDays: 0,
  adaptive: true,
  temporarySites: false,
  historyEnabled: false,
  resumeEnabled: false,
  quality: 'hd',
  folderTemplate: '批量图片/{site}/{date}',
  indexPrefix: true,
  // 扫描
  includeBackgrounds: true,
  includeDataUrls: false,
  autoScroll: false,
  autoScrollDelay: 240,
  maxItems: 800,
};

const MEDIA_EXTS = new Set(['mp4', 'webm', 'mov', 'jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'svg', 'ico', 'tif', 'tiff', 'jfif', 'apng']);

const EXT_ALIAS = { jpeg: 'jpg', jfif: 'jpg', tif: 'tiff', apng: 'png', m4v: 'mp4' };

export function normalizeExt(ext) {
  const e = String(ext == null ? '' : ext).toLowerCase().replace(/^\./, '').trim();
  if (!e) return '';
  if (Object.hasOwn(EXT_ALIAS, e)) return EXT_ALIAS[e];
  return MEDIA_EXTS.has(e) ? e : '';
}

/** 从 URL / data URI 推断媒体扩展名，推断不出时返回空字符串 */
export function extFromUrl(url) {
  const s = String(url == null ? '' : url);
  try {
    if (s.startsWith('data:')) {
      const m = /^data:image\/([a-z0-9.+-]+)/i.exec(s);
      return m?.[1] === 'svg+xml' ? 'svg' : normalizeExt(m?.[1]);
    }
    const u = new URL(s);
    const last = decodeURIComponent(u.pathname.split('/').pop() || '');
    const m = /\.([a-z0-9]{2,5})$/i.exec(last);
    if (m) {
      const e = normalizeExt(m[1]);
      if (e) return e;
    }
    const hay = (u.pathname + ' ' + u.search).toLowerCase();
    const hints = [
      ['format=mp4','mp4'], ['format=webm','webm'], ['format=mov','mov'], ['format=apng','png'],
      ['format=webp', 'webp'], ['fm=webp', 'webp'], ['type=webp', 'webp'], ['.webp', 'webp'],
      ['format=jpg', 'jpg'], ['format=jpeg', 'jpg'], ['fm=jpg', 'jpg'],
      ['format=png', 'png'], ['fm=png', 'png'], ['format=gif', 'gif'], ['fm=gif', 'gif'],
    ];
    for (const [needle, e] of hints) {
      if (hay.indexOf(needle) !== -1) return e;
    }
  } catch (err) {
    // 忽略解析失败，走默认值
  }
  return '';
}

/** 清洗文件 / 目录名中不允许或容易出问题的字符 */
export function sanitizePart(value, fallback = 'image', max = 80) {
  let s = String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '');
  if (s.length > max) s = s.slice(0, max).trim();
  s = s.replace(/[\uD800-\uDBFF]$/, '').replace(/[. ]+$/, '');
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s)) s = '_' + s;
  return s || fallback;
}

/** 取 URL 最后一段作为文件名（已去掉扩展名、已清洗） */
export function basenameFromUrl(url) {
  const s = String(url == null ? '' : url);
  if (s.startsWith('data:')) return 'data-image';
  try {
    const u = new URL(s);
    let last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    last = last.replace(/\.[a-z0-9]{2,5}$/i, '');
    return sanitizePart(last, 'image');
  } catch (err) {
    return 'image';
  }
}

export function hostFromUrl(url) {
  try {
    return new URL(String(url)).hostname.replace(/^www\./i, '');
  } catch (err) {
    return '';
  }
}

/** 站点名，用作 {site} 占位符 */
export function siteFromUrl(url) {
  const host = hostFromUrl(url);
  if (!host) return 'site';
  return sanitizePart(host.replace(/[^a-z0-9.-]/gi, '-'), 'site', 60);
}

export function timeParts(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return {
    date: `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`,
    time: `${p(d.getHours())}${p(d.getMinutes())}`,
  };
}

/** 生成下载相对目录（默认下载目录或授权目录下） */
export function buildFolder(template, site, when = timeParts()) {
  const raw = String(template == null ? '' : template).trim() || DEFAULTS.folderTemplate;
  const filled = raw
    .replace(/\{site\}/gi, site || 'site')
    .replace(/\{host\}/gi, site || 'site')
    .replace(/\{date\}/gi, when.date)
    .replace(/\{time\}/gi, when.time);
  const parts = filled
    .split(/[\\/]+/)
    .map((p) => sanitizePart(p, ''))
    .filter((p) => p && p !== '.' && p !== '..');
  return parts.slice(0, 4).join('/');
}

/** 生成 downloads API 使用的相对路径：目录 + 文件名 */
export function interpolate(format,j){
  const index=j.index||1;
  const data={
    name:sanitizePart(j.name,'image',70).replace(/\.[a-z0-9]{2,5}$/i,''),
    author:j.userName||j.authorName||j.owner||j.artistId||'unknown',
    authorId:j.owner||j.artistId||j.authorName||'unknown',
    title:j.title||j.name, id:j.workId||j.pixivId||j.postId||'media',
    index:String(index).padStart(Math.max(3,String(j.total||index).length),'0'),
    page:j.pixivNumber||j.mediaIndex||index, type:j.mediaKind||'image',
    width:j.actualWidth||j.width||0, height:j.actualHeight||j.height||0,
    site:siteFromUrl(j.page), ...timeParts(new Date(j.createdAt||Date.now()))
  };
  return sanitizePart(String(format).replace(/\{(\w+)\}/g,(_,key)=>
    Object.hasOwn(data,key)?sanitizePart(data[key],'-',72):'-'),'media',90);
}
export function jobFolder(j){
  const dirs=(j.folder||'').split('/').filter(Boolean);
  for(const piece of String(j.subfolders||'').split(/[\\/]+/).filter(Boolean).slice(0,3)){
    if(dirs.length>=9)break;
    dirs.push(interpolate(piece,j).slice(0,60).replace(/[\uD800-\uDBFF. ]+$/,'')||'media');
  }
  return dirs.join('/');
}
export function buildFilename(j) {
  const {index = 1, total = 1, name, ext, indexPrefix = true }=j;
  const folder=jobFolder(j);
  if(j.naming)return joinPath(folder,interpolate(j.naming,j)+'.'+(normalizeExt(ext)||'jpg'));
  const pad = Math.max(3, String(total || index || 1).length);
  const prefix = indexPrefix ? `${String(index).padStart(pad, '0')}-` : '';
  // 名字里可能已经带了扩展名（alt 文本、原始文件名），去掉后再拼，避免 "001-a.jpg.jpg"
  const base = sanitizePart(name, 'image', 70).replace(/\.[a-z0-9]{2,5}$/i, '');
  const e = normalizeExt(ext) || 'jpg';
  const file = `${prefix}${base || 'image'}.${e}`;
  return folder ? `${folder}/${file}` : file;
}

function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// 只有本机显式开启才记录历史或未完成任务。旧版同步配置中的同名键不能启用这两项。
const localSwitches=['historyEnabled','resumeEnabled'];
const legacyDefaults={...DEFAULTS};
for(const key of localSwitches)delete legacyDefaults[key];

/** 读取设置并对越界值做兜底 */
export async function loadSettings({requireLocal=false}={}) {
  let stored={},local;
  try {
    local=await chrome.storage.local.get(['preferences',...localSwitches]);
    stored=local.preferences||await chrome.storage.sync.get(legacyDefaults);
  } catch {
    // 决定是否删除历史/断点时不得把读取失败误判为用户关闭了开关。
    if(requireLocal&&!local)throw Error('无法读取本机偏好，已保留历史和断点，请重新加载扩展');
    local??={};
  }
  const s = { ...DEFAULTS, ...stored };
  for(const key of localSwitches)s[key]=local[key]===true;
  s.minWidth = clampInt(s.minWidth, 0, 10000, 0);
  s.minHeight = clampInt(s.minHeight, 0, 10000, 0);
  s.concurrency = clampInt(s.concurrency, 1, 8, 4);
  s.autoScrollDelay = clampInt(s.autoScrollDelay, 60, 2000, 240);
  s.maxItems = clampInt(s.maxItems, 50, 3000, 800);
  for(const k of ['naming','subfolders'])s[k]=typeof s[k]==='string'?s[k].trim().slice(0,120):'';
  s.maxVideoMiB=clampInt(s.maxVideoMiB,32,2048,256);
  s.streamHeight=[480,720,1080,1440,2160].includes(Number(s.streamHeight))?Number(s.streamHeight):0;
  s.audioLanguage=['zh','ja','en','ko','fr','de','es'].includes(s.audioLanguage)?s.audioLanguage:'';
  s.rateKiB=Number(s.rateKiB)>0?clampInt(s.rateKiB,128,102400,0):0;
  s.historyDays=[1,7,30,90].includes(Number(s.historyDays))?Number(s.historyDays):0;
  s.adaptive=s.adaptive!==false;
  s.catalogDetails=s.catalogDetails===true;
  s.temporarySites=s.temporarySites===true;
  if(!['folder','smart','global'].includes(s.historyScope))s.historyScope='global';
  s.retries = clampInt(s.retries, 0, 3, 2);
  s.dedupe = !!s.dedupe;
  if (!['hd', 'strict', 'current', 'all'].includes(s.quality)) s.quality = 'hd';
  s.indexPrefix = !!s.indexPrefix;
  s.includeBackgrounds = !!s.includeBackgrounds;
  s.includeDataUrls = !!s.includeDataUrls;
  s.autoScroll = !!s.autoScroll;
  s.folderTemplate = String(s.folderTemplate || DEFAULTS.folderTemplate).slice(0, 120);
  return s;
}

export async function saveSettings(patch={}) {
  const preferences={...await loadSettings(),...patch};
  const data={preferences};
  for(const key of localSwitches){
    delete preferences[key];
    // 仅更新明确提供的开关，避免修改并发数等设置时覆盖其他页面的隐私选择。
    if(Object.hasOwn(patch,key))data[key]=patch[key]===true;
  }
  await chrome.storage.local.set(data);
  return loadSettings();
}

/** 弹出窗自己的界面状态（筛选条件等），存 local，避免污染同步设置 */
export async function loadUi() {
  try {
    const { ui } = await chrome.storage.local.get({ ui: {} });
    if(!ui || typeof ui!=='object')return {};
    const {search,...safe}=ui;
    if(search!==undefined)await chrome.storage.local.set({ui:safe});
    return safe;
  } catch (err) {
    return {};
  }
}

export async function saveUi(patch) {
  const cur = await loadUi();
  const next = { ...cur, ...patch };
  try {
    delete next.search;
    await chrome.storage.local.set({ ui: next });
  } catch (err) {
    // 存不下就算了，不影响主流程
  }
  return next;
}
export function webUrl(value) {
  try {
    const u = new URL(value);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return '';
    u.hash = '';
    return u.href;
  } catch { return ''; }
}

// 普通目录模板沿用旧版。选择独立文件夹时默认直接写到该文件夹下。
export function baseFolder(settings,location,pageUrl,when=timeParts()){
  return location.mode==='browser'||location.useTemplate ?
    buildFolder(settings.folderTemplate,siteFromUrl(pageUrl),when):'';
}
export function joinPath(...parts){return parts.filter(Boolean).join('/');}
export function pixivPath(base,info){
  const id=String(info.workId||'');
  if(!/^[1-9]\d{0,14}$/.test(id))throw Error('作品编号异常');
  const uid=/^[1-9]\d{0,14}$/.test(info.owner)?String(info.owner):'';
  const clean=(name,max)=>sanitizePart(String(name||'').replace(/[\u202a-\u202e\u2066-\u2069]/g,''),'',max);
  const artist=clean(info.userName,38);
  const title=clean(info.title,54);
  // 保留编号，避免同名画师、同名作品或截断后的名字混入同一目录。
  const person=artist?artist+(uid?' ['+uid+']':''):uid?'画师-'+uid:'未知画师';
  const work=title && title!=='作品 '+id && title!==id ? title+' ['+id+']':'作品-'+id;
  return joinPath(base,person,work);
}
