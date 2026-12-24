((token) => {
  const pending = new Map();
  window.__dbxUpdateReply = (id, value, error) => {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    if (error) request.reject(new Error(error));
    else request.resolve(value);
  };
  window.__DBX_DEB_UPDATE__ = (op, args = {}) => new Promise((resolve, reject) => {
    const id = crypto.getRandomValues(new Uint32Array(4)).join("-");
    pending.set(id, { resolve, reject });
    try {
      window.webkit.messageHandlers.dbxUpdate.postMessage(JSON.stringify({ ...args, op, id, token }));
    } catch (error) {
      pending.delete(id);
      reject(error);
    }
  });
})
