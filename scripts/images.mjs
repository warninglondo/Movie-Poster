import https from 'node:https';
import dns from 'node:dns/promises';
import {createHash} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import ipaddr from 'ipaddr.js';
import sharp from 'sharp';
import {nextCursor,stop} from './notion.mjs';
export const hash=data=>createHash('sha256').update(data).digest('hex');
const maxBytes=24*1024*1024;
export function publicIP(address){
  const ip=ipaddr.parse(address);
  return ip.range()==='unicast'&&(ip.kind()==='ipv4'||ip.match(ipaddr.parse('2000::'),3));
}
async function download(url,redirects=0){
  const u=new URL(url);
  if(u.protocol!=='https:'||u.port||u.username||u.password||redirects>4)throw Error();
  const host=u.hostname.replace(/^\[|\]$/g,'');
  const ips=await dns.lookup(host,{all:true});
  if(!ips.length||!ips.every(i=>publicIP(i.address)))throw Error();
  const ip=ips.find(i=>i.family===4)||ips[0];
  // Pin the checked address for this connection, keeping TLS hostname validation.
  const response=await new Promise((resolve,reject)=>{
    https.get(u,{agent:false,family:ip.family,autoSelectFamily:false,
      lookup:(_,opts,cb)=>opts.all?cb(null,[ip]):cb(null,ip.address,ip.family),
      signal:AbortSignal.timeout(18000),headers:{Accept:'image/*'}},resolve).on('error',reject);
  });
  const {headers,statusCode:code}=response;
  if([301,302,303,307,308].includes(code)&&headers.location){
    response.destroy();
    return download(new URL(headers.location,u),redirects+1);
  }
  if(code!==200||Number(headers['content-length'])>maxBytes||
     !/^(image\/|application\/octet-stream)/i.test(headers['content-type']||'')){
    response.destroy();throw Error();
  }
  let size=0;
  const chunks=[];
  for await(const part of response){
    if((size+=part.length)>maxBytes)throw Error();
    chunks.push(part);
  }
  return Buffer.concat(chunks);
}
export async function optimize(data){
  const image=sharp(data,{limitInputPixels:40000000,failOn:'error'});
  const meta=await image.metadata();
  if(!['jpeg','png','webp','gif','heif','tiff'].includes(meta.format)||Math.min(meta.width,meta.height)<96)throw Error();
  return image.rotate().resize({width:1600,height:1800,fit:'inside',withoutEnlargement:true})
    .webp({quality:90}).toBuffer();
}
export async function fetchImage(url){
  for(let n=0;n<3;n++){
    try{return await optimize(await download(url))}
    catch{if(n<2)await wait(600*2**n)}
  }
}
function link(file){
  return file?.external?.url||file?.file?.url;
}
async function* inside(api,id,info,seen){
  if(seen.has(id))return;
  seen.add(id);
  let cursor;
  do{
    const params=new URLSearchParams({page_size:100});
    if(cursor)params.set('start_cursor',cursor);
    const r=await api('blocks/'+encodeURIComponent(id)+'/children?'+params);
    for(const block of r.results){
      if(block.in_trash||block.archived||block.is_archived)continue;
      if(block.type==='bookmark'||block.type==='link_preview')info.bookmark=true;
      if(block.type==='image')yield block.image;
      if(block.has_children&&!['child_page','child_database','link_to_page'].includes(block.type))
        yield* inside(api,block.id,info,seen);
    }
    cursor=nextCursor(r,cursor);
  }while(cursor);
}
async function* sources(api,row,files,info){
  yield* inside(api,row.id,info,new Set());
  for(const p of files){
    const list=row.properties[p.name]?.files;
    if(!Array.isArray(list))stop('Missing Files property.');
    for(const item of list)yield item;
  }
  if(row.cover)yield row.cover;
}
export async function extract(api,row,files,load=fetchImage){
  const info={bookmark:false,failed:false};
  const tried=new Set();
  for(let attempt=0;attempt<2;attempt++){
    let expired=false;
    for await(const item of sources(api,row,files,info)){
      const url=link(item);
      if(!url||tried.has(url)||/\.(?:pdf|mp4|mov|zip|mp3|docx?)(?:[?#]|$)/i.test(url))continue;
      tried.add(url);
      const data=await load(url);
      if(data)return {...info,data};
      info.failed=true;
      if(item.file)expired=true;
    }
    if(!expired)break;
    // A fresh traversal renews signed block URLs.
  }
  return info;
}
