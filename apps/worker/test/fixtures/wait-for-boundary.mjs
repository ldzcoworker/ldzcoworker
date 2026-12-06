export async function waitForBoundary(signal, label, { task, exit, watchdogMs = 10000 } = {}) {
  let timer;
  const contenders = [
    signal,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(Error(label + ' was not reached within ' + watchdogMs + ' ms')),
        watchdogMs
      );
    }),
  ];
  if (task)
    contenders.push(
      task.then((result) => {
        throw Error(
          label +
            ' was not reached before task termination: ' +
            JSON.stringify({ status: result?.status, error: result?.error, reason: result?.reason })
        );
      })
    );
  if (exit)
    contenders.push(
      exit.then((result) => {
        throw Error(label + ' was not reached before child exit: ' + JSON.stringify(result));
      })
    );
  try {
    return await Promise.race(contenders);
  } finally {
    clearTimeout(timer);
  }
}

export async function waitForTaskBarrier(gate, task, label) {
  try {
    await waitForBoundary(gate.entered, label, { task });
  } catch (error) {
    gate.release();
    await waitForBoundary(task, label + ' cleanup').catch(() => {});
    throw error;
  }
}
