(function () {
  function createRunner(state) {
    const proxy = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'withSuccessHandler') {
            return (fn) => createRunner({ ...state, onSuccess: fn });
          }
          if (prop === 'withFailureHandler') {
            return (fn) => createRunner({ ...state, onFailure: fn });
          }
          return async (...args) => {
            try {
              const res = await fetch('/api/rpc', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ fn: String(prop), args })
              });
              const data = await res.json();
              if (!res.ok || (data && data.ok === false && data.error && !data.needsPinSetup && data.reason !== 'token_expired' && data.reason !== 'emp_mismatch' && data.reason !== 'account_inactive')) {
                const err = new Error((data && data.error) || `RPC ${String(prop)} failed`);
                if (typeof state.onFailure === 'function') state.onFailure(err);
                return;
              }
              if (typeof state.onSuccess === 'function') state.onSuccess(data);
            } catch (err) {
              if (typeof state.onFailure === 'function') state.onFailure(err);
            }
          };
        }
      }
    );
    return proxy;
  }

  if (!window.google) window.google = {};
  if (!window.google.script) {
    Object.defineProperty(window.google, 'script', {
      get() {
        return { run: createRunner({ onSuccess: null, onFailure: null }) };
      }
    });
  }
})();