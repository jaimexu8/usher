export interface SettingsStore {
  getValue(key: string): string | undefined;
  setValue(key: string, value: string): void;
}

export const RECORDING_KEY = "recording:enabled";

export function readRecordingEnabled(store: Pick<SettingsStore, "getValue">): boolean {
  return store.getValue(RECORDING_KEY) === "1";
}

export function saveRecordingEnabled(
  store: Pick<SettingsStore, "setValue">,
  enabled: boolean,
): void {
  store.setValue(RECORDING_KEY, enabled ? "1" : "0");
}
