const SIGNAL: unique symbol = Symbol.for("signaloits/signal");

export type Signal<T> = (() => T) & { [SIGNAL]: true };

export type Setter<T> = (
  value: Exclude<T, (...args: never[]) => unknown> | ((current: T) => T),
) => void;

export type MaybeSignal<T> = T | Signal<T>;

export type Properties<T> = {
  [K in keyof T]: MaybeSignal<T[K]>;
};

type Owner = {
  cleanups: (() => void)[];
};

type Effect = Owner & {
  run: () => void;
};

let currentOwner: Owner | undefined = undefined;
let currentListener: Effect | undefined = undefined;
let currentSources: Set<Effect>[] | undefined = undefined;
let queue: Set<Effect> | undefined = undefined;

const dispose = ({ cleanups }: Owner) => {
  if (cleanups.length === 0) return;
  cleanups.splice(0).forEach(_ => _());
};

const flush = () => {
  const pending = queue;
  if (!pending) return;

  try {
    pending.forEach(effect => {
      pending.delete(effect);
      effect.run();
    });
  } finally {
    queue = undefined;
  }
};

const enqueue = (effects: Set<Effect>) => {
  if (queue) {
    const pending = queue;
    effects.forEach(_ => pending.add(_));
    return;
  }

  queue = new Set(effects);
  flush();
};

const cell = <T>(value: T): readonly [Signal<T>, (next: T) => void] => {
  const subscribers = new Set<Effect>();

  const get = (() => {
    const listener = currentListener;
    if (listener && !subscribers.has(listener)) {
      subscribers.add(listener);
      currentSources?.push(subscribers);
    }
    return value;
  }) as Signal<T>;

  get[SIGNAL] = true;

  const set = (next: T) => {
    if (Object.is(value, next)) return;
    value = next;
    enqueue(subscribers);
  };

  return [get, set];
};

export const signal = <T>(value: T): readonly [Signal<T>, Setter<T>] => {
  const [get, set] = cell(value);

  const setter: Setter<T> = update => {
    set(
      typeof update === "function"
        ? (update as (current: T) => T)(untrack(get))
        : update,
    );
  };

  return [get, setter];
};

export const effect = (f: () => void): void => {
  const sources: Set<Effect>[] = [];

  const cleanup = () => {
    for (let i = 0; i < sources.length; i++) sources[i]!.delete(effect);
    sources.length = 0;
  };

  const run = () => {
    cleanup();
    dispose(effect);

    const previousOwner = currentOwner;
    const previousListener = currentListener;
    const previousSources = currentSources;
    currentOwner = effect;
    currentListener = effect;
    currentSources = sources;

    try {
      f();
    } finally {
      currentOwner = previousOwner;
      currentListener = previousListener;
      currentSources = previousSources;
    }
  };

  const effect: Effect = {
    run,
    cleanups: [],
  };

  defer(() => {
    queue?.delete(effect);
    cleanup();
    dispose(effect);
  });

  run();
};

export const derived = <T>(f: () => T): Signal<T> => {
  const [value, setValue] = cell<T>(undefined as T);
  effect(() => setValue(f()));
  return value;
};

export const $: typeof derived = derived;

export const batch = (f: () => void): void => {
  if (queue) return f();

  queue = new Set();
  try {
    return f();
  } finally {
    flush();
  }
};

export const untrack = <T>(f: Signal<T>): T => {
  const previousListener = currentListener;
  currentListener = undefined;
  try {
    return f();
  } finally {
    currentListener = previousListener;
  }
};

export const defer = (f: () => void): void => {
  currentOwner?.cleanups.push(f);
};

export const root = <T>(
  f: (dispose: () => void) => T extends PromiseLike<unknown> ? never : T,
): T => {
  const root: Owner = {
    cleanups: [],
  };

  const previousOwner = currentOwner;
  const previousListener = currentListener;
  currentOwner = root;
  currentListener = undefined;

  try {
    return f(() => dispose(root));
  } finally {
    currentOwner = previousOwner;
    currentListener = previousListener;
  }
};

export const resolve = <T>(value: MaybeSignal<T>): T =>
  typeof value === "function" && SIGNAL in value ? value() : value;

const sameArray = <T>(a: readonly T[], b: readonly T[]) =>
  a.length === b.length && a.every((_, i) => Object.is(_, b[i]));

export const properties = <T extends object>(
  item: MaybeSignal<T>,
): Properties<T> => {
  const result = Object.create(null) as Properties<T>;

  const property = <K extends keyof T>(key: K): MaybeSignal<T[K]> =>
    (result[key] ??= derived(() => resolve(item)[key]));

  return new Proxy(result, {
    get: (_, key) => property(key as keyof T),
  });
};

export const map = <T, U>(
  list: MaybeSignal<readonly T[]>,
  mapper: (item: Signal<T>) => U,
  identity: (item: T, i: number) => unknown = _ => _,
): Signal<readonly U[]> => {
  type Entry = {
    value: U;
    setValue: (value: T) => void;
    dispose: () => void;
  };

  const createEntry = (item: T): Entry => {
    const [value, setValue] = cell(item);
    return root(dispose => ({
      value: mapper(value),
      setValue,
      dispose,
    }));
  };

  let cache = new Map<unknown, Entry>();
  let previous: readonly U[] | undefined;

  defer(() => cache.forEach(_ => _.dispose()));

  return derived(() => {
    const next = new Map<unknown, Entry>();
    const values = resolve(list).map((item, i) => {
      const key = identity(item, i);
      const entry = next.get(key) ?? cache.get(key) ?? createEntry(item);
      entry.setValue(item);
      next.set(key, entry);
      return entry.value;
    });

    cache.forEach((entry, key) => {
      if (!next.has(key)) entry.dispose();
    });

    cache = next;

    if (previous && sameArray(values, previous)) return previous;

    previous = values;
    return values;
  });
};

export const when = <T, U extends T, V>(
  value: MaybeSignal<T>,
  predicate: (value: T) => value is U,
  mapper: (value: Signal<U>) => V,
): Signal<V | undefined> => {
  const result = map(
    derived(() => {
      const current = resolve(value);
      return predicate(current) ? [current] : [];
    }),
    mapper,
    () => true,
  );

  return derived(() => {
    const [value] = result();
    return value;
  });
};
