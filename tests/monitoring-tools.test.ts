/**
 * get_agent_status.
 */
const mockSchemas: Record<string, any> = {};
jest.mock('@nitrostack/core', () => ({
  Injectable: () => (target: unknown) => target,
  ToolDecorator: (opts: { name: string; inputSchema: unknown }) => {
    mockSchemas[opts.name] = opts.inputSchema;
    return () => undefined;
  },
  Widget: () => () => undefined,
  z: require('zod').z,
}));

import { MonitoringTools } from '../src/monitoring/monitoring.tools.js';
import { EventLogServiceImpl } from '../src/realtime/event-log.service.js';
import { AgentStateService } from '../src/realtime/agent-state.service.js';

const ctx = { logger: { info: () => undefined } } as any;

function setup() {
  const agents = new AgentStateService({} as any, {} as any);
  return new MonitoringTools(agents, {} as any, {} as any);
}

describe('MonitoringTools.getAgentStatus', () => {
  it('filters to one known agent', async () => {
    const tools = setup();
    const all = await tools.getAgentStatus({}, ctx);
    const id = all.agents[0].id;
    const one = await tools.getAgentStatus({ agent_id: id }, ctx);
    expect(one.agents.map(a => a.id)).toEqual([id]);
    expect(one.summary.totalAgents).toBe(1);
  });

  it('names the known agents for an unknown id instead of crashing on undefined', async () => {
    const tools = setup();
    const all = await tools.getAgentStatus({}, ctx);
    await expect(tools.getAgentStatus({ agent_id: 'Nope' }, ctx)).rejects.toThrow(
      `Unknown agent "Nope". Known agents: ${all.agents.map(a => a.id).join(', ')}`
    );
  });

  it('treats names every object inherits as unknown agents too', async () => {
    const tools = setup();
    for (const id of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      await expect(tools.getAgentStatus({ agent_id: id }, ctx)).rejects.toThrow(`Unknown agent "${id}"`);
    }
  });
});

describe('get_event_log input', () => {
  it('takes a whole-number limit from 1 to 1000, 50 by default', () => {
    const schema = mockSchemas['get_event_log'];
    expect(schema.parse({}).limit).toBe(50);
    expect(schema.parse({ limit: 1000 }).limit).toBe(1000);
    for (const bad of [0, -5, 2.5, 1001]) {
      expect(schema.safeParse({ limit: bad }).success).toBe(false);  // 0 used to mean 50
    }
  });
});

describe('get_event_log time range', () => {
  it('accepts ISO times and refuses other strings or a reversed range', () => {
    const schema = mockSchemas['get_event_log'];
    expect(schema.safeParse({ since: '2026-01-15T10:00:00Z' }).success).toBe(true);
    expect(schema.safeParse({ until: '2026-01-15T10:00:00+05:30' }).success).toBe(true);
    expect(schema.safeParse({ since: 'yesterday' }).success).toBe(false);
    expect(schema.safeParse({
      since: '2026-01-15T11:00:00Z', until: '2026-01-15T10:00:00Z',
    }).success).toBe(false);
  });

  it('passes since/until through to the event log as inclusive bounds', async () => {
    const log = new EventLogServiceImpl();
    const at = (iso: string, message: string) =>
      log.append({ timestamp: Date.parse(iso), category: 'agent', severity: 'INFO', message } as any);
    await at('2026-01-15T09:59:59Z', 'before');
    await at('2026-01-15T10:00:00Z', 'start');
    await at('2026-01-15T10:30:00Z', 'middle');
    await at('2026-01-15T11:00:00Z', 'end');
    await at('2026-01-15T11:00:01Z', 'after');
    const tools = new MonitoringTools({} as any, log, {} as any);
    const res = await tools.getEventLog(
      { since: '2026-01-15T10:00:00Z', until: '2026-01-15T11:00:00Z', limit: 50 }, ctx);
    expect(res.events.map(e => e.message)).toEqual(['start', 'middle', 'end']);
  });
});
