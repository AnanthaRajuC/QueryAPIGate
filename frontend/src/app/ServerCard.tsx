import { rateText, uptimeText } from '@/lib/metrics';

import { useHealth } from './data';
import { useServerPulse } from './metrics';

/** The server this Console is for, above the sidebar's foot: whether it answers, its API calls a second, its address,
 * version and uptime. In the icon rail it's the dot alone, and the rest its tooltip. */
export function ServerCard() {
  const health = useHealth();
  const { live, failing, several } = useServerPulse();
  const bad = failing || (!live && health.isError);
  const up = Boolean(live) || health.isSuccess;
  const status = bad ? 'Not answering' : up ? 'Live' : 'Connecting…';
  const rate = !bad && live && live.rate !== null ? `${rateText(live.rate)} req/s` : '';
  const version = health.data ? `v${health.data.version}` : '';
  const uptime = !bad && live && live.uptime !== null ? `up ${uptimeText(live.uptime)}` : '';
  const which = several ? 'this server' : '';
  const host = window.location.host;
  const about = rate
    ? `API calls a second over the last 10 seconds, not the Console's own requests${
        several ? ' - on the instance that answered, not all of them' : ''
      }`
    : '';
  const line = [[status, rate].filter(Boolean).join(' · '), host, version, uptime].filter(Boolean).join(', ');
  return (
    <div className="server-card" id="server-card" title={about ? `${line}. ${about}` : line}>
      <div className="server-card-box">
        <span className={`dot ${bad ? 'bad' : up ? 'ok' : ''}`} id="health-dot" />
        <div className="server-card-text">
          <div className="server-card-status">
            {status}
            {rate && <> · {rate}</>}
          </div>
          <div className="server-card-host">{host}</div>
        </div>
      </div>
      <div className="server-card-foot">
        {version && <span id="version">{version}</span>}
        {[uptime, uptime && which].filter(Boolean).map((part) => (
          <span key={part}>, {part}</span>
        ))}
      </div>
    </div>
  );
}
