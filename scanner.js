export async function scanPage(opts) {
  const o = Object.assign(
    {
      quality: 'hd',
      autoScroll: false,
      scrollDelay: 240,
      includeBackgrounds: true,
      includeDataUrls: false,
      maxItems: 800,
    },
    opts || {}
  );

  // 跨标签扫描在注入和实际开始之间也可能发生跳转。读取 DOM 或触发任何站点适配前先检查。
  if(o.tabGuard!==undefined&&o.tabGuard!==location.href)return null;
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
  // 空 src 的 DOM 属性有时会解析到当前网页。所有图片候选都先排除文档、锚点与导航地址。
  const documents=new Set([usable(location.href),usable(document.baseURI)]);
  const biliPage=/^https:\/\/(?:[\w-]+\.)*bilibili\.com$/i.test(location.origin);
  function imageSource(raw){
    if(!raw||/^\s*#/.test(raw))return '';
    const url=usable(raw);
    if(!url||documents.has(url))return '';
    if(biliPage&&url.startsWith('https:')){
      const u=new URL(url);
      // B 站主站、空间和接口域上常见的作品链接并非图片，独立图片 CDN 不受此限制。
      if(/^(?:(?:www|m|space|api|search|live|t|player)\.)?bilibili\.com$/i.test(u.hostname)&&
         !/\.(?:jpe?g|png|webp|gif|avif|svg|bmp|ico)$/i.test(u.pathname))return '';
    }
    return url;
  }
  // 只识别公开封面及已知的尺寸、转码和样式后缀，不改写签名或未知变换。
  const coverPath=/^https:\/\/i\d+\.hdslb\.com\/bfs\/archive\//i;
  function coverOriginal(raw){
    if(!biliPage||!raw)return '';
    const m=/^(https:\/\/i\d+\.hdslb\.com\/bfs\/archive\/[a-f\d]{32,64}\.(?:jpe?g|png|webp|avif|gif))(?:@([^?#]+))?$/i.exec(raw);
    if(!m)return '';
    const spec=m[2];
    if(!spec||/^\.(?:avif|webp|jpe?g|png)$/i.test(spec))return m[1];
    return /^(?:\d{1,5}[wh](?:_\d{1,5}[whcqs])*(?:_![a-z\d-]+)?|!web-[a-z\d-]+)(?:\.(?:avif|webp|jpe?g|png))?$/i.test(spec)?m[1]:'';
  }
  function coverChoices(urls,thumb){
    // 备用下载优先较大尺寸，同时保留页面正在显示的那张图。
    const width=u=>Number(u.match(/@(\d{1,5})w/i)?.[1])||0;
    const choices=[...new Set(urls)].sort((a,b)=>width(b)-width(a)).slice(0,2);
    if(thumb&&choices.length===2&&!choices.includes(thumb))choices[1]=thumb;
    return choices;
  }
  function parseSet(value) {
    const parts=[];
    const re=/(?:^|,\s*)\s*(\S+?)\s+(\d+(?:\.\d+)?)([wx])\s*(?=,|$)|(?:^|,\s*)\s*([^\s,]+)\s*(?=,|$)/g;
    for (const m of String(value||'').matchAll(re)) {
      const url=imageSource(m[1]||m[4]);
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

  // scanPage 会被单独注入网页，所有辅助函数都必须留在函数内。
  const videoExts = new Set(['mp4','m4v','mov','webm']);
  const animations = new Set(['gif','apng']);
  const mediaExts = new Set([...videoExts,...animations,'jpg','png','jpeg','webp','svg','ico','bmp','avif','tiff','tif','jfif']);
  const formatOf = raw => {
    if (!raw) return '';
    const u=new URL(raw);
    const suffix=u.protocol==='data:' ? raw.match(/^data:image\/([a-z]+)/i)?.[1]
      : u.pathname.match(/\.([a-z0-9]{2,5})(?::\w+)?$/i)?.[1];
    const ext=String(suffix||'').toLowerCase();
    const hint=u.searchParams.get('format')||u.searchParams.get('fm')||u.searchParams.get('type')||'';
    const format=mediaExts.has(ext) ? ext : hint.toLowerCase().replace(/^(image|video)\//,'');
    return mediaExts.has(format) ? format.replace(/^jpeg$/,'jpg') : '';
  };
  const isX = u => /^https:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/.test(u.origin);
  const embed = u => /^https:\/\/platform\.(?:twitter|x)\.com$/.test(u.origin) && u.pathname==='/embed/Tweet.html';
  const xPage = isX(location) || embed(location);
  if(xPage&&/^\/(?:i\/)?(?:messages|chat|settings|compose|login|flow)(?:\/|$)/i.test(location.pathname)){
    return {frame:'top',page:{url:location.origin+'/',title:'X',problem:'请打开 X 帖子或公开时间线后再扫描。'},items:[],total:0,limited:false};
  }
  // 在首页，私信抽屉和发帖编辑器可以与帖子同时存在。
  const privateUI='[data-testid^="DMDrawer" i],[data-testid^="DMConversation" i],[data-testid^="DMComposer" i],[data-testid^="messageEntry" i],[data-testid^="conversationTimeline" i],[data-testid="chatDrawer" i],[data-testid="chatConversation" i],[data-testid="tweetComposer" i],[data-testid="tweetTextarea_0"],[data-testid="tweetButtonInline"],[data-testid="toolBar"],[contenteditable="true"]';
  function excluded(el){
    for(let node=el;node;node=node.getRootNode?.()?.host){
      if(node.closest(privateUI))return true;
      if(node.closest('[data-testid="attachments"]')&&!node.closest('article,[data-testid="tweet"]'))return true;
      const dialog=node.closest('[role="dialog"]');
      if(dialog?.querySelector('[data-testid="tweetTextarea_0"],[data-testid="DMComposer"]')&&!node.closest('article,[data-testid="tweet"]'))return true;
    }
    return false;
  }
  const homeFeed=isX(location)&&/^\/(?:home\/?)?$/.test(location.pathname);
  const xPosts = new Map();
  const knownPosters = new Set();
  const unsupported = new Set();
  const snapshot = location.href;
  let limited=false, dataBytes=0;
  const add = (raw, meta={}) => {
    const url=usable(raw);
    if (!url) return;
    const width=Math.max(0,Math.round(meta.width||0)), height=Math.max(0,Math.round(meta.height||0));
    const name=String(meta.name||'').trim().slice(0,80);
    const ext=meta.ext || formatOf(url);
    const kind=meta.kind || (animations.has(ext) ? 'animation' : videoExts.has(ext) ? 'video' : 'image');
    const prev=index.get(url);
    if (prev) {
      if (width > prev.width) prev.width=width;
      if (height > prev.height) prev.height=height;
      if (!prev.name && name) prev.name=name;
      if (!prev.thumb && meta.thumb) prev.thumb=meta.thumb;
      if (biliPage&&coverPath.test(url)) {
        if(meta.from==='img'&&prev.from==='bg'){
          prev.from='img';
          if(meta.thumb)prev.thumb=meta.thumb;
        }
        if(meta.alternatives?.length)prev.alternatives=coverChoices([...prev.alternatives,...meta.alternatives],prev.thumb);
      }
      if (meta.motionVideo) {prev.motionVideo=true;prev.kind='animation';}
      if (meta.postId && !prev.postId) prev.postId=meta.postId;
      if(meta.authorName && prev.postId===meta.postId)prev.authorName=meta.authorName;
      if(meta.publishedAt && prev.postId===meta.postId)prev.publishedAt=meta.publishedAt;
      if (meta.mediaIndex && !prev.mediaIndex) prev.mediaIndex=meta.mediaIndex;
      return;
    }
    if (items.length>=limit) {limited=true; return;}
    if (url.startsWith('data:') && (dataBytes+=url.length)>1024*1024) {limited=true; return;}
    const item={url,width,height,name,ext,kind,from:meta.from||'img',origin:location.origin,
      alternatives:meta.alternatives||[],hd:!!meta.hd};
    if (meta.thumb) item.thumb=meta.thumb;
    if (meta.stream) item.stream=meta.stream;
    if (meta.authorName) item.authorName=meta.authorName;
    if (meta.publishedAt) item.publishedAt=meta.publishedAt;
    if (meta.motionVideo) item.motionVideo=true;
    if (xPage&&meta.secondary)item.secondary=true;
    if (xPage) {item.postId=meta.postId||'';item.mediaIndex=meta.mediaIndex||0;}
    index.set(url,item);
    items.push(item);
  };

  // X 信息流常只提供 blob: 播放器。仅带回已加载媒体所在帖的公开编号与封面，
  // 不读取页面脚本、登录数据、私信链接或外部播放器，也不请求接口。
  function status(raw) {
    if (!raw) return null;
    const u=new URL(raw);
    if (embed(u)) {
      const id=u.searchParams.get('id');
      return /^[1-9]\d{0,19}$/.test(id) ? {postId:id,mediaIndex:0} : null;
    }
    if (!isX(u)) return null;
    const m=/^\/(?:[\w]+|i\/web)\/status(?:es)?\/([1-9]\d{0,19})(?:\/(?:video|photo)\/([1-4]))?\/?$/.exec(u.pathname);
    if(!m)return null;
    const handle=u.pathname.match(/^\/(\w{1,15})\/status(?:es)?\//)?.[1];
    return {postId:m[1],mediaIndex:Number(m[2]||0),authorName:handle&&handle!=='i'?handle:''};
  }
  function postStamp(post,el) {
    if(!post?.postId)return post||{};
    const article=el.closest('article,[data-testid="tweet"]');
    const time=article?.querySelector('a[href*="/status/"] time[datetime]');
    const permalink=status(usable(time?.closest('a')?.href));
    // 只提取布尔标记，不把上下文、回复对象或帖子正文送出网页。
    const context=article?.querySelector('[data-testid="socialContext"]')?.textContent?.slice(0,180)||'';
    post.secondary=!!((permalink&&permalink.postId!==post.postId)||
      el.closest('[data-testid="quoteTweet"]')||article?.querySelector('[data-testid="replyingTo"]')||
      /\b(?:repost(?:ed)?|retweet(?:ed)?)\b|转发|轉發|リポスト/i.test(context));
    if(permalink?.postId===post.postId){
      if(!post.authorName)post.authorName=permalink.authorName;
      const publishedAt=Date.parse(time.getAttribute('datetime'));
      if(publishedAt>0&&publishedAt<=Date.now()+86400000)post.publishedAt=publishedAt;
    }
    // 只有符合 X 时间范围的 Snowflake 才用作日期兜底。只在图库筛选，不收集个人资料。
    if(!post.publishedAt && /^\d{16,20}$/.test(post.postId)){
      const instant=Number(BigInt(post.postId)>>22n)+1288834974657;
      if(instant<=Date.now()+86400000)post.publishedAt=instant;
    }
    return post;
  }
  const currentPost=xPage ? status(snapshot) : null;
  const playerSelector='[data-testid="videoPlayer"],[data-testid="videoComponent"],[data-testid="gifPlayer"]';
  function mediaPost(el) {
    const direct=el.closest('[data-testid="tweetText"]')?null:status(usable(el.closest('a[href]')?.href));
    if (direct) return postStamp(direct,el);
    const article=el.closest('article,[data-testid="tweet"]')||
      el.closest('[data-testid="mediaGridItem"],[data-testid="cellInnerDiv"]');
    const stamp=article?.querySelector('a[href*="/status/"] time');
    const byTime=status(usable(stamp?.closest('a')?.href));
    if (byTime) return postStamp(byTime,el);
    const link=article?.querySelector('a[href*="/status/"]');
    const byLink=status(usable(link?.href));
    if (byLink && !link.closest('[data-testid="tweetText"]')) return postStamp(byLink,el);
    return postStamp({...currentPost},el);
  }
  function xPoster(raw) {
    const url=usable(raw);
    return /^https:\/\/pbs\.twimg\.com\/(?:tweet_video_thumb|ext_tw_video_thumb|amplify_video_thumb|media)\/[^?#]{1,512}(?:\?[^#]{1,512})?$/.test(url) ? url : '';
  }
  function hint(post,thumb='',kind='') {
    if (!post?.postId) return;
    const id=post.postId,i=post.mediaIndex||0;
    const prefix=id+'/'+i+'/';
    const key=prefix+(thumb ? new URL(thumb).pathname : '');
    if (!thumb && knownPosters.has(prefix)) return;
    if (thumb) {xPosts.delete(prefix); knownPosters.add(prefix);}
    if (xPosts.size>=limit && !xPosts.has(key)) {limited=true; return;}
    const prev=xPosts.get(key);
    if (!prev || kind==='animation') xPosts.set(key,{id,thumb,kind,index:i,authorName:post.authorName,publishedAt:post.publishedAt,secondary:!!post.secondary});
  }
  const isGifVideo=(el,url,thumb) => /\/tweet_video(?:_thumb)?\//.test(url+' '+thumb)
    || !!el.closest('[data-type="gif" i],[data-media-type="animated_gif" i],[data-testid="gifPlayer" i]')
    || /^(?:animated )?gif(?: 动图)?$/i.test((el.getAttribute('aria-label')||'').trim());
  function xMedia(el,raw) {
    const thumb=xPoster(raw);
    if (!thumb) return;
    const post=mediaPost(el);
    if(homeFeed&&!post.postId)return;
    const u=new URL(thumb);
    if (!u.pathname.startsWith('/media/') || el.closest(playerSelector)) {
      hint(post,thumb,isGifVideo(el,'',thumb)?'animation':'video');
      return;
    }
    // 原图仍由原来的 CDN 提供，兼容旧版 .jpg:large 及新版 ?format=jpg&name=small。
    if (o.quality!=='current') {
      if (/\.(?:jpe?g|png|webp|gif)(?::\w+)?$/i.test(u.pathname) && !u.searchParams.has('format')) {
        u.pathname=u.pathname.replace(/:\w+$/,'')+':orig';
      } else {
        u.searchParams.set('name','orig');
      }
    }
    const name=el.getAttribute('alt')||'';
    const hd=u.href!==thumb;
    const dims=hd ? {} : {width:el.naturalWidth,height:el.naturalHeight};
    add(u.href,{...post,...dims,thumb,name,hd,alternatives:hd?[thumb]:[]});
    if (hd && o.quality==='all') add(thumb,{...post,name,width:el.naturalWidth,height:el.naturalHeight});
  }

  // 只提交普通网页的明确点播清单，下载端另行校验同源分片和加密状态。X 仍只接受完整视频。
  function playlist(u,type){
    if(xPage || !/^https?:$/.test(u.protocol))return '';
    if(/\.m3u8$/i.test(u.pathname)||/^application\/(?:vnd\.apple\.mpegurl|x-mpegurl)$/i.test(type))return 'hls';
    if(/\.mpd$/i.test(u.pathname)||type==='application/dash+xml')return 'dash';
    return '';
  }
  function videoSource(raw,node) {
    const url=usable(raw);
    if (!url || !url.startsWith('http') || (xPage&&!url.startsWith('https://video.twimg.com/'))) return null;
    const u=new URL(url), ext=formatOf(url);
    const type=(node.getAttribute('type')||'').toLowerCase().split(';')[0].trim();
    const stream=playlist(u,type);
    if(stream)return {url,stream,ext:'mp4',w:0,h:0};
    if (/mpegurl|dash\+xml|mpegts/.test(type) ||
        /(?:^|[./=])(?:m3u8?|mpd|m4s|ism|ts|dash|hls)(?:$|[/?&])/i.test(u.pathname+u.search)) return null;
    const mimeExt=({'video/mp4':'mp4','video/webm':'webm','video/quicktime':'mov','video/x-m4v':'m4v'})[type];
    if (!videoExts.has(ext)) {
      if (ext || (type && !mimeExt) || (node.localName==='a' && !mimeExt)) return null;
      if (!mimeExt && /\.(?:ogv|ogg|avi|mkv|flv|mp3|m4a|wav|aac|wmv|3gp|mpg|mpeg|m2ts)$/i.test(u.pathname)) return null;
    }
    const size=u.pathname.match(/\/(\d{2,5})x(\d{2,5})\//);
    const w=Number(node.getAttribute('data-width')||size?.[1])||0;
    const h=Number(node.getAttribute('data-height')||size?.[2]||node.getAttribute('size')||node.getAttribute('label')?.match(/(\d{2,5})p/i)?.[1])||0;
    return {url,ext:ext||mimeExt||'mp4',w,h};
  }
  function video(el) {
    const anchor=el.localName==='a';
    const current=usable(el.currentSrc);
    const candidates=new Map();
    function collect(node,raw) {
      const entry=videoSource(raw,node);
      if (entry && (!candidates.has(entry.url)||entry.h)) candidates.set(entry.url,entry);
    }
    if (anchor) collect(el,el.href);
    else {
      collect(el,current);
      for (const node of [el,...el.querySelectorAll('source')]) {
        for (const attr of ['src','data-src','data-video-src']) collect(node,node.getAttribute(attr));
      }
    }
    const post=xPage ? mediaPost(el) : {};
    if(homeFeed&&!post.postId)return;
    const player=el.closest(playerSelector+',[data-testid="tweetPhoto"]');
    const poster=el.getAttribute('poster')||el.getAttribute('data-poster')||
      (anchor ? el.querySelector('img')?.src : player?.querySelector('img')?.src);
    const posterUrl=xPage ? xPoster(poster) : usable(poster);
    const thumb=posterUrl.startsWith('http')?posterUrl:'';
    const files=[...candidates.values()];
    const choices=files.some(c=>!c.stream)?files.filter(c=>!c.stream):files;
    const motion=isGifVideo(el,choices[0]?.url||'',thumb);
    const kind=motion?'animation':'video';
    if (xPage) hint(post,thumb,kind);
    if (!choices.length) {
      if (!anchor && !post.postId) unsupported.add(el);
      return;
    }
    unsupported.delete(el);
    if (o.quality==='current') choices.sort((a,b)=>Number(b.url===current)-Number(a.url===current));
    else choices.sort((a,b)=>b.h-a.h||b.w-a.w);
    const name=el.getAttribute('aria-label')||el.getAttribute('title')||el.getAttribute('download')||'';
    for (const choice of o.quality==='all' ? choices : choices.slice(0,1)) {
      const {url,ext,w,h,stream}=choice;
      const width=w||(url===current?el.videoWidth:0),height=h||(url===current?el.videoHeight:0);
      const alternatives=o.quality==='all'||stream?[]:choices.filter(c=>c.url!==url && c.ext===ext).slice(0,2).map(c=>c.url);
      add(url,{...post,width,height,kind,ext,stream,thumb,name,alternatives,from:'video',motionVideo:motion,
        hd:o.quality==='hd'&&choices.length>1&&url!==current});
    }
  }

  const BG_RE = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;

  // getComputedStyle 是这里最贵的一步，给背景图探测设个预算，避免超大页面卡住
  let bgBudget = 6000;
  let bgDeadline;

  const fullAttrs=['data-original','data-full','data-large','data-hi-res','data-origin','data-actualsrc'];
  const lazyAttrs=['data-src','data-lazy-src','data-image','data-lazy','data-url','data-echo'];
  function imageSets(el){
    const sets=[el.getAttribute('srcset'),el.getAttribute('data-srcset')];
    if(el.parentElement?.localName==='picture'){
      for(const s of el.parentElement.querySelectorAll('source')){
        if(s.media&&!matchMedia(s.media).matches&&o.quality!=='all')continue;
        sets.push(s.srcset,s.getAttribute('data-srcset'));
      }
    }
    return sets;
  }
  // 只等地址，不等图片下载。限定当前屏中的空图，不为离屏懒加载逐个增加等待。
  async function waitForCovers(){
    const rows=document.images;
    if(!biliPage||!isTop||!rows||o.waitForCovers===false||items.length>=limit||!window.innerHeight)return;
    const attrs=['src',...fullAttrs,...lazyAttrs];
    const ready=el=>imageSource(el.currentSrc)||attrs.some(k=>imageSource(el.getAttribute(k)))||
      imageSets(el).some(set=>set&&parseSet(set).length);
    const visibleBlanks=()=>{
      const waiting=[];
      for(let i=0;i<Math.min(512,rows.length)&&waiting.length<24;i++){
        const el=rows[i];
        if(ready(el)||el.closest('video'))continue;
        const box=el.getBoundingClientRect?.();
        if(box&&box.width>=24&&box.height>=16&&box.bottom>0&&box.top<window.innerHeight&&
          box.right>0&&box.left<window.innerWidth)waiting.push(el);
      }
      return waiting;
    };
    // 首屏可能只挂载了播放图标，封面节点还没插入。
    const home=location.origin==='https://www.bilibili.com'&&location.pathname==='/'&&!o.autoScroll;
    const shell=()=>home&&(!rows.length||rows.length===1&&
      /^https:\/\/i\d+\.hdslb\.com\/bfs\/static\//i.test(imageSource(rows[0].currentSrc||rows[0].getAttribute('src'))));
    let waiting;
    const deadline=Date.now()+800;
    for(let i=0;i<8&&snapshot===location.href;i++){
      if(!shell()){
        // 空壳挂载或框架替换了占位节点时，按当前视口重查，仍共用原来的截止时间。
        if(!waiting||waiting.some(el=>el.isConnected===false))waiting=visibleBlanks();
        if(waiting.every(ready))break;
      }
      const left=deadline-Date.now();
      if(left<=0)break;
      await sleep(Math.min(100,left));
    }
  }
  function addCover(ranked,current,name,from,el){
    if(!biliPage||o.quality==='all')return false;
    const first=o.quality==='current'&&current?current:ranked[0];
    if(!first||!coverPath.test(first))return false;
    const key=coverOriginal(first);
    const url=o.quality==='hd'&&key?key:first;
    const backups=key?ranked.filter(u=>u!==url&&coverOriginal(u)===key):[];
    const thumb=o.quality==='current'?undefined:backups.includes(current)?current:backups[0];
    const measured=from==='img'&&current===url;
    add(url,{name,from,thumb,hd:url!==current&&o.quality==='hd',alternatives:coverChoices(backups,thumb),
      width:measured?el.naturalWidth:0,height:measured?el.naturalHeight:0});
    return true;
  }

  const handleElement = (el) => {
    const tag = el.localName;

    if (xPage) {
      if(!(tag==='video'||tag==='img'||tag==='a'||el.matches(playerSelector)||el.style?.backgroundImage?.includes('pbs.twimg.com/')))return;
      if (snapshot!==location.href || excluded(el)) return;
    }
    if (tag==='video') {video(el); return;}
    if (xPage) {
      // 跳过头像、表情、卡片封面和页面图标。某些未播放的帖子只有静态封面或占位播放器。
      if (tag==='img') xMedia(el,el.currentSrc||el.getAttribute('src')||el.getAttribute('data-src'));
      else if (tag==='a' && /^https:\/\/video\.twimg\.com\//.test(el.href) && videoExts.has(formatOf(el.href))) video(el);
      else if (el.matches(playerSelector) && !el.querySelector('video,img,'+playerSelector)) {
        hint(mediaPost(el),'',isGifVideo(el,'','')?'animation':'video');
      } else if (el.style?.backgroundImage?.includes('pbs.twimg.com/') && !el.parentElement?.querySelector('img')) {
        const raw=el.style.backgroundImage.match(/url\(["']?([^"')]+)/)?.[1];
        if (raw) xMedia(el,raw);
      }
      return;
    }
    if ((tag==='img'||tag==='a') && el.closest('video')) return;
    if (tag==='a') {
      const link=usable(el.getAttribute('href'));
      if (link&&link.startsWith('http')) {
        const ext=formatOf(link);
        if (videoExts.has(ext) || playlist(new URL(link),el.type) || /^video\/(?:mp4|webm|quicktime|x-m4v)$/i.test(el.type)) video(el);
        else if (animations.has(ext)) add(link,{from:'link',name:el.download||el.title});
      }
      if(!biliPage)return; // 有些视频封面直接用链接的背景图显示。
    }

    if (tag === 'img') {
      const attr = name => el.getAttribute(name) || '';
      const src=imageSource(attr('src'));
      const current=imageSource(el.currentSrc)||src;
      const full=fullAttrs
        .map(k=>imageSource(attr(k))).filter(Boolean);
      const link=imageSource(el.closest?.('a[href]')?.getAttribute('href'));
      if (link && link.startsWith('http') && (videoExts.has(formatOf(link)) || playlist(new URL(link),'') || animations.has(formatOf(link)))) return;
      if (link && /^https?:/i.test(link) && /\.(jpe?g|png|gif|bmp|avif|webp|tiff?|svg)$/i.test(new URL(link).pathname)) {
        full.push(link);
      }
      const lazy=lazyAttrs
        .map(k=>imageSource(attr(k))).filter(Boolean);
      const sets=imageSets(el);
      const variants=sets.flatMap(parseSet).sort((a,b)=>b.score-a.score);
      const alt=attr('alt').trim();
      const name=alt.length>=2 && alt.length<=60 ? alt : '';
      const ranked=[...full,...variants.map(v=>v.url),...lazy,current,src].filter(Boolean);
      if(addCover(ranked,current,name,'img',el))return;
      const unique=[...new Set(o.quality==='current' && current ? [current,...ranked] : ranked)];
      if (!unique.length) return;
      const urls=o.quality==='all' ? unique : unique.slice(0,1);
      for (const url of urls) {
        const w=variants.find(v=>v.url===url)?.w || 0;
        const width=w || (url===current ? el.naturalWidth : 0);
        const height=width && el.naturalWidth ? Math.round(width*el.naturalHeight/el.naturalWidth) : 0;
        const rest=unique.filter(u=>u!==url && u.startsWith('http'));
        if (current && current!==url && current.startsWith('http') && rest.length>1) rest.splice(1,0,current);
        add(url,{width,height,name,from:'img',
          thumb:!(biliPage&&o.quality==='all')&&current!==url&&current.startsWith('http')&&new URL(current).origin===new URL(url).origin?current:'',
          hd:url!==current && o.quality==='hd',alternatives:o.quality==='all' ? [] : [...new Set(rest)].slice(0,2)});
      }
      return;
    }

    if (tag === 'input' && String(el.getAttribute('type') || '').toLowerCase() === 'image') {
      const src = imageSource(el.getAttribute('src'));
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
      const url = imageSource(match[2]);
      if (!url||tag==='a'&&!coverPath.test(url))continue;
      if (!addCover([url],url,'','bg',el))add(url,{width:boxWidth,height:boxHeight,from:'bg'});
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

  // 虚拟列表会移除离屏节点，每次滚动都记录一次。X 从当前信息流位置开始，
  // 只滚动有限的初始范围，避免不断加载而无法结束。
  const autoScroll = async () => {
    if (!o.autoScroll || !isTop) return;
    const startY=window.scrollY||0;
    const viewport=Math.max(window.innerHeight||0,320);
    const total=Math.max(document.documentElement?.scrollHeight||0,document.body?.scrollHeight||0);
    const step=Math.max(280,Math.round(viewport*.85));
    const targets=xPage?'img,video,'+playerSelector+' ,[style*="pbs.twimg.com"]':
      'img,video,a[href],input[type="image"]'+(o.includeBackgrounds?', [style*="background"],[class*="cover" i],[class*="poster" i],[class*="thumb" i]':'');
    // 保留完整扫描的背景预算。滚动阶段只检测可见的封面、内联背景和常见缩略图容器。
    bgDeadline=Date.now()+3000;
    const collect=()=>{
      bgDeadline=Date.now()+180;
      for (const node of document.querySelectorAll(targets)) {
        if (items.length>=limit || xPosts.size>=limit) {limited=true; break;}
        const box=node.getBoundingClientRect();
        if(box.bottom>=0&&box.top<viewport){
          try{handleElement(node);}catch{/* 跳过已卸载的节点。 */}
        }
      }
    };
    try {
      if (xPage) collect();
      let y=xPage?startY:0;
      for (let i=0;i<80 && y<total && snapshot===location.href;i++,y+=step) {
        if (items.length>=limit || xPosts.size>=limit) {limited=true;break;}
        window.scrollTo(0,y);
        await sleep(Math.max(60,o.scrollDelay));
        if(biliPage&&snapshot===location.href)await waitForCovers();
        if(snapshot!==location.href)break;
        collect();
      }
    } catch {
      // 页面禁止滚动时仍继续扫描已加载内容。
    } finally {
      if (snapshot===location.href) {
        window.scrollTo(0,startY);
        await sleep(Math.max(120,o.scrollDelay));
      }
    }
  };

  await autoScroll();
  if(biliPage){
    if(snapshot===location.href)await waitForCovers();
    if(snapshot!==location.href)return {
      frame:isTop?'top':'sub',page:{url:location.origin+'/',changed:true,problem:'页面已切换，请重新扫描。'},
      items:[],total:0,limited:false,
    };
  }
  bgBudget=6000;
  bgDeadline=Date.now()+3000;
  walk(document,0);

  if(o.tabGuard!==undefined){
    if(snapshot!==location.href||o.tabGuard!==snapshot)return null;
    // 多标签入口只需媒体清单，不返回网页标题、基础地址、替代链接或标记文本。
    return {frame:'top',page:{url:snapshot},limited,items:items.slice(0,limit).map(
      ({url,width,height,kind,motionVideo,stream})=>({url,width,height,kind,motionVideo,stream})
    )};
  }
  const resultPage = {
    url: String(location.href),
    title: xPage ? 'X' : String(document.title || ''),
    base: xPage ? location.origin+'/' : String(document.baseURI),
    unsupportedVideoCount:unsupported.size,
  };
  if (xPage) {
    // 公开详情页可能尚未渲染媒体节点。只补当前帖子，不跟随正文中的其他帖子链接。
    const detail=currentPost?.postId;
    if (detail && !items.some(item=>item.postId===detail) && ![...xPosts.values()].some(p=>p.id===detail)) hint(currentPost);
    resultPage.xPosts=[...xPosts.values()];
    if (snapshot!==location.href) {
      items.length=0;
      resultPage.xPosts=[];
      resultPage.problem='页面已切换，请重新扫描。';
    }
  }
  return {
    page:resultPage,
    frame:isTop?'top':'sub',
    items:items.slice(0,limit),
    total:items.length,
    limited,
  };
}
