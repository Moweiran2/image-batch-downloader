// 所有网络媒体（缩略图、大图、备用地址、下载）均经过这一策略。仅依赖 URL，不读取 Cookie。
export const pixiv='https://www.pixiv.net';
export const onLoopback=u=>['localhost','127.0.0.1'].includes(u.hostname);
const isService=(h,domain)=>h===domain||h.endsWith('.'+domain);
export const protectedHost=u=>{
  const h=u.hostname.toLowerCase().replace(/\.+$/,'');
  return ['pixiv.net','pximg.net','pixiv.me','pixiv.org'].some(d=>isService(h,d));
};
export function optionalOrigin(raw){
  try{
    const u=new URL(raw);
    if(u.username||u.password||u.hostname.endsWith('.')||u.hostname.includes('*')||
      (u.protocol!=='https:' && !(u.protocol==='http:' && onLoopback(u))))return '';
    if(u.origin===pixiv || isService(u.hostname,'pximg.net'))return '';
    return u.origin;
  }catch{return '';}
}
export function pattern(origin){
  const u=new URL(origin);
  return u.protocol+'//'+u.hostname+'/*';
}
// 权限事件按站点模式给出，不含具体端口和请求路径。精确匹配域名边界。
export function matchesSite(origins,raw){
  let u;
  try{u=new URL(raw);}catch{return false;}
  if(!['http:','https:'].includes(u.protocol))return false;
  return origins.some(rule=>{
    if(rule==='<all_urls>')return true;
    const m=/^(\*|https?):\/\/([^/]+)\//i.exec(rule);
    if(!m||m[1]!=='*'&&m[1].toLowerCase()+':'!==u.protocol)return false;
    const host=m[2].toLowerCase();
    return host==='*'||u.hostname===host||host.startsWith('*.')&&
      (u.hostname===host.slice(2)||u.hostname.endsWith(host.slice(1)));
  });
}
export function xPage(raw){
  try{return /^https:\/\/(?:(?:www|mobile|platform)\.)?(?:x|twitter)\.com$/.test(new URL(raw).origin);}
  catch{return false;}
}
export function xMediaUrl(raw){
  try{
    const u=new URL(raw);
    return !u.username&&!u.password&&['https://pbs.twimg.com','https://video.twimg.com'].includes(u.origin);
  }catch{return false;}
}
export function canSignIn(origin){
  if(!optionalOrigin(origin))return false;
  const u=new URL(origin);
  return u.protocol==='https:'&&!protectedHost(u)&&!onLoopback(u)&&!isService(u.hostname,'twimg.com')&&!isService(u.hostname,'x.com')&&!isService(u.hostname,'twitter.com');
}
export function imagePolicy(raw,source,authorized=''){
  const u=new URL(raw);
  const same=u.origin===source;
  const local=same && onLoopback(u) && u.protocol==='http:';
  if((u.protocol!=='https:'&&!local)||u.username||u.password||u.hostname.endsWith('.'))
    throw new Error('只支持安全的 HTTPS 媒体，已阻止该地址');
  if(xPage(source)){
    if(!xMediaUrl(raw))throw new Error('已阻止 X 页面中的外部媒体来源');
    return {credentials:'omit',referrer:''};
  }
  const pixivCDN=source===pixiv && u.hostname.endsWith('.pximg.net')&&!u.port;
  if(source===pixiv && !pixivCDN && !same)throw new Error('已阻止 Pixiv 页面中的外部图源');
  const login=same&&source===authorized&&canSignIn(source);
  return {credentials:login?'include':'omit',referrer:pixivCDN||same?source+'/':''};
}
