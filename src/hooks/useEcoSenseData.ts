
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_BACKEND_URL,
  DEFAULT_DETECTION_CONFIG,
  DEFAULT_THRESHOLDS,
  INTERVENTION_OPTIONS,
  POLL_INTERVAL_MS,
  SENSOR_KEYS,
  SENSOR_METADATA,
  type AlertEvent,
  type AppMode,
  type ConnectionState,
  type DemoPreset,
  type EventDetectionConfig,
  type InterventionActionType,
  type InterventionRecord,
  type SensorKey,
  type SensorReading,
  type ThresholdConfig,
} from '../types/sensor';
import { createInitialDemoHistory, generateDemoReading } from '../utils/demoGenerator';
import {
  evaluateSensorStatus,
  normalizeBackendUrl,
  parseBackendReading,
} from '../utils/evaluation';
import { runEventAnalytics } from '../utils/eventAnalytics';

const STORAGE_KEYS = {
  mode: 'ecosense_mode_v1',
  backendUrl: 'ecosense_backend_url_v1',
  thresholds: 'ecosense_thresholds_v1',
  demoAlerts: 'ecosense_demo_alerts_v1',
  liveAlerts: 'ecosense_live_alerts_v1',
  liveHistory: 'ecosense_live_history_v1',
  demoInterventions: 'ecosense_demo_interventions_v1',
  liveInterventions: 'ecosense_live_interventions_v1',
  detectionConfig: 'ecosense_detection_config_v1',
  eventSyncEnabled: 'ecosense_event_sync_v1',
};

const MAX_HISTORY_POINTS = 300;
const MAX_ALERTS = 150;
const MAX_INTERVENTIONS = 100;
const ALERT_COOLDOWN_MS = 20_000;

function readStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeStorage(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors gracefully
  }
}

function buildInitialDemoAlerts(
  history: SensorReading[],
  thresholds: ThresholdConfig
): AlertEvent[] {
  const events: AlertEvent[] = [];

  for (const r of history) {
    for (const key of SENSOR_KEYS) {
      const val = r[key];
      const level = evaluateSensorStatus(key, val, thresholds);

      if ((level === 'attention' || level === 'warning') && val !== null) {
        const alreadyRecent = events.some(
          (e) =>
            e.sensor === key &&
            e.level === level &&
            Math.abs(
              new Date(r.timestamp).getTime() -
              new Date(e.timestamp).getTime()
            ) < 60_000
        );

        if (!alreadyRecent) {
          events.unshift({
            id: `demo-alert-${key}-${r.timestamp}`,
            sensor: key,
            sensorLabel: SENSOR_METADATA[key].label,
            value: val,
            unit: SENSOR_METADATA[key].shortUnit,
            level,
            timestamp: r.timestamp,
            source: 'demo',
          });
        }
      }
    }
  }

  return events.slice(0, MAX_ALERTS);
}

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
  sample?: SensorReading | null;
}

export interface LogInterventionInput {
  actionType: InterventionActionType;
  customLabel?: string;
  targetSensor?: SensorKey;
  timestampIso?: string;
  notes?: string;
  eventId?: string;
}

// Backend intervention response type
export interface BackendIntervention {
  id: string;
  type: string;
  start_time: string;
  before_gas: number;
  before_temperature: number;
  before_humidity: number;
  before_noise: number;
  status: 'active' | 'completed';
  after_gas?: number;
  after_temperature?: number;
  after_humidity?: number;
  after_noise?: number;
  end_time?: string;
  reduction_percentage?: number | null;
  result?: string;
}

interface InterventionApiResponse {
  message?: string;
  error?: string;
  intervention?: BackendIntervention;
  interventions?: BackendIntervention[];
}

export function useEcoSenseData() {
  const [mode, setModeState] = useState<AppMode>(() => {
    const saved = readStorage<string>(STORAGE_KEYS.mode, 'demo');
    return saved === 'live' ? 'live' : 'demo';
  });

  const [backendUrl, setBackendUrlState] = useState<string>(() =>
    readStorage<string>(STORAGE_KEYS.backendUrl, DEFAULT_BACKEND_URL)
  );

  const [thresholds, setThresholdsState] = useState<ThresholdConfig>(() => {
    const saved = readStorage<ThresholdConfig | null>(
      STORAGE_KEYS.thresholds,
      null
    );

    if (!saved) return DEFAULT_THRESHOLDS;

    return {
      temperature: saved.temperature ?? DEFAULT_THRESHOLDS.temperature,
      humidity: saved.humidity ?? DEFAULT_THRESHOLDS.humidity,
      gas: saved.gas ?? DEFAULT_THRESHOLDS.gas,
      noise: saved.noise ?? DEFAULT_THRESHOLDS.noise,
    };
  });

  const [detectionConfig, setDetectionConfigState] =
    useState<EventDetectionConfig>(() => {
      const saved = readStorage<Partial<EventDetectionConfig> | null>(
        STORAGE_KEYS.detectionConfig,
        null
      );

      if (!saved) return DEFAULT_DETECTION_CONFIG;

      return {
        gasSpikeDelta:
          saved.gasSpikeDelta ?? DEFAULT_DETECTION_CONFIG.gasSpikeDelta,
        gasSpikePercent:
          saved.gasSpikePercent ?? DEFAULT_DETECTION_CONFIG.gasSpikePercent,
        gradualGasRise:
          saved.gradualGasRise ?? DEFAULT_DETECTION_CONFIG.gradualGasRise,
        gradualMinReadings:
          saved.gradualMinReadings ??
          DEFAULT_DETECTION_CONFIG.gradualMinReadings,
        gradualMinFitPct:
          saved.gradualMinFitPct ??
          DEFAULT_DETECTION_CONFIG.gradualMinFitPct,
      };
    });

  const [eventSyncEnabled, setEventSyncEnabledState] = useState<boolean>(
    () => readStorage<boolean>(STORAGE_KEYS.eventSyncEnabled, false)
  );

  const [syncMessage, setSyncMessage] = useState<string | null>(null);

  // Initialize Demo Mode history
  const initialDemoSeedRef =
    useRef<ReturnType<typeof createInitialDemoHistory> | null>(null);

  if (!initialDemoSeedRef.current) {
    initialDemoSeedRef.current = createInitialDemoHistory(36);
  }

  // Demo Mode state
  const [demoHistory, setDemoHistory] = useState<SensorReading[]>(
    () => initialDemoSeedRef.current!.readings
  );

  const [demoPreset, setDemoPreset] = useState<DemoPreset>('normal');
  const [demoPaused, setDemoPaused] = useState(false);

  const [demoAlerts, setDemoAlerts] = useState<AlertEvent[]>(() => {
    const saved = readStorage<AlertEvent[] | null>(
      STORAGE_KEYS.demoAlerts,
      null
    );
    return saved && Array.isArray(saved) ? saved : [];
  });

  const [demoInterventions, setDemoInterventions] =
    useState<InterventionRecord[]>(
      () => initialDemoSeedRef.current!.sampleInterventions
    );

  // Live Mode state
  const [liveHistory, setLiveHistory] = useState<SensorReading[]>(() => {
    const saved = readStorage<SensorReading[] | null>(
      STORAGE_KEYS.liveHistory,
      null
    );
    return saved && Array.isArray(saved) ? saved : [];
  });

  const [liveLatest, setLiveLatest] = useState<SensorReading | null>(null);

  const [liveAlerts, setLiveAlerts] = useState<AlertEvent[]>(() => {
    const saved = readStorage<AlertEvent[] | null>(
      STORAGE_KEYS.liveAlerts,
      null
    );
    return saved && Array.isArray(saved) ? saved : [];
  });

  const [liveInterventions, setLiveInterventions] =
    useState<InterventionRecord[]>(() => {
      const saved = readStorage<InterventionRecord[] | null>(
        STORAGE_KEYS.liveInterventions,
        null
      );
      return saved && Array.isArray(saved) ? saved : [];
    });

  const [liveConnected, setLiveConnected] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [liveLastUpdated, setLiveLastUpdated] = useState<string | null>(null);
  const [isFetchingHistory, setIsFetchingHistory] = useState(false);
  const [historyFetchNote, setHistoryFetchNote] = useState<string | null>(null);
  const [isPollingNow, setIsPollingNow] = useState(false);

  const lastAlertTrackerRef = useRef<
    Record<string, { level: string; time: number }>
  >({});

  const loggedEventIdsRef = useRef<Set<string>>(new Set());
  const seededDemoAlertsRef = useRef(false);

  // Seed initial demo alerts
  useEffect(() => {
    if (!seededDemoAlertsRef.current) {
      seededDemoAlertsRef.current = true;

      if (demoAlerts.length === 0 && demoHistory.length > 0) {
        const seeded = buildInitialDemoAlerts(demoHistory, thresholds);

        if (seeded.length > 0) {
          setDemoAlerts(seeded);
          writeStorage(STORAGE_KEYS.demoAlerts, seeded);
        }
      }
    }
  }, [demoAlerts.length, demoHistory, thresholds]);

  const recordAlertsForReading = useCallback(
    (reading: SensorReading, currentThresholds: ThresholdConfig) => {
      const targetMode = reading.source;
      const nowMs = new Date(reading.timestamp).getTime();
      const newEvents: AlertEvent[] = [];

      for (const key of SENSOR_KEYS) {
        const value = reading[key];
        const level = evaluateSensorStatus(key, value, currentThresholds);
        const trackerKey = `${targetMode}:${key}`;

        if (
          (level === 'attention' || level === 'warning') &&
          value !== null
        ) {
          const prev = lastAlertTrackerRef.current[trackerKey];

          const shouldLog =
            !prev ||
            prev.level !== level ||
            nowMs - prev.time >= ALERT_COOLDOWN_MS;

          if (shouldLog) {
            lastAlertTrackerRef.current[trackerKey] = {
              level,
              time: nowMs,
            };

            newEvents.push({
              id: `${targetMode}-${key}-${reading.timestamp}-${Math.random()
                .toString(36)
                .slice(2, 6)}`,
              sensor: key,
              sensorLabel: SENSOR_METADATA[key].label,
              value,
              unit: SENSOR_METADATA[key].shortUnit,
              level,
              timestamp: reading.timestamp,
              source: targetMode,
            });
          }
        } else if (level === 'normal') {
          delete lastAlertTrackerRef.current[trackerKey];
        }
      }

      if (newEvents.length === 0) return;

      if (targetMode === 'demo') {
        setDemoAlerts((prev) => {
          const next = [...newEvents, ...prev].slice(0, MAX_ALERTS);
          writeStorage(STORAGE_KEYS.demoAlerts, next);
          return next;
        });
      } else {
        setLiveAlerts((prev) => {
          const next = [...newEvents, ...prev].slice(0, MAX_ALERTS);
          writeStorage(STORAGE_KEYS.liveAlerts, next);
          return next;
        });
      }
    },
    []
  );

  const setMode = useCallback((nextMode: AppMode) => {
    setModeState(nextMode);
    writeStorage(STORAGE_KEYS.mode, nextMode);

    if (nextMode === 'live') {
      setLiveError(null);
    }
  }, []);

  const setBackendUrl = useCallback((url: string) => {
    const cleaned = normalizeBackendUrl(url);
    setBackendUrlState(cleaned);
    writeStorage(STORAGE_KEYS.backendUrl, cleaned);
    setLiveConnected(false);
    setLiveError(null);
  }, []);

  const setThresholds = useCallback((next: ThresholdConfig) => {
    setThresholdsState(next);
    writeStorage(STORAGE_KEYS.thresholds, next);
  }, []);

  const resetThresholds = useCallback(() => {
    setThresholdsState(DEFAULT_THRESHOLDS);
    writeStorage(STORAGE_KEYS.thresholds, DEFAULT_THRESHOLDS);
  }, []);

  const setDetectionConfig = useCallback((next: EventDetectionConfig) => {
    setDetectionConfigState(next);
    writeStorage(STORAGE_KEYS.detectionConfig, next);
  }, []);

  const resetDetectionConfig = useCallback(() => {
    setDetectionConfigState(DEFAULT_DETECTION_CONFIG);
    writeStorage(STORAGE_KEYS.detectionConfig, DEFAULT_DETECTION_CONFIG);
  }, []);

  const setEventSyncEnabled = useCallback((enabled: boolean) => {
    setEventSyncEnabledState(enabled);
    writeStorage(STORAGE_KEYS.eventSyncEnabled, enabled);
    setSyncMessage(null);
  }, []);

  const clearCurrentAlerts = useCallback(() => {
    if (mode === 'demo') {
      setDemoAlerts([]);
      writeStorage(STORAGE_KEYS.demoAlerts, []);
    } else {
      setLiveAlerts([]);
      writeStorage(STORAGE_KEYS.liveAlerts, []);
    }
  }, [mode]);

  const clearDemoAndRegenerate = useCallback(() => {
    const fresh = createInitialDemoHistory(36);

    setDemoHistory(fresh.readings);
    setDemoInterventions(fresh.sampleInterventions);
    writeStorage(STORAGE_KEYS.demoInterventions, fresh.sampleInterventions);

    const seeded = buildInitialDemoAlerts(fresh.readings, thresholds);
    setDemoAlerts(seeded);
    writeStorage(STORAGE_KEYS.demoAlerts, seeded);

    setDemoPreset('normal');
    setDemoPaused(false);
  }, [thresholds]);

  const clearDemoValues = useCallback(() => {
    setDemoHistory([]);
    setDemoAlerts([]);
    setDemoInterventions([]);
    setDemoPaused(true);

    writeStorage(STORAGE_KEYS.demoAlerts, []);
    writeStorage(STORAGE_KEYS.demoInterventions, []);

    Object.keys(lastAlertTrackerRef.current).forEach((key) => {
      if (key.startsWith('demo:')) {
        delete lastAlertTrackerRef.current[key];
      }
    });

    for (const id of Array.from(loggedEventIdsRef.current)) {
      if (id.startsWith('demo:')) {
        loggedEventIdsRef.current.delete(id);
      }
    }
  }, []);

  // Existing local intervention logging
  const logIntervention = useCallback(
    (input: LogInterventionInput) => {
      const option = INTERVENTION_OPTIONS.find(
        (o) => o.id === input.actionType
      );

      const label =
        input.actionType === 'custom' && input.customLabel?.trim()
          ? input.customLabel.trim()
          : option?.label ?? 'Action logged';

      const targetSensor =
        input.targetSensor ?? option?.defaultSensor ?? 'gas';

      const ts = input.timestampIso ?? new Date().toISOString();

      const record: InterventionRecord = {
        id: `${mode}-int-${ts}-${Math.random().toString(36).slice(2, 6)}`,
        actionType: input.actionType,
        label,
        targetSensor,
        timestamp: ts,
        notes: input.notes?.trim() || undefined,
        eventId: input.eventId,
        source: mode,
      };

      if (mode === 'demo') {
        setDemoInterventions((prev) => {
          const next = [record, ...prev].slice(0, MAX_INTERVENTIONS);
          writeStorage(STORAGE_KEYS.demoInterventions, next);
          return next;
        });
      } else {
        setLiveInterventions((prev) => {
          const next = [record, ...prev].slice(0, MAX_INTERVENTIONS);
          writeStorage(STORAGE_KEYS.liveInterventions, next);
          return next;
        });
      }

      return record;
    },
    [mode]
  );

  // ==========================================
  // NEW: Start real backend intervention
  // ==========================================
  const startBackendIntervention = useCallback(
    async (type: string): Promise<BackendIntervention> => {
      if (mode !== 'live') {
        throw new Error('Switch to Live Mode first.');
      }

      const base = normalizeBackendUrl(backendUrl);

      if (!base) {
        throw new Error('Backend URL is empty.');
      }

      const response = await fetch(
        `${base}/api/intervention/start`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ type }),
        }
      );

      const data: InterventionApiResponse = await response.json();

      if (!response.ok || !data.intervention) {
        throw new Error(
          data.error || 'Could not start intervention.'
        );
      }

      return data.intervention;
    },
    [mode, backendUrl]
  );

  // ==========================================
  // NEW: Complete real backend intervention
  // ==========================================
  const completeBackendIntervention = useCallback(
    async (): Promise<BackendIntervention> => {
      if (mode !== 'live') {
        throw new Error('Switch to Live Mode first.');
      }

      const base = normalizeBackendUrl(backendUrl);

      if (!base) {
        throw new Error('Backend URL is empty.');
      }

      const response = await fetch(
        `${base}/api/intervention/complete`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
        }
      );

      const data: InterventionApiResponse = await response.json();

      if (!response.ok || !data.intervention) {
        throw new Error(
          data.error || 'Could not complete intervention.'
        );
      }

      return data.intervention;
    },
    [mode, backendUrl]
  );

  // ==========================================
  // NEW: Retrieve backend intervention history
  // ==========================================
  const fetchBackendInterventionHistory = useCallback(
    async (): Promise<BackendIntervention[]> => {
      const base = normalizeBackendUrl(backendUrl);

      if (!base) {
        throw new Error('Backend URL is empty.');
      }

      const response = await fetch(
        `${base}/api/intervention/history`,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
          },
        }
      );

      const data: InterventionApiResponse = await response.json();

      if (!response.ok) {
        throw new Error(
          data.error || 'Could not retrieve intervention history.'
        );
      }

      return data.interventions ?? [];
    },
    [backendUrl]
  );

  // Existing local intervention deletion
  const deleteIntervention = useCallback(
    (id: string) => {
      if (mode === 'demo') {
        setDemoInterventions((prev) => {
          const next = prev.filter((item) => item.id !== id);
          writeStorage(STORAGE_KEYS.demoInterventions, next);
          return next;
        });
      } else {
        setLiveInterventions((prev) => {
          const next = prev.filter((item) => item.id !== id);
          writeStorage(STORAGE_KEYS.liveInterventions, next);
          return next;
        });
      }
    },
    [mode]
  );

  // Demo Mode interval
  useEffect(() => {
    if (mode !== 'demo' || demoPaused) return;

    const timer = window.setInterval(() => {
      setDemoHistory((prev) => {
        const last = prev[prev.length - 1] ?? null;
        const nextReading = generateDemoReading(demoPreset, last);

        recordAlertsForReading(nextReading, thresholds);

        return [...prev, nextReading].slice(-MAX_HISTORY_POINTS);
      });
    }, POLL_INTERVAL_MS);

    return () => window.clearInterval(timer);
  }, [mode, demoPaused, demoPreset, thresholds, recordAlertsForReading]);

  // Live Mode GET /api/latest polling
  const fetchLiveLatest = useCallback(async () => {
    const base = normalizeBackendUrl(backendUrl);

    if (!base) {
      setLiveConnected(false);
      setLiveError('Backend URL is empty. Configure it in Settings.');
      return;
    }

    const controller = new AbortController();
    const timeoutId = window.setTimeout(
      () => controller.abort(),
      2800
    );

    setIsPollingNow(true);

    try {
      const response = await fetch(`${base}/api/latest`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(
          `HTTP ${response.status} (${response.statusText || 'request failed'})`
        );
      }

      const data: unknown = await response.json();
      const parsed = parseBackendReading(data, 'live');

      if (!parsed) {
        setLiveConnected(true);
        setLiveError(
          'Backend responded, but no valid sensor values were found in the JSON payload.'
        );
        setLiveLastUpdated(new Date().toISOString());
        return;
      }

      setLiveConnected(true);
      setLiveError(null);
      setLiveLatest(parsed);
      setLiveLastUpdated(parsed.timestamp);

      recordAlertsForReading(parsed, thresholds);

      setLiveHistory((prev) => {
        const last = prev[prev.length - 1];

        if (
          last &&
          last.timestamp === parsed.timestamp &&
          last.temperature === parsed.temperature &&
          last.humidity === parsed.humidity &&
          last.gas === parsed.gas &&
          last.noise === parsed.noise
        ) {
          return prev;
        }

        const next = [...prev, parsed].slice(-MAX_HISTORY_POINTS);
        writeStorage(STORAGE_KEYS.liveHistory, next);

        return next;
      });
    } catch (err) {
      setLiveConnected(false);

      const isHttpsToHttp =
        typeof window !== 'undefined' &&
        window.location.protocol === 'https:' &&
        base.startsWith('http://');

      if (err instanceof DOMException && err.name === 'AbortError') {
        setLiveError(`Timed out waiting for ${base}/api/latest.`);
      } else if (isHttpsToHttp) {
        setLiveError(
          `Cannot reach ${base}/api/latest. Browsers block HTTP local-network requests from HTTPS pages (mixed content). Run EcoSense locally over HTTP or expose the Flask backend over HTTPS.`
        );
      } else {
        setLiveError(
          `Cannot reach ${base}/api/latest. Confirm the Flask server is running, CORS is enabled (flask-cors), and the IP address is correct.`
        );
      }
    } finally {
      window.clearTimeout(timeoutId);
      setIsPollingNow(false);
    }
  }, [backendUrl, thresholds, recordAlertsForReading]);

  // Live Mode GET /api/history
  const fetchLiveHistory = useCallback(async () => {
    const base = normalizeBackendUrl(backendUrl);

    if (!base) {
      setHistoryFetchNote('Backend URL is empty.');
      return;
    }

    setIsFetchingHistory(true);
    setHistoryFetchNote(null);

    const controller = new AbortController();
    const timeoutId = window.setTimeout(
      () => controller.abort(),
      5000
    );

    try {
      const response = await fetch(`${base}/api/history`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const json: unknown = await response.json();

      const rawArray = Array.isArray(json)
        ? json
        : json &&
            typeof json === 'object' &&
            Array.isArray((json as Record<string, unknown>).readings)
          ? (json as Record<string, unknown>).readings as unknown[]
          : null;

      if (!rawArray) {
        setHistoryFetchNote(
          'Unexpected /api/history format. Expected a JSON array or { readings: [...] }.'
        );
        return;
      }

      const parsedList = rawArray
        .map((item, idx) => parseBackendReading(item, 'live', idx))
        .filter((item): item is SensorReading => item !== null)
        .sort(
          (a, b) =>
            new Date(a.timestamp).getTime() -
            new Date(b.timestamp).getTime()
        )
        .slice(-MAX_HISTORY_POINTS);

      if (parsedList.length === 0) {
        setHistoryFetchNote(
          'Backend returned 0 valid historical readings.'
        );
        return;
      }

      setLiveHistory(parsedList);
      writeStorage(STORAGE_KEYS.liveHistory, parsedList);

      setLiveLatest(parsedList[parsedList.length - 1]);
      setLiveLastUpdated(parsedList[parsedList.length - 1].timestamp);

      setHistoryFetchNote(
        `Loaded ${parsedList.length} readings from backend.`
      );
    } catch {
      setHistoryFetchNote(
        `Could not fetch ${base}/api/history. Make sure the Flask backend is reachable and allows CORS.`
      );
    } finally {
      window.clearTimeout(timeoutId);
      setIsFetchingHistory(false);
    }
  }, [backendUrl]);

  // Trigger Live polling every 3 seconds
  useEffect(() => {
    if (mode !== 'live') return;

    fetchLiveLatest();

    const timer = window.setInterval(
      fetchLiveLatest,
      POLL_INTERVAL_MS
    );

    return () => window.clearInterval(timer);
  }, [mode, fetchLiveLatest]);

  // Test arbitrary backend URL from Settings
  const testBackendConnection = useCallback(
    async (urlToTest: string): Promise<ConnectionTestResult> => {
      const base = normalizeBackendUrl(urlToTest);

      if (!base) {
        return {
          ok: false,
          message: 'Please enter a backend URL first.',
        };
      }

      try {
        new URL(base);
      } catch {
        return {
          ok: false,
          message: 'Invalid URL format. Include http:// or https://.',
        };
      }

      const controller = new AbortController();
      const timeoutId = window.setTimeout(
        () => controller.abort(),
        3500
      );

      try {
        const response = await fetch(`${base}/api/latest`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });

        if (!response.ok) {
          return {
            ok: false,
            message: `Server replied with HTTP ${response.status}. Check your /api/latest route.`,
          };
        }

        const data: unknown = await response.json();
        const parsed = parseBackendReading(data, 'live');

        if (!parsed) {
          return {
            ok: false,
            message:
              'Connected, but JSON did not contain temperature, humidity, gas, or noise values.',
          };
        }

        return {
          ok: true,
          message: 'Successfully connected and received valid sensor data.',
          sample: parsed,
        };
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return {
            ok: false,
            message: 'Connection timed out after 3.5 seconds.',
          };
        }

        return {
          ok: false,
          message:
            'Unable to reach backend. Check the laptop IP, Flask server status, CORS headers, or HTTP/HTTPS mismatch.',
        };
      } finally {
        window.clearTimeout(timeoutId);
      }
    },
    []
  );

  const connectionState: ConnectionState =
    mode === 'demo'
      ? 'demo'
      : liveConnected
        ? 'connected'
        : 'disconnected';

  const currentReading: SensorReading | null =
    mode === 'demo'
      ? demoHistory[demoHistory.length - 1] ?? null
      : liveLatest;

  const activeHistory: SensorReading[] =
    mode === 'demo' ? demoHistory : liveHistory;

  const activeAlerts: AlertEvent[] =
    mode === 'demo' ? demoAlerts : liveAlerts;

  const activeInterventions: InterventionRecord[] =
    mode === 'demo' ? demoInterventions : liveInterventions;

  const lastUpdated: string | null =
    mode === 'demo'
      ? currentReading?.timestamp ?? null
      : liveLastUpdated;

  // Run event analytics
  const analytics = useMemo(
    () =>
      runEventAnalytics(
        activeHistory,
        thresholds,
        activeInterventions,
        detectionConfig
      ),
    [activeHistory, thresholds, activeInterventions, detectionConfig]
  );

  // Generate deduplicated alerts for detected events
  useEffect(() => {
    if (analytics.episodes.length === 0) return;

    const existingAlerts = mode === 'demo' ? demoAlerts : liveAlerts;

    const existingKeys = new Set(
      existingAlerts
        .filter((a) => a.eventId)
        .map((a) => `${mode}:${a.eventId}`)
    );

    const freshAlerts: AlertEvent[] = [];

    for (const ep of analytics.episodes) {
      const dedupeKey = `${mode}:${ep.eventId}`;

      if (
        loggedEventIdsRef.current.has(dedupeKey) ||
        existingKeys.has(dedupeKey)
      ) {
        loggedEventIdsRef.current.add(dedupeKey);
        continue;
      }

      if (ep.peakPrimaryValue === null) continue;

      loggedEventIdsRef.current.add(dedupeKey);

      freshAlerts.push({
        id: `${mode}-evt-alert-${ep.eventId}-${ep.startTime}`,
        sensor: ep.primarySensor,
        sensorLabel: `${SENSOR_METADATA[ep.primarySensor].label} (${ep.eventTypeLabel})`,
        value: ep.peakPrimaryValue,
        unit: SENSOR_METADATA[ep.primarySensor].shortUnit,
        level: ep.peakLevel,
        timestamp: ep.startTime,
        source: mode,
        eventId: ep.eventId,
        eventType: ep.onsetType === 'sudden' ? 'spike' : 'gradual',
        summary: ep.explanation,
      });
    }

    if (freshAlerts.length === 0) return;

    if (mode === 'demo') {
      setDemoAlerts((prev) => {
        const next = [...freshAlerts, ...prev].slice(0, MAX_ALERTS);
        writeStorage(STORAGE_KEYS.demoAlerts, next);
        return next;
      });
    } else {
      setLiveAlerts((prev) => {
        const next = [...freshAlerts, ...prev].slice(0, MAX_ALERTS);
        writeStorage(STORAGE_KEYS.liveAlerts, next);
        return next;
      });
    }
  }, [analytics.episodes, mode, demoAlerts, liveAlerts]);

  // Optional event sync (existing feature)
  const syncEventsToBackend = useCallback(async () => {
    const base = normalizeBackendUrl(backendUrl);

    if (!base) {
      setSyncMessage('Backend URL is empty.');
      return;
    }

    if (mode !== 'live') {
      setSyncMessage(
        'Switch to Live Mode to sync hardware events to Flask. Demo events are never synced.'
      );
      return;
    }

    try {
      const eventPayload = analytics.episodes.map((ep) => ({
        event_id: ep.eventId,
        event_type: ep.eventTypeLabel,
        primary_sensor: ep.primarySensor,
        detected_at: ep.startTime,
        peak_at: ep.peakTime,
        recovered_at: ep.endTime,
        initial_reading: ep.initialPrimaryValue,
        peak_reading: ep.peakPrimaryValue,
        rate_per_minute: ep.rateOfIncreasePerMin,
        percent_change: ep.percentIncrease,
        duration_seconds: Math.round(ep.durationSeconds),
        recovery_duration_seconds:
          ep.recoveryDurationSeconds !== null
            ? Math.round(ep.recoveryDurationSeconds)
            : null,
        recovery_pattern: ep.recoveryPattern,
        status: ep.status,
        fingerprint_name: ep.fingerprint.name,
        explanation: ep.explanation,
      }));

      const intPayload = analytics.interventions.map((ev) => ({
        id: ev.intervention.id,
        event_id: ev.intervention.eventId ?? null,
        action_type: ev.intervention.actionType,
        description: ev.intervention.label,
        notes: ev.intervention.notes ?? null,
        target_sensor: ev.intervention.targetSensor,
        recorded_at: ev.intervention.timestamp,
        pre_baseline: ev.preBaseline,
        post_value: ev.postValue,
        observed_change: ev.delta,
        percent_change: ev.percentChange,
        outcome: ev.verdictLabel,
      }));

      const [evRes, intRes] = await Promise.all([
        fetch(`${base}/api/events`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ events: eventPayload }),
        }),
        fetch(`${base}/api/interventions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ interventions: intPayload }),
        }),
      ]);

      if (!evRes.ok || !intRes.ok) {
        setSyncMessage(
          `Backend returned HTTP ${evRes.status} / ${intRes.status}. Ensure POST /api/events and POST /api/interventions are added to Flask.`
        );
        return;
      }

      setSyncMessage(
        `Synced ${eventPayload.length} event(s) and ${intPayload.length} intervention(s) to Flask.`
      );
    } catch {
      setSyncMessage(
        'Could not reach /api/events or /api/interventions on Flask. Events remain saved locally in this browser.'
      );
    }
  }, [backendUrl, mode, analytics.episodes, analytics.interventions]);

  // Auto-sync live events only when user explicitly opts in
  useEffect(() => {
    if (!eventSyncEnabled || mode !== 'live' || !liveConnected) return;

    if (
      analytics.episodes.length === 0 &&
      analytics.interventions.length === 0
    ) {
      return;
    }

    const t = window.setTimeout(() => {
      syncEventsToBackend();
    }, 1500);

    return () => window.clearTimeout(t);
  }, [
    eventSyncEnabled,
    mode,
    liveConnected,
    analytics.episodes.length,
    analytics.interventions.length,
    syncEventsToBackend,
  ]);

  const clearLiveHistory = useCallback(() => {
    setLiveHistory([]);
    setLiveLatest(null);
    writeStorage(STORAGE_KEYS.liveHistory, []);
  }, []);

  return {
    mode,
    setMode,
    connectionState,
    backendUrl,
    setBackendUrl,
    thresholds,
    setThresholds,
    resetThresholds,
    detectionConfig,
    setDetectionConfig,
    resetDetectionConfig,
    eventSyncEnabled,
    setEventSyncEnabled,
    syncMessage,
    syncEventsToBackend,
    currentReading,
    activeHistory,
    demoHistoryCount: demoHistory.length,
    liveHistoryCount: liveHistory.length,
    activeAlerts,
    activeInterventions,
    analytics,
    lastUpdated,
    liveError,
    isPollingNow,
    isFetchingHistory,
    historyFetchNote,
    fetchLiveLatest,
    fetchLiveHistory,
    testBackendConnection,
    clearCurrentAlerts,
    clearLiveHistory,
    logIntervention,
    deleteIntervention,

    // New backend intervention functions
    startBackendIntervention,
    completeBackendIntervention,
    fetchBackendInterventionHistory,

    demoPreset,
    setDemoPreset,
    demoPaused,
    setDemoPaused,
    clearDemoAndRegenerate,
    clearDemoValues,
  };
}
