import { create } from 'zustand';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Trip, TripDetector } from './TripDetector';

const STORAGE_KEY = '@darth_pixit/trips_v1';
const MAX_TRIPS = 100;

interface TripState {
  trips: Trip[];
  currentTripStart: number | null;
  recentTrip: Trip | null;
  dismissRecentTrip: () => void;
  loadTrips: () => Promise<void>;
}

export const useTripStore = create<TripState>((set, get) => ({
  trips: [],
  currentTripStart: null,
  recentTrip: null,
  dismissRecentTrip: () => set({ recentTrip: null }),
  loadTrips: async () => {
    try {
      const raw = await AsyncStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const persisted: Trip[] = JSON.parse(raw);
      // Merge persisted trips with any already in the store so a trip that ended
      // while this async read was in-flight isn't clobbered. Deduplicate by id
      // and keep the order from persisted (newest-first, consistent with saves).
      const current = get().trips;
      const currentIds = new Set(current.map((t: Trip) => t.id));
      const merged = [...current, ...persisted.filter((t) => !currentIds.has(t.id))];
      set({ trips: merged });
    } catch {}
  },
}));

// Wire up detector at module load time so handlers are ready before OBD data flows
const _det = TripDetector.getInstance();

_det.setActiveHandler((active, start) => {
  useTripStore.setState({ currentTripStart: active ? start : null });
});

_det.setTripEndedHandler(async (trip) => {
  const updated = [trip, ...useTripStore.getState().trips].slice(0, MAX_TRIPS);
  useTripStore.setState({ trips: updated, recentTrip: trip, currentTripStart: null });
  try {
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
  } catch {}
});
