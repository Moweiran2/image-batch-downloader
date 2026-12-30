// 媒体已压缩。ZIP 采用 Store，各分包独立写中央目录，不会将视频重新编码。
const table=Uint32Array.from({length:256},(_,n)=>{
  let c=n;
  for(let i=0;i<8;i++)c=c&1?0xedb88320^(c>>>1):c>>>1;
  return c>>>0;
});
async function crc(blob){
  let value=-1;
  const reader=blob.stream().getReader();
  while(true){
    const chunk=await reader.read();if(chunk.done)break;
    for(const b of chunk.value)value=(value>>>8)^table[(value^b)&255];
  }
  return (value^-1)>>>0;
}
function block(n){
  const buf=new ArrayBuffer(n),v=new DataView(buf);
  return {buf,u16:(i,x)=>v.setUint16(i,x,true),u32:(i,x)=>v.setUint32(i,x,true)};
}
export class Archive{
  entries=[];body=[];offset=0;indexSize=0;
  get size(){return this.offset+this.indexSize+22;}
  async add(name,blob){
    const entry=new TextEncoder().encode(name),sum=await crc(blob);
    if(blob.size>0xffffffff||entry.length>65535||this.entries.length>=65535)throw Error('超出单包上限');
    const today=new Date(),time=(today.getHours()<<11)|(today.getMinutes()<<5)|(today.getSeconds()>>1);
    const date=(today.getFullYear()-1980)<<9|(today.getMonth()+1)<<5|today.getDate();
    for(const central of [false,true]){
      const h=block(central?46:30),p=central?6:4;
      h.u32(0,central?0x02014b50:0x04034b50);
      h.u16(4,20);h.u16(p,20);h.u16(p+2,0x800);h.u16(p+6,time);h.u16(p+8,date);
      h.u32(p+10,sum);h.u32(p+14,blob.size);h.u32(p+18,blob.size);h.u16(p+22,entry.length);
      if(central){
        h.u32(42,this.offset);this.entries.push(new Blob([h.buf,entry]));this.indexSize+=46+entry.length;
      }else this.body.push(h.buf,entry,blob);
    }
    this.offset+=30+entry.length+blob.size;
  }
  file(){
    const h=block(22);h.u32(0,0x06054b50);h.u16(8,this.entries.length);h.u16(10,this.entries.length);
    h.u32(12,this.indexSize);h.u32(16,this.offset);
    return new Blob([...this.body,...this.entries,h.buf],{type:'application/zip'});
  }
}
