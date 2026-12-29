// Report only coarse activity on a server that advertised support.
// Timers renew a lease, but only real interaction can take focus from a phone.
export function browserPresence() {
  let socket: WebSocket | undefined;
  let lastInput = Date.now();
  let sent = 0;
  let active = false;
  const abort = new AbortController();
  const options = { signal: abort.signal, passive: true };
  const focused = () => document.visibilityState === "visible" && document.hasFocus();
  const publish = (interaction = false) => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    const visible = focused() && now - lastInput < 120_000;
    if (!visible && !active) return;
    if (visible && interaction && active && now - sent < 1000) return;
    const state = !visible ? "idle" : interaction || !active ? "active" : "heartbeat";
    socket.send(JSON.stringify({ type: "presence", state }));
    active = visible;
    if (state === "active") sent = now;
  };
  const input = () => {
    if (focused()) lastInput = Date.now();
    publish(true);
  };
  for (const event of ["pointerdown", "pointermove", "keydown", "wheel", "focus", "blur"])
    window.addEventListener(event, input, options);
  document.addEventListener("visibilitychange", input, options);
  const timer = setInterval(() => publish(), 15_000);
  return {
    attach(next: WebSocket) {
      if (next === socket) return;
      socket = next;
      active = false;
      publish();
    },
    dispose() {
      clearInterval(timer);
      abort.abort();
    },
  };
}
