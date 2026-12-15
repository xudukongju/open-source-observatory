export const states = {todo:'待跟进',open:'进行中',doing:'进行中',blocked:'受阻',done:'已完成',needs_reply:'待回复',replied:'已回复',resolved:'已解决',closed:'已关闭',watching:'持续观察'};
export const distributionStates = {open:'待审中',merged:'已合入',closed:'已关闭',published:'已发布',listed:'已收录',pending_publish:'待发布',pending_submit:'待提交',planned:'待执行',removed:'已移除',paused:'已暂停',unknown:'待观测'};
export const distributionKinds = {github_pr:'Awesome PR',github_issue:'Awesome Issue',registry:'包仓库',directory:'生态目录',store:'浏览器商店',community:'社区'};
export const POLL_BACKOFF_MS = [60000, 120000, 300000];
export function nextPollDelay(failures = 0){return POLL_BACKOFF_MS[Math.min(Math.max(0, failures), POLL_BACKOFF_MS.length - 1)]}
export function slimSnapshotForCache(data){return {...validate(data), history: []}}
export function formatAge(minutes){if(!Number.isFinite(minutes)||minutes<0)return '未知时间';if(minutes<1)return '不足 1 分钟前';if(minutes<60)return `${Math.round(minutes)} 分钟前`;if(minutes<1440){const h=Math.floor(minutes/60),m=Math.round(minutes%60);return m===60?`${h+1} 小时前`:m>0?`${h} 小时 ${m} 分钟前`:`${h} 小时前`}const d=Math.floor(minutes/1440),h=Math.round((minutes%1440)/60);return h===24?`${d+1} 天前`:h>0?`${d} 天 ${h} 小时前`:`${d} 天前`}
export function sources(p){
  return [
    {...p.metrics,name:'仓库指标'},
    {...p.releases,name:'发行与下载'},
    {...p.issues,name:'Issues'},
    ...(p.promotions||[]).map(s=>({...s,name:s.key})),
    ...(p.package_metrics||[]).map(s=>({...s,name:`${s.ecosystem||'npm'} · ${s.name}`})),
    ...(p.distribution_status||[]).filter(s=>!s.static).map(s=>({...s,name:`${s.kind==='github_pr'?'外部 PR':'外部 Issue'} · ${s.label||s.key}${s.frozen?'（已归档）':''}`}))
  ];
}
export function feedback(p){return [...(p.issues?.value||[]),...(p.promotions||[]).flatMap(s=>s.value?.comments||[])].map(f=>({...f,project:p.id}))}
export function total(projects,key){const values=projects.map(p=>p.metrics?.value?.[key]);return values.some(v=>typeof v!=='number')?null:values.reduce((a,b)=>a+b,0)}
export function downloads(p){return !p.releases?.value?null:p.releases.value.reduce((sum,r)=>sum+r.assets.reduce((a,b)=>a+b.downloads,0),0)}
export function projectExternalIssues(p,account){
  if(!Array.isArray(p?.issues?.value))return null;
  return p.issues.value.filter(item=>item&&item.author&&item.author!==account).length;
}
export function externalIssuesSummary(projects,account){
  const values=projects.map(p=>projectExternalIssues(p,account));
  const hasMissing=values.some(v=>v===null);
  return {count:hasMissing?null:values.reduce((a,b)=>a+b,0),hasMissing};
}
const INTERNAL_REFERRERS=new Set(['github.com','raw.githubusercontent.com']);
export function projectTraffic(p){
  const t=p?.traffic;
  if(!t||typeof t!=='object')return null;
  const views14d=typeof t.views_14d==='number'&&Number.isFinite(t.views_14d)?t.views_14d:null;
  const uniques14d=typeof t.uniques_14d==='number'&&Number.isFinite(t.uniques_14d)?t.uniques_14d:null;
  if(views14d===null&&uniques14d===null)return null;
  const referrers14d=Array.isArray(t.referrers_14d)?t.referrers_14d:[];
  const externalReferrers14d=Array.isArray(t.external_referrers_14d)
    ?t.external_referrers_14d
    :referrers14d.filter(r=>r&&typeof r.referrer==='string'&&!INTERNAL_REFERRERS.has(r.referrer.trim().toLowerCase()));
  return {views14d,uniques14d,referrers14d,externalReferrers14d};
}
export function trafficSummary(projects){
  if(!projects.length){
    return {views14d:0,uniques14d:0,externalReferrerDomains:0,externalReferrerUniques:0,externalReferrerList:[],syncedCount:0,missingCount:0};
  }
  let viewsSum=0,uniquesSum=0,syncedCount=0,missingCount=0;
  const domainMap=new Map();
  for(const p of projects){
    const t=projectTraffic(p);
    if(!t||t.views14d===null||t.uniques14d===null){missingCount+=1;continue;}
    syncedCount+=1;
    viewsSum+=t.views14d;
    uniquesSum+=t.uniques14d;
    for(const r of t.externalReferrers14d){
      if(!r||typeof r.referrer!=='string'||!r.referrer.trim())continue;
      const key=r.referrer.trim().toLowerCase();
      const prev=domainMap.get(key)||{referrer:r.referrer.trim(),count:0,uniques:0};
      prev.count+=typeof r.count==='number'&&Number.isFinite(r.count)?r.count:0;
      prev.uniques+=typeof r.uniques==='number'&&Number.isFinite(r.uniques)?r.uniques:0;
      domainMap.set(key,prev);
    }
  }
  const externalReferrerList=[...domainMap.values()].sort((a,b)=>b.uniques-a.uniques||b.count-a.count||a.referrer.localeCompare(b.referrer));
  const externalReferrerUniques=externalReferrerList.reduce((sum,r)=>sum+r.uniques,0);
  if(missingCount>0){
    return {views14d:null,uniques14d:null,externalReferrerDomains:null,externalReferrerUniques:null,externalReferrerList,syncedCount,missingCount};
  }
  return {views14d:viewsSum,uniques14d:uniquesSum,externalReferrerDomains:externalReferrerList.length,externalReferrerUniques,externalReferrerList,syncedCount,missingCount:0};
}
export function projectNpm(p){
  const list=(p.package_metrics||[]).filter(s=>s.ecosystem==='npm');
  if(!list.length)return null;
  const hasMissing=list.some(s=>!s.value);
  const hasFailure=list.some(s=>!s.ok);
  const published=list.filter(s=>s.value?.published);
  return {
    count:list.length,
    publishedCount:published.length,
    published:published.length>0,
    latestVersion:published[0]?.value?.latest_version||null,
    url:published[0]?.value?.url||list[0]?.value?.url||null,
    downloads7d:hasMissing?null:list.reduce((sum,s)=>sum+(s.value.downloads_7d||0),0),
    downloads30d:hasMissing?null:list.reduce((sum,s)=>sum+(s.value.downloads_30d||0),0),
    ok:!hasFailure,
    items:list
  };
}
export function npmSummary(projects){
  const items=projects.flatMap(p=>(p.package_metrics||[]).filter(s=>s.ecosystem==='npm'));
  if(!items.length)return {downloads7d:null,downloads30d:null,publishedCount:0,totalCount:0,hasFailure:false};
  const hasMissing=items.some(s=>!s.value);
  return {
    downloads7d:hasMissing?null:items.reduce((sum,s)=>sum+(s.value.downloads_7d||0),0),
    downloads30d:hasMissing?null:items.reduce((sum,s)=>sum+(s.value.downloads_30d||0),0),
    publishedCount:items.filter(s=>s.value?.published).length,
    totalCount:items.length,
    hasFailure:items.some(s=>!s.ok)
  };
}
export function distributionTone(state){
  if(state==='merged'||state==='published'||state==='listed')return 'live';
  if(state==='open')return 'pending';
  if(state==='closed'||state==='removed')return 'closed';
  return 'muted';
}
export function projectDistributions(p){
  const npm=projectNpm(p);
  const items=[];
  let npmSeen=false;
  for(const d of (p.distribution_status||[])){
    const isNpmRegistry=d.kind==='registry'&&((d.channel||'').toLowerCase()==='npm'||(d.label||'').toLowerCase()==='npm');
    if(isNpmRegistry&&npm){
      npmSeen=true;
      const state=npm.published?'published':(npm.downloads7d===null?'unknown':'pending_publish');
      items.push({
        key:d.key,project:p.id,projectTitle:p.title,kind:'registry',channel:'npm',
        label:npm.published&&npm.latestVersion?`npm v${npm.latestVersion}`:'npm',
        state,tone:distributionTone(state),
        url:npm.published?npm.url:null,
        note:npm.published?null:(d.value?.note||'待发布'),
        ok:npm.ok,static:false,frozen:false,observed_at:npm.items[0]?.observed_at||d.observed_at,
        comments:null,review_comments:null,updated_at:npm.items[0]?.observed_at||null,title:null
      });
      continue;
    }
    const state=d.value?.state||'unknown';
    items.push({
      key:d.key,project:p.id,projectTitle:p.title,kind:d.kind,
      channel:d.channel||d.repo||d.label,
      label:d.label||d.channel||d.key,
      state,tone:distributionTone(state),
      url:d.value?.url||null,
      note:d.value?.note||null,
      ok:d.ok!==false,static:Boolean(d.static),frozen:Boolean(d.frozen),
      observed_at:d.observed_at||null,
      comments:typeof d.value?.comments==='number'?d.value.comments:null,
      review_comments:typeof d.value?.review_comments==='number'?d.value.review_comments:null,
      merged_at:d.value?.merged_at||null,
      updated_at:d.value?.updated_at||null,
      title:d.value?.title||null
    });
  }
  if(npm&&!npmSeen){
    const state=npm.published?'published':(npm.downloads7d===null?'unknown':'pending_publish');
    items.unshift({
      key:`registry:npm:${p.id}`,project:p.id,projectTitle:p.title,kind:'registry',channel:'npm',
      label:npm.published&&npm.latestVersion?`npm v${npm.latestVersion}`:'npm',
      state,tone:distributionTone(state),
      url:npm.published?npm.url:null,
      note:npm.published?null:'待发布',
      ok:npm.ok,static:false,frozen:false,observed_at:npm.items[0]?.observed_at||null,
      comments:null,review_comments:null,updated_at:npm.items[0]?.observed_at||null,title:null
    });
  }
  return items;
}
export function distributionSummary(projects){
  const liveItems=projects.flatMap(p=>(p.distribution_status||[]).filter(d=>d.kind==='github_pr'||d.kind==='github_issue'));
  const merged=liveItems.filter(d=>d.value?.state==='merged').length;
  const open=liveItems.filter(d=>d.value?.state==='open').length;
  const closed=liveItems.filter(d=>d.value?.state==='closed').length;
  const unknown=liveItems.filter(d=>!d.value).length;
  return {merged,open,closed,unknown,total:liveItems.length,hasFailure:liveItems.some(d=>!d.ok)};
}
export function chartScale(values=[]){
  const peak=values.reduce((m,v)=>typeof v==='number'&&Number.isFinite(v)&&v>m?v:m,0);
  const maxVal=Math.max(2,Math.ceil(peak));
  return {minVal:0,mid:Math.round(maxVal/2),maxVal};
}
export function freshness(data,now=Date.now()){const age=(now-Date.parse(data.generated_at))/60000;const failed=data.projects.flatMap(sources).filter(s=>!s.ok);return {age,failed,stale:!Number.isFinite(age)||age>45}}
export function matches(value,query){return JSON.stringify(value).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())}
export function escapeHtml(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
export function safeUrl(s){try{const u=new URL(s);return u.protocol==='https:'?u.href:'#'}catch{return '#'}}
export function validate(data){if(data?.schema!==1||!Array.isArray(data.projects)||!Array.isArray(data.history)||!Array.isArray(data.releases)||!Array.isArray(data.followups)||!Number.isFinite(Date.parse(data.generated_at)))throw Error('快照格式无效');return data}
