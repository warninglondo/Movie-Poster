import {setTimeout as wait} from 'node:timers/promises';

// Ordered exact aliases. Set an exact name first if your workspace differs.
export const fields = {
  media:['Media Type'], status:['Resource Status'],
  rating:['Rating','Personal Rating','Display Ranking'],
  name:['Display Name'], files:[] // empty searches all Files & Media fields
};
export const version='2026-12-01';
export function stop(message){throw Object.assign(new Error(message),{safe:true})}
export function client(){
  const {NOTION_TOKEN:token,NOTION_DATA_SOURCE_ID:id,GITHUB_ACTIONS}=process.env;
  if(GITHUB_ACTIONS!=='true'||!token||!id)stop('Missing Actions secrets or Actions runtime.');
  if(!/^[a-f0-9-]{32,36}$/i.test(id))stop('Check the data source ID format.');
  let next=0;
  async function api(path,body){
    for(let i=0;i<6;i++){
      await wait(Math.max(0,next-Date.now()));
      next=Date.now()+360;
      let res;
      try{
        res=await fetch('https://api.notion.com/v1/'+path,{
          headers:{Authorization:'Bearer '+token,'Notion-Version':version,'Content-Type':'application/json'},
          method:body?'POST':'GET',body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(30000)
        });
        if(res.ok)return await res.json();
      }catch{res=null}
      if(res && ![408,409,429].includes(res.status)&&res.status<500){
        stop(({401:'Notion rejected authentication.',403:'Check Notion read permissions.',404:'Check data source ID and connection access.',400:'Notion rejected the query. Verify schema and API version.'})[res.status]||'Notion request rejected.');
      }
      await wait(Math.max(750*2**i,1000*Number(res?.headers.get('retry-after')||0)));
    }
    stop('Notion unavailable or rate limited after retries.');
  }
  return {api,source:'data_sources/'+id};
}

export function schema(properties,report){
  const entries=Object.entries(properties||{}).map(([name,p])=>({name,type:p.type,options:p[p.type]?.options}));
  const map={},missing=[];
  for(const [key,aliases] of Object.entries(fields)){
    if(key==='files'){
      map.files=entries.filter(p=>p.type==='files'&&(!aliases.length||aliases.includes(p.name)));
      for(const f of map.files)report('files',f);
      if(aliases.length&&!map.files.length)stop('Files mapping missing.');
      continue;
    }
    for(const alias of aliases){
      const found=entries.filter(p=>p.name.trim().toLowerCase()===alias.toLowerCase());
      if(found.length===1){map[key]=found[0];break}
    }
    const p=map[key];
    if(!p){
      const candidates=entries.filter(e=>aliases.some(a=>e.name.toLowerCase().startsWith(a.split(' ')[0].toLowerCase())));
      for(const candidate of candidates)report(key+' candidate',candidate);
      missing.push(key);
      continue;
    }
    report(key,p);
    if(!['title','rich_text','select','multi_select','status','formula','rollup',...(key==='rating'?['number']:[])].includes(p.type))stop('Unsupported property type for '+key);
    const expected={media:'Film',status:'Archived'}[key];
    if(expected&&p.options&&!p.options.some(o=>o.name===expected))stop('Required option missing for '+key);
  }
  if(missing.length)stop('Missing or ambiguous mappings for '+missing.join(', ')+'. Check scripts/notion.mjs.');
  return map;
}

export function values(p){
  if(!p||p.has_more)stop('Missing or truncated property. Check mappings.');
  const v=p[p.type];
  if(v===undefined)stop('Incomplete property response.');
  switch(p.type){
    case 'formula':case 'rollup':return values(v);
    case 'array':return v.flatMap(values);
    case 'title':case 'rich_text':return [v.map(t=>t.plain_text).join('').trim()];
    case 'select':case 'status':return v?[v.name]:[];
    case 'multi_select':return v.map(o=>o.name);
    case 'string':case 'number':return v===null?[]:[v];
    default:stop('Unexpected formula or rollup result type.');
  }
}
export function rating(value){
  if(value==null||String(value).trim()==='')return null;
  const match=String(value).trim().match(/^★?\s*(\d+(?:[.,]\d+)?)\s*(?:\/\s*10)?$/u);
  return match?Number(match[1].replace(',','.')):NaN;
}
export function parseName(value){
  const m=String(value||'').trim().match(/^(.+?)\s*\((\d{4})\)$/u);
  if(!m)stop('An eligible display name needs a final (YYYY).');
  let title=m[1].trim();
  if(!title)stop('Empty movie title.');
  if(title===title.toUpperCase())title=title.toLowerCase().replace(/(^|[^\p{L}\p{M}\p{N}'’])(\p{L})/gu,(_,a,b)=>a+b.toUpperCase());
  return {title,year:Number(m[2])};
}
function property(row,field){
  const p=row.properties?.[field.name];
  if(p?.type!==field.type)stop('Property response differs from schema.');
  return values(p).filter(v=>v!==''&&v!=null);
}
export function eligible(row,map,counts){
  if(row.in_trash||row.archived||row.is_archived)return;
  function matches(field,target){
    const list=property(row,field);
    if(list.some(x=>typeof x!=='string'))stop('Expected textual classification.');
    return list.some(v=>v.trim()===target);
  }
  if(!matches(map.media,'Film'))return;
  counts.films++;
  if(!matches(map.status,'Archived'))return;
  counts.watched++;
  const scores=[...new Set(property(row,map.rating).map(rating).filter(x=>x!==null))];
  if(scores.length>1)stop('Ambiguous personal rating rollup.');
  const [score]=scores;
  if(Number.isNaN(score)){counts.invalid++;return}
  if(!(score>=7&&score<=10))return;
  counts.eligible++;
  const names=property(row,map.name);
  if(names.length!==1||typeof names[0]!=='string')stop('Expected one display name.');
  return {...parseName(names[0]),score,row};
}

export async function* rows({api,source},map,diagnostic,lo=0,hi=null){
  const params=new URLSearchParams(),filters=[];
  for(const p of Object.values(map).flat())params.append('filter_properties',p.name);
  for(const [p,value] of [[map.media,'Film'],...diagnostic?[]:[[map.status,'Archived']]]){
    if(['select','status','multi_select'].includes(p.type))
      filters.push({property:p.name,[p.type]:{[p.type==='multi_select'?'contains':'equals']:value}});
  }
  if(!diagnostic&&map.rating.type==='number')filters.push({property:map.rating.name,number:{greater_than_or_equal_to:7}});
  if(hi!==null){
    for(const [op,time] of [['on_or_after',lo],['before',hi]])
      filters.push({timestamp:'created_time',created_time:{[op]:new Date(time).toISOString()}});
  }
  let cursor;
  do{
    const r=await api(source+'/query?'+params,{page_size:100,start_cursor:cursor,
      filter:filters.length?{and:filters}:undefined});
    if(r.request_status?.type==='incomplete'){
      hi??=Date.now()+86400000;
      if(hi-lo<=1||cursor)stop('Incomplete Notion result window.');
      const mid=Math.floor((lo+hi)/2);
      yield* rows({api,source},map,diagnostic,lo,mid);
      yield* rows({api,source},map,diagnostic,mid,hi);
      return;
    }
    yield* r.results;
    cursor=nextCursor(r,cursor);
  }while(cursor);
}
export function nextCursor(r,previous){
  if(typeof r.has_more!=='boolean'||(r.has_more&&(!r.next_cursor||r.next_cursor===previous)))stop('Incomplete pagination.');
  return r.has_more?r.next_cursor:null;
}
