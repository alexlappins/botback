import { ConsoleLogger, Injectable, type LogLevel as NestLogLevel } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EventEmitter } from 'events';
import { Repository } from 'typeorm';

import { SystemLog, type LogLevel } from './entities/log-entities';

const FLUSH_INTERVAL_MS = 2_000;
const MAX_BUFFER = 200;

/**
 * Nest logger that also persists to `system_logs` (ТЗ этап 6).
 *
 * Buffered on purpose: one INSERT per batch instead of per line. Logging must
 * never become the bottleneck it exists to observe, and a burst of warnings
 * during an incident is exactly when a per-line write would hurt most.
 */
@Injectable()
export class DbLoggerService extends ConsoleLogger {
  private buffer: Partial<SystemLog>[] = [];
  private flushing = false;
  private readonly stream = new EventEmitter();

  constructor(
    @InjectRepository(SystemLog)
    private readonly repo: Repository<SystemLog>,
  ) {
    super();
    this.stream.setMaxListeners(50);
    setInterval(() => void this.flush(), FLUSH_INTERVAL_MS).unref();
  }

  log(message: unknown, ...rest: unknown[]): void {
    super.log(message as string, ...(rest as string[]));
    this.capture('info', message, rest);
  }

  warn(message: unknown, ...rest: unknown[]): void {
    super.warn(message as string, ...(rest as string[]));
    this.capture('warn', message, rest);
  }

  error(message: unknown, ...rest: unknown[]): void {
    super.error(message as string, ...(rest as string[]));
    this.capture('error', message, rest);
  }

  debug(message: unknown, ...rest: unknown[]): void {
    super.debug(message as string, ...(rest as string[]));
    this.capture('debug', message, rest);
  }

  verbose(message: unknown, ...rest: unknown[]): void {
    super.verbose(message as string, ...(rest as string[]));
  }

  fatal(message: unknown, ...rest: unknown[]): void {
    super.fatal?.(message as string, ...(rest as string[]));
    this.capture('fatal', message, rest);
  }

  setLogLevels(levels: NestLogLevel[]): void {
    super.setLogLevels?.(levels);
  }

  /** Live tail for the panel; returns an unsubscribe function. */
  onEntry(listener: (entry: Partial<SystemLog>) => void): () => void {
    this.stream.on('entry', listener);
    return () => this.stream.off('entry', listener);
  }

  private capture(level: LogLevel, message: unknown, rest: unknown[]): void {
    // Nest passes (message, stack?, context?) for errors and (message, context)
    // otherwise — the last string argument is the context in both shapes.
    const args = rest.filter((r) => typeof r === 'string') as string[];
    const module = args.length ? args[args.length - 1] : null;
    const stack = level === 'error' || level === 'fatal' ? (args[0] ?? null) : null;

    const entry: Partial<SystemLog> = {
      level,
      module: module?.slice(0, 64) ?? null,
      message: String(message).slice(0, 4000),
      stack: stack && stack !== module ? stack.slice(0, 8000) : null,
      createdAt: new Date(),
    };

    this.buffer.push(entry);
    this.stream.emit('entry', entry);
    if (this.buffer.length >= MAX_BUFFER) void this.flush();
  }

  private async flush(): Promise<void> {
    if (this.flushing || this.buffer.length === 0) return;
    this.flushing = true;
    const batch = this.buffer;
    this.buffer = [];
    try {
      await this.repo.insert(batch as never);
    } catch (e) {
      // Deliberately console-only: routing this through the logger would
      // re-enter capture() and, on a persistent DB fault, loop forever.
      // eslint-disable-next-line no-console
      console.error(`[DbLogger] flush failed: ${(e as Error).message}`);
    } finally {
      this.flushing = false;
    }
  }
}
