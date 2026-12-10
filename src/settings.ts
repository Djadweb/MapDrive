export type QualityLevel = 'high' | 'medium' | 'low';

export interface QualitySettings {
  level: QualityLevel;
  pixelRatioCap: number;
  shadows: boolean;
  shadowMapSize: number;
  chunkRadiusCells: number;
  treeDensity: number; // 0..1 fraction of trees kept
  /** Step 1b streaming budgets (08 sections 3.5/5). */
  tileCacheMiB: number;
  demCacheMiB: number;
  workerCount: number;
  fetchConcurrency: number;
}

const PRESETS: Record<QualityLevel, Omit<QualitySettings, 'level'>> = {
  high: { pixelRatioCap: 2, shadows: true, shadowMapSize: 2048, chunkRadiusCells: 2, treeDensity: 1, tileCacheMiB: 32, demCacheMiB: 16, workerCount: 1, fetchConcurrency: 4 },
  medium: { pixelRatioCap: 1.5, shadows: true, shadowMapSize: 1024, chunkRadiusCells: 2, treeDensity: 0.7, tileCacheMiB: 24, demCacheMiB: 12, workerCount: 1, fetchConcurrency: 3 },
  low: { pixelRatioCap: 1, shadows: false, shadowMapSize: 0, chunkRadiusCells: 1, treeDensity: 0.4, tileCacheMiB: 16, demCacheMiB: 8, workerCount: 1, fetchConcurrency: 3 },
};

export function autoQuality(): QualityLevel {
  const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
  const cores = navigator.hardwareConcurrency ?? 4;
  if (coarse || cores <= 4) return 'medium';
  return 'high';
}

export function loadQuality(): QualityLevel {
  const saved = localStorage.getItem('md_quality');
  if (saved === 'high' || saved === 'medium' || saved === 'low') return saved;
  return autoQuality();
}

export function qualitySettings(level: QualityLevel): QualitySettings {
  return { level, ...PRESETS[level] };
}

export function saveQuality(level: QualityLevel) {
  localStorage.setItem('md_quality', level);
}
