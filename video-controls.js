// 每个视频单独限速。暂停只控制网络读取和分片提交，不改变浏览器已经接收的字节。
export function preferences(media){
  const h=Number(media.streamHeight),lang=String(media.audioLanguage||'').toLowerCase();
  const rate=Number(media.rateKiB);
  return {
    height:[480,720,1080,1440,2160].includes(h)?h:0,
    language:/^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/.test(lang)?lang:'',
    rate:media.transfer&&Number.isFinite(rate)&&rate>0?Math.min(102400,Math.max(128,Math.floor(rate))):0
  };
}

export function sleep(ms,signal){
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const handle=setTimeout(()=>{signal.removeEventListener('abort',cancel);resolve();},ms);
    function cancel(){clearTimeout(handle);reject(signal.reason);}
    signal.addEventListener('abort',cancel,{once:true});
  });
}

export function flow(signal,rate,paused=false){
  let pending,next=0;
  const release=()=>{pending?.resolve();pending=null;};
  signal.addEventListener('abort',release,{once:true});
  function pause(stop){
    if(stop&&!pending&&!signal.aborted){
      let resolve;
      const promise=new Promise(wake=>{resolve=wake;});
      pending={promise,resolve};
    }
    if(!stop)release();
  }
  pause(paused);
  // 限制单次等待，给撤销、恢复和超时管理保留反应机会。
  async function gate(bytes=0){
    signal.throwIfAborted();
    if(rate&&bytes)next=Math.max(next,performance.now()-50)+bytes*1000/(rate*1024);
    for(;;){
      if(pending)await pending.promise;
      signal.throwIfAborted();
      const delay=next-performance.now();
      if(delay<25)return;
      await sleep(Math.min(500,delay),signal);
    }
  }
  return {gate,pause,get paused(){return Boolean(pending);},
    get throttled(){return rate>0&&next>performance.now();}};
}

// 浏览器存储配额是估计值。接口不可用时仍由实际的写入结果决定成功与否。
export async function available(){
  try{
    const {quota,usage}=await navigator.storage.estimate();
    if(Number.isFinite(quota)&&quota>0&&Number.isFinite(usage)&&usage>=0)return Math.max(0,quota-usage);
  }catch{}
  return Infinity;
}
