import { useEffect, useState } from 'react';
import { editorWindow } from '../api/offlineLibrary';

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

export default function OfflineDeadline({ checkedAt }: { checkedAt: number }) {
  const [now, setNow] = useState(Date.now);
  const end = checkedAt + editorWindow;

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      clearTimeout(timer);
      const time = Date.now();
      setNow(time);
      const left = end - time;
      if (time < checkedAt || left <= 0 || !Number.isFinite(new Date(end).getTime())) return;
      // Align each warning with the deadline, even if the browser delayed a tick.
      const unit = left > hour ? hour : minute;
      const next = left > day ? left - day : left - (Math.ceil(left / unit) - 1) * unit;
      timer = setTimeout(check, Math.max(1, Math.min(minute, next)));
    };
    check();
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    window.addEventListener('pageshow', check);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('focus', check);
      window.removeEventListener('pageshow', check);
    };
  }, [checkedAt, end]);

  const date = new Date(end);
  const left = end - now;
  const paused = now < checkedAt || left <= 0 || !Number.isFinite(date.getTime());
  const warning = paused || left <= day;
  const count = Math.ceil(left / (left > hour ? hour : minute));
  const unit = left > hour ? 'hour' : 'minute';
  return (
    <div className={'offline-deadline small ' + (warning ? 'warn' : 'muted')} role="status">
      {paused ? 'Offline access paused.' : <>
        Offline access until <time dateTime={date.toISOString()}>
          {date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'long' })}
        </time>
        {warning && <> · {count} {unit}{count === 1 ? '' : 's'} or less left.</>}
      </>}
      {warning && ' Reconnect and open Projects to renew.'}
    </div>
  );
}
