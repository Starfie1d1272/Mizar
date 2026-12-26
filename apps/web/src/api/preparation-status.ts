import { isDesktopHost } from './desktop-transport';
import type { PreparationStatus } from '@mizar/protocol/desktop-ipc';
import { useEffect, useState } from 'react';
import { desktopInvoke } from './desktop-client';

/** Read the current Companion task via the desktop, never retain a second completion message. */
export function usePreparationStatus() {
  const [status, setStatus] = useState<PreparationStatus | null>(null);
  useEffect(() => {
    if (!isDesktopHost()) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const value = await desktopInvoke('preparation_status');
        if (active) setStatus(value);
      } catch {
        if (active) setStatus(null);
      }
      if (active) timer = setTimeout(() => void poll(), 1000);
    };
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);
  return status;
}
