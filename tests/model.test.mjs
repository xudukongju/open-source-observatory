import test from 'node:test';
import assert from 'node:assert/strict';
import {states,total,downloads,freshness,formatAge,slimSnapshotForCache,nextPollDelay,feedback,safeUrl,escapeHtml,validate} from '../dist/model.js';
const p={metrics:{ok:true,value:{stargazers_count:0}},releases:{ok:true,value:[]},issues:{ok:true,value:[]},promotions:[]};
test('zero is data; absent metrics are unknown',()=>{assert.equal(total([p],'stargazers_count'),0);assert.equal(total([p,{}],'stargazers_count'),null);assert.equal(downloads(p),0);assert.equal(downloads({}),null)});
test('stale and partial failures remain visible',()=>{let d={generated_at:'2026-01-01T00:00:00Z',projects:[p]};assert.equal(freshness(d,Date.parse('2026-01-01T00:46:00Z')).stale,true);assert.equal(freshness(d,Date.parse('2026-01-01T00:30:00Z')).stale,false);d.projects=[{...p,issues:{ok:false,value:[]}}];assert.equal(freshness(d).failed.length,1)});
test('public untrusted content cannot become markup or executable URLs',()=>{assert.equal(safeUrl('javascript:alert(1)'),'#');assert.equal(escapeHtml('<img onerror="x">'),'&lt;img onerror=&quot;x&quot;&gt;');assert.equal(safeUrl('https://github.com/x'),'https://github.com/x')});
test('feedback merges issue and promotion comments',()=>{assert.equal(feedback({...p,id:'x',issues:{value:[{id:1}]},promotions:[{value:{comments:[{id:2}]}}]}).length,2)});
test('malformed snapshot rejected',()=>{assert.throws(()=>validate({projects:[]}));assert.throws(()=>validate(null))});
test('resolved state label exists and cache slimming strips history',()=>{
  assert.equal(states.resolved,'已解决');
  const full={schema:1,generated_at:'2026-11-30T12:15:21.426Z',projects:[p],releases:[],followups:[],history:[{at:'2026-11-30T12:00:00Z',project:'x',stars:1,forks:0}]};
  const slim=slimSnapshotForCache(full);
  assert.deepEqual(slim.history,[]);
  assert.equal(full.history.length,1);
  assert.doesNotThrow(()=>validate(slim));
});
test('poll backoff escalates 60s -> 120s -> 300s and resets on success',()=>{
  assert.equal(nextPollDelay(0),60000);
  assert.equal(nextPollDelay(1),120000);
  assert.equal(nextPollDelay(2),300000);
  assert.equal(nextPollDelay(5),300000);
});
test('formatAge produces readable minute/hour/day lag strings',()=>{
  assert.equal(formatAge(0.4),'不足 1 分钟前');
  assert.equal(formatAge(15),'15 分钟前');
  assert.equal(formatAge(125),'2 小时 5 分钟前');
  assert.equal(formatAge(19 * 1440),'19 天前');
  assert.equal(formatAge(NaN),'未知时间');
});
