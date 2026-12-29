export async function scanPage(opts) {
  const o = Object.assign(
    {
      autoScroll: false,
      scrollDelay: 240,
      includeBackgrounds: true,
      includeDataUrls: false,
      maxItems: 800,
    },
    opts || {}
  );

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const items = [];
  const index = new Map();

  let isTop = true;
  try {
    isTop = window.top === window;
  } catch (err) {
    isTop = false;
  }

  const absolute = (raw) => {
    try {
      return new URL(String(raw).trim(), document.baseURI).href;
    } catch (err) {
      return '';
    }
  };

  const usable = raw => {
    if (!raw || !String(raw).trim() || /^(true|false|null|undefined|#)$/i.test(String(raw).trim())) return '';
    const url=absolute(raw);
    if (/^https?:/i.test(url)) {
      const parsed=new URL(url);
      if (parsed.username || parsed.password) return '';
      if(parsed.protocol==='http:'&&(!['localhost','127.0.0.1'].includes(parsed.hostname)||parsed.origin!==location.origin))return '';
      parsed.hash='';
      return parsed.href;
    }
    return o.includeDataUrls && url.length < 262144 && /^data:image\//i.test(url) ? url : '';
  };
  function parseSet(value) {
    const parts=[];
    const re=/(?:^|,\s*)\s*(\S+?)\s+(\d+(?:\.\d+)?)([wx])\s*(?=,|$)|(?:^|,\s*)\s*([^\s,]+)\s*(?=,|$)/g;
    for (const m of String(value||'').matchAll(re)) {
      const url=usable(m[1]||m[4]);
      if (url) parts.push({url,score:Number(m[2]||1)*(m[3]==='w'?1:1000),w:m[3]==='w'?Number(m[2]):0});
    }
    return parts;
  }
  const limit = Math.max(1, Math.min(3000, parseInt(o.maxItems, 10) || 800));

  // 只按页面已有作品链接收集候选，分图信息在预览或提交时读取。
  const route=location.pathname.replace(/^\/[a-z]{2}(?:-[a-z]+)?\//i,'/');
  const author=/^\/users\/(\d+)(?:\/(?:artworks|illustrations|manga)(?:\/[^/]+)?)?\/?$/.exec(route);
  const search=/^\/tags\/[^/]+(?:\/(?:artworks|illustrations|manga))?\/?$/.test(route) || route==='/search.php';
  if (isTop && o.quality==='hd' && location.origin==='https://www.pixiv.net' && (author||search)) {
    const snapshot=location.href;
    const page={url:snapshot,title:document.title,workList:author?'author':'search',author:author?.[1]||''};
    const found=new Map();
    const thumbUrl=image=>{
      const url=usable(image?.currentSrc || image?.src || image?.getAttribute('data-src'));
      return url && /^https:\/\/[\w.-]+\.pximg\.net\//i.test(url) ? url : '';
    };
    const collect=()=>{
      for(const a of document.querySelectorAll('a[href*="/artworks/"]')){
        if(a.origin!==location.origin) continue;
        const id=a.pathname.match(/\/artworks\/(\d+)\/?$/)?.[1];
        if (!id || a.closest('nav,footer,aside,[role=dialog]')) continue;
        const img=a.querySelector('img');
        const card=a.closest('li,figure,article');
        // 排除词条头图、正文链接、推荐标签等。懒加载的占位卡可能暂时没有 img。
        if(a.dataset.ga4Label!=='thumbnail_link' && !(img && card)) continue;
        const userLink=card?.querySelector('a[href*="/users/"]');
        const owner=a.dataset.gtmUserId||userLink?.pathname.match(/\/users\/(\d+)/)?.[1]||'';
        if(author && owner!==page.author) continue;
        const thumb=thumbUrl(img);
        const prev=found.get(id);
        if(prev){
          if(thumb && !prev.thumb) prev.thumb=thumb;
          continue;
        }
        const title=Array.from(card?.querySelectorAll('a[href*="/artworks/"]')||[])
          .find(b=>b!==a && b.pathname===a.pathname && b.textContent.trim())?.textContent.trim();
        const name=(title || img?.alt || '作品 '+id).slice(0,110);
        const userName=(userLink?.textContent.trim() || (author ? document.querySelector('h1')?.textContent.trim() : '') || '').slice(0,50);
        const label=a.innerText.trim();
        const pages=/^\d{1,4}$/.test(label) ? Math.max(1,Number(label)) : 1;
        found.set(id,{workId:id,name,owner,userName,pages,thumb,origin:location.origin,
          url:'https://www.pixiv.net/artworks/'+id,from:'pixiv-work'});
      }
    };
    // 单页导航可能比列表渲染先完成。
    for(let i=0;i<20;i++){
      collect();
      if (found.size) break;
      await sleep(200);
    }
    if (found.size) {await sleep(200);collect();}
    if(o.autoScroll) {
      const y0=scrollY;
      const step=Math.max(320,Math.round(innerHeight*.82));
      const end=Math.min(document.documentElement.scrollHeight,80*step);
      try {
        for(let y=0;y<end && found.size<=limit && location.href===snapshot;y+=step){
          window.scrollTo(0,y);
          await sleep(Math.max(60,o.scrollDelay));
          collect();
        }
      } finally { if(location.href===snapshot) window.scrollTo(0,y0); }
    }
    if (snapshot!==location.href) {
      found.clear();
      page.problem='当前页面已切换，请重新扫描。';
    } else if (!found.size) {
      page.problem='未找到可用作品卡片。请等列表加载后刷新，或检查登录状态和页面访问权限。';
    }
    return {frame:'top',page,items:[...found.values()].slice(0,limit),total:found.size,limited:found.size>limit};
  }

  // 作品页的 DOM 通常只包含第 1 张缩图。只读取当前作品的同源分图清单。
  // 用页面明确给出的地址和尺寸，不从缩略图路径猜图，也不把推荐区当作作品。
  const art = isTop && o.quality==='hd' && location.origin==='https://www.pixiv.net'
    && /^\/(?:[a-z]{2}(?:-[a-z]+)?\/)?artworks\/(\d+)\/?$/i.exec(location.pathname);
  if (art) {
    const id = art[1];
    const snapshot = location.pathname;
    const page = {url:location.href,title:document.title,artwork:id};
    const result = {frame:'top',page,items:[],total:0,limited:false};
    const asset = raw => {
      if (!raw) return '';
      try {
        const u=new URL(raw);
        if (u.protocol!=='https:' || u.username || u.password || u.port || !u.hostname.endsWith('.pximg.net')) return '';
        return u.href;
      } catch { return ''; }
    };
    try {
      const response=await fetch('https://www.pixiv.net/ajax/illust/'+id+'/pages',{
        credentials:'same-origin',cache:'no-store',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(18000),redirect:'error'
      });
      if (!response.ok) throw new Error('HTTP '+response.status);
      const data=await response.json();
      if (location.pathname!==snapshot) throw new Error('作品页已切换，请重新扫描');
      if (data.error || !Array.isArray(data.body) || !data.body.length) throw new Error('未获得当前作品的分图信息');
      result.total=data.body.length;
      page.pageCount=result.total;
      for (const [i,row] of data.body.entries()) {
        const urls=row?.urls||{};
        const url=asset(urls.original);
        const width=Number(row?.width), height=Number(row?.height);
        if (!url || !new URL(url).pathname.includes('/img-original/') ||
            !new URL(url).pathname.split('/').pop().startsWith(id+'_p'+i+'.') ||
            !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width<=0 || height<=0) continue;
        if (result.items.length>=limit) {result.limited=true;break;}
        result.items.push({url,width,height,original:true,hd:true,from:'pixiv',
          thumb:asset(urls.small)||asset(urls.regular), preview:asset(urls.regular),
          name:id+'_p'+i, number:i+1, origin:location.origin, alternatives:[]});
      }
      if (!result.items.length) throw new Error('当前作品未提供可确认的静态原图');
      if (result.items.length<result.total && !result.limited) page.incomplete=true;
    } catch (e) {
      page.problem=(e.name==='TimeoutError'?'访问超时':e.message)+'。请检查网络和作品访问权限，必要时在原网页登录后重新扫描。';
    }
    return result;
  }

  let limited=false, dataBytes=0;
  const add = (raw, meta) => {
    if (!raw) return;
    const url = usable(raw);
    if (!url) return;
    if (url.startsWith('blob:')) return;
    if (url.startsWith('data:')) {
      if (!o.includeDataUrls || !/^data:image\//i.test(url)) return;
    } else if (!/^https?:/i.test(url)) {
      return;
    }

    const info = meta || {};
    const width = Math.max(0, Math.round(info.width || 0));
    const height = Math.max(0, Math.round(info.height || 0));
    const name = info.name ? String(info.name).slice(0, 80) : '';

    const prev = index.get(url);
    if (prev) {
      if (width > prev.width) prev.width = width;
      if (height > prev.height) prev.height = height;
      if (!prev.name && name) prev.name = name;
      return;
    }

    if (items.length >= limit) { limited=true; return; }
    if (url.startsWith('data:') && (dataBytes+=url.length)>1024*1024) { limited=true; return; }
    const item = { url, width, height, name, from: info.from || 'img', origin:location.origin,
      alternatives:info.alternatives||[], hd:!!info.hd };
    index.set(url, item);
    items.push(item);
  };

  const BG_RE = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;

  // getComputedStyle 是这里最贵的一步，给背景图探测设个预算，避免超大页面卡住
  let bgBudget = 6000;
  let bgDeadline;

  const handleElement = (el) => {
    const tag = el.localName;

    if (tag === 'img') {
      const attr = name => el.getAttribute(name) || '';
      const current=usable(el.currentSrc || el.src);
      const full=['data-original','data-full','data-large','data-hi-res','data-origin','data-actualsrc']
        .map(k=>usable(attr(k))).filter(Boolean);
      const link=usable(el.closest?.('a[href]')?.getAttribute('href'));
      if (link && /^https?:/i.test(link) && /\.(jpe?g|png|gif|bmp|avif|webp|tiff?|svg)$/i.test(new URL(link).pathname)) {
        full.push(link);
      }
      const lazy=['data-src','data-lazy-src','data-image','data-lazy','data-url','data-echo']
        .map(k=>usable(attr(k))).filter(Boolean);
      const sets=[attr('srcset'),attr('data-srcset')];
      if (el.parentElement?.localName==='picture') {
        for (const s of el.parentElement.querySelectorAll('source')) {
          if (s.media && !matchMedia(s.media).matches && o.quality!=='all') continue;
          sets.push(s.srcset,s.getAttribute('data-srcset'));
        }
      }
      const variants=sets.flatMap(parseSet).sort((a,b)=>b.score-a.score);
      const ranked=[...full,...variants.map(v=>v.url),...lazy,current,usable(attr('src'))].filter(Boolean);
      const unique=[...new Set(o.quality==='current' && current ? [current,...ranked] : ranked)];
      if (!unique.length) return;
      const alt=attr('alt').trim();
      const urls=o.quality==='all' ? unique : unique.slice(0,1);
      for (const url of urls) {
        const w=variants.find(v=>v.url===url)?.w || 0;
        const width=w || (url===current ? el.naturalWidth : 0);
        const height=width && el.naturalWidth ? Math.round(width*el.naturalHeight/el.naturalWidth) : 0;
        const rest=unique.filter(u=>u!==url && u.startsWith('http'));
        if (current && current!==url && current.startsWith('http') && rest.length>1) rest.splice(1,0,current);
        add(url,{width,height,name:alt.length>=2 && alt.length<=60 ? alt : '',from:'img',
          hd:url!==current && o.quality==='hd',alternatives:o.quality==='all' ? [] : [...new Set(rest)].slice(0,2)});
      }
      return;
    }

    if (tag === 'input' && String(el.getAttribute('type') || '').toLowerCase() === 'image') {
      const src = el.getAttribute('src');
      if (src) add(src, { width: el.clientWidth, height: el.clientHeight, from: 'img' });
      return;
    }

    if (!o.includeBackgrounds) return;
    if (bgBudget <= 0 || Date.now() > bgDeadline) { limited=true; return; }
    bgBudget -= 1;

    const boxWidth = el.clientWidth || 0;
    const boxHeight = el.clientHeight || 0;
    if (boxWidth < 8 || boxHeight < 8) return;

    let bg = '';
    try {
      bg = getComputedStyle(el).backgroundImage || '';
    } catch (err) {
      return;
    }
    if (!bg || bg === 'none' || bg.indexOf('url(') === -1) return;

    BG_RE.lastIndex = 0;
    let match;
    let guard = 0;
    while ((match = BG_RE.exec(bg)) !== null && guard < 6) {
      guard += 1;
      const url = match[2];
      if (url) add(url, { width: boxWidth, height: boxHeight, from: 'bg' });
    }
  };

  const walk = (root, depth) => {
    if (!root || depth > 4) return;
    let nodes;
    try {
      nodes = root.querySelectorAll('*');
    } catch (err) {
      return;
    }
    const limit = Math.min(nodes.length, 20000);
    if (nodes.length > limit) limited=true;
    for (let i = 0; i < limit; i += 1) {
      const el = nodes[i];
      if (!el) continue;
      try {
        handleElement(el);
      } catch (err) {
        // 单个元素出错不影响整体
      }
      if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
    }
  };

  // 先整页滚一遍，触发 loading="lazy" 和基于 IntersectionObserver 的懒加载
  const autoScroll = async () => {
    if (!o.autoScroll || !isTop) return;
    try {
      const startY = window.scrollY || 0;
      const viewport = Math.max(window.innerHeight || 0, 320);
      const docEl = document.documentElement;
      const total = Math.max(
        docEl ? docEl.scrollHeight : 0,
        document.body ? document.body.scrollHeight : 0
      );
      const step = Math.max(280, Math.round(viewport * 0.85));
      let y = 0;
      let guard = 0;
      while (guard < 80 && y < total) {
        window.scrollTo(0, y);
        await sleep(Math.max(60, o.scrollDelay));
        // 虚拟列表会移除离屏节点，滚动时分段记录当时可见的图片。
        for (const image of document.images) {
          const box = image.getBoundingClientRect();
          if (box.bottom >= 0 && box.top < viewport) handleElement(image);
        }
        if (items.length>=limit) { limited=true; break; }
        y += step;
        guard += 1;
      }
      window.scrollTo(0, startY);
      await sleep(Math.max(120, o.scrollDelay));
    } catch (err) {
      // 页面禁止滚动时忽略
    }
  };

  await autoScroll();
  bgDeadline=Date.now()+3000;
  walk(document, 0);

  return {
    page: {
      url: String(location.href),
      title: String(document.title || ''),
      base: String(document.baseURI),
    },
    frame: isTop ? 'top' : 'sub',
    items: items.slice(0, limit),
    total: items.length,
    limited,
  };
}
