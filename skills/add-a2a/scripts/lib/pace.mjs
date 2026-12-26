// --messages-per-minute: no more than N messages in any 60 seconds, for an agent with a limit of its own.
// Messages are not spread evenly, because some checks need several at the same moment. room(k) waits until k can go at once.
// While the tester waits, its clock stands still. So a wait counts against no time limit and in no measured time.

const WINDOW_MS = 60500; // a little more than a minute: a message takes a moment to arrive

export function makePacer({ now, sleep, perMinute, windowMs = WINDOW_MS }) {
  if (!perMinute) return { now, slot: async () => {}, room: async () => {} };
  const sent = [];
  let waiting = 0;
  let since = 0;
  let paused = 0;
  const free = () => {
    while (sent.length && now() - sent[0] >= windowMs) sent.shift();
    return perMinute - sent.length;
  };
  const room = async (k) => {
    const wanted = Math.min(k, perMinute);
    if (free() >= wanted) return;
    if (waiting === 0) since = now();
    waiting++;
    try {
      for (let missing = wanted - free(); missing > 0; missing = wanted - free()) await sleep(Math.max(1, sent[missing - 1] + windowMs - now()));
    } finally {
      waiting--;
      if (waiting === 0) paused += now() - since;
    }
  };
  const slot = async () => {
    while (free() < 1) await room(1);
    sent.push(now());
  };
  return { now: () => (waiting ? since : now()) - paused, slot, room };
}
