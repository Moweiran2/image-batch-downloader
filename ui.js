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
chrome.storage.local.get('theme').then(data=>renderTheme(data.theme)).catch(()=>{});
chrome.storage.onChanged.addListener((changes,area)=>{
  if(area==='local' && changes.theme)renderTheme(changes.theme.newValue);
});
for(const button of document.querySelectorAll('[data-theme]')){
  button.addEventListener('click',()=>setTheme(button.dataset.theme));
}
document.getElementById('themeBtn')?.addEventListener('click',()=>setTheme(
  document.documentElement.dataset.scheme==='dark'?'light':'dark'
));
