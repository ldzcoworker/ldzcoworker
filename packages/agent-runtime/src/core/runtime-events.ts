// =============================================================================
// Runtime Events — Unified Event System
// =============================================================================

/**
 * Runtime event types
 */
export type RuntimeEventType =
  | 'runtime.started'
  | 'runtime.step.started'
  | 'runtime.step.completed'
  | 'runtime.llm.requested'
  | 'runtime.llm.completed'
  | 'runtime.tool.requested'
  | 'runtime.tool.completed'
  | 'runtime.approval.required'
  | 'runtime.approval.resumed'
  | 'runtime.progress'
  | 'runtime.limit.reached'
  | 'runtime.budget.uncertain'
  | 'runtime.budget.exhausted'
  | 'runtime.deadline.exceeded'
  | 'runtime.retry.scheduled'
  | 'runtime.retry.exhausted'
  | 'runtime.provider.aborted'
  | 'runtime.checkpoint.committed'
  | 'runtime.checkpoint.conflict'
  | 'runtime.tool.uncertain'
  | 'runtime.completed'
  | 'runtime.failed'
  | 'runtime.cancelled';

/**
 * Runtime event payload
 */
export interface RuntimeEvent {
  type: RuntimeEventType;
  taskId: string;
  sessionId: string;
  organizationId: string;
  timestamp: Date;
  stepNumber?: number;
  data?: Record<string, unknown>;
}

/**
 * Event listener callback
 */
export type RuntimeEventListener = (event: RuntimeEvent) => void;

/**
 * Simple event emitter for runtime events.
 * Supports multiple listeners and async-safe emission.
 */
export class RuntimeEventEmitter {
  private listeners: RuntimeEventListener[] = [];

  on(listener: RuntimeEventListener): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  emit(event: RuntimeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Never let a listener error break the runtime
      }
    }
  }

  /**
   * Create a pre-filled event factory for a specific execution context
   */
  createContext(taskId: string, sessionId: string, organizationId: string) {
    return {
      emit: (type: RuntimeEventType, data?: Record<string, unknown>, stepNumber?: number) => {
        this.emit({
          type,
          taskId,
          sessionId,
          organizationId,
          timestamp: new Date(),
          stepNumber,
          data,
        });
      },
    };
  }
}
