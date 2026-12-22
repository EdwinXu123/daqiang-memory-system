/**
 * Retrieval Trace - 检索可观测性
 * 
 * 记录检索过程的每一步，方便调试和性能分析
 */

export interface TraceStep {
  step: string;
  details?: Record<string, any>;
  duration_ms?: number;
  timestamp: number;
}

export interface RetrievalTrace {
  query: string;
  steps: TraceStep[];
  totalDurationMs: number;
  resultCount: number;
}

export class TraceBuilder {
  private steps: TraceStep[] = [];
  private startTime: number;

  constructor(public query: string) {
    this.startTime = Date.now();
  }

  /**
   * 记录一步
   */
  step(name: string, details?: Record<string, any>): void {
    this.steps.push({
      step: name,
      details,
      timestamp: Date.now()
    });
  }

  /**
   * 记录带耗时的步骤
   */
  async timedStep<T>(
    name: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const start = Date.now();
    try {
      const result = await fn();
      this.steps.push({
        step: name,
        duration_ms: Date.now() - start,
        timestamp: start,
        details: { success: true }
      });
      return result;
    } catch (error) {
      this.steps.push({
        step: name,
        duration_ms: Date.now() - start,
        timestamp: start,
        details: { success: false, error: (error as Error).message }
      });
      throw error;
    }
  }

  /**
   * 获取最终 trace
   */
  finish(resultCount: number): RetrievalTrace {
    return {
      query: this.query,
      steps: this.steps,
      totalDurationMs: Date.now() - this.startTime,
      resultCount
    };
  }

  /**
   * 获取 steps（方便调试）
   */
  getSteps(): TraceStep[] {
    return this.steps;
  }
}

/**
 * 打印 trace 到控制台
 */
export function printTrace(trace: RetrievalTrace): void {
  console.log('\n=== Retrieval Trace ===');
  console.log(`Query: ${trace.query}`);
  console.log(`Total Duration: ${trace.totalDurationMs}ms`);
  console.log(`Results: ${trace.resultCount}`);
  console.log('\nSteps:');
  
  for (const s of trace.steps) {
    const duration = s.duration_ms ? ` (${s.duration_ms}ms)` : '';
    console.log(`  [${s.step}]${duration}`);
    if (s.details) {
      for (const [k, v] of Object.entries(s.details)) {
        if (k !== 'success' && k !== 'error') {
          console.log(`    ${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`);
        }
      }
      if (s.details.error) {
        console.log(`    error: ${s.details.error}`);
      }
    }
  }
  
  console.log('=======================\n');
}
