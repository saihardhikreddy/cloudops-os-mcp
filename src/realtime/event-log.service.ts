/**
 * Event Log Service
 * 
 * Append-only, queryable event store for audit trail and real-time streaming.
 * Supports filtering by correlation ID, agent, severity, and time range.
 */

import { Injectable } from '@nitrostack/core';
import type { EventLogService, EventLogEntry } from './realtime.types.js';
import { randomUUID } from 'crypto';

@Injectable()
export class EventLogServiceImpl implements EventLogService {
  private events: EventLogEntry[] = [];
  private readonly maxEvents = 10000;
  private indexByCorrelationId: Map<string, EventLogEntry[]> = new Map();
  private indexByAgent: Map<string, EventLogEntry[]> = new Map();

  async append(input: EventLogEntry): Promise<string> {
    // Store a frozen copy, not the caller's object. The log used to keep the object it was
    // given (and wrote the new id into it), so a caller that reused or changed that object
    // afterwards, or a reader that edited an entry returned by query(), rewrote the
    // "append-only" audit trail; appending one object twice also gave two entries one id.
    const entry: EventLogEntry = Object.freeze({
      ...input,
      id: input.id || randomUUID(),
      ...(input.metadata ? { metadata: Object.freeze({ ...input.metadata }) } : {}),
    });

    // Add to main log
    this.events.push(entry);

    // Maintain size limit (FIFO eviction)
    if (this.events.length > this.maxEvents) {
      const removed = this.events.shift()!;
      this.removeFromIndices(removed);
    }

    // Update indices
    if (entry.correlationId) {
      if (!this.indexByCorrelationId.has(entry.correlationId)) {
        this.indexByCorrelationId.set(entry.correlationId, []);
      }
      this.indexByCorrelationId.get(entry.correlationId)!.push(entry);
    }

    if (entry.agent) {
      if (!this.indexByAgent.has(entry.agent)) {
        this.indexByAgent.set(entry.agent, []);
      }
      this.indexByAgent.get(entry.agent)!.push(entry);
    }

    return entry.id;
  }

  async query(filters: {
    correlationId?: string;
    agent?: string;
    severity?: string;
    startTime?: number;
    endTime?: number;
    limit?: number;
  }): Promise<EventLogEntry[]> {
    let results = this.events;

    // Apply correlation ID filter (fast path via index)
    if (filters.correlationId) {
      results = this.indexByCorrelationId.get(filters.correlationId) || [];
    }

    // Apply agent filter (fast path via index)
    if (filters.agent && !filters.correlationId) {
      results = this.indexByAgent.get(filters.agent) || [];
    }

    // Apply remaining filters. The agent has to be checked here too when the correlation
    // index was used: asking for one agent's events in a trace used to return every agent's.
    results = results.filter(e => {
      if (filters.agent && e.agent !== filters.agent) return false;
      if (filters.severity && e.severity !== filters.severity) return false;
      // Compare against undefined, not falsiness: a startTime or endTime of 0 (the epoch) is a
      // real bound, but "filters.startTime && ..." treated it as "no bound" and ignored it.
      if (filters.startTime !== undefined && e.timestamp < filters.startTime) return false;
      if (filters.endTime !== undefined && e.timestamp > filters.endTime) return false;
      return true;
    });

    // Apply limit (newest first kept). As in getLatest: slice(-n) with n <= 0 is not "none".
    // A limit of -5 used to return everything but the 5 oldest matches, and 0 meant 100.
    if (filters.limit === undefined) return results.slice(-100);
    const limit = Math.floor(filters.limit);
    if (!(limit > 0)) return [];   // also a fraction under 1: floor gives 0, and slice(-0) is all
    return results.slice(-limit);
  }

  async getLatest(count: number): Promise<EventLogEntry[]> {
    // slice(-0) is slice(0): a count of 0 used to return the whole log.
    const n = Math.floor(count);
    if (!(n > 0)) return [];
    return this.events.slice(-n);
  }

  /**
   * Returns internal stats useful for monitoring and debugging.
   */
  getStats(): { totalEvents: number; correlationIds: number; agents: number; maxEvents: number } {
    return {
      totalEvents: this.events.length,
      correlationIds: this.indexByCorrelationId.size,
      agents: this.indexByAgent.size,
      maxEvents: this.maxEvents,
    };
  }

  private removeFromIndices(entry: EventLogEntry): void {
    if (entry.correlationId) {
      const list = this.indexByCorrelationId.get(entry.correlationId);
      if (list) {
        const idx = list.indexOf(entry);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) this.indexByCorrelationId.delete(entry.correlationId);
      }
    }

    if (entry.agent) {
      const list = this.indexByAgent.get(entry.agent);
      if (list) {
        const idx = list.indexOf(entry);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) this.indexByAgent.delete(entry.agent);
      }
    }
  }

  async close(): Promise<void> {
    this.events = [];
    this.indexByCorrelationId.clear();
    this.indexByAgent.clear();
  }
}
