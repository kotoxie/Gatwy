/** Shown when an RDP session ends without a reason worth reporting. */
export const DEFAULT_TERMINATION_MESSAGE = 'The remote session has ended.';

// IronRDP's SessionTerminationInfo.reason() is one of:
//   - 'server initiated disconnect' / 'user initiated disconnect' (MCS Disconnect Provider Ultimatum)
//   - an MCS reason sentence, e.g. 'domain disconnected'
//   - a Set Error Info description (MS-RDPBCGR 2.2.5.1.1) behind a category tag, e.g.
//     '[Protocol independent error] The idle session limit timer on the server has elapsed'
//     '[RDP specific code]: …' or '[Unknown error info] 0x0000ABCD'
const CATEGORY_TAG = /^\[[^\]]*\]:?\s*/;
const UNKNOWN_CODE = /^\[Unknown error info\]\s*(0x[0-9A-F]+)$/i;

/** Turns the reason an RDP session ended into a sentence for the disconnect overlay. */
export function describeTermination(reason: string | null | undefined): string {
  const raw = (reason ?? '').trim();
  if (!raw) return DEFAULT_TERMINATION_MESSAGE;

  const unknown = UNKNOWN_CODE.exec(raw);
  if (unknown) return `The remote host ended the session (error ${unknown[1]}).`;

  const text = raw.replace(CATEGORY_TAG, '').trim();
  switch (text.toLowerCase()) {
    case '':
    case 'no error has occurred':
    case 'user initiated disconnect':
      return DEFAULT_TERMINATION_MESSAGE;
    case 'server initiated disconnect':
      return 'The remote host ended the session.';
  }
  const sentence = text.charAt(0).toUpperCase() + text.slice(1);
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

/** Reads the reason from the value session.run() resolves with, tolerating a missing or throwing getter. */
export function terminationReason(info: unknown): string | null {
  const reason = (info as { reason?: unknown } | null | undefined)?.reason;
  if (typeof reason !== 'function') return null;
  try {
    const value = (reason as () => unknown).call(info);
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}
