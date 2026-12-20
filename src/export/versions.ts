// Minecraft Java versions the exports can target, newest first.
// DataVersion and data pack format come from each release's version.json. When a new release comes out, add it at
// the top: the default, LATEST, always means the first one here.

export interface McVersion {
  id: string; // compared against a block's "since"
  label: string;
  dataVersion: number;
  pack: number | [number, number];
}

export const VERSIONS: McVersion[] = [
  { id: '26.4', label: '26.4 – 26.4.1', dataVersion: 5136, pack: [129, 0] },
  { id: '26.3', label: '26.3', dataVersion: 5023, pack: [121, 0] },
  { id: '26.2', label: '26.2', dataVersion: 4903, pack: [107, 1] },
  { id: '26.1', label: '26.1 – 26.1.2', dataVersion: 4786, pack: [101, 1] },
  { id: '1.21.11', label: '1.21.11', dataVersion: 4671, pack: [94, 1] },
  { id: '1.21.10', label: '1.21.10', dataVersion: 4556, pack: [88, 0] },
  { id: '1.21.8', label: '1.21.7 – 1.21.8', dataVersion: 4438, pack: 81 },
  { id: '1.21.5', label: '1.21.5', dataVersion: 4325, pack: 71 },
  { id: '1.21.4', label: '1.21.4', dataVersion: 4189, pack: 61 },
  { id: '1.21.1', label: '1.21 – 1.21.1', dataVersion: 3953, pack: 48 },
  { id: '1.20.6', label: '1.20.5 – 1.20.6', dataVersion: 3837, pack: 41 },
  { id: '1.20.4', label: '1.20.3 – 1.20.4', dataVersion: 3698, pack: 26 },
  { id: '1.20.1', label: '1.20 – 1.20.1', dataVersion: 3463, pack: 15 },
  { id: '1.19.4', label: '1.19.4', dataVersion: 3337, pack: 12 },
  { id: '1.16.5', label: '1.16.5', dataVersion: 2586, pack: 6 },
];

/** The setting that follows the newest release in VERSIONS (the default). */
export const LATEST = 'latest';
export const versionById = (id: string) => (id === LATEST ? VERSIONS[0] : VERSIONS.find(v => v.id === id) ?? VERSIONS[0]);
/** The choices for a version picker: "Latest" first, then every version. */
export const versionOptions = (): [string, string][] => [[LATEST, `Latest (${VERSIONS[0].label})`], ...VERSIONS.map(v => [v.id, v.label] as [string, string])];

/** Compare dotted versions: -1, 0, 1. '26.1' > '1.21.11'. */
export function cmpVersion(a: string, b: string) {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

export const packMajor = (v: McVersion) => (Array.isArray(v.pack) ? v.pack[0] : v.pack);
/** 1.21 renamed datapack folders: function/ and structure/ (before: functions/, structures/). */
export const singularFolders = (v: McVersion) => cmpVersion(v.id, '1.21') >= 0;
/** /place template exists since 1.19. */
export const hasPlaceTemplate = (v: McVersion) => cmpVersion(v.id, '1.19') >= 0;
/** 1.21.11 renamed the gamerule that limits commands per function run. */
export const chainRule = (v: McVersion) => (cmpVersion(v.id, '1.21.11') >= 0 ? 'max_command_sequence_length' : 'maxCommandChainLength');
