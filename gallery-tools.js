import {loadLocation} from './directory.js';
import {xPage} from './network.js';
import {copyable,measureCandidates,enablePostButton,dayOf} from './gallery-plus.js';

const el=id=>document.getElementById(id);
export function setupTools({state,manager,side,toast,rescan,refresh,download,openManager,persistPicks}){
  const box=el('toolbox');
  const close=()=>box.close();
  const selected=()=>state.raw.filter(i=>state.selected.has(i.url));
  let port=null;
  function active(on){
    el('postOverlay').textContent=on?'关闭网页悬浮下载':'开启网页悬浮下载';
    el('postOverlay').setAttribute('aria-pressed',String(on));
  }
  function disconnect(){
    port?.disconnect();
    port=null;
    active(false);
  }
  function cleanup(){
    state.collector?.abort();
    state.measuring?.abort();
    disconnect();
  }
  window.addEventListener('pagehide',cleanup);
  const postValues=()=>({
    author:el('byAuthor').value.trim().replace(/^@/,''),
    since:el('since').value,until:el('until').value,group:el('groupPosts').checked
  });
  function setPosts({author='',since='',until='',group=false}={}){
    el('byAuthor').value=author;
    el('since').value=since;
    el('until').value=until;
    el('groupPosts').checked=!!group;
    state.posts=postValues();
    const parts=[author?'@'+author:'',since&&'从 '+since,until&&'至 '+until,group?'按帖分组':''].filter(Boolean);
    el('filterNote').hidden=!parts.length;
    el('filterLabel').textContent=parts.join(' · ');
  }
  function clear(){
    cleanup();
    setPosts();
    el('ignoreHistory').checked=false;
    updateBypass();
  }
  function updateBypass(){
    const on=el('ignoreHistory').checked;
    el('toolsBtn').classList.toggle('bypass',on);
    el('toolsBtn').title=on?'下次下载将忽略历史，点击工具可取消':'采集、分组、Pixiv 专区与下载工具';
    el('downloadBtn').title=on?'本次下载忽略历史':'下载当前列表中的已选项';
  }
  function resetBypass(){
    el('ignoreHistory').checked=false;
    updateBypass();
  }
  el('ignoreHistory').onchange=updateBypass;
  el('clearPostNote').onclick=()=>{setPosts();refresh();};
  el('clearPostFilters').onclick=()=>{setPosts();refresh();};
  el('applyPostFilters').onclick=()=>{
    const input=postValues();
    if(input.since&&input.until&&input.since>input.until){
      el('until').setCustomValidity('结束日期不能早于开始日期');
      el('until').reportValidity();
      return;
    }
    setPosts(input);
    close();
    refresh();
  };
  for(const id of ['until','since'])el(id).oninput=()=>el('until').setCustomValidity('');
  function verifyQueue(){
    if(xPage(state.page?.url)||el('quality').value!=='hd')return [];
    return state.view.filter(i=>i.kind==='image'&&!i.original&&!i.workId&&i.alternatives?.length&&!i.verified).slice(0,60);
  }
  function show(){
    const onX=xPage(state.page?.url)&&!state.page?.problem;
    const busy=state.busy||!!state.measuring||!!state.collector;
    el('collectTools').hidden=!state.page||!!state.page.workList||!!state.page.artwork||!!state.page.problem;
    el('continuous').disabled=el('appendScan').disabled=busy;
    el('postTools').hidden=!onX;
    el('postOverlay').disabled=busy;
    el('verifyQuality').hidden=el('verifyHint').hidden=onX;
    el('verifyQuality').disabled=busy||!verifyQueue().length;
    el('sendTools').disabled=busy||!state.selected.size||!!state.page?.workList;
    el('sendTools').textContent='处理已选'+(state.selected.size?' · '+state.selected.size:'');
    el('sideOpen').hidden=side||manager||!chrome.sidePanel?.open;
    el('collectHint').textContent='从当前位置向下采集，最多保留 '+state.settings.maxItems+' 项。'+(manager||side?'可随时停止。':'连续采集将在独立图库中运行。');
    setPosts(state.posts);
    box.showModal();
  }
  el('toolsBtn').onclick=show;
  el('closeTools').onclick=close;
  box.addEventListener('click',e=>{if(e.target===box&&e.target.getBoundingClientRect().toJSON){
    const r=box.getBoundingClientRect();
    if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)close();
  }});
  el('appendScan').onclick=()=>{close();rescan(false,{append:true});};
  el('continuous').onclick=()=>{
    close();
    const steps=Number(el('scanLimit').value);
    if(!manager&&!side)return openManager(false,{steps});
    return rescan(false,{append:true,steps});
  };
  el('runStop').onclick=()=>{
    state.collector?.abort();
    state.measuring?.abort();
    el('runLabel').textContent='正在停止…';
  };
  function runLabel(label){
    el('runLabel').textContent=label;
    el('runBar').hidden=!label;
  }
  el('verifyQuality').onclick=async()=>{
    close();
    const queue=verifyQueue();
    if(!queue.length||state.busy||state.measuring)return;
    const op=state.measuring=new AbortController();
    runLabel('准备核对 '+queue.length+' 张');
    el('quality').disabled=true;
    try{
      const {changes,blocked}=await measureCandidates(queue,state.page.url,op.signal,runLabel);
      if(state.measuring!==op)return;
      let upgraded=0;
      for(const item of queue){
        const replacement=changes.get(item.url);
        if(!replacement)continue;
        if(item.url!==replacement.url){
          if(state.selected.delete(item.url))state.selected.add(replacement.url);
          upgraded++;
        }
        Object.assign(item,replacement);
      }
      state.raw=[...new Map(state.raw.map(i=>[i.url,i])).values()];
      refresh();
      toast((blocked?'来源限流，已暂停。':op.signal.aborted?'已停止。':'')+'已比对 '+changes.size+' 张，升级 '+upgraded+' 张。未能核对的保留原选择。','ok',5000);
    }catch{toast('本次未完成核对，已保留原选择。','error');}
    finally{
      if(state.measuring===op){
        state.measuring=null;
        el('quality').disabled=false;
        runLabel('');
      }
    }
  };
  function go(path){
    close();
    return chrome.tabs.create({url:chrome.runtime.getURL(path)});
  }
  el('toolSettings').onclick=()=>{close();chrome.runtime.openOptionsPage();};
  for(const b of box.querySelectorAll('[data-center]'))b.onclick=()=>go('center.html#'+b.dataset.center);
  el('pixivPro').onclick=async()=>{
    if((await loadLocation()).privateMode)return go('pixiv-pro.html');
    const p=state.page;
    const id=p?.artwork||p?.author;
    const hash=/^\d+$/.test(id)?'#'+(p.artwork?'artworks':'users')+'/'+id:'';
    go('pixiv-pro.html'+hash);
  };
  el('sendTools').onclick=async()=>{
    const items=selected().filter(i=>!i.workId).map(({url,name,kind,stream,original,width,height,motionVideo})=>
      ({url,name,kind,stream,original,width,height,motionVideo}));
    if(!items.length)return;
    close();
    const key=crypto.randomUUID();
    try{
      await chrome.storage.session.set({['tool:'+key]:{items,pageUrl:new URL(state.page.url).origin+'/',at:Date.now()}});
      await go('center.html#tools?key='+key);
    }catch{
      chrome.storage.session.remove('tool:'+key).catch(()=>{});
      toast('未能打开媒体工具，请减少勾选数量再试','error');
    }
  };
  el('sideOpen').onclick=()=>{
    close();
    chrome.sidePanel.open({windowId:state.tab?.windowId??chrome.windows.WINDOW_ID_CURRENT})
      .catch(()=>toast('浏览器未能打开侧栏，请使用独立图库','error'));
  };
  el('downloadAcross').onclick=()=>download(selected(),true);
  el('copyBtn').onclick=async()=>{
    const collection=state.page?.workList?selected():state.view.filter(i=>state.selected.has(i.url));
    const links=collection.map(i=>i.url).filter(copyable);
    const omitted=collection.length-links.length;
    if(!links.length)return toast(omitted?'已拦截可能带有身份或签名参数的链接':'请先勾选媒体');
    try{
      await navigator.clipboard.writeText(links.join('\n'));
      toast('已复制 '+links.length+' 个链接'+(omitted?'，已跳过 '+omitted+' 个可能敏感的地址':''),'ok');
    }catch{toast('请允许剪贴板访问后再试','error');}
  };
  async function overlay(){
    close();
    if(port){disconnect();return;}
    if(!manager&&!side)return openManager(false,{overlay:true});
    try{
      const id=state.tab.id;
      port=await enablePostButton(id,state.scope,async(postId,current)=>{
        if(current!==port||state.busy||state.measuring||state.submitting)return false;
        const ok=await rescan(false,{append:true});
        if(!ok||port!==current)return false;
        const media=state.raw.filter(i=>i.postId===postId);
        if(!media.length)return toast('本帖没有可用媒体，请确认页面已加载或提高采集上限');
        return download(media,true);
      },disconnected=>{if(port===disconnected)disconnect();});
      active(true);
      toast('悬停 X 帖子可下载整帖。关闭图库或切换页面即停止。','ok');
      if(manager)await chrome.tabs.update(id,{active:true});
    }catch(e){disconnect();toast(e.message,'error');}
  }
  el('postOverlay').onclick=overlay;
  function heading(item,items){
    const row=document.createElement('div');
    row.className='post-heading';
    const label=document.createElement('strong');
    const date=dayOf(item);
    label.textContent=[item.authorName?'@'+item.authorName:item.postId?'#'+item.postId:'未关联帖子',date,items.length+' 项'].filter(Boolean).join(' · ');
    label.title=label.textContent+(item.postId?' · #'+item.postId:'');
    const pick=document.createElement('button');
    pick.className='mini';
    pick.textContent='整组勾选';
    pick.onclick=()=>{
      const all=items.every(i=>state.selected.has(i.url));
      for(const i of items){
        if(all)state.selected.delete(i.url);else state.selected.add(i.url);
      }
      persistPicks();
    };
    const save=document.createElement('button');
    save.className='mini';
    save.dataset.icon='download';
    save.textContent='下载本组';
    save.title='下载本帖在当前筛选中的全部媒体';
    save.onclick=()=>download(items);
    row.append(label,pick,save);
    return row;
  }
  return {clear,setPosts,runLabel,overlay,heading,resetBypass};
}
