// 只改变显示坐标，DOM、Shift 连选、大图前后翻页和下载顺序保持一致。
export function initGalleryLayout({manager,layout,save,refreshPanel}) {
  const root=document.documentElement;
  const get=id=>document.getElementById(id);
  const grid=get('grid');
  let frame=0;
  function requestLayout(){
    if(frame || root.dataset.layout!=='masonry')return;
    frame=requestAnimationFrame(arrange);
  }
  function arrange(){
    frame=0;
    if(grid.hidden||root.dataset.layout!=='masonry'||!grid.clientWidth)return;
    const style=getComputedStyle(grid);
    const pad=parseFloat(style.paddingInlineStart),gutter=parseFloat(style.columnGap);
    const space=grid.clientWidth-pad-parseFloat(style.paddingInlineEnd);
    const preferred=Number(get('sizeSlider').value);
    const cols=manager?Math.max(1,Math.floor((space+gutter)/(preferred+gutter))):root.classList.contains('side')?Math.max(1,Math.min(4,Math.floor((space+gutter)/(133+gutter)))):3;
    const w=(space+gutter)/cols-gutter;
    const columns=Array(cols).fill(parseFloat(style.paddingTop));
    const first=grid.querySelector('.meta');
    const caption=root.classList.contains('show-info')&&first?first.offsetHeight:0;
    // 保留列表中首个可见项的位置，避免延迟加载的图片把视口推走。
    const top=grid.scrollTop;
    let anchorY;
    for(const tile of grid.children){
      if(tile.classList.contains('post-heading')){
        const line=Math.max(...columns);
        tile.style.setProperty('--wall-y',line+'px');
        columns.fill(line+tile.offsetHeight+gutter);
        continue;
      }
      if(!tile.classList.contains('card'))continue;
      const col=columns.indexOf(Math.min(...columns));
      const image=tile.querySelector('.thumb img');
      const ratio=image?.naturalWidth ? image.naturalHeight/image.naturalWidth :
        Number(tile.dataset.ratio)||(tile.classList.contains('work-card')?1:.75);
      // 极长图和全景图限制占位高度，缩略图仍完整显示。
      const h=Math.round(w*Math.min(2.6,Math.max(.55,ratio)));
      const y=columns[col];
      const prev=tile.wallBox;
      if(top>0 && prev && prev.y<=top && prev.end>top && anchorY===undefined)anchorY=top+y-prev.y;
      if(!prev||prev.y!==y||prev.col!==col||prev.h!==h||prev.w!==w||prev.pad!==pad||prev.gap!==gutter){
        tile.style.setProperty('--wall-x',pad+col*(w+gutter)+'px');
        tile.style.setProperty('--wall-y',y+'px');
        tile.style.setProperty('--wall-w',w+'px');
        tile.style.setProperty('--wall-h',h+'px');
      }
      columns[col]+=h+caption+gutter;
      tile.wallBox={y,end:columns[col],col,w,h,pad,gap:gutter};
    }
    const end=Math.max(...columns);
    const more=grid.querySelector('.more-note');
    if(more)more.style.setProperty('--wall-y',end+'px');
    grid.style.setProperty('--wall-height',(end+(more?44:0))+'px');
    if(anchorY!==undefined && Math.abs(anchorY-top)>=1)grid.scrollTop=anchorY;
  }
  const observer=new ResizeObserver(requestLayout);
  observer.observe(grid);
  new MutationObserver(requestLayout).observe(grid,{childList:true});
  grid.addEventListener('load',requestLayout,true);
  get('sizeSlider').addEventListener('input',requestLayout);
  get('infoBtn').addEventListener('click',requestLayout);
  function setLayout(mode,remember=true){
    const wall=mode==='masonry';
    if(remember && root.dataset.layout===mode)return;
    const anchor=remember && grid.scrollTop>0 ?
      [...grid.querySelectorAll('.card')].find(card=>card.offsetTop+card.offsetHeight>grid.scrollTop):null;
    root.dataset.layout=wall?'masonry':'grid';
    for(const [id,on] of [['masonryBtn',wall],['gridBtn',!wall]])get(id).setAttribute('aria-pressed',String(on));
    get('fitBtn').disabled=wall;
    if(wall)requestLayout();
    if(remember){
      save({layout:mode});
      requestAnimationFrame(()=>{
        if(anchor?.isConnected)grid.scrollTop=Math.max(0,anchor.offsetTop-3);
      });
    }
  }
  get('masonryBtn').onclick=()=>setLayout('masonry');
  get('gridBtn').onclick=()=>setLayout('grid');
  setLayout(layout.layout,false);
  const focus=get('focusBtn');
  function compact(on){
    if(!manager)return;
    root.classList.toggle('focused',on);
    focus.dataset.icon=on?'restore':'focus';
    focus.setAttribute('aria-pressed',String(on));
    focus.title=on?'退出专注浏览（Esc）':'专注浏览（F）';
    focus.setAttribute('aria-label',on?'退出专注浏览':'专注浏览');
    refreshPanel();
  }
  focus.onclick=()=>compact(!root.classList.contains('focused'));
  document.addEventListener('keydown',event=>{
    if(document.querySelector('dialog[open]')||event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
      event.repeat || !get('viewer').hidden || !get('taskShade').hidden ||
      event.target.closest?.('input:not([type=checkbox]),textarea,select,[contenteditable]'))return;
    const active=root.classList.contains('focused');
    if(event.key==='/'){
      event.preventDefault();
      if(active)compact(false);
      get('search').focus();
      get('search').select();
    }else if(manager && event.key.toLowerCase()==='f'){
      event.preventDefault();compact(!active);
    }else if(active && event.key==='Escape'){
      event.preventDefault();compact(false);focus.focus();
    }
  });
}
