export const states = {todo:'待跟进',doing:'进行中',blocked:'受阻',done:'已完成',needs_reply:'待回复',replied:'已回复',resolved:'已解决',closed:'已关闭',watching:'持续观察'};
export const POLL_BACKOFF_MS = [60000, 120000, 300000];
export function nextPollDelay(failures = 0){return POLL_BACKOFF_MS[Math.min(Math.max(0, failures), POLL_BACKOFF_MS.length - 1)]}
export function slimSnapshotForCache(data){return {...validate(data), history: []}}
export function formatAge(minutes){if(!Number.isFinite(minutes)||minutes<0)return '未知时间';if(minutes<1)return '不足 1 分钟前';if(minutes<60)return `${Math.round(minutes)} 分钟前`;if(minutes<1440){const h=Math.floor(minutes/60),m=Math.round(minutes%60);return m===60?`${h+1} 小时前`:m>0?`${h} 小时 ${m} 分钟前`:`${h} 小时前`}const d=Math.floor(minutes/1440),h=Math.round((minutes%1440)/60);return h===24?`${d+1} 天前`:h>0?`${d} 天 ${h} 小时前`:`${d} 天前`}
export function sources(p){return [{name:'仓库指标',...p.metrics},{name:'发行与下载',...p.releases},{name:'Issues',...p.issues},...(p.promotions||[]).map(s=>({name:s.key,...s}))]}
export function feedback(p){return [...(p.issues?.value||[]),...(p.promotions||[]).flatMap(s=>s.value?.comments||[])].map(f=>({...f,project:p.id}))}
export function total(projects,key){const values=projects.map(p=>p.metrics?.value?.[key]);return values.some(v=>typeof v!=='number')?null:values.reduce((a,b)=>a+b,0)}
export function downloads(p){return !p.releases?.value?null:p.releases.value.reduce((sum,r)=>sum+r.assets.reduce((a,b)=>a+b.downloads,0),0)}
export function freshness(data,now=Date.now()){const age=(now-Date.parse(data.generated_at))/60000;const failed=data.projects.flatMap(sources).filter(s=>!s.ok);return {age,failed,stale:!Number.isFinite(age)||age>45}}
export function matches(value,query){return JSON.stringify(value).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())}
export function escapeHtml(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
export function safeUrl(s){try{const u=new URL(s);return u.protocol==='https:'?u.href:'#'}catch{return '#'}}
export function validate(data){if(data?.schema!==1||!Array.isArray(data.projects)||!Array.isArray(data.history)||!Array.isArray(data.releases)||!Array.isArray(data.followups)||!Number.isFinite(Date.parse(data.generated_at)))throw Error('快照格式无效');return data}
