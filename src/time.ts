const pad = (n: number) => String(n).padStart(2, '0');

/** ISO 8601 in the process time zone (TZ), to the second, e.g. 2026-10-17T14:16:05-03:00 */
export function localIso(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

/** Filesystem-safe media file name, e.g. whatsapp_2026-10-17T14-16-05-0300.ogg */
export function mediaName(date: Date, ext: string): string {
  const [day, time] = localIso(date).split('T');
  return `whatsapp_${day}T${time.replaceAll(':', '-').replace(/([+-]\d\d)-(\d\d)$/, '$1$2')}.${ext}`;
}

export const voiceNoteName = (date: Date) => mediaName(date, 'ogg');

