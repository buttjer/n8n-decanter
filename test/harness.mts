function readStepFilter(): string | undefined {
  const arg = process.argv.find((a) => a.startsWith("--step="));
  return process.env.STEP ?? (arg ? arg.slice("--step=".length) : undefined);
}

export function createStepRunner({ onFail }: { onFail?: (err: Error) => void } = {}) {
  const filter = readStepFilter()?.toLowerCase();
  let passed = 0;
  let failedStep: string | undefined;
  async function step(name: string, fn: () => unknown): Promise<void> {
    if (filter !== undefined && !name.toLowerCase().includes(filter)) {
      console.log(`skip ${name} (excluded by STEP=${filter})`);
      return;
    }
    if (failedStep !== undefined) {
      console.log(`skip ${name} (prerequisite "${failedStep}" failed)`);
      return;
    }
    try {
      await fn();
      passed++;
      console.log(`ok   ${name}`);
    } catch (err) {
      console.error(`FAIL ${name}\n${(err as Error).stack}`);
      failedStep = name;
      process.exitCode = 1;
      onFail?.(err as Error);
    }
  }
  return { step, passedCount: () => passed, hasFailed: () => failedStep !== undefined };
}
