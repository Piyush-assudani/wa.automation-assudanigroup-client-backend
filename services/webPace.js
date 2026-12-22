/**
 * How fast a number linked by WhatsApp Web may send campaign and API messages.
 * It is an ordinary phone account, not a bulk sender: few messages, far apart, in the daytime.
 */
const TEST = process.env.NODE_ENV === "test";
const MINUTE = 60 * 1000;

const PACE = TEST
  ? { gap: [20, 20], rest: [20, 20], restAfter: [15, 20], apiGap: [2, 2], apiMaxWait: 20000 }
  : {
      gap: [45 * 1000, 90 * 1000], // between two campaign messages
      restAfter: [15, 20], // messages, then a longer break
      rest: [4 * MINUTE, 8 * MINUTE],
      apiGap: [5 * 1000, 10 * 1000],
      apiMaxWait: 20 * 1000,
    };

// Hours in India. Offers at night are what people report.
const OPENS = 9;
const CLOSES = 20;
const IST_MS = 5.5 * 60 * MINUTE;
const DAY = 24 * 60 * MINUTE;

const between = ([low, high]) => low + Math.random() * (high - low);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Messages a day: the administrator's number, or a careful start that grows with the age of the link. */
const dailyLimit = ({ daily_limit: chosen, created_at: linkedAt }) => {
  if (chosen) return chosen;
  const days = (Date.now() - new Date(linkedAt || Date.now()).getTime()) / DAY;
  if (days < 3) return 20;
  if (days < 7) return 40;
  if (days < 14) return 70;
  return 120;
};

// Tests must not depend on the time of day they run at
let clock = TEST ? () => Date.parse("2026-01-05T06:30:00Z") : Date.now;

const istHour = (at) => new Date(at + IST_MS).getUTCHours();
const morning = (at, addDays) => {
  const midnight = Math.floor((at + IST_MS) / DAY) * DAY - IST_MS;
  return new Date(midnight + addDays * DAY + OPENS * 60 * MINUTE);
};
const nextMorning = (at = clock()) => morning(at, 1);

/** When campaigns may send again, or null while it is daytime. */
const closedUntil = (at = clock()) => {
  const hour = istHour(at);
  if (hour >= OPENS && hour < CLOSES) return null;
  return morning(at, hour < OPENS ? 0 : 1);
};

const campaigns = new Map(); // channel id -> { next, left }
/**
 * Waits for this number's next turn. All its campaigns share one line, so two at once are not twice as fast.
 * Gives up quietly when `stopped()` becomes true.
 */
const waitForTurn = async (channelId, stopped = () => false) => {
  const line = campaigns.get(channelId) || { next: 0, left: Math.round(between(PACE.restAfter)) };
  campaigns.set(channelId, line);
  while (Date.now() < line.next) {
    if (stopped()) return;
    await sleep(Math.min(1000, line.next - Date.now()));
  }
  if (stopped()) return;
  line.left -= 1;
  const rest = line.left <= 0;
  if (rest) line.left = Math.round(between(PACE.restAfter));
  line.next = Date.now() + between(rest ? PACE.rest : PACE.gap);
};

const api = new Map(); // channel id -> time of the next free place
/** API messages are single and expected, so they only keep a short distance. False when too many are waiting. */
const waitForApiTurn = async (channelId) => {
  const now = Date.now();
  const start = Math.max(now, api.get(channelId) || 0);
  if (start - now > PACE.apiMaxWait) return false;
  api.set(channelId, start + between(PACE.apiGap));
  if (start > now) await sleep(start - now);
  return true;
};

module.exports = { PACE, dailyLimit, closedUntil, nextMorning, waitForTurn, waitForApiTurn, _setClock: (read) => (clock = read) };
