export function createStreamLifecycle(iterator, onCancelOrHooks, onFinishArg) {
  const hooks = onCancelOrHooks && typeof onCancelOrHooks === "object"
    ? onCancelOrHooks
    : { onCancel: onCancelOrHooks, onFinish: onFinishArg };
  const onCancel = typeof hooks.onCancel === "function" ? hooks.onCancel : undefined;
  const onFinish = typeof hooks.onFinish === "function" ? hooks.onFinish : undefined;
  let closed = false;
  let iteratorClosed = false;
  const closeIterator = async () => {
    if (iteratorClosed)
      return;
    iteratorClosed = true;
    try {
      await iterator.return?.(undefined);
    } catch {}
    try {
      onFinish?.();
    } catch {}
  };
  const closeController = (controller) => {
    try {
      controller.close();
    } catch {}
  };
  return {
    get closed() {
      return closed;
    },
    enqueue(controller, chunk) {
      if (closed)
        return false;
      try {
        controller.enqueue(chunk);
        return true;
      } catch {
        closed = true;
        return false;
      }
    },
    async complete(controller) {
      closed = true;
      await closeIterator();
      closeController(controller);
    },
    async abort(controller) {
      closed = true;
      await closeIterator();
      if (controller)
        closeController(controller);
    },
    async cancel(reason) {
      if (closed) {
        await closeIterator();
        return;
      }
      closed = true;
      try {
        onCancel?.(reason);
      } catch {}
      await closeIterator();
    }
  };
}
