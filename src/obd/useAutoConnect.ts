import { useEffect, useState, useRef } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useOBDStore } from './OBDStore';
import { VehicleCfg } from './OBDManager';
import { requestBlePermissions } from './blePermissions';

const SETUP_KEY = 'obd_auto_connect_enabled';

// Fire the AsyncStorage read at module-import time — well before ThrottleView
// mounts (which waits on Firebase auth). By the time the hook runs, this is
// almost always already resolved, so the 'loading' phase never shows.
let eagerValue: string | null | undefined = undefined;
const eagerRead = AsyncStorage.getItem(SETUP_KEY).then((v) => {
  eagerValue = v;
  return v;
});

export type AutoConnectState =
  | { phase: 'loading' }         // still reading AsyncStorage
  | { phase: 'needs_setup' }     // first launch — show onboarding
  | { phase: 'ready' };          // setup done — connection managed automatically

/**
 * Manages the one-time setup gate and then auto-starts the OBD connection
 * whenever the hook mounts with setup already complete.
 *
 * Returns:
 *   phase === 'loading'      — AsyncStorage check in-flight; render nothing
 *   phase === 'needs_setup'  — render onboarding UI; call completeSetup() on CTA tap
 *   phase === 'ready'        — normal UI; connection started automatically
 *
 * completeSetup() requests Android BLE permissions, saves the flag, then starts
 * the connection. It returns false if the user denies permissions so the caller
 * can show an appropriate message.
 */
export function useAutoConnect(vehicle: VehicleCfg): {
  autoConnectState: AutoConnectState;
  completeSetup: () => Promise<boolean>;
} {
  const start = useOBDStore((s) => s.start);
  // Initialize synchronously from the eager read if it's already done,
  // skipping the blank-screen 'loading' phase entirely for returning users.
  const [autoConnectState, setAutoConnectState] = useState<AutoConnectState>(() => {
    if (eagerValue !== undefined) {
      return eagerValue === 'true' ? { phase: 'ready' } : { phase: 'needs_setup' };
    }
    return { phase: 'loading' };
  });

  // Track whether start() has been fired in this mount so we don't call it twice
  // if the effect re-runs (e.g. strict-mode double-invoke in dev).
  const startedRef = useRef(false);

  useEffect(() => {
    if (autoConnectState.phase !== 'loading') return;
    // Safety net: if the eager AsyncStorage read hasn't resolved by the time this
    // effect fires (e.g. bridge busy on first launch), resolve it ourselves.
    // The 3 s timeout ensures the loading screen never hangs indefinitely — it
    // falls back to needs_setup so the user sees UI rather than a black screen.
    // `settled` prevents the eagerRead .then() from overriding the timeout fallback
    // (or vice-versa) in the rare case where both race to set state.
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      setAutoConnectState({ phase: 'needs_setup' });
    }, 3000);
    eagerRead.then((val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      setAutoConnectState(val === 'true' ? { phase: 'ready' } : { phase: 'needs_setup' });
    });
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (autoConnectState.phase === 'ready' && !startedRef.current) {
      startedRef.current = true;
      start(vehicle);
    }
  }, [autoConnectState.phase, start, vehicle]);

  const completeSetup = async (): Promise<boolean> => {
    const granted = await requestBlePermissions();
    if (!granted) return false;
    await AsyncStorage.setItem(SETUP_KEY, 'true');
    setAutoConnectState({ phase: 'ready' });
    return true;
  };

  return { autoConnectState, completeSetup };
}
