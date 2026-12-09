import {
  states,distributionStates,distributionKinds,sources,feedback,total,downloads,
  projectNpm,npmSummary,projectDistributions,distributionSummary,
  freshness,formatAge,slimSnapshotForCache,nextPollDelay,matches,escapeHtml as e,safeUrl,validate
} from './model.js';
const endpoint='/api/snapshot';
const $=id=>document.getElementById(id), num=x=>x==null?'—':new Intl.NumberFormat('zh-CN').format(x);
const date=(s,full=false)=>s?new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',...(full?{year:'numeric',hour:'2-digit',minute:'2-digit'}:{})}).format(new Date(s)):'尚无成功采集';
const link=(url,text,cls='')=>`<a class="${cls}" href="${e(safeUrl(url))}" target="_blank" rel="noopener noreferrer">${e(text)} ↗</a>`;
const empty=(title,text='')=>`<div class="empty"><strong>${e(title)}</strong>${e(text)}</div>`;
let data=null, transport='loading', requestBusy=false, failCount=0, pollTimer=null, chartMetric='npm_7d', userPickedMetric=false, userPickedChartProject=false;
const selection=()=>({query:$('search').value,project:$('project').value});
function selected(){const {query,project}=selection();return data.projects.filter(p=>(project==='all'||p.id===project)&&matches([p.title,p.summary,p.repo,p.packages,p.distributions],query))}
function releaseSelected(){const {query,project}=selection();return data.releases.filter(r=>(project==='all'||r.project===project)&&matches(r,query))}
function followSelected(){const {query,project}=selection();return data.followups.filter(r=>(project==='all'||r.project===project)&&matches(r,query))}
function status(){
  if(!data)return;
  const f=freshness(data), ageText=formatAge(f.age);
  $('sync-status').className='sync-status'+(f.stale||f.failed.length||transport!=='remote'?' warning':'');
  let text=`数据采集于 ${date(data.generated_at,true)}（北京时间） · 计划每 15 分钟采集`;
  if(transport==='fallback')text=`当前无法读取云端快照，正在展示随站发布的兜底快照（距今约 ${ageText}）。`+text;
  else if(transport==='cache')text=`云端读取失败，保留本地最后成功快照（距今约 ${ageText}）。`+text;
  else if(transport==='retained')text='刷新失败，保留上次快照。'+text;
  if(f.stale)text+=` · 已超过 45 分钟未更新（距今约 ${ageText}）`;
  if(f.failed.length)text+=` · ${f.failed.length} 个来源异常，见数据说明`;
  $('sync-status').textContent=text;
}
function taskHtml(t,compact=false){const overdue=t.status!=='done'&&t.due<new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());return `<article class="task"><span class="task-icon">${t.status==='done'?'✓':'↗'}</span><div class="task-content"><h3>${link(t.source,t.title)}</h3>${compact?'':`<p>${e(t.note)}</p>`}<div class="task-meta">${e(t.project)}<br>${e(t.owner)} · ${e(t.due)}${overdue?' · 已逾期':''}</div></div><span class="task-status ${t.status==='done'?'done':''}">${e(states[t.status]||t.status)}</span></article>`}
function releaseHtml(r){const p=data.projects.find(p=>p.id===r.project);return `<article class="release-card"><div class="release-date">${e(r.date.slice(0,4))}<strong>${e(r.date.slice(5).replace('-',' / '))}</strong>版本 ${e(r.version)}</div><div class="release-body"><div class="release-top"><span class="badge">已发布</span><span>${e(p?.title||r.project)}</span></div><h3>${e(r.problem)}</h3><p>${e(r.new_explanation)}</p><details><summary>查看验收证据与后续计划</summary><p>${e(r.acceptance)}</p><p>下一步：${e(r.follow_up)}</p><p>${link(r.ci,'CI 验证')} · ${link(r.repo+'/blob/main/docs/RESEARCH.md','需求证据')}</p></details><div class="project-links">${link(r.release,'发行版本')}${(r.promotion||[]).filter(p=>p.status==='published_verified').map(p=>link(p.url,p.channel)).join('')}</div></div></article>`}
function distPillHtml(d){
  const isPr=d.kind==='github_pr'||d.kind==='github_issue';
  const stateLabel=distributionStates[d.state]||d.state;
  const totalComments=(d.comments||0)+(d.review_comments||0);
  let suffix='';
  if(d.kind==='registry'&&d.channel==='npm'&&d.state==='published')suffix='';
  else if(d.kind==='directory'&&d.state==='listed'&&d.note)suffix=d.note.split('·')[0].trim();
  else suffix=stateLabel+(isPr&&totalComments>0?` · ${totalComments}评`:'');
  if(!d.ok)suffix=(suffix?suffix+' · ':'')+'旧快照';
  const inner=`<span>${e(d.label)}</span>${suffix?`<span class="pill-state">· ${e(suffix)}</span>`:''}`;
  const titleAttr=e([d.title||d.label,stateLabel,d.note,d.updated_at?`更新于 ${date(d.updated_at,true)}`:null].filter(Boolean).join(' · '));
  const cls=`dist-pill tone-${e(d.tone)}`;
  const href=d.url?safeUrl(d.url):'#';
  if(href!=='#')return `<a class="${cls}" href="${e(href)}" target="_blank" rel="noopener noreferrer" title="${titleAttr}">${inner}</a>`;
  return `<span class="${cls}" title="${titleAttr}">${inner}</span>`;
}
function adoptionHtml(p){
  const label=`外部采用：${p.adoption==null?'未确认':e(p.adoption)}`;
  const note=p.adoption_note||'';
  if(!note)return `<div class="adoption">${label}</div>`;
  if(note.length<=48)return `<div class="adoption">${label} · ${e(note)}</div>`;
  return `<details class="adoption adoption-details"><summary>${label} · 查看遥测与说明</summary><p>${e(note)}</p></details>`;
}
function projectCardHtml(p){
  const npm=projectNpm(p);
  const dists=projectDistributions(p);
  const npmBadge=npm
    ?(npm.published&&npm.latestVersion
      ?`<span class="badge npm-live">npm v${e(npm.latestVersion)}</span>`
      :(!npm.published&&npm.downloads7d!==null?'<span class="badge npm-pending">npm 待发布</span>':''))
    :'';
  const statsHtml=npm
    ?`<div class="project-stats has-npm">
        <div>${npm.published?`<b>${num(npm.downloads7d)}</b>`:(npm.downloads7d===null?'<b>—</b>':'<b class="stat-muted">待发布</b>')}<span>npm 7d${npm.published&&npm.latestVersion?` · v${e(npm.latestVersion)}`:''}</span></div>
        <div>${npm.published?`<b>${num(npm.downloads30d)}</b>`:'<b class="stat-muted">—</b>'}<span>npm 30d</span></div>
        <div><b>${num(p.metrics.value?.stargazers_count)}</b><span>Stars</span></div>
        <div><b>${num(p.metrics.value?.forks_count)}</b><span>Forks</span></div>
        <div class="stat-sub">发行资产下载 ${num(downloads(p))} · 含自测</div>
        ${adoptionHtml(p)}
      </div>`
    :`<div class="project-stats">
        <div><b>${num(p.metrics.value?.stargazers_count)}</b><span>Stars</span></div>
        <div><b>${num(p.metrics.value?.forks_count)}</b><span>Forks</span></div>
        <div><b>${num(downloads(p))}</b><span>资产下载 · 含自测</span></div>
        ${adoptionHtml(p)}
      </div>`;
  return `<article class="project-card">
    <div>
      <div class="project-header"><h3>${e(p.title)}</h3><span class="badge">${e(p.stage)}</span>${npmBadge}</div>
      <p>${e(p.summary)}</p>
      <div class="project-links">${link('https://github.com/'+p.repo,'查看仓库')}${link('https://github.com/'+p.repo+'/issues','Issues')}${npm?.published&&npm.url?link(npm.url,'npm'):''}<a href="#feedback">反馈与跟进 ↗</a></div>
      ${dists.length?`<div class="dist-strip" aria-label="生态与分发状态">${dists.map(distPillHtml).join('')}</div>`:''}
      ${sources(p).some(s=>!s.ok)?'<p class="error-label">部分来源采集失败；保留上次成功数值。</p>':''}
    </div>
    ${statsHtml}
  </article>`;
}
function distCardHtml(d){
  const kindLabel=distributionKinds[d.kind]||d.kind;
  const stateLabel=distributionStates[d.state]||d.state;
  const isLiveGh=d.kind==='github_pr'||d.kind==='github_issue';
  const href=d.url?safeUrl(d.url):'#';
  const titleText=d.title&&d.title!==d.label?`${d.label} — ${d.title}`:d.label;
  const heading=href!=='#'?link(href,titleText):e(titleText);
  const metaParts=[];
  if(isLiveGh){
    if(typeof d.comments==='number'){
      const rev=typeof d.review_comments==='number'&&d.review_comments>0?` · ${d.review_comments} 评审评论`:'';
      metaParts.push(`${d.comments} 条评论${rev}`);
    }
    if(d.merged_at)metaParts.push(`合入于 ${date(d.merged_at,true)}`);
    else if(d.updated_at)metaParts.push(`更新于 ${date(d.updated_at,true)}`);
    if(d.frozen)metaParts.push('已归档冻结');
    else if(d.observed_at)metaParts.push(`同步于 ${date(d.observed_at,true)}`);
  }else if(!d.static&&d.observed_at){
    metaParts.push(`自动核验于 ${date(d.observed_at,true)}`);
  }else{
    metaParts.push('登记实态（无公开匿名 API）');
  }
  if(!d.ok)metaParts.push('来源异常，保留上次成功快照');
  return `<article class="dist-card">
    <div class="dist-card-main">
      <div class="dist-card-top"><span class="kind-tag">${e(kindLabel)}</span><span>${e(d.projectTitle)}</span></div>
      <h3>${heading}</h3>
      ${d.note?`<p>${e(d.note)}</p>`:''}
      <p>${e(metaParts.join(' · '))}</p>
    </div>
    <span class="task-status tone-${e(d.tone)}">${e(stateLabel)}</span>
  </article>`;
}
function syncChartToggle(){
  document.querySelectorAll('#chart-metric button').forEach(btn=>{
    btn.setAttribute('aria-pressed',btn.dataset.metric===chartMetric?'true':'false');
  });
  $('chart-legend').innerHTML=`<span class="legend-line"></span>${chartMetric==='npm_7d'?'npm 近 7 天下载 · 实测快照':'GitHub Stars · 实测快照'}`;
}
function renderChart(){
  if(!data)return;
  syncChartToggle();
  const p=data.projects.find(p=>p.id===$('chart-project').value);
  const isNpm=chartMetric==='npm_7d';
  const npm=p?projectNpm(p):null;
  if(isNpm&&!npm){
    $('chart').innerHTML=`<div class="chart-empty"><b>—</b><span>${e(p?.title||'该项目')} 未登记 npm 包</span><span>可切换右上角「GitHub Stars」查看星标轨迹，或选择已发 npm 的项目。</span></div>`;
    return;
  }
  const h=data.history
    .filter(row=>row.project===p?.id&&(isNpm?typeof row.npm_7d==='number':typeof row.stars==='number'))
    .sort((a,b)=>a.at.localeCompare(b.at));
  const field=isNpm?'npm_7d':'stars';
  const unit=isNpm?'次 / 7d':'Stars';
  if(h.length<2){
    const current=isNpm
      ?(h[0]?.npm_7d??(npm?.published?npm.downloads7d:null))
      :(h[0]?.stars??p?.metrics?.value?.stargazers_count);
    const headline=isNpm&&npm&&!npm.published
      ?'待发布 <span class="chart-unit">npm</span>'
      :`${num(current)} <span class="chart-unit">${e(unit)}</span>`;
    const note=transport==='cache'
      ?'离线缓存模式已省略历史趋势点，联网刷新后恢复完整曲线。'
      :(isNpm&&npm&&!npm.published?'npm registry 当前返回 404（待发布），发布后将自动开始记录 7 日下载曲线。':`已有 ${h.length} 次实测快照；有更多观测后再画趋势。`);
    $('chart').innerHTML=`<div class="chart-empty"><b>${headline}</b><span>观察从现在开始</span><span>${e(note)}</span></div>`;
    return;
  }
  const lo=Date.parse(h[0].at),hi=Date.parse(h.at(-1).at);
  const maxVal=Math.max(1,...h.map(x=>x[field])),minVal=0;
  const left=maxVal>=1000?46:36,right=532,width=right-left;
  const pts=h.map(x=>[left+(Date.parse(x.at)-lo)/(hi-lo||1)*width,140-(x[field]-minVal)/(maxVal-minVal)*112]);
  const line=pts.map(pt=>pt.map(v=>v.toFixed(1)).join(',')).join(' ');
  const area=`${left},140 ${line} ${pts.at(-1)[0].toFixed(1)},140`;
  const mid=Math.round(maxVal/2);
  const labelText=isNpm
    ?`${p.title} npm 7 日下载趋势，${h.length} 次观测，当前 ${h.at(-1).npm_7d} 次`
    :`${p.title} 星标趋势，${h.length} 次观测，当前 ${h.at(-1).stars} 星`;
  $('chart').innerHTML=`<div class="chart-wrap"><svg viewBox="0 0 550 176" role="img" aria-label="${e(labelText)}"><line x1="${left}" y1="28" x2="${right}" y2="28" stroke="#e5eae4" stroke-dasharray="3 4"/><line x1="${left}" y1="84" x2="${right}" y2="84" stroke="#e5eae4" stroke-dasharray="3 4"/><line x1="${left}" y1="140" x2="${right}" y2="140" stroke="#d9e1d7"/><text x="${left-6}" y="32" text-anchor="end">${e(num(maxVal))}</text><text x="${left-6}" y="88" text-anchor="end">${e(num(mid))}</text><text x="${left-6}" y="144" text-anchor="end">0</text><polygon points="${area}" fill="#39805c" fill-opacity="0.08"/><polyline points="${line}" fill="none" stroke="#39805c" stroke-width="2.5"/><circle cx="${pts.at(-1)[0].toFixed(1)}" cy="${pts.at(-1)[1].toFixed(1)}" r="4" fill="#39805c"/><text x="${left}" y="167">${e(date(h[0].at,true))}</text><text x="${right}" y="167" text-anchor="end">${e(date(h.at(-1).at,true))}</text></svg></div>`;
}
function render(){
  if(!data)return;
  status();
  const ps=selected(),rs=releaseSelected().filter(r=>r.status==='published').sort((a,b)=>b.date.localeCompare(a.date)),ts=followSelected();
  const {project,query}=selection();
  const scopedProjects=data.projects.filter(p=>project==='all'||p.id===project);
  const fs=scopedProjects.flatMap(feedback).filter(f=>matches(f,query));
  const pending=fs.filter(f=>f.state==='needs_reply').length,openTasks=ts.filter(t=>t.status!=='done').length;
  const incomplete=ps.some(p=>!p.issues?.ok||p.promotions.some(s=>!s.ok));
  const npmSum=npmSummary(ps);
  const distSum=distributionSummary(ps);
  const npmNote=npmSum.totalCount
    ?`30 天累计 ${num(npmSum.downloads30d)} · 已发 ${npmSum.publishedCount}/${npmSum.totalCount} 包${npmSum.hasFailure?' · 部分源异常':''}`
    :'所选项目暂无 npm 包登记';
  const distValueHtml=`${e(num(distSum.merged))}<span class="metric-slash">/</span>${e(num(distSum.open))}`;
  const distNote=distSum.total
    ?`已合入 / 待审中${distSum.closed?` · ${distSum.closed} 已关闭`:''}${distSum.hasFailure?' · 部分源异常':''}`
    :'所选项目暂无外部 PR';
  const cards=[
    ['维护项目',e(num(ps.length)),'已登记的交付项目','◫'],
    ['npm 近 7 天下载',e(num(npmSum.downloads7d)),npmNote,'↓'],
    ['生态分发 PR',distValueHtml,distNote,'⇄'],
    ['GitHub Stars',e(num(total(ps,'stargazers_count'))),'关注信号，不代表真实使用','☆'],
    ['待处理',e(num(pending+openTasks)),`${pending} 条待回复 · ${openTasks} 项跟进${incomplete?' · 部分来源异常':''}`,'↳']
  ];
  $('metrics').innerHTML=cards.map(([label,valueHtml,note,icon])=>`<div class="metric"><div class="metric-label">${e(label)}<span class="metric-icon">${icon}</span></div><div class="metric-value">${valueHtml}</div><div class="metric-note">${e(note)}</div></div>`).join('');
  $('next-actions').innerHTML=ts.filter(t=>t.status!=='done').slice(0,3).map(t=>taskHtml(t,true)).join('')||empty('当前没有待跟进事项','新增反馈会显示在反馈页。');
  $('project-count').textContent=`${ps.length} 个项目`;
  $('projects').innerHTML=ps.map(projectCardHtml).join('')||empty('没有匹配的项目','试试清空搜索或切换项目。');
  $('latest-release').innerHTML=rs.slice(0,1).map(releaseHtml).join('')||empty('没有匹配的发布记录');
  $('releases').innerHTML=rs.map(releaseHtml).join('')||empty('没有匹配的发布记录');
  $('release-count').textContent=`${rs.length} 次交付`;
  const activeTasks=ts.filter(t=>t.status!=='done'), doneTasks=ts.filter(t=>t.status==='done');
  const openHtml=activeTasks.length
    ? `<div class="followup-list">${activeTasks.map(t=>taskHtml(t)).join('')}</div>`
    : (doneTasks.length?empty('当前没有未完成的跟进事项','已完成记录已折叠在下方。'):empty('当前没有匹配的跟进事项'));
  const doneHtml=doneTasks.length
    ? `<details class="done-followups"><summary>查看已完成跟进（${doneTasks.length} 项）</summary><div class="followup-list">${doneTasks.map(t=>taskHtml(t)).join('')}</div></details>`
    : '';
  $('followups').innerHTML=openHtml+doneHtml;
  const distFilter=$('dist-filter').value;
  const order={merged:0,open:1,published:2,listed:3,pending_publish:4,pending_submit:5,planned:6,closed:7,removed:8,unknown:9};
  const visibleDists=scopedProjects
    .flatMap(projectDistributions)
    .filter(d=>matches([d.projectTitle,d.label,d.channel,d.title,d.note,distributionStates[d.state]],query))
    .filter(d=>{
      if(distFilter==='all')return true;
      if(distFilter==='open')return d.state==='open';
      if(distFilter==='merged')return d.state==='merged';
      if(distFilter==='live')return d.state==='published'||d.state==='listed'||d.state==='merged';
      if(distFilter==='pending')return d.state==='pending_publish'||d.state==='pending_submit'||d.state==='planned';
      if(distFilter==='closed')return d.state==='closed'||d.state==='removed';
      return true;
    })
    .sort((a,b)=>(order[a.state]??9)-(order[b.state]??9)||(b.updated_at||'').localeCompare(a.updated_at||''));
  $('distributions').innerHTML=visibleDists.length
    ?`<div class="dist-list">${visibleDists.map(distCardHtml).join('')}</div>`
    :empty('当前没有匹配的分发渠道','切换上方状态筛选或项目查看完整生态分发记录。');
  const filter=$('feedback-filter').value;
  const visible=fs.filter(f=>filter==='all'||f.state===filter).sort((a,b)=>b.updated_at.localeCompare(a.updated_at));
  $('feedback').innerHTML=visible.map(f=>`<article class="feedback-card"><div><h3>${link(f.url,f.title)}</h3><p>${e(f.project)} · ${e(f.kind==='issue'?'Issue':'讨论评论')} · @${e(f.author||'已删除用户')}</p><p>${e(date(f.updated_at,true))} · ${num(f.comments)} 条回复</p></div><span><span class="task-status ${f.state==='replied'||f.state==='resolved'?'done':''}">${e(states[f.state]||f.state)}</span></span></article>`).join('')||empty('还没有匹配的反馈',incomplete?'部分来源采集失败，请查看数据说明。':'已采集来源中暂无此类反馈。没有消息，也如实记录。');
  $('promotions').innerHTML=scopedProjects.flatMap(p=>p.promotions.map(s=>({...s,project:p.id}))).filter(s=>matches(s,query)).map(s=>s.value?`<article class="promotion"><span class="eyebrow">${e(s.value.channel)}</span><h3>${link(s.value.url,s.value.title)}</h3><p>${e(s.project)} · 已核验发布 · ${e(date(s.observed_at,true))} 采集${!s.ok?' · 来源异常，显示旧快照':''}</p><div class="numbers"><span><b>${num(s.value.upvotes)}</b>点赞 · 可能含作者</span><span><b>${num(s.value.comment_count)}</b>评论与回复</span></div></article>`:`<div class="empty">${e(s.key)} 采集失败，暂无成功数据</div>`).join('')||empty('暂无匹配的推广记录');
  $('nav-releases').textContent=data.releases.filter(r=>r.status==='published').length;
  $('nav-feedback').textContent=data.projects.flatMap(feedback).filter(f=>f.state==='needs_reply').length+data.followups.filter(t=>t.status!=='done').length;
  $('source-details').innerHTML=data.projects.flatMap(p=>sources(p).map(s=>`<div class="source-row"><strong>${e(p.title)} · ${e(s.name)}</strong><span>${s.ok?'采集成功':'采集失败'} · 最后成功：${e(date(s.observed_at,true))}</span>${s.error?`<span class="error-label">${e(s.error)}</span>`:''}</div>`)).join('');
  renderChart();
}
function install(next){
  validate(next);
  if(data?.generated_at===next.generated_at){data=next;status();return}
  data=next;
  const old=$('project').value,chart=$('chart-project').value;
  $('project').innerHTML='<option value="all">全部项目</option>'+data.projects.map(p=>`<option value="${e(p.id)}">${e(p.title)}</option>`).join('');
  $('chart-project').innerHTML=data.projects.map(p=>`<option value="${e(p.id)}">${e(p.title)}</option>`).join('');
  $('project').value=data.projects.some(p=>p.id===old)?old:'all';
  const preferredNpm=data.projects.find(p=>projectNpm(p)?.published)||data.projects.find(p=>projectNpm(p));
  if(!userPickedMetric)chartMetric=preferredNpm?'npm_7d':'stars';
  if(userPickedChartProject&&data.projects.some(p=>p.id===chart))$('chart-project').value=chart;
  else if(preferredNpm)$('chart-project').value=preferredNpm.id;
  else if(data.projects.some(p=>p.id===chart))$('chart-project').value=chart;
  render();
}
async function fetchJSON(url){const r=await fetch(url,{cache:'no-store',signal:AbortSignal.timeout(15000)});if(!r.ok)throw Error('HTTP '+r.status);return validate(await r.json())}
function schedulePoll(){
  clearTimeout(pollTimer);
  pollTimer=setTimeout(()=>{if(!document.hidden)refresh();else schedulePoll()},nextPollDelay(failCount));
}
async function refresh(){
  if(requestBusy)return;
  requestBusy=true;$('refresh').disabled=true;clearTimeout(pollTimer);
  try{
    const next=await fetchJSON(endpoint+'?t='+Math.floor(Date.now()/60000));
    const changed=data?.generated_at!==next.generated_at;
    failCount=0;transport='remote';install(next);
    if(changed){try{localStorage.setItem('observatory-last-good',JSON.stringify(slimSnapshotForCache(next)))}catch{}}
  }catch{
    failCount+=1;
    if(data){transport='retained';status()}
    else{
      let cached=null;
      try{cached=validate(JSON.parse(localStorage.getItem('observatory-last-good')))}catch{}
      if(cached){transport='cache';install(cached)}
      else try{transport='fallback';install(await fetchJSON('/snapshot.json'))}
      catch{$('sync-status').className='sync-status warning';$('sync-status').textContent='数据暂时无法读取。请稍后刷新，或通过 GitHub 原始快照查看；此处不会用零替代未知。'}
    }
  }finally{requestBusy=false;$('refresh').disabled=false;schedulePoll()}
}
function view(){
  const key=['overview','releases','feedback'].includes(location.hash.slice(1))?location.hash.slice(1):'overview';
  const names={overview:'总览',releases:'发布档案',feedback:'反馈与跟进'};
  document.querySelectorAll('[data-view]').forEach(a=>a.dataset.view===key?a.setAttribute('aria-current','page'):a.removeAttribute('aria-current'));
  for(const k of Object.keys(names))$(k+'-view').hidden=k!==key;
  $('breadcrumb').textContent=names[key];
  $('page-title').innerHTML=key==='overview'?'让每一次发布，<br class="mobile-break">都有下文。':key==='releases'?'发布不是数量，<br class="mobile-break">而是解决了什么。':'认真听见，<br class="mobile-break">也认真回应。';
  $('page-description').textContent={overview:'从解决一个问题，到听见真实反馈。这里记录完整的过程。',releases:'保留每次交付的问题阐释、验收证据与真实发布链接。',feedback:'把评论变成行动，把行动留成记录。'}[key];
}
$('today').textContent=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'long',day:'numeric',weekday:'long'}).format(new Date());
$('refresh').addEventListener('click',refresh);
$('search').addEventListener('input',render);
$('project').addEventListener('change',()=>{if($('project').value!=='all'){userPickedChartProject=true;$('chart-project').value=$('project').value;}render()});
$('chart-project').addEventListener('change',()=>{userPickedChartProject=true;renderChart()});
$('chart-metric').addEventListener('click',ev=>{
  const btn=ev.target.closest('button[data-metric]');
  if(!btn)return;
  userPickedMetric=true;
  chartMetric=btn.dataset.metric;
  renderChart();
});
$('dist-filter').addEventListener('change',render);
$('feedback-filter').addEventListener('change',render);
for(const id of ['sources-button','footer-sources'])$(id).addEventListener('click',()=>$('source-dialog').showModal());
$('close-dialog').addEventListener('click',()=>$('source-dialog').close());
$('export').addEventListener('click',()=>{if(!data)return;const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));const a=document.createElement('a');a.href=url;a.download='observatory-'+data.generated_at.slice(0,10)+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)});
window.addEventListener('hashchange',view);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh()});
view();refresh();
