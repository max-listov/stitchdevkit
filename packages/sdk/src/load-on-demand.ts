/** An explicit operation boundary keeps optional native/tooling initialization off unrelated commands. */
export function loadOnDemand<T>(load: () => Promise<T>): Promise<T> {
  return load();
}
