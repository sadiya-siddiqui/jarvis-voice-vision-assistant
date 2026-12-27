let nextActionId = 1;
const pendingActions = new Map();

if (import.meta.hot) {
  import.meta.hot.on('jarvis:action-result', data => {
    const id = data?.id;
    if (!id || !pendingActions.has(id)) return;
    const { resolve, timer } = pendingActions.get(id);
    pendingActions.delete(id);
    clearTimeout(timer);
    resolve(data);
  });
}

export function callHelperAction(type, payload = {}, timeoutMs = 8000) {
  if (!import.meta.hot) {
    return Promise.resolve({ ok: false, error: 'Helper not connected' });
  }
  const id = `act_${Date.now()}_${nextActionId++}`;
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      pendingActions.delete(id);
      resolve({ ok: false, error: 'Helper action timed out' });
    }, timeoutMs);
    pendingActions.set(id, { resolve, timer });
    import.meta.hot.send('jarvis:action', { id, type, ...payload });
  });
}
