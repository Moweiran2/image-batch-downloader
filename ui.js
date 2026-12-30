// 主题是设备偏好，不改变下载及站点访问设置。
const media=window.matchMedia('(prefers-color-scheme: dark)');
let mode='auto';
function renderTheme(value) {
  mode=['dark','light'].includes(value)?value:'auto';
  const dark=mode==='dark'||(mode==='auto' && media.matches);
  document.documentElement.dataset.scheme=dark?'dark':'light';
  for(const button of document.querySelectorAll('[data-theme]')){
    button.setAttribute('aria-pressed',String(button.dataset.theme===mode));
  }
  const quick=document.getElementById('themeBtn');
  if(quick){
    quick.dataset.icon=dark?'sun':'moon';
    quick.title=dark?'切换到浅色模式':'切换到深色模式';
    quick.setAttribute('aria-label',quick.title);
  }
}
function setTheme(value){
  renderTheme(value);
  chrome.storage.local.set({theme:mode}).catch(()=>{});
}
renderTheme(mode);
media.addEventListener('change',()=>renderTheme(mode));
// 固定调色板，拒绝把存储中的任意字符串用于样式。
const palette=['jade','blue','iris','clay'];
function renderAccent(value){
  const color=palette.includes(value)?value:'jade';
  document.documentElement.dataset.accent=color;
  for(const button of document.querySelectorAll('[data-color]')){
    button.setAttribute('aria-pressed',String(button.dataset.color===color));
  }
}
for(const button of document.querySelectorAll('[data-color]')){
  button.addEventListener('click',async()=>{
    const accent=button.dataset.color;
    renderAccent(accent);
    try{await chrome.storage.local.set({accent});}
    catch{
      const saved=await chrome.storage.local.get('accent').catch(()=>({}));
      renderAccent(saved.accent);
      const note=document.getElementById('colorNote');
      if(note)note.textContent='未能记住强调色，请重试。';
    }
  });
}
renderAccent();
chrome.storage.local.get(['theme','accent']).then(data=>{
  renderTheme(data.theme);
  renderAccent(data.accent);
}).catch(()=>{});
chrome.storage.onChanged.addListener((changes,area)=>{
  if(area==='local' && changes.accent)renderAccent(changes.accent.newValue);
  if(area==='local' && changes.theme)renderTheme(changes.theme.newValue);
});
for(const button of document.querySelectorAll('[data-theme]')){
  button.addEventListener('click',()=>setTheme(button.dataset.theme));
}
document.getElementById('themeBtn')?.addEventListener('click',()=>setTheme(
  document.documentElement.dataset.scheme==='dark'?'light':'dark'
));

chrome.storage.local.get('language').then(p=>{if(p.language==='en')return import('./i18n.js');}).catch(()=>{});
