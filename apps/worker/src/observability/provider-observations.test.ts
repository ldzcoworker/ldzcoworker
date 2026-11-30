import {describe,expect,it} from 'vitest';
import {passiveHealthMetrics} from './provider-observations.js';
import {registry} from './metrics.js';

describe('P13 worker passive metric label contract',()=>{
  it('drops arbitrary label values while reporting allowlisted enums',async()=>{
    const sink=passiveHealthMetrics();
    sink.observed('hostile' as never,'success');sink.observed('deepseek','arbitrary' as never);
    sink.discarded('hostile' as never);sink.observed('deepseek','success');sink.discarded('binding');
    const samples=(await registry.metrics()).split('\n').filter(s=>s.startsWith('ai_coworker_provider_health_'));
    expect(samples.some(s=>s.includes('deepseek')&&s.includes('success'))).toBe(true);
    expect(samples.some(s=>s.includes('binding'))).toBe(true);
    expect(samples.join(' ')).not.toMatch(/hostile|arbitrary/);
  });
});
