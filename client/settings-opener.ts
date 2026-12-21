type SettingsOpener = () => void;

let opener: SettingsOpener | null = null;

/**
 * The panel receives `openSettings` from the plugin client context, while the
 * registered settings screen is opened by id. Capture the context opener from
 * `contribute` so the sidebar settings button opens the real plugin settings
 * screen registered with `addSettingsScreen`.
 */
export function installTodoSettingsOpener(openSettings: SettingsOpener): () => void {
  opener = openSettings;
  return () => {
    if (opener === openSettings) opener = null;
  };
}

export function openTodoSettings(): boolean {
  if (!opener) return false;
  opener();
  return true;
}
