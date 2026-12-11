// Pi's module loader can expose partial exports while a sibling import is
// evaluating the same dependency. Queue first imports, then run tools freely.
let imports: Promise<unknown> = Promise.resolve();

export function lazyEngine<T>(load: () => Promise<T>): () => Promise<T> {
  let engine: Promise<T> | undefined;
  return () => {
    if (engine) return engine;
    engine = imports.then(load);
    imports = engine.catch(() => { engine = undefined; });
    return engine;
  };
}
