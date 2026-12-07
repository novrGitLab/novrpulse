import Image from 'next/image';

export function Wordmark({ compact = false }: { compact?: boolean }) {
  return (
    <span className={compact ? 'wordmark wordmark-compact' : 'wordmark'}>
      <Image
        src={compact ? '/press/novrpulse-mark.png' : '/press/novrpulse-wordmark.png'}
        alt={compact ? 'NovrPulse' : 'NovrPulse by CyberNovr'}
        width={compact ? 172 : 1200}
        height={compact ? 172 : 434}
        loading="eager"
        unoptimized
      />
    </span>
  );
}
