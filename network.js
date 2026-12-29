// 所有网络图片（缩略图、大图、备用地址、下载）均经过这一策略。仅依赖 URL，不读取 Cookie。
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
export function canSignIn(origin){
  if(!optionalOrigin(origin))return false;
  const u=new URL(origin);
  return u.protocol==='https:'&&!protectedHost(u)&&!onLoopback(u);
}
export function imagePolicy(raw,source,authorized=''){
  const u=new URL(raw);
  const same=u.origin===source;
  const local=same && onLoopback(u) && u.protocol==='http:';
  if((u.protocol!=='https:'&&!local)||u.username||u.password||u.hostname.endsWith('.'))
    throw new Error('只支持安全的 HTTPS 图片，已阻止该地址');
  const pixivCDN=source===pixiv && u.hostname.endsWith('.pximg.net')&&!u.port;
  if(source===pixiv && !pixivCDN && !same)throw new Error('已阻止 Pixiv 页面中的外部图源');
  const login=same&&source===authorized&&canSignIn(source);
  return {credentials:login?'include':'omit',referrer:pixivCDN||same?source+'/':''};
}
