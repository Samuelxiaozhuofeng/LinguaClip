// 测试用的内存 IndexedDB（只给 test-*.mjs 用）：同一个库的事务按创建顺序一个个跑（比真实浏览器更严，
// 并发写的「读最新值再写」能被测出来）；事务里的写先进工作副本，完成才落盘，abort / 回调里抛错整体回滚；
// 多次 open 拿到的是独立连接但共享同一份数据（模拟两个窗口）。hooks.beforePut 可注入写失败。
// 和真实浏览器一样有「活跃期」：只有建事务的那段同步代码、以及请求 onsuccess / onerror 回调的同步执行期间能发请求，
// 回调里 await 之后再 put 会抛 TransactionInactiveError（不让测试假绿）；队列排空且不在活跃期 → 微任务里提交。
const clone = v => (v === undefined ? undefined : structuredClone(v));

export function createTxIdb() {
  const data = new Map(); // dbName -> Map(storeName -> Map(key -> value))
  const hooks = { beforePut: null };
  const queues = new Map(); // dbName -> Promise chain of transactions

  const storesOf = name => { if (!data.has(name)) data.set(name, new Map()); return data.get(name); };

  class Tx {
    constructor(db, names, mode) {
      this.db = db; this.names = names; this.mode = mode;
      this.oncomplete = null; this.onerror = null; this.onabort = null; this.error = null;
      this.queue = []; this.finished = false; this.started = false; this.work = null;
      this.active = true; // the creating code's own synchronous run
      queueMicrotask(() => { this.active = false; });
      let release;
      const gate = new Promise(r => { release = r; });
      const prev = queues.get(db.name) ?? Promise.resolve();
      queues.set(db.name, prev.then(() => gate));
      this.release = release;
      prev.then(() => setTimeout(() => this.start(), 0));
    }
    start() {
      this.started = true;
      const stores = storesOf(this.db.name);
      this.work = new Map(this.names.map(n => [n, new Map([...(stores.get(n) ?? new Map())].map(([k, v]) => [k, clone(v)]))]));
      this.pump();
    }
    request(fn) {
      const req = { result: undefined, error: null, onsuccess: null, onerror: null, readyState: 'pending' };
      if (this.finished || !this.active) throw Object.assign(new Error('TransactionInactiveError'), { name: 'TransactionInactiveError' });
      this.queue.push({ req, fn });
      return req;
    }
    pump() {
      if (this.finished || this.pumping) return;
      this.pumping = true;
      while (this.queue.length && !this.finished) {
        const { req, fn } = this.queue.shift();
        try { req.result = fn(); req.readyState = 'done'; } catch (e) {
          req.error = e; req.readyState = 'done'; this.error = e;
          this.callback(() => req.onerror?.({ target: req }));
          this.abort(e); break;
        }
        const err = this.callback(() => req.onsuccess?.({ target: req }));
        if (err) { this.abort(err.e); break; }
      }
      this.pumping = false;
      if (!this.finished && !this.queue.length) queueMicrotask(() => { if (!this.finished && !this.queue.length && !this.active) this.commit(); });
    }
    // A request's callback: active only while it runs synchronously (an await inside it leaves the transaction).
    callback(fn) {
      this.active = true;
      try { fn(); return null; } catch (e) { return { e }; } finally { this.active = false; }
    }
    commit() {
      this.finished = true;
      if (this.mode === 'readwrite') {
        const stores = storesOf(this.db.name);
        for (const [n, m] of this.work) stores.set(n, m);
      }
      this.release();
      setTimeout(() => this.oncomplete?.(), 0);
    }
    abort(err) {
      if (this.finished) return;
      this.finished = true;
      this.error = err ?? Object.assign(new Error('AbortError'), { name: 'AbortError' });
      this.queue = [];
      this.release();
      setTimeout(() => { this.onerror?.(); this.onabort?.(); }, 0);
    }
    objectStore(name) {
      if (!this.names.includes(name)) throw new Error(`Store ${name} not in tx`);
      const m = () => this.work.get(name);
      const ro = () => { if (this.mode !== 'readwrite') throw Object.assign(new Error('ReadOnlyError'), { name: 'ReadOnlyError' }); };
      return {
        get: key => this.request(() => clone(m().get(key))),
        getAll: query => this.request(() => {
          const vals = [];
          for (const [k, v] of m().entries()) {
            if (query && typeof query === 'object') {
              if (query.lower !== undefined && (query.lowerOpen ? !(k > query.lower) : !(k >= query.lower))) continue;
              if (query.upper !== undefined && (query.upperOpen ? !(k < query.upper) : !(k <= query.upper))) continue;
            } else if (query !== undefined && k !== query) {
              continue;
            }
            vals.push(clone(v));
          }
          return vals;
        }),
        put: val => { ro(); return this.request(() => { hooks.beforePut?.(name, val); m().set(val.id, clone(val)); return val.id; }); },
        delete: key => { ro(); return this.request(() => { m().delete(key); }); },
        clear: () => { ro(); return this.request(() => { m().clear(); }); },
      };
    }
  }

  const indexedDB = {
    open(name) {
      const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
      setTimeout(() => {
        const fresh = !data.has(name);
        const db = {
          name,
          objectStoreNames: { contains: s => storesOf(name).has(s) },
          createObjectStore: s => { if (!storesOf(name).has(s)) storesOf(name).set(s, new Map()); return {}; },
          transaction: (names, mode = 'readonly') => new Tx(db, Array.isArray(names) ? names : [names], mode),
          close() {}, onversionchange: null,
        };
        req.result = db;
        if (fresh) { storesOf(name); req.onupgradeneeded?.({ target: req }); }
        req.onsuccess?.({ target: req });
      }, 0);
      return req;
    },
  };
  return { indexedDB, data, hooks, row: (db, store, key) => clone(storesOf(db).get(store)?.get(key)), setRow: (db, store, val) => {
    const s = storesOf(db); if (!s.has(store)) s.set(store, new Map()); s.get(store).set(val.id, clone(val));
  } };
}
