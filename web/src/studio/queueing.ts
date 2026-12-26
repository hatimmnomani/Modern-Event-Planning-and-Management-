/** Erlang C: the chance that someone arriving finds every desk busy. */
export function waitProbability(load: number, desks: number) {
  if (desks <= load) return 1;
  let blocked = 1; // Erlang B, built up one desk at a time so large numbers never overflow
  for (let n = 1; n <= desks; n++) blocked = (load * blocked) / (n + load * blocked);
  return blocked / (1 - (load / desks) * (1 - blocked));
}

/** The fewest desks that keep the average wait at or under maxWaitSec. Assumes steady arrivals across the window. */
export function desksNeeded(o: { arrivals: number; windowMin: number; serviceSec: number; maxWaitSec: number }) {
  const perSec = o.arrivals / (o.windowMin * 60), load = perSec * o.serviceSec;
  for (let desks = Math.max(1, Math.floor(load) + 1); ; desks++) {
    const wait = (waitProbability(load, desks) * o.serviceSec) / (desks - load);
    if (wait <= o.maxWaitSec) return { desks, waitSec: wait, busy: load / desks, helpDesks: Math.ceil(desks / 5) };
  }
}
