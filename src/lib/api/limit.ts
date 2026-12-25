export type Paid = "speak" | "listen" | "interpret";

/** The most one visitor can ask of each, per minute. */
const PER_MINUTE: Record<Paid, number> = { speak: 30, listen: 20, interpret: 20 };
/** The most everyone together can ask of each, per UTC day. Speak is counted in characters, the others in calls. */
const PER_DAY: Record<Paid, number> = { speak: 8_000, listen: 100, interpret: 600 };
const WHAT: Record<Paid, string> = { speak: "voice", listen: "voice", interpret: "reading" };

const MINUTE = 60_000;
const DAY = 86_400_000;
/** The most visitors remembered at once. */
const MAX_VISITORS = 5_000;
/** A recording longer than this isn't speech: about two minutes at the 128 kbps a browser records at, as long as a sentence interpret will take. */
export const MAX_AUDIO_BYTES = 2 * 1024 * 1024;

type Window = { resetAt: number; count: number };
// Per server instance, so a cold start or a second instance starts again from zero.
// Inserted in the order the windows end, which is what lets `visits` be swept from the front.
const visits = new Map<string, Window>();
const today = {} as Record<Paid, { day: number; used: number }>;

/** The first four groups of an IPv6 address, which is all one home or office network is given, so 2^64 addresses count as one. */
function prefix64(address: string) {
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return mapped[1];
  const [head, tail = ""] = address.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = [...front, ...Array<string>(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back];
  return `v6:${groups.slice(0, 4).map((group) => parseInt(group || "0", 16).toString(16)).join(":")}`;
}

/** Who is asking: the address Vercel saw, which a visitor can't set, else the first one forwarded, else this machine. */
function visitor(request: Request) {
  const address = (request.headers.get("x-vercel-forwarded-for") ?? request.headers.get("x-forwarded-for") ?? "").split(",")[0].trim().replace(/^\[|\](:\d+)?$|%.*$/g, "");
  return address.includes(":") ? prefix64(address) : address || "local";
}

const refuse = (error: string, wait: number) => Response.json({ error }, { status: 429, headers: { "retry-after": String(Math.max(1, Math.ceil(wait / 1000))) } });

/**
 * Null when a paid call may go ahead, else the 429 to send instead. Only a request let through is counted, against
 * the visitor and against the day. `cost` is what it spends of the day: one call, or the characters to be spoken.
 */
export function limit(request: Request, kind: Paid, cost = 1): Response | null {
  const now = Date.now();
  const key = `${kind}:${visitor(request)}`;

  for (const [stale, window] of visits) {
    if (window.resetAt > now) break;
    visits.delete(stale);
  }
  const window = visits.get(key);
  // Full of visitors who are all still counting: a new one waits, since forgetting one of them would let anyone clear their own count by sending from enough addresses.
  if (!window && visits.size >= MAX_VISITORS) return refuse("Lots of people are asking at once. Try again in a minute.", visits.values().next().value!.resetAt - now);
  if (window && window.count >= PER_MINUTE[kind]) return refuse("That’s a lot at once. Try again in a minute.", window.resetAt - now);

  const day = Math.floor(now / DAY);
  const spent = (today[kind] = today[kind]?.day === day ? today[kind] : { day, used: 0 });
  if (spent.used + cost > PER_DAY[kind]) return refuse(`Awning has used up today’s ${WHAT[kind]} for everyone. Try again tomorrow.`, (day + 1) * DAY - now);

  spent.used += cost;
  if (window) window.count++;
  else visits.set(key, { resetAt: now + MINUTE, count: 1 });
  return null;
}
