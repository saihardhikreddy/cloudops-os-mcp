/**
 * Structured Logger Service
 * 
 * JSON-formatted logging with correlation IDs, trace context,
 * and metrics for observability and debugging.
 */

import { Injectable } from '@nitrostack/core';
import type { LogContext, StructuredLog } from './observability.types.js';
import { randomUUID } from 'crypto';

/**
 * JSON for one log line that never throws. Plain JSON.stringify throws on a BigInt (a byte
 * count, a cost in micro-units) or on metadata that refers back to itself (an error with a
 * cause loop, a request object), and that exception escaped from log() into the caller: the
 * tool failed because its log line could not be written. BigInts are written as strings and a
 * reference back to an enclosing object as "[Circular]"; the same object twice side by side is
 * still written out both times.
 */
function toJsonLine(value: unknown): string {
  const ancestors: unknown[] = [];
  return JSON.stringify(value, function (this: unknown, _key: string, v: unknown) {
    if (typeof v === 'bigint') return v.toString();
    if (typeof v !== 'object' || v === null) return v;
    while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) ancestors.pop();
    if (ancestors.includes(v)) return '[Circular]';
    ancestors.push(v);
    return v;
  });
}

@Injectable()
export class StructuredLoggerService {
  private correlationIdStack: string[] = [];
  private traceIdStack: string[] = [];
  private spanIdStack: string[] = [];

  /**
   * Create a new trace context
   */
  createTraceContext(userId?: string, requestId?: string): LogContext {
    const correlationId = randomUUID();
    const traceId = randomUUID();
    const spanId = randomUUID();

    this.correlationIdStack.push(correlationId);
    this.traceIdStack.push(traceId);
    this.spanIdStack.push(spanId);

    return {
      correlationId,
      traceId,
      spanId,
      userId,
      requestId
    };
  }

  /**
   * Get current trace context
   */
  getCurrentContext(): LogContext {
    return {
      correlationId: this.correlationIdStack[this.correlationIdStack.length - 1] || randomUUID(),
      traceId: this.traceIdStack[this.traceIdStack.length - 1] || randomUUID(),
      spanId: this.spanIdStack[this.spanIdStack.length - 1] || randomUUID()
    };
  }

  /**
   * Push a new span onto the stack
   */
  pushSpan(parentContext?: LogContext): LogContext {
    const context = parentContext || this.getCurrentContext();
    const spanId = randomUUID();

    this.correlationIdStack.push(context.correlationId);
    this.traceIdStack.push(context.traceId);
    this.spanIdStack.push(spanId);

    return {
      ...context,
      spanId
    };
  }

  /**
   * Pop the current span
   */
  popSpan(): void {
    this.correlationIdStack.pop();
    this.traceIdStack.pop();
    this.spanIdStack.pop();
  }

  /**
   * Log a structured message
   */
  log(
    level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'CRITICAL',
    message: string,
    options?: {
      context?: LogContext;
      error?: Error;
      metrics?: Record<string, any>;
      metadata?: Record<string, any>;
    }
  ): StructuredLog {
    const context = options?.context || this.getCurrentContext();

    const log: StructuredLog = {
      timestamp: Date.now(),
      level,
      message,
      context,
      metrics: options?.metrics as any
    };

    if (options?.metadata && Object.keys(options.metadata).length > 0) {
      log.metadata = options.metadata;  // was accepted and then silently dropped
    }

    if (options?.error) {
      log.error = {
        name: options.error.name,
        message: options.error.message,
        stack: options.error.stack
      };
    }

    // Emit to stderr as newline-delimited JSON for log aggregators. Never stdout: over the
    // STDIO transport stdout carries the MCP JSON-RPC stream, and a log line written there
    // reaches the client as a malformed protocol message.
    console.error(toJsonLine(log));

    return log;
  }

  debug(message: string, options?: any): StructuredLog {
    return this.log('DEBUG', message, options);
  }

  info(message: string, options?: any): StructuredLog {
    return this.log('INFO', message, options);
  }

  warn(message: string, options?: any): StructuredLog {
    return this.log('WARN', message, options);
  }

  error(message: string, options?: any): StructuredLog {
    return this.log('ERROR', message, options);
  }

  critical(message: string, options?: any): StructuredLog {
    return this.log('CRITICAL', message, options);
  }
}
