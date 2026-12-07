export function Wordmark({ compact = false }: { compact?: boolean }) {
  const base = compact ? 'wordmark wordmark-compact' : 'wordmark';

  return (
    <span className={base}>
      <img
        className="wordmark-light"
        src={compact ? '/press/novrpulse-mark.png' : '/press/novrpulse-wordmark.png'}
        alt={compact ? 'NovrPulse' : 'NovrPulse by CyberNovr'}
        width={compact ? 1503 : 1200}
        height={compact ? 379 : 303}
        loading="eager"
        decoding="async"
      />
      <img
        className="wordmark-dark"
        src={compact ? '/press/novrpulse-mark-dark.png' : '/press/novrpulse-wordmark-dark.png'}
        alt=""
        aria-hidden="true"
        width={compact ? 1503 : 1200}
        height={compact ? 379 : 303}
        loading="eager"
        decoding="async"
      />
    </span>
  );
}
