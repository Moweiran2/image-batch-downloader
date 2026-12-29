// 仅在用户按「网页勾选」后注入，闭包内只保存当前列表的作品编号与标题。
export function startSelection(snapshot,works,picked,author) {
  if(location.origin!=='https://www.pixiv.net' || location.href!==snapshot) {
    return {error:'当前网页已切换，请先刷新列表'};
  }
  const known=new Map(works.map(w=>[w.workId,w]));
  const last=globalThis.__imageBatchSelector;
  if(last?.url===snapshot) {
    for(const w of works)last.add(w);
    last.replace(picked);
    last.refresh();
    return {ok:true};
  }
  last?.exit(true);
  const selected=new Set(picked.filter(id=>known.has(id)));
  const host=document.createElement('div');
  host.id='image-batch-pixiv-widget';
  host.style.cssText='all:initial!important;display:block!important;position:fixed!important;inset:0!important;z-index:2147483646!important;pointer-events:none!important;';
  const root=host.attachShadow({mode:'open'});
  const style=document.createElement('style');
  style.textContent=`
    :host{color-scheme:dark}
    *{box-sizing:border-box;font:500 13px/1.5 "Segoe UI","Microsoft YaHei UI",system-ui,sans-serif}
    button{pointer-events:auto;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;
      height:36px;font-weight:550;border:1px solid transparent;color:#e0e6f2;background:transparent;
      padding:0 13px;border-radius:9px;white-space:nowrap}
    button[hidden]{display:none}
    button:not(:disabled):hover{background:#ffffff1f;color:white}
    button:disabled{opacity:.48;cursor:default}
    button:focus-visible{outline:3px solid #8eccff;outline-offset:2px}
    .dock{z-index:2;pointer-events:auto;position:fixed;left:50%;bottom:22px;transform:translateX(-50%);
      padding:12px 13px 12px 18px;display:flex;gap:5px;align-items:center;justify-content:center;flex-wrap:wrap;
      color:#f6f7fa;background:#18191cf2;backdrop-filter:blur(22px);
      border:1px solid #ffffff24;box-shadow:0 9px 36px #08132638,0 1px 6px #0813261f;
      border-radius:17px;width:max-content;max-width:calc(100vw - 24px)}
    .dock>div{position:relative;padding:0 19px 0 47px;min-height:36px;margin:0 8px 0 0;
      border-right:1px solid #ffffff35;text-align:left}
    .dock>div::before{content:"";position:absolute;top:1px;left:0;width:35px;height:35px;
      background:#ffffff15;border-radius:10px}
    .dock>div::after,.go::before,.pick::before{content:"";display:inline-block;flex:none;width:16px;height:16px;background:currentColor;
      mask:var(--symbol) center/contain no-repeat}
    .dock>div::after{position:absolute;top:8px;left:7px;width:21px;height:21px;--symbol:url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2024%2024%22%20stroke%3D%22black%22%20stroke-width%3D%221.85%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%20fill%3D%22none%22%3E%3Cpath%20d%3D%22M3%207%2012%202l9%205-9%205zM3%2012l9%205%209-5M3%2017l9%205%209-5%22%2F%3E%3C%2Fsvg%3E")}
    strong{display:block;font-size:14px;font-weight:650}
    small{display:block;font-size:12px;color:#d0d5e0;margin-top:1px;max-width:270px;overflow-wrap:anywhere}
    .browse{background:#ffffff0a;border-color:#ffffff30}
    .go{--symbol:url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2024%2024%22%20stroke%3D%22black%22%20stroke-width%3D%221.85%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%20fill%3D%22none%22%3E%3Cpath%20d%3D%22M12%203v12m-5-5%205%205%205-5M3%2015v4a2%202%200%200%200%202%202h14a2%202%200%200%200%202-2v-4%22%2F%3E%3C%2Fsvg%3E");color:white;background:#076bdc;font-weight:600}
    .go:not(:disabled):hover{background:#1178eb}
    @media(prefers-color-scheme:light){
      :host{color-scheme:light}
      .dock{color:#1d1d1f;background:#fffffff5;border-color:#121c301d}
      .dock>div{border-color:#141c3526}
      .dock>div::before{background:#e9f2ff}
      .dock>div::after{color:#0066cc}
      small{color:#575e69}
      .dock button:not(.go){color:#303642}
      .dock button:not(.go):not(:disabled):hover{color:#0066cc;background:#e9f2ff}
      .browse{border-color:#151c3526;background:white}
    }
    .pick{position:fixed;width:30px;height:30px;padding:0;border-radius:50%;border:2px solid white;
      color:white;background:#17203680;box-shadow:0 2px 7px #0612274d;backdrop-filter:blur(6px);font-size:0}
    .pick::before{width:19px;height:19px;--symbol:url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2024%2024%22%20stroke%3D%22black%22%20stroke-width%3D%221.85%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%20fill%3D%22none%22%3E%3Cpath%20d%3D%22M5%2012h14M12%205v14%22%2F%3E%3C%2Fsvg%3E")}
    .pick:not(:disabled):hover,.pick[aria-pressed=true]{background:#067afa}
    .pick[aria-pressed=true]::before{--symbol:url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2024%2024%22%20stroke%3D%22black%22%20stroke-width%3D%223%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%20fill%3D%22none%22%3E%3Cpath%20d%3D%22M4.5%2012.2%2010%2017.5%2020%206.7%22%2F%3E%3C%2Fsvg%3E")}
    .pick[aria-pressed=true]{box-shadow:0 0 0 2px #067afa,0 3px 9px #06122737}
    @media(prefers-reduced-transparency:reduce){.dock{background:Canvas;backdrop-filter:none}}
    @media(max-width:870px){
      .dock{bottom:12px;gap:4px;padding:12px;border-radius:15px}
      .dock>div{width:100%;border:0;margin:0 0 4px}
      small{max-width:100%}
      .dock button{font-size:12px;height:32px;padding:0 7px}
    }
  `;
  const dock=document.createElement('section');
  dock.setAttribute('aria-label','Pixiv 原图批量下载');
  dock.className='dock';
  const info=document.createElement('div');
  const count=document.createElement('strong');
  const note=document.createElement('small');
  note.setAttribute('role','status');
  info.append(count,note);
  dock.append(info);
  root.append(style,dock);
  document.documentElement.append(host);

  let busy=false,raf=0,ended=false;
  const buttons=new Map();
  const listeners=new AbortController();
  function button(label,action,container=dock) {
    const node=document.createElement('button');
    node.type='button';
    node.textContent=label;
    node.addEventListener('click',event=>{
      event.preventDefault();
      event.stopPropagation();
      if(event.isTrusted && location.href===snapshot) action();
    });
    container.append(node);
    return node;
  }
  let saving=Promise.resolve();
  const send=(op,items)=>chrome.runtime.sendMessage({type:'pixiv-picker',op,pageUrl:snapshot,items}).then(r=>{
    if(!r?.ok)throw Error(r?.error||'无法保存跨页选择');
  });
  function remember(){
    const items=[...selected].map(id=>known.get(id));
    saving=saving.catch(()=>{}).then(()=>send('save',items));
    saving.catch(e=>{note.textContent='同步失败，请保留本页重试。'+e.message;});
    return saving;
  }
  const browse=button('自动翻页 ↗',async()=>{
    if(busy)return;
    try{await remember();await send('auto');}
    catch(e){paint(e.message);}
  });
  browse.className='browse';
  browse.title='在独立图库中自动加载后续页面，保留当前勾选';
  const clear=button('清空',()=>{selected.clear();paint();remember();});
  const go=button('下载全部原图',submit);
  go.className='go';
  button('退出',exit);
  function paint(message='同一列表跨页保留 · 每部保存所有原图') {
    let pages=0;
    for(const id of selected)pages+=known.get(id)?.pages||1;
    count.textContent=selected.size?'已选 '+selected.size+' 部 · 约 '+pages+' 页':'勾选封面左上角，选择作品';
    note.textContent=message;
    browse.disabled=busy;
    go.disabled=clear.disabled=busy||!selected.size;
    for (const [id,node] of buttons) {
      const picked=selected.has(id);
      node.textContent=picked?'✓':'＋';
      node.setAttribute('aria-pressed',String(picked));
      node.disabled=busy;
    }
  }
  async function submit(){
    if (busy||!selected.size)return;
    busy=true;
    paint('正在提交…');
    const items=[...selected].map(id=>known.get(id));
    try{
      await saving.catch(()=>{});
      const resp=await chrome.runtime.sendMessage({type:'enqueue',pageUrl:snapshot,items});
      if(!resp?.ok) throw new Error(resp?.error||'后台没有响应');
      busy=false;
      if(ended)return;
      if(resp.choosing){paint('请在扩展的新标签页确认保存位置');return;}
      selected.clear();
      remember();
      paint('已提交 '+resp.queued+' 部'+(resp.skipped?'，跳过已排队的 '+resp.skipped+' 部':'')+' · 可退出此模式');
    }catch(e){
      busy=false;
      paint('提交失败：'+e.message);
    }
  }
  function place(){
    raf=0;
    if(ended)return;
    if(location.href!==snapshot||!host.isConnected||!chrome.runtime?.id){exit(true);return;}
    const visible=new Set();
    for(const a of document.querySelectorAll('a[href*="/artworks/"]')){
      const id=a.pathname.match(/\/artworks\/(\d+)\/?$/)?.[1];
      if(!id||visible.has(id)||a.origin!==location.origin||a.closest('nav,footer,aside,[role=dialog]'))continue;
      if(!known.has(id)){
        const card=a.closest('li,figure,article'),img=a.querySelector('img');
        if(a.dataset.ga4Label!=='thumbnail_link' && !(img && card))continue;
        const user=card?.querySelector('a[href*="/users/"]');
        const owner=a.dataset.gtmUserId||user?.pathname.match(/\/users\/(\d+)/)?.[1]||'';
        if(author && owner!==author)continue;
        known.set(id,{workId:id,owner,userName:user?.textContent.trim()||'',url:location.origin+'/artworks/'+id,
          thumb:img?.currentSrc||img?.src||'',name:img?.alt||'作品 '+id,pages:parseInt(a.innerText,10)||1});
      }
      const target=a.querySelector('img')||a.querySelector('figure')||a;
      const box=target.getBoundingClientRect();
      if(box.width<50||box.height<50||box.top< -5||box.left< -5||box.top>innerHeight-40||box.left>innerWidth-40)continue;
      const hit=document.elementsFromPoint(box.left+19,box.top+19).find(n=>n!==host);
      if(hit && !a.contains(hit))continue;
      visible.add(id);
      let node=buttons.get(id);
      if(!node){
        node=button('',()=>{
          if(busy)return;
          if(selected.has(id))selected.delete(id);else selected.add(id);
          paint();remember();
        },root);
        node.className='pick';
        node.dataset.work=id;
        node.setAttribute('aria-label','勾选整部 '+known.get(id).name);
        node.title=known.get(id).name+' · '+known.get(id).pages+' 页';
        node.textContent=selected.has(id)?'✓':'＋';
        node.setAttribute('aria-pressed',String(selected.has(id)));
        node.disabled=busy;
        buttons.set(id,node);
      }
      node.style.left=Math.round(box.left+7)+'px';
      node.style.top=Math.round(box.top+7)+'px';
      node.hidden=false;
    }
    for(const [id,node] of buttons) if(!visible.has(id))node.hidden=true;
  }
  function refresh(){if(!ended&&!raf)raf=requestAnimationFrame(place);}
  function replace(ids){
    selected.clear();
    for(const id of ids)if(known.has(id))selected.add(id);
    paint();
  }
  function receive(msg){
    if(msg.type==='clear-private-data'){exit(true);return;}
    if(msg.type==='location-submitted' && msg.pageUrl===snapshot && location.href===snapshot){
      for(const id of msg.ids)selected.delete(id);
      remember();
      paint('已提交 '+msg.count+' 部，进度请在图库查看');
      return;
    }
    if(msg.type!=='pixiv-picks' || busy || location.href!==snapshot)return;
    for(const w of msg.items)known.set(w.workId,w);
    replace(msg.items.map(w=>w.workId));
  }
  chrome.runtime.onMessage.addListener(receive);
  function exit(navigating=false){
    if(ended)return;
    ended=true;
    if(!navigating)send('exit').catch(()=>{});
    try{chrome.runtime.onMessage.removeListener(receive);}catch{}
    listeners.abort();
    cancelAnimationFrame(raf);
    observer.disconnect();
    clearInterval(timer);
    host.remove();
    delete globalThis.__imageBatchSelector;
  }
  const observer=new MutationObserver(refresh);
  observer.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['src','href']});
  const timer=setInterval(()=>{if(location.href!==snapshot)exit(true);},750);
  for(const type of ['scroll','resize','load','popstate'])window.addEventListener(type,refresh,{capture:true,passive:true,signal:listeners.signal});
  window.addEventListener('pagehide',()=>exit(true),{signal:listeners.signal});
  globalThis.__imageBatchSelector={url:snapshot,exit,refresh,add:w=>known.set(w.workId,w),
    replace};
  paint();
  place();
  return {ok:true};
}
