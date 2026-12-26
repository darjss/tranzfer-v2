const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const weekday = new Intl.DateTimeFormat(undefined, { weekday: "long" });
const day = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });

// Noon to noon, so a night with an hour more or less is still one night.
const nightsUntil = (at: number) =>
  Math.round((new Date(at).setHours(12, 0, 0, 0) - new Date().setHours(12, 0, 0, 0)) / DAY);

const dayWords = (at: number) => {
  const nights = nightsUntil(at);
  if (nights === 0) {
    return "";
  }
  if (nights === 1) {
    return "tomorrow ";
  }
  return `${nights > 1 && nights < 7 ? weekday.format(at) : day.format(at)} `;
};

/** A moment somebody chose: "18:00", "tomorrow 07:40". */
export const momentWords = (at: number) => `${dayWords(at)}${time.format(at)}`;

/** A moment that was worked out, no more exact than it is: "tomorrow about 07:40". */
export const estimateWords = (at: number) => {
  const step = at - Date.now() < HOUR ? MINUTE : 5 * MINUTE;
  const rounded = Math.ceil(at / step) * step;
  return `${dayWords(rounded)}about ${time.format(rounded)}`;
};

/** How long something takes, no more exact than it is: "20 min", "2 h 15 min", "3 days". */
export const spanWords = (ms: number) => {
  if (ms >= 2 * DAY) {
    return `${Math.round(ms / DAY)} days`;
  }
  const step = ms < HOUR ? 1 : 5;
  const minutes = Math.max(Math.round(ms / MINUTE / step) * step, 1);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) {
    return `${rest} min`;
  }
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
};
