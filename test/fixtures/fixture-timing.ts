/** Preparation timings are independent of a test's assertions and elapsed test time. */
export async function timedFixture<T>(
  name: string,
  action: () => Promise<T>,
): Promise<T> {
  const started = performance.now();
  try {
    return await action();
  } finally {
    console.log(
      JSON.stringify({
        fixtureStage: name,
        seconds: (performance.now() - started) / 1000,
      }),
    );
  }
}
