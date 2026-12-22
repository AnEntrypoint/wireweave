const unsupported = (what) => { throw new Error('wireweave machine: unsupported ' + what); };

const onlyKeys = (object, allowed, where) => {
  const extra = Object.keys(object).find((key) => !allowed.includes(key));
  if (extra !== undefined) unsupported(where + ' key "' + extra + '"');
};

export const createMachine = (config) => {
  onlyKeys(config, ['id', 'initial', 'states'], 'machine');
  const table = new Map();
  for (const [name, state] of Object.entries(config.states)) {
    onlyKeys(state, ['on'], 'state');
    table.set(name, new Map(Object.entries(state.on ?? {})));
  }
  for (const target of [config.initial, ...[...table.values()].flatMap((on) => [...on.values()])]) {
    if (!table.has(target)) unsupported('transition to unknown state "' + target + '"');
  }
  return Object.freeze({ initial: config.initial, table });
};

const reportLater = (error) => { setTimeout(() => { throw error; }); };

const snapshotOf = (machine, value, status) => Object.freeze({
  status,
  value,
  context: {},
  matches: (candidate) => candidate === value,
  can: (event) => machine.table.get(value).has(event.type)
});

export const actorFor = (xstate, chart) => (chart?.table instanceof Map ? createActor(chart) : xstate.createActor(chart));

export const createActor = (machine) => {
  if (!(machine?.table instanceof Map)) throw new Error('wireweave: machine was not built by the built-in createMachine; pass the matching xstate');
  let snapshot = snapshotOf(machine, machine.initial, 'active');
  let phase = 'new';
  let busy = false;
  let processing = false;
  const mailbox = [];
  const observers = new Set();

  const deliver = (kind, argument) => {
    for (const observer of observers) {
      try { observer[kind]?.(argument); } catch (error) { reportLater(error); }
    }
  };

  const halt = () => {
    phase = 'stopped';
    mailbox.length = 0;
    snapshot = snapshotOf(machine, snapshot.value, 'stopped');
    deliver('complete');
    observers.clear();
  };

  const drain = () => {
    if (busy || phase !== 'running') return;
    busy = true;
    while (mailbox.length && phase === 'running') {
      const event = mailbox.shift();
      if (event === halt) { halt(); break; }
      processing = true;
      const target = machine.table.get(snapshot.value).get(event.type);
      if (target !== undefined) snapshot = snapshotOf(machine, target, snapshot.status);
      if (snapshot.status === 'active') deliver('next', snapshot);
      processing = false;
    }
    busy = false;
  };

  const actor = {
    getSnapshot: () => snapshot,
    subscribe(nextOrObserver, error, complete) {
      const observer = typeof nextOrObserver === 'function' ? { next: nextOrObserver, error, complete } : nextOrObserver;
      const entry = { next: (value) => observer.next?.(value), complete: () => observer.complete?.() };
      if (phase !== 'stopped') observers.add(entry);
      return { unsubscribe: () => { observers.delete(entry); } };
    },
    start() {
      if (phase === 'running') return actor;
      phase = 'running';
      busy = true;
      if (snapshot.status === 'active') deliver('next', snapshot);
      busy = false;
      drain();
      return actor;
    },
    send(event) {
      if (phase === 'stopped') return;
      mailbox.push(event);
      drain();
    },
    stop() {
      if (phase === 'stopped') return actor;
      mailbox.splice(processing ? 0 : 1);
      if (phase === 'new') { phase = 'stopped'; return actor; }
      mailbox.push(halt);
      drain();
      return actor;
    }
  };
  return actor;
};
