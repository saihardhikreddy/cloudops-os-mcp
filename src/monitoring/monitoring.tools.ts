/**
 * Monitoring Tools
 * 
 * Real-time monitoring endpoints for agent status, metrics, and deployment health.
 */

import { ToolDecorator as Tool, Widget, ExecutionContext, z } from '@nitrostack/core';
import { AgentStateService } from '../realtime/agent-state.service.js';
import { EventLogServiceImpl } from '../realtime/event-log.service.js';
import { DeploymentHealthCheck } from '../health/deployment.health.js';
import { Injectable } from '@nitrostack/core';

@Injectable({ deps: [AgentStateService, EventLogServiceImpl, DeploymentHealthCheck] })
export class MonitoringTools {
  constructor(
    private agentStateService: AgentStateService,
    private eventLogService: EventLogServiceImpl,
    private deploymentHealthCheck: DeploymentHealthCheck
  ) {}

  @Tool({
    name: 'get_agent_status',
    description: 'Get real-time status of all agents including queue depth, error rates, and execution state',
    inputSchema: z.object({
      agent_id: z.string().optional().describe('Optional: filter by specific agent ID')
    })
  })
  @Widget('agent-status-dashboard')
  async getAgentStatus(input: { agent_id?: string }, ctx: ExecutionContext) {
    ctx.logger.info('Fetching agent status', { agentId: input.agent_id });

    const allStates = this.agentStateService.getAllAgentStates();
    // An unknown id used to crash with "Cannot read properties of undefined (reading 'state')".
    // Own keys only: `in` also finds what every object inherits, so "constructor" or "toString"
    // passed the check and then failed with "RangeError: Invalid time value".
    if (input.agent_id && !Object.prototype.hasOwnProperty.call(allStates, input.agent_id)) {
      throw new Error(
        `Unknown agent "${input.agent_id}". Known agents: ${Object.keys(allStates).join(', ')}`
      );
    }
    const states = input.agent_id
      ? { [input.agent_id]: allStates[input.agent_id] }
      : allStates;

    const agents = Object.entries(states).map(([id, state]) => ({
      id,
      state: state.state,
      queueDepth: state.queueDepth,
      activeCount: state.activeCount,
      totalProcessed: state.totalProcessed,
      totalFailed: state.totalFailed,
      errorRate: (state.errorRate * 100).toFixed(2) + '%',
      averageLatencyMs: state.averageLatencyMs,
      lastHeartbeat: new Date(state.lastHeartbeat).toISOString(),
      degradationReason: state.degradationReason
    }));

    return {
      timestamp: new Date().toISOString(),
      agents,
      summary: {
        totalAgents: agents.length,
        healthyAgents: agents.filter(a => a.state !== 'degraded' && a.state !== 'failed').length,
        degradedAgents: agents.filter(a => a.state === 'degraded').length,
        failedAgents: agents.filter(a => a.state === 'failed').length
      }
    };
  }

  @Tool({
    name: 'get_deployment_health',
    description: 'Get deployment health status including readiness and liveness probe results',
    inputSchema: z.object({})
  })
  @Widget('deployment-health-panel')
  async getDeploymentHealth(input: {}, ctx: ExecutionContext) {
    ctx.logger.info('Fetching deployment health');

    const readiness = await this.deploymentHealthCheck.checkReadiness();
    const liveness = await this.deploymentHealthCheck.checkLiveness();
    const metrics = await this.deploymentHealthCheck.getMetrics();

    return {
      timestamp: new Date().toISOString(),
      readiness: {
        ready: readiness.ready,
        reason: readiness.reason,
        details: readiness.details
      },
      liveness: {
        alive: liveness.alive,
        reason: liveness.reason,
        uptime: liveness.uptime
      },
      metrics: {
        status: metrics.status,
        uptime: metrics.uptime,
        agents: metrics.agents,
        issues: metrics.issues
      }
    };
  }

  @Tool({
    name: 'get_event_log',
    description: 'Query the event log with optional filters for correlation ID, agent, severity, and time range',
    inputSchema: z.object({
      correlation_id: z.string().optional().describe('Filter by correlation ID'),
      agent: z.string().optional().describe('Filter by agent name'),
      severity: z.enum(['DEBUG', 'INFO', 'WARN', 'ERROR', 'CRITICAL']).optional().describe('Filter by severity level'),
      // A whole number from 1 to 1000. 0 used to be turned into 50 below ("|| 50"), a negative
      // number returned nothing, and 2.5 was cut to 2; the event log keeps up to 10000 events.
      limit: z.number().int().min(1).max(1000).optional().default(50)
        .describe('Maximum number of events to return (1-1000, newest kept)'),
      // The description promised a time range, but the tool had no way to ask for one even
      // though the event log already filters on it.
      since: z.string().datetime({ offset: true }).optional()
        .describe('Only events at or after this ISO 8601 time, e.g. 2026-01-15T10:00:00Z'),
      until: z.string().datetime({ offset: true }).optional()
        .describe('Only events at or before this ISO 8601 time')
    }).refine(
      v => v.since === undefined || v.until === undefined || Date.parse(v.since) <= Date.parse(v.until),
      { message: 'since must not be later than until', path: ['since'] }
    )
  })
  @Widget('event-log-viewer')
  async getEventLog(
    input: {
      correlation_id?: string;
      agent?: string;
      severity?: string;
      limit?: number;
      since?: string;
      until?: string;
    },
    ctx: ExecutionContext
  ) {
    ctx.logger.info('Querying event log', {
      correlationId: input.correlation_id,
      agent: input.agent,
      severity: input.severity,
      since: input.since,
      until: input.until
    });

    const events = await this.eventLogService.query({
      correlationId: input.correlation_id,
      agent: input.agent,
      severity: input.severity,
      startTime: input.since === undefined ? undefined : Date.parse(input.since),
      endTime: input.until === undefined ? undefined : Date.parse(input.until),
      limit: input.limit ?? 50
    });

    return {
      timestamp: new Date().toISOString(),
      count: events.length,
      events: events.map(e => ({
        id: e.id,
        timestamp: new Date(e.timestamp).toISOString(),
        correlationId: e.correlationId,
        category: e.category,
        severity: e.severity,
        agent: e.agent,
        tool: e.tool,
        message: e.message,
        metadata: e.metadata
      }))
    };
  }

  @Tool({
    name: 'get_metrics_snapshot',
    description: 'Get a snapshot of current system metrics including agent performance and resource usage',
    inputSchema: z.object({})
  })
  @Widget('metrics-snapshot')
  async getMetricsSnapshot(input: {}, ctx: ExecutionContext) {
    ctx.logger.info('Fetching metrics snapshot');

    const agentStates = this.agentStateService.getAllAgentStates();
    const deploymentStatus = this.agentStateService.getDeploymentStatus();

    const agentMetrics: Record<string, any> = {};
    Object.entries(agentStates).forEach(([id, state]) => {
      agentMetrics[id] = {
        queueDepth: state.queueDepth,
        activeCount: state.activeCount,
        errorRate: state.errorRate,
        averageLatencyMs: state.averageLatencyMs,
        totalProcessed: state.totalProcessed,
        totalFailed: state.totalFailed
      };
    });

    return {
      timestamp: Date.now(),
      agentMetrics,
      deploymentStatus: {
        ready: deploymentStatus.ready,
        healthy: deploymentStatus.healthy,
        uptime: deploymentStatus.uptime,
        issues: deploymentStatus.issues
      },
      systemMetrics: {
        memoryUsageMb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
        uptime: process.uptime()
      }
    };
  }
}
