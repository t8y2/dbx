// Injected in the local DBX top frame only. A page reload drops pending requests.
(function (token) {
  const pending = new Map();
  let seq = 0;
  window.__DBX_SQL_FILES__ = (op, payload = {}) => new Promise((resolve, reject) => {
    const id = crypto.getRandomValues(new Uint32Array(4)).join("-") + "-" + ++seq;
    pending.set(id, { resolve, reject });
    try {
      window.webkit.messageHandlers.dbxFiles.postMessage(JSON.stringify({ ...payload, op, token, id }));
    } catch (error) {
      pending.delete(id);
      reject(error);
    }
  });
  window.__dbxFileReply = (id, result, error) => {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    if (error) request.reject(new Error(error));
    else request.resolve(result);
  };
})
