// Release channel. The beta lives next to the stable app: separate name,
// Android package, IndexedDB database and offline cache, so neither can
// overwrite the other's projects or files.
export const CHANNEL = {
  beta: true,
  name: 'Moon Audio Mixer Beta',
  version: '1.3.0-beta.2',
  db: 'moonmixer-beta', // stable uses 'audiomixerpro'
};
